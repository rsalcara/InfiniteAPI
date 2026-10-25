import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { performance } from 'perf_hooks'
import { setImmediate as nextTurn } from 'timers'
import { GROUP_AGGREGATE_STREAM_PAGE_BUDGET, GroupAggregateQueue } from '../../Utils/group-aggregate-queue'
import { GROUP_AGGREGATE_RETENTION_SLICE_ROWS, GroupReceiptAggregateStore } from '../../Utils/group-receipt-aggregate'
import { MSGSTORE_SCHEMA } from '../../Utils/multi-db-sqlite/schemas/msgstore'
import type { SqliteDbLike } from '../../Utils/multi-db-sqlite/types'
import { openSqliteDatabase } from '../../Utils/sqlite-driver'

const drivers =
	Number(process.versions.node.split('.')[0]) >= 22
		? (['better-sqlite3', 'node:sqlite'] as const)
		: (['better-sqlite3'] as const)

const SELF = ['5511990000000@s.whatsapp.net', '990000000000001@lid']
const CHAT = '120363400000000001@g.us'
const KEYS = 10_000
/**
 * Event-loop turns allowed for the 10 000-key republication pass. Each turn runs exactly one queue
 * turn and the pass takes about 1.1 per key (11 110 measured: the publications plus the budgeted
 * refills), loaded or not, so the loop is bounded by work done, not by time: a slow host cannot end
 * the pass before every key is published, and a queue that stops making progress still ends it.
 */
const MAX_PASS_TURNS = 4 * KEYS
const LIDS = 64
const lidFor = (i: number) => `${700_000 + i}@lid`
const keyFor = (i: number) => ({ remoteJid: CHAT, fromMe: true, id: `BOUNDED-${String(i).padStart(5, '0')}` })
const wait = () => new Promise<void>(resolve => nextTurn(resolve))
/**
 * CPU milliseconds spent so far: by the main thread (where queue turns and SQLite statements run)
 * when `process.threadCpuUsage` exists, otherwise by the whole process. Unlike wall-clock gaps it
 * excludes time the host takes the process off the CPU, so an overloaded runner cannot inflate it;
 * a turn that does more work still costs more of it. Resolution is the OS accounting tick
 * (~15.6 ms on Windows, microseconds on Linux), far below the bounds asserted below.
 */
const cpuMs = (() => {
	const thread = (process as { threadCpuUsage?: () => NodeJS.CpuUsage }).threadCpuUsage
	const usage = typeof thread === 'function' ? thread.bind(process) : () => process.cpuUsage()
	return () => {
		const { user, system } = usage()
		return (user + system) / 1000
	}
})()

type Recorded = { sql: string; args: unknown[]; rows: number }

/** Records every statement execution (SQL, bound arguments, returned rows) without changing results. */
const recordingDb = (db: SqliteDbLike) => {
	const executions: Recorded[] = []
	const recorder = {
		prepare: (sql: string) => {
			const statement = db.prepare(sql)
			return {
				run: (...args: unknown[]) => {
					const result = statement.run(...args)
					executions.push({ sql, args, rows: result.changes })
					return result
				},
				iterate: (...args: unknown[]) => statement.iterate(...args),
				get: (...args: unknown[]) => {
					const row = statement.get(...args)
					executions.push({ sql, args, rows: row === undefined ? 0 : 1 })
					return row
				},
				all: (...args: unknown[]) => {
					const rows = statement.all(...args)
					executions.push({ sql, args, rows: rows.length })
					return rows
				}
			}
		},
		exec: (sql: string) => db.exec(sql),
		pragma: db.pragma.bind(db),
		close: db.close.bind(db),
		transaction: db.transaction.bind(db)
	}
	return { db: recorder as unknown as SqliteDbLike, executions }
}

const planOf = (db: SqliteDbLike, { sql, args }: Recorded) =>
	(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map(row => row.detail)

for (const driver of drivers) {
	describe(`group aggregate bounded work per turn (${driver})`, () => {
		let dir: string
		let db: SqliteDbLike
		beforeEach(async () => {
			dir = await mkdtemp(join(tmpdir(), 'group-bounded-'))
			db = (await openSqliteDatabase(join(dir, 'msgstore.db'), undefined, { driver })) as SqliteDbLike
			db.pragma('journal_mode = WAL')
			db.pragma('synchronous = NORMAL')
			db.exec(MSGSTORE_SCHEMA)
		})
		afterEach(async () => {
			db.close()
			await rm(dir, { recursive: true, force: true })
		})

		it('pages affected and full republication with indexed keyset SEARCH plans, never a temp B-tree sort', () => {
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			const lids = Array.from({ length: 4 }, (_, i) => lidFor(i))
			for (let i = 0; i < 150; i++) {
				const key = keyFor(i)
				ledger.observeEvidence(key, {
					source: 'message_recipient_count',
					recipientCount: 2,
					authoritative: true,
					observedAt: 1,
					...(i % 3 === 0 ? { recipientJids: [lids[3]!, '5511900000001@s.whatsapp.net'] } : {})
				})
				ledger.ingestReceipt(key, lids[i % 3]!, 'read')
			}

			const { db: recorded, executions } = recordingDb(db)
			const reader = new GroupReceiptAggregateStore(recorded)
			executions.length = 0
			const affected = [...reader.affectedKeys(lids)]
			expect(affected).toHaveLength(150)
			expect([...reader.affectedKeys(lids, affected[63])]).toEqual(affected.slice(64))
			expect([...reader.allKeys()]).toEqual(affected)
			expect([...reader.allKeys(affected[63])]).toEqual(affected.slice(64))
			const pageQueries = new Map(
				executions.filter(entry => /\bLIMIT\b/.test(entry.sql)).map(entry => [entry.sql, entry])
			)
			expect(pageQueries.size).toBeGreaterThanOrEqual(2)
			for (const query of pageQueries.values()) {
				const plan = planOf(db, query)
				expect({ sql: query.sql, plan }).toEqual({
					sql: query.sql,
					plan: plan.filter(detail => !detail.includes('TEMP B-TREE'))
				})
				for (const detail of plan) expect(detail).toMatch(/^SEARCH \S+ USING (COVERING )?INDEX /)
			}
		}, 60_000)

		it('runs retention maintenance without materializing a temp B-tree', () => {
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			for (let i = 0; i < 70; i++) ledger.ingestReceipt(keyFor(i), lidFor(i), 'read')
			const { db: recorded, executions } = recordingDb(db)
			new GroupReceiptAggregateStore(recorded).maintain()
			const selects = executions.filter(entry => /^\s*SELECT/i.test(entry.sql))
			expect(selects.length).toBeGreaterThan(0)
			for (const query of selects) expect(planOf(db, query).join('\n')).not.toContain('TEMP B-TREE')
		})

		it('indexes only the audience of a newly stored evidence record', () => {
			const { db: recorded, executions } = recordingDb(db)
			const ledger = new GroupReceiptAggregateStore(recorded, SELF)
			const key = keyFor(0)
			// Eight 512-LID records fill the 4096-entry per-key audience cap.
			const audience = (batch: number) => Array.from({ length: 512 }, (_, i) => lidFor(batch * 512 + i))
			const indexInserts = () =>
				executions.filter(entry => entry.sql.startsWith('INSERT OR IGNORE INTO engine_group_evidence_lid')).length
			for (let batch = 0; batch < 8; batch++) {
				executions.length = 0
				ledger.observeEvidence(key, {
					source: 'message_recipient_count',
					recipientCount: 4096,
					authoritative: true,
					observedAt: batch,
					recipientJids: audience(batch)
				})
				// Earlier records were indexed when stored: no re-insert of 512 x batch rows.
				expect({ batch, inserts: indexInserts() }).toEqual({ batch, inserts: 512 })
			}

			executions.length = 0
			ledger.observeEvidence(key, {
				source: 'message_recipient_count',
				recipientCount: 4096,
				authoritative: true,
				observedAt: 99,
				recipientJids: audience(7)
			})
			expect(indexInserts()).toBe(0)
			expect(db.prepare('SELECT COUNT(*) AS count FROM engine_group_evidence_lid WHERE key_id=?').get(key.id)).toEqual({
				count: 8 * 512
			})
			expect([...ledger.affectedKeys([lidFor(0), lidFor(8 * 512 - 1)])]).toEqual([key])
		}, 120_000)

		it('cuts a retention slice at the row budget instead of deleting 64 large keys at once', () => {
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			const now = Date.now()
			db.transaction(() => {
				const touch = db.prepare(
					'INSERT INTO engine_group_aggregate_touch(chat_jid,from_me,key_id,touched_at,receipt_count) VALUES (?,1,?,?,?)'
				)
				const receipt = db.prepare("INSERT INTO engine_group_receipt_state VALUES (?,1,?,?,'read')")
				// Three keys beyond the 10 000-key cap, each holding 3000 receipts.
				for (let k = 0; k < 10_003; k++) {
					const large = k < 3
					touch.run(CHAT, keyFor(k).id, now + k, large ? 3000 : 0)
					if (large) for (let u = 0; u < 3000; u++) receipt.run(CHAT, keyFor(k).id, lidFor(u))
				}
			}).immediate()
			const receipts = () =>
				(db.prepare('SELECT COUNT(*) AS count FROM engine_group_receipt_state').get() as { count: number }).count
			const touched = () =>
				(db.prepare('SELECT COUNT(*) AS count FROM engine_group_aggregate_touch').get() as { count: number }).count
			expect(ledger.maintain()).toBe(true)
			// The first slice retires one large key (it is no longer retained) and deletes one budget-sized chunk.
			expect({ receipts: receipts(), touched: touched() }).toEqual({
				receipts: 9000 - GROUP_AGGREGATE_RETENTION_SLICE_ROWS,
				touched: 10_002
			})
			let slices = 1
			let more = true
			while (more) {
				const before = receipts()
				more = ledger.maintain()
				// Never more than the row budget per slice, never one key's 3000 rows at once.
				expect(before - receipts()).toBeLessThanOrEqual(GROUP_AGGREGATE_RETENTION_SLICE_ROWS)
				expect(++slices).toBeLessThanOrEqual(3 * Math.ceil(3000 / GROUP_AGGREGATE_RETENTION_SLICE_ROWS) + 1)
			}

			// The last slice reports that no further work remains.
			expect({ receipts: receipts(), touched: touched() }).toEqual({ receipts: 0, touched: 10_000 })
			expect(ledger.maintain()).toBe(false)
		}, 60_000)

		it('merges per-LID sources in SQLite BINARY order, including non-BMP key ids', () => {
			const durable = new GroupReceiptAggregateStore(db, SELF)
			const memory = new GroupReceiptAggregateStore(undefined, SELF)
			// UTF-16 code-unit order would put the surrogate pair before U+E000; SQLite's UTF-8 order does not.
			const ids = ['kz', 'k~', 'ké', 'k', 'k�', 'k\u{1f600}', 'k\u{1f600}a']
			const lids = [lidFor(0), lidFor(1)]
			for (const [i, id] of ids.entries())
				for (const ledger of [durable, memory]) ledger.ingestReceipt({ ...keyFor(0), id }, lids[i % 2]!, 'read')
			const expected = (
				db.prepare('SELECT DISTINCT chat_jid,from_me,key_id FROM engine_group_receipt_state ORDER BY 1,2,3').all() as {
					chat_jid: string
					from_me: number
					key_id: string
				}[]
			).map(row => ({ remoteJid: row.chat_jid, fromMe: !!row.from_me, id: row.key_id }))
			expect(expected.map(key => key.id)).toEqual(['kz', 'k~', 'ké', 'k', 'k�', 'k\u{1f600}', 'k\u{1f600}a'])
			for (const ledger of [durable, memory]) {
				expect([...ledger.affectedKeys(lids)]).toEqual(expected)
				expect([...ledger.affectedKeys(lids, expected[2])]).toEqual(expected.slice(3))
				expect([...ledger.allKeys()]).toEqual(expected)
			}
		})

		it('republishes 10000 keys x 64 LID receipts (640000 rows) with bounded rows per turn and a responsive loop', async () => {
			// Created before seeding so persisting self identities does not schedule a startup full scan.
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			const now = Date.now()
			db.transaction(() => {
				const touch = db.prepare(
					'INSERT INTO engine_group_aggregate_touch(chat_jid,from_me,key_id,touched_at,receipt_count) VALUES (?,1,?,?,?)'
				)
				const evidence = db.prepare('INSERT INTO engine_group_recipient_evidence VALUES (?,1,?,?)')
				const receipt = db.prepare("INSERT INTO engine_group_receipt_state VALUES (?,1,?,?,'read')")
				const proof = JSON.stringify([
					{ source: 'message_recipient_count', recipientCount: LIDS, authoritative: true, observedAt: 1 }
				])
				for (let k = 0; k < KEYS; k++) {
					const { id } = keyFor(k)
					touch.run(CHAT, id, now, LIDS)
					evidence.run(CHAT, id, proof)
					for (let j = 0; j < LIDS; j++) receipt.run(CHAT, id, lidFor(j))
				}
			}).immediate()
			expect(db.prepare('SELECT COUNT(*) AS count FROM engine_group_receipt_state').get()).toEqual({ count: 640_000 })
			const lids = Array.from({ length: LIDS }, (_, j) => lidFor(j))

			// One budgeted cursor step (what one queue stream turn runs) and the unbudgeted first key.
			let cpuStart = cpuMs()
			let start = performance.now()
			expect(ledger.affectedKeyCursor(lids).next(GROUP_AGGREGATE_STREAM_PAGE_BUDGET)).toEqual({ pending: true })
			const budgetedStepMs = performance.now() - start
			const budgetedStepCpuMs = cpuMs() - cpuStart
			start = performance.now()
			const firstPage = ledger.affectedKeys(lids)
			expect(firstPage.next().value).toEqual(keyFor(0))
			const firstPageMs = performance.now() - start
			firstPage.return(undefined)

			const { db: recorded, executions } = recordingDb(db)
			const queueLedger = new GroupReceiptAggregateStore(recorded, SELF)
			const published = new Map<string, { readCount: number; allRead: boolean | null }>()
			const errors: unknown[] = []
			let maxPageRowsPerTurn = 0
			let maxPageQueriesPerTurn = 0
			// CPU time of every event-loop turn of the pass (each runs exactly one queue turn).
			const turnCpuMs: number[] = []
			// Wall-clock heartbeat gaps are reported as evidence only: they include host stalls.
			const gaps: number[] = []
			let last = performance.now()
			const heartbeat = setInterval(() => {
				const tick = performance.now()
				gaps.push(tick - last)
				last = tick
			}, 5)
			const queue = new GroupAggregateQueue(
				queueLedger,
				aggregate => published.set(aggregate.key.id!, { readCount: aggregate.readCount, allRead: aggregate.allRead }),
				error => errors.push(error)
			)
			start = performance.now()
			cpuStart = cpuMs()
			try {
				queue.aliases(lids.map((lid, j) => ({ lid, pn: `55119${String(j).padStart(8, '0')}@s.whatsapp.net` })))
				last = performance.now()
				let cursor = executions.length
				while (published.size < KEYS && turnCpuMs.length < MAX_PASS_TURNS) {
					const turnStart = cpuMs()
					// The queue runs exactly one turn per check phase before this continuation.
					await wait()
					turnCpuMs.push(cpuMs() - turnStart)
					const pages = executions.slice(cursor).filter(entry => /\bLIMIT\b/.test(entry.sql))
					cursor = executions.length
					maxPageQueriesPerTurn = Math.max(maxPageQueriesPerTurn, pages.length)
					maxPageRowsPerTurn = Math.max(
						maxPageRowsPerTurn,
						pages.reduce((sum, entry) => sum + entry.rows, 0)
					)
				}
			} finally {
				queue.stop()
				clearInterval(heartbeat)
			}

			const elapsedMs = performance.now() - start
			const elapsedCpuMs = cpuMs() - cpuStart
			const maxTurnCpuMs = Math.max(...turnCpuMs)
			// CPU spent beyond 50 ms per turn: event-loop blocking by the queue's own work, robust to an
			// isolated GC pause and, unlike wall-clock gaps, to the host descheduling the process.
			const cpuBlockedBeyond50Ms = turnCpuMs.reduce((sum, ms) => sum + Math.max(0, ms - 50), 0)
			// Measured values are printed for the PR evidence; the assertions below are the contract.
			console.info(
				JSON.stringify({
					driver,
					budgetedStepCpuMs,
					budgetedStepMs,
					firstPageMs,
					maxTurnCpuMs,
					turnsOver50CpuMs: turnCpuMs.filter(ms => ms > 50).length,
					cpuBlockedBeyond50Ms,
					maxGapMs: Math.max(...gaps),
					gapsOver50Ms: gaps.filter(gap => gap > 50).length,
					wallBlockedBeyond50Ms: gaps.reduce((sum, gap) => sum + Math.max(0, gap - 50), 0),
					elapsedCpuMs,
					elapsedMs,
					turns: turnCpuMs.length,
					maxPageRowsPerTurn,
					maxPageQueriesPerTurn
				})
			)
			expect(errors).toEqual([])
			expect(published.size).toBe(KEYS)
			expect(published.get(keyFor(KEYS - 1).id)).toEqual({ readCount: LIDS, allRead: true })
			// A turn runs at most the stream page budget (plus one empty-inbox probe), each page <= 64 rows:
			// bounded by a constant, not by the 128 merged sources or the remaining suffix.
			expect(maxPageQueriesPerTurn).toBeLessThanOrEqual(GROUP_AGGREGATE_STREAM_PAGE_BUDGET + 1)
			expect(maxPageRowsPerTurn).toBeLessThanOrEqual((GROUP_AGGREGATE_STREAM_PAGE_BUDGET + 1) * 64)
			// Same margins as the former wall-clock bounds, now in CPU time: the previous UNION plan spent
			// ~0.8-1.2 s per early page and tens of seconds in total on this load; a per-page plan
			// regression that still returns <= 64 rows is caught here, not by the row/query bounds above.
			expect(budgetedStepCpuMs).toBeLessThan(100)
			expect(maxTurnCpuMs).toBeLessThan(1000)
			expect(cpuBlockedBeyond50Ms).toBeLessThan(2000)
			// Jest's wall-clock timeout only guards against a hang: on a loaded host the whole file took
			// ~6 min, against 12-23 s for this test alone. Heavier tests above get 60 s for the same reason.
		}, 900_000)
	})
}
