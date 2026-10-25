import { statSync } from 'fs'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { performance } from 'perf_hooks'
import type { GroupRecipientEvidence, WAMessageKey } from '../../Types/Message'
import { GROUP_AGGREGATE_RETENTION_SLICE_ROWS, GroupReceiptAggregateStore } from '../../Utils/group-receipt-aggregate'
import { MSGSTORE_SCHEMA } from '../../Utils/multi-db-sqlite/schemas/msgstore'
import type { SqliteDbLike } from '../../Utils/multi-db-sqlite/types'
import { openSqliteDatabase } from '../../Utils/sqlite-driver'

const drivers =
	Number(process.versions.node.split('.')[0]) >= 22
		? (['better-sqlite3', 'node:sqlite'] as const)
		: (['better-sqlite3'] as const)
const modes = [...drivers, 'memory'] as const

const SELF = ['5511990000000@s.whatsapp.net', '990000000000001@lid']
/** Total `recipientJids` entries one key may retain across its evidence records. */
const AUDIENCE_CAP = 4096
const CHAT = '120363400000000001@g.us'
const OTHER_CHAT = '120363400000000002@g.us'
const lid = (i: number) => `${700_000 + i}@lid`
const pn = (i: number) => `55119${String(i).padStart(8, '0')}@s.whatsapp.net`
const keyFor = (i: number, chat = CHAT): WAMessageKey => ({
	remoteJid: chat,
	fromMe: true,
	id: `B${String(i).padStart(5, '0')}`
})
const audienceProof = (jids: string[], count = jids.length): GroupRecipientEvidence => ({
	source: 'message_recipient_count',
	recipientCount: count,
	authoritative: true,
	observedAt: 1,
	recipientJids: jids
})
const untrusted = (raw: number): GroupRecipientEvidence => ({
	source: 'server_ack_count',
	recipientCount: null,
	authoritative: false,
	rawServerCount: raw,
	observedAt: 1
})

/** Counts statement executions without changing results. */
const countingDb = (db: SqliteDbLike) => {
	let statements = 0
	const counted = {
		prepare: (sql: string) => {
			const statement = db.prepare(sql)
			return {
				run: (...args: unknown[]) => (statements++, statement.run(...args)),
				get: (...args: unknown[]) => (statements++, statement.get(...args)),
				all: (...args: unknown[]) => (statements++, statement.all(...args)),
				iterate: (...args: unknown[]) => (statements++, statement.iterate(...args))
			}
		},
		exec: (sql: string) => db.exec(sql),
		pragma: db.pragma.bind(db),
		close: db.close.bind(db),
		transaction: db.transaction.bind(db)
	}
	return {
		db: counted as unknown as SqliteDbLike,
		statements: () => statements,
		reset: () => {
			statements = 0
		}
	}
}

const count = (db: SqliteDbLike, sql: string, ...args: unknown[]) =>
	(db.prepare(sql).get(...args) as { count: number }).count
const retainedRows = (db: SqliteDbLike) =>
	count(db, 'SELECT COUNT(*) AS count FROM engine_group_receipt_state') +
	count(db, 'SELECT COUNT(*) AS count FROM engine_group_evidence_lid')

for (const mode of modes) {
	describe(`group aggregate per-key audience cap (${mode})`, () => {
		let db: SqliteDbLike | undefined
		beforeEach(async () => {
			if (mode === 'memory') return
			db = (await openSqliteDatabase(':memory:', undefined, { driver: mode })) as SqliteDbLike
			db.exec(MSGSTORE_SCHEMA)
		})
		afterEach(() => {
			db?.close()
			db = undefined
		})

		it('refuses a trusted record beyond the per-key audience cap and marks the key incomplete', () => {
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			const k = keyFor(0)
			const audience = Array.from({ length: AUDIENCE_CAP }, (_, i) => lid(i))
			ledger.observeEvidence(k, audienceProof(audience))
			for (const jid of audience) ledger.ingestReceipt(k, jid, 'read')
			expect(ledger.get(k)).toMatchObject({ evidenceState: 'authoritative', allRead: true })
			// A contradicting trusted proof that no longer fits must not be dropped silently.
			expect(() => ledger.observeEvidence(k, audienceProof([lid(99_999)]))).toThrow(RangeError)
			expect(ledger.get(k)).toMatchObject({ evidenceState: 'unknown', allRead: null, recipientCount: null })
			expect(ledger.get(k).evidence).toHaveLength(1)
			if (db)
				expect(
					db
						.prepare('SELECT incomplete FROM engine_group_aggregate_touch WHERE chat_jid=? AND from_me=1 AND key_id=?')
						.get(CHAT, k.id)
				).toEqual({ incomplete: 1 })
		})

		it('refuses one trusted record whose own audience exceeds the cap and fails the key closed', () => {
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			const k = keyFor(2)
			ledger.observeEvidence(k, { ...audienceProof([pn(1), pn(2)]), recipientJids: undefined })
			ledger.ingestReceipt(k, pn(1), 'read')
			ledger.ingestReceipt(k, pn(2), 'read')
			expect(ledger.get(k)).toMatchObject({ evidenceState: 'authoritative', allRead: true })
			const oversized = Array.from({ length: AUDIENCE_CAP + 1 }, (_, i) => pn(i + 1))
			// Not a malformed record: a cap refusal, after the key no longer claims completion.
			expect(() => ledger.observeEvidence(k, audienceProof(oversized))).toThrow(RangeError)
			expect(ledger.get(k)).toMatchObject({ evidenceState: 'unknown', allRead: null, recipientCount: null })
			expect(ledger.get(k).evidence).toHaveLength(1)
			// The same refusal through the write half reports the incomplete marking.
			const other = keyFor(3)
			ledger.observeEvidence(other, { ...audienceProof([pn(1)]), recipientJids: undefined })
			ledger.ingestReceipt(other, pn(1), 'read')
			expect(ledger.recordEvidence(other, audienceProof(oversized))).toEqual({
				written: true,
				refused: expect.any(RangeError)
			})
			expect(ledger.get(other)).toMatchObject({ evidenceState: 'unknown', allRead: null })
		})

		it('refuses an oversized untrusted record without touching the key', () => {
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			const k = keyFor(4)
			ledger.observeEvidence(k, { ...audienceProof([pn(1)]), recipientJids: undefined })
			ledger.ingestReceipt(k, pn(1), 'read')
			const oversized = Array.from({ length: AUDIENCE_CAP + 1 }, (_, i) => pn(i + 1))
			const snapshot: GroupRecipientEvidence = {
				source: 'sender_snapshot',
				recipientCount: null,
				authoritative: false,
				observedAt: 1,
				recipientJids: oversized
			}
			expect(() => ledger.observeEvidence(k, snapshot)).toThrow(RangeError)
			expect(ledger.recordEvidence(k, snapshot)).toEqual({ written: false, refused: expect.any(RangeError) })
			expect(ledger.get(k)).toMatchObject({ evidenceState: 'authoritative', allRead: true })
			// A refusal on a key never written creates nothing.
			expect(() => ledger.observeEvidence(keyFor(5), snapshot)).toThrow(RangeError)
			expect([...ledger.allKeys()].map(key => key.id)).toEqual([k.id])
			// A non-array audience is still a malformed record.
			expect(() => ledger.observeEvidence(k, { ...snapshot, recipientJids: 'x' as unknown as string[] })).toThrow(
				TypeError
			)
		})

		it('marks incomplete only for a refused record that could change the aggregate', () => {
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			const k = keyFor(1)
			ledger.observeEvidence(k, audienceProof([pn(1)]))
			ledger.ingestReceipt(k, pn(1), 'read')
			for (let i = 1; i < 32; i++) ledger.observeEvidence(k, untrusted(i))
			// A refused untrusted record cannot change what a read returns.
			expect(() => ledger.observeEvidence(k, untrusted(99))).toThrow(RangeError)
			expect(ledger.get(k)).toMatchObject({ evidenceState: 'authoritative', allRead: true })
			// A refused trusted record could have contradicted the retained proof: fail closed.
			expect(() =>
				ledger.observeEvidence(k, { ...audienceProof([pn(1)]), recipientJids: undefined, recipientCount: 2 })
			).toThrow(RangeError)
			expect(ledger.get(k)).toMatchObject({ evidenceState: 'unknown', allRead: null })
			expect(ledger.get(k).evidence).toHaveLength(32)
		})
	})
}

for (const driver of drivers) {
	describe(`group aggregate bounded read and retention (${driver})`, () => {
		let dir: string
		let db: SqliteDbLike
		beforeEach(async () => {
			dir = await mkdtemp(join(tmpdir(), 'group-read-retention-'))
			db = (await openSqliteDatabase(join(dir, 'msgstore.db'), undefined, { driver })) as SqliteDbLike
			db.pragma('journal_mode = WAL')
			db.pragma('synchronous = NORMAL')
			db.exec(MSGSTORE_SCHEMA)
		})
		afterEach(async () => {
			db.close()
			await rm(dir, { recursive: true, force: true })
		})

		it('reads an aggregate at the per-key caps with a constant number of statements', () => {
			const { db: counted, statements, reset } = countingDb(db)
			const ledger = new GroupReceiptAggregateStore(counted, SELF)
			const k = keyFor(0)
			// 4096 receipt users, a 4096-identity audience disjoint from them, and the record cap.
			for (let u = 0; u < 4096; u++) ledger.ingestReceipt(k, lid(u), 'read')
			ledger.observeEvidence(k, audienceProof(Array.from({ length: AUDIENCE_CAP }, (_, i) => lid(10_000 + i))))
			for (let r = 1; r < 32; r++) ledger.observeEvidence(k, untrusted(r))
			ledger.applyAliasBatch(Array.from({ length: 64 }, (_, i) => ({ lid: lid(i), pn: pn(i) })))
			const samples: number[] = []
			let perRead = 0
			for (let i = 0; i < 5; i++) {
				reset()
				const start = performance.now()
				const aggregate = ledger.get(k)
				samples.push(performance.now() - start)
				perRead = Math.max(perRead, statements())
				expect(aggregate).toMatchObject({ evidenceState: 'authoritative', readCount: 0, allRead: false })
				expect(aggregate.evidence).toHaveLength(32)
			}

			console.info(JSON.stringify({ driver, readAtCapsMs: samples.map(ms => +ms.toFixed(1)), perRead }))
			// Independent of how many identities the key holds: no per-chunk lookup loop.
			expect(perRead).toBeLessThanOrEqual(8)
			// Generous CI margin; the unbounded read measured 0.3-0.7 s at the previous caps.
			expect(Math.min(...samples)).toBeLessThan(250)
		}, 120_000)

		it('keeps identity joins and retention statements on their indexes even with stale planner statistics', () => {
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			const k = keyFor(0)
			ledger.ingestReceipt(k, lid(1), 'read')
			ledger.ingestReceipt(k, pn(2), 'read')
			ledger.observeEvidence(k, audienceProof([lid(1), pn(2)]))
			ledger.applyAliasBatch([{ lid: lid(1), pn: pn(1) }])
			// More rows than one retention slice deletes, so retirement sweeps them in chunks.
			for (let u = 0; u < 600; u++) ledger.ingestReceipt(k, pn(1000 + u), 'delivery')
			// Statistics recorded while the tables are tiny, then the tables grow on the same connection.
			db.exec('ANALYZE')
			db.transaction(() => {
				const alias = db.prepare('INSERT INTO engine_group_receipt_alias VALUES (?,?)')
				const index = db.prepare("INSERT INTO engine_group_evidence_lid VALUES (?,?,1,'stale')")
				const receipt = db.prepare("INSERT INTO engine_group_receipt_state VALUES (?,1,'stale',?,'read')")
				for (let i = 0; i < 20_000; i++) {
					alias.run(lid(100_000 + i), pn(100_000 + i))
					index.run(lid(100_000 + i), OTHER_CHAT)
					receipt.run(OTHER_CHAT, lid(100_000 + i))
				}
			}).immediate()
			// Record each statement with the arguments it ran with: plans depend on bound value types.
			const executed = new Map<string, unknown[]>()
			const prepare = db.prepare.bind(db)
			db.prepare = sql => {
				const statement = prepare(sql)
				const record =
					<T>(run: (...args: unknown[]) => T) =>
					(...args: unknown[]) => {
						if (!executed.has(sql)) executed.set(sql, args)
						return run(...args)
					}

				return {
					...statement,
					run: record(statement.run.bind(statement)),
					get: record(statement.get.bind(statement)),
					all: record(statement.all.bind(statement)),
					iterate: statement.iterate.bind(statement)
				}
			}

			try {
				const reader = new GroupReceiptAggregateStore(db)
				expect(reader.get(k)).toMatchObject({ evidenceState: 'authoritative' })
				reader.applyAliasBatch([{ lid: lid(3), pn: pn(3) }])
				reader.captureAliases([{ lid: lid(4), pn: pn(4) }])
				db.prepare('UPDATE engine_group_aggregate_touch SET touched_at=?').run(Date.now() - 8 * 86_400_000)
				expect(reader.maintain()).toBe(true)
			} finally {
				db.prepare = prepare
			}

			const plan = (sql: string) =>
				(prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...executed.get(sql)!) as { detail: string }[])
					.map(row => row.detail)
					.join(' | ')
			const joins = [...executed.keys()].filter(sql => sql.includes('json_each'))
			expect(joins.length).toBeGreaterThanOrEqual(4)
			for (const sql of joins) {
				// json_each drives the loop; each identity is one index probe, never a rescan per identity.
				expect({ sql, plan: plan(sql) }).toEqual({
					sql,
					plan: expect.stringMatching(/SEARCH .* USING (COVERING )?INDEX/)
				})
				expect({ sql, plan: plan(sql) }).toEqual({ sql, plan: expect.not.stringMatching(/SCAN (a|e|engine_group)/) })
			}

			// Every retention statement stays on its named index (the over-cap rank walk scans the age
			// index by design): no table scan, no temp B-tree.
			const retention = [...executed.keys()].filter(sql =>
				/^(DELETE FROM engine_group_|SELECT .*engine_group_aggregate_touch INDEXED BY|SELECT COUNT\(\*\) AS count FROM \(SELECT 1)/.test(
					sql
				)
			)
			expect(retention.length).toBeGreaterThanOrEqual(6)
			for (const sql of retention)
				expect({ sql, plan: plan(sql) }).toEqual({
					sql,
					plan: expect.not.stringMatching(/SCAN engine_group_\w+\b(?! USING (COVERING )?INDEX)|TEMP B-TREE/)
				})
		})

		it('budgets audience rows in a retention slice, finishing large send-only keys across slices', () => {
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			const KEYS = 64
			for (let i = 0; i < KEYS; i++)
				ledger.observeEvidence(keyFor(i, OTHER_CHAT), audienceProof(Array.from({ length: 4096 }, (_, j) => lid(j))))
			db.prepare('UPDATE engine_group_aggregate_touch SET touched_at=?').run(Date.now() - 8 * 86_400_000)
			expect(retainedRows(db)).toBe(KEYS * 4096)
			// Start the sweep with an empty WAL file, so its size afterwards is the sweep's high-water mark.
			db.pragma('wal_checkpoint(TRUNCATE)')
			const sliceMs: number[] = []
			let maxDeleted = 0
			let more = true
			while (more) {
				const before = retainedRows(db)
				const start = performance.now()
				more = ledger.maintain()
				sliceMs.push(performance.now() - start)
				maxDeleted = Math.max(maxDeleted, before - retainedRows(db))
				expect(sliceMs.length).toBeLessThanOrEqual(KEYS * (4096 / GROUP_AGGREGATE_RETENTION_SLICE_ROWS) + 2)
			}

			// Each slice checkpoints its own pages, so the scattered deletes never fill the WAL up to
			// SQLite's 1000-page automatic checkpoint (one ~100 ms copy inside some later commit).
			const pageSize = db.pragma('page_size', { simple: true }) as number
			const walPages = statSync(join(dir, 'msgstore.db-wal')).size / (pageSize + 24)

			const sorted = [...sliceMs].sort((a, b) => a - b)
			console.info(
				JSON.stringify({
					driver,
					slices: sliceMs.length,
					maxDeleted,
					medianSliceMs: +sorted[Math.floor(sorted.length / 2)]!.toFixed(1),
					p95SliceMs: +sorted[Math.floor(sorted.length * 0.95)]!.toFixed(1),
					maxSliceMs: +sorted.at(-1)!.toFixed(1),
					walPages: Math.round(walPages)
				})
			)
			expect(walPages).toBeLessThan(500)
			// The first budgeted slices deleted every audience row of 64 keys (262 144 rows, 1.3-1.5 s) at
			// once; a slice now deletes at most its row budget.
			expect(maxDeleted).toBeLessThanOrEqual(GROUP_AGGREGATE_RETENTION_SLICE_ROWS)
			for (const table of [
				'engine_group_aggregate_touch',
				'engine_group_recipient_evidence',
				'engine_group_receipt_state',
				'engine_group_evidence_lid'
			])
				expect({ table, rows: count(db, `SELECT COUNT(*) AS count FROM ${table}`) }).toEqual({ table, rows: 0 })
			expect(
				count(db, "SELECT COUNT(*) AS count FROM engine_group_aggregate_meta WHERE name GLOB 'retired_key:*'")
			).toBe(0)
			expect(ledger.maintain()).toBe(false)
		}, 120_000)

		it('retires a large key before sweeping its rows and keeps the rows of a key written again', () => {
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			const k = keyFor(7)
			const audience = Array.from({ length: 4096 }, (_, j) => lid(j))
			ledger.observeEvidence(k, audienceProof(audience))
			for (const jid of audience) ledger.ingestReceipt(k, jid, 'read')
			db.prepare('UPDATE engine_group_aggregate_touch SET touched_at=?').run(Date.now() - 8 * 86_400_000)
			const before = retainedRows(db)
			expect(ledger.maintain()).toBe(true)
			// One slice stays within the row budget; the key is no longer retained and never reads as proven.
			expect(before - retainedRows(db)).toBeLessThanOrEqual(GROUP_AGGREGATE_RETENTION_SLICE_ROWS)
			expect(count(db, 'SELECT COUNT(*) AS count FROM engine_group_aggregate_touch')).toBe(0)
			expect(ledger.get(k)).toMatchObject({
				evidenceState: 'unknown',
				recipientCount: null,
				allRead: null,
				evidence: []
			})
			expect([...ledger.allKeys()]).toEqual([])

			// The key is observed again before its remaining rows are swept: they stay with it.
			ledger.observeEvidence(k, audienceProof([lid(50_000)]))
			const kept = retainedRows(db)
			ledger.maintain()
			expect(retainedRows(db)).toBe(kept)
			expect(
				count(db, "SELECT COUNT(*) AS count FROM engine_group_aggregate_meta WHERE name GLOB 'retired_key:*'")
			).toBe(0)
			expect([...ledger.affectedKeys([lid(50_000)])]).toEqual([k])
			expect(ledger.get(k)).toMatchObject({ evidence: [audienceProof([lid(50_000)])] })
			// The kept rows leave with the key when it is retired again.
			db.prepare('UPDATE engine_group_aggregate_touch SET touched_at=?').run(Date.now() - 8 * 86_400_000)
			while (ledger.maintain());
			expect(retainedRows(db)).toBe(0)
		}, 120_000)
	})
}
