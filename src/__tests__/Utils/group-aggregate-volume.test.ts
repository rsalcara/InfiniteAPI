import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import type { GroupRecipientEvidence } from '../../Types/Message'
import { GroupReceiptAggregateStore } from '../../Utils/group-receipt-aggregate'
import { MultiDbSqliteStore } from '../../Utils/multi-db-sqlite'
import type { SqliteDbLike } from '../../Utils/multi-db-sqlite/types'
import { openSqliteDatabase } from '../../Utils/sqlite-driver'

const drivers =
	Number(process.versions.node.split('.')[0]) >= 22
		? (['better-sqlite3', 'node:sqlite'] as const)
		: (['better-sqlite3'] as const)

const keyFor = (index: number) => ({ remoteJid: '120123@g.us', fromMe: true, id: `VOLUME-${index}` })
// The socket always registers the account's own PN+LID; without them count-only proof stays unknown.
const SELF = ['5511990000000@s.whatsapp.net', '990000000000001@lid']
const proof = (count: number): GroupRecipientEvidence => ({
	source: 'message_recipient_count',
	recipientCount: count,
	authoritative: true,
	observedAt: 1
})

/** Counts statement executions (prepare caching is fine; every run/get/all is one execution). */
const countingDb = (db: SqliteDbLike) => {
	let statements = 0
	const bump = <T>(run: () => T): T => {
		statements++
		return run()
	}

	const counted = {
		prepare: (sql: string) => {
			const statement = db.prepare(sql)
			return {
				run: (...args: unknown[]) => bump(() => statement.run(...args)),
				get: (...args: unknown[]) => bump(() => statement.get(...args)),
				all: (...args: unknown[]) => bump(() => statement.all(...args)),
				iterate: (...args: unknown[]) => bump(() => statement.iterate(...args))
			}
		},
		exec: (sql: string) => bump(() => db.exec(sql)),
		pragma: db.pragma.bind(db),
		close: db.close.bind(db),
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		transaction: (fn: (...args: any[]) => any) => {
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			const transaction = db.transaction((...args: any[]) => fn(...args)) as any
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			const callable: any = (...args: any[]) => transaction(...args)
			for (const mode of ['default', 'deferred', 'immediate', 'exclusive'] as const) {
				callable[mode] = (...args: unknown[]) => transaction[mode](...args)
			}

			return callable
		}
	}
	return {
		db: counted as unknown as SqliteDbLike,
		statements: () => statements,
		reset: () => {
			statements = 0
		}
	}
}

for (const driver of drivers) {
	describe(`group aggregate volume (${driver})`, () => {
		let dir: string
		let store: MultiDbSqliteStore
		let previous: string | undefined
		beforeEach(async () => {
			dir = await mkdtemp(join(tmpdir(), 'group-volume-'))
			previous = process.env.INFINITEAPI_SQLITE_DRIVER
			process.env.INFINITEAPI_SQLITE_DRIVER = driver
			store = new MultiDbSqliteStore({ sessionDir: dir })
			await store.open()
		})
		afterEach(async () => {
			store.close()
			if (previous === undefined) delete process.env.INFINITEAPI_SQLITE_DRIVER
			else process.env.INFINITEAPI_SQLITE_DRIVER = previous
			await rm(dir, { recursive: true, force: true })
		})

		it('keeps receipt ingest constant-size under 1000 members x 256 keys and yields the event loop', async () => {
			const { db, statements, reset } = countingDb(store.handle('msgstore.db'))
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			const keys = Array.from({ length: 256 }, (_, index) => keyFor(index))
			for (const key of keys) ledger.observeEvidence(key, proof(200))
			reset()
			let heartbeats = 0
			const heartbeat = setInterval(() => heartbeats++, 2)
			const receipts = 256 * 200
			try {
				for (let round = 0; round < 200; round++) {
					for (let k = 0; k < 256; k++) {
						ledger.ingestReceipt(keys[k]!, `${100000 + round}@s.whatsapp.net`, round % 3 === 0 ? 'read' : 'delivery')
					}

					// Chunked so a long synchronous SQL burst cannot starve the heartbeat.
					if (round % 25 === 0) await new Promise(resolve => setImmediate(resolve))
				}
			} finally {
				clearInterval(heartbeat)
			}

			expect(statements() / receipts).toBeLessThanOrEqual(8)
			expect(heartbeats).toBeGreaterThan(0)
			expect(ledger.get(keys[0]!)).toMatchObject({
				readCount: 67,
				deliveredCount: 200,
				allDelivered: true,
				allRead: false
			})
		}, 180_000)

		it('captures 5000 mappings in bounded batches and rolls over 100k aliases without losing identity proof', async () => {
			const raw = store.handle('msgstore.db')
			raw
				.transaction(() => {
					const insert = raw.prepare('INSERT INTO engine_group_receipt_alias(lid,pn) VALUES (?,?)')
					for (let i = 0; i < 100_000; i++) insert.run(`${1000000 + i}@lid`, `55${i}@s.whatsapp.net`)
				})
				.immediate()
			const { db, statements, reset } = countingDb(raw)
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			const evictedKey = keyFor(998)
			ledger.observeEvidence(evictedKey, proof(1))
			ledger.ingestReceipt(evictedKey, '1000000@lid', 'read')
			expect(ledger.get(evictedKey)).toMatchObject({ evidenceState: 'authoritative', allRead: true })
			const conflictKey = keyFor(997)
			ledger.observeEvidence(conflictKey, proof(1))
			ledger.ingestReceipt(conflictKey, '1000001@lid', 'read')
			ledger.applyAliasBatch([{ lid: '1000001', pn: '999' }])
			expect(ledger.get(conflictKey)).toMatchObject({ evidenceState: 'conflict', allRead: null })
			const mappings = Array.from({ length: 5000 }, (_, i) => ({
				lid: `${200000 + i}@lid`,
				pn: `552${i}@s.whatsapp.net`
			}))
			ledger.captureAliases(mappings)
			const pending = raw.prepare('SELECT COUNT(*) AS count FROM engine_group_alias_pending').get() as { count: number }
			expect(pending.count).toBe(5000)

			// Alias pressure must never block or fail receipt ingest.
			const receiptKey = keyFor(999)
			ledger.observeEvidence(receiptKey, proof(1))
			ledger.ingestReceipt(receiptKey, '300@s.whatsapp.net', 'read')
			expect(ledger.get(receiptKey)).toMatchObject({ readCount: 1, allRead: true })

			reset()
			let turns = 0
			while (
				(raw.prepare('SELECT COUNT(*) AS count FROM engine_group_alias_pending').get() as { count: number }).count
			) {
				const batch = ledger.pendingAliases()
				expect(batch.length).toBeLessThanOrEqual(64)
				ledger.applyAliasBatch(batch)
				turns++
				expect(turns).toBeLessThanOrEqual(80)
			}

			expect(turns).toBe(79)
			expect(statements() / turns).toBeLessThanOrEqual(8 * 64)
			expect(raw.prepare('SELECT COUNT(*) AS count FROM engine_group_receipt_alias').get()).toEqual({ count: 100_000 })
			expect(raw.prepare('SELECT COUNT(*) AS count FROM engine_group_alias_evicted').get()).toEqual({ count: 5000 })
			expect(
				raw.prepare("SELECT value FROM engine_group_aggregate_meta WHERE name='alias_evicted_count'").get()
			).toEqual({ value: 5000 })
			const evicted = raw.prepare('SELECT lid FROM engine_group_alias_evicted WHERE lid=?').get('1000000@lid') as {
				lid: string
			}
			expect(evicted.lid).toBe('1000000@lid')
			expect(raw.prepare('SELECT pn FROM engine_group_alias_history WHERE lid=?').get(evicted.lid)).toEqual({
				pn: '550@s.whatsapp.net'
			})
			expect(raw.prepare('SELECT pn FROM engine_group_alias_history WHERE lid=?').get('1000001@lid')).toEqual({
				pn: ''
			})
			expect(ledger.get(evictedKey)).toMatchObject({ evidenceState: 'unknown', allRead: null })
			expect(ledger.get(receiptKey)).toMatchObject({ evidenceState: 'authoritative', allRead: true })
			const second = await openSqliteDatabase(join(dir, 'msgstore.db'), undefined, { driver })
			try {
				const other = new GroupReceiptAggregateStore(second as SqliteDbLike)
				other.applyAliasBatch([
					{ lid: evicted.lid, pn: '550' },
					{ lid: '1000001', pn: '551' }
				])
				expect(ledger.get(evictedKey)).toMatchObject({ evidenceState: 'authoritative', allRead: true })
				expect(ledger.get(conflictKey)).toMatchObject({ evidenceState: 'conflict', allRead: null })
				other.applyAliasBatch([{ lid: evicted.lid, pn: '999' }])
				expect(ledger.get(evictedKey)).toMatchObject({ evidenceState: 'conflict', allRead: null })
				const changedKey = keyFor(996)
				ledger.observeEvidence(changedKey, proof(1))
				ledger.ingestReceipt(changedKey, '1000002@lid', 'read')
				other.applyAliasBatch([{ lid: '1000002', pn: '999' }])
				expect(ledger.get(changedKey)).toMatchObject({ evidenceState: 'conflict', allRead: null })
			} finally {
				second.close()
			}

			store.close()
			await store.open()
			const restarted = new GroupReceiptAggregateStore(store.handle('msgstore.db'))
			expect(restarted.get(evictedKey)).toMatchObject({ evidenceState: 'conflict', allRead: null })
			expect(restarted.get(conflictKey)).toMatchObject({ evidenceState: 'conflict', allRead: null })
			expect(restarted.get(receiptKey)).toMatchObject({ evidenceState: 'authoritative', allRead: true })
		}, 120_000)

		it('resumes a durable alias inbox across close without a false completion window', async () => {
			const raw = store.handle('msgstore.db')
			const first = new GroupReceiptAggregateStore(raw)
			const mappingKey = keyFor(7)
			first.observeEvidence(mappingKey, proof(1))
			first.ingestReceipt(mappingKey, '700@lid', 'read')
			first.captureAliases(
				Array.from({ length: 128 }, (_, i) => ({ lid: `${300000 + i}@lid`, pn: `553${i}@s.whatsapp.net` }))
			)
			// Simulate close before the queue drained: only one batch applied.
			first.applyAliasBatch(first.pendingAliases())
			expect(
				(raw.prepare('SELECT COUNT(*) AS count FROM engine_group_alias_pending').get() as { count: number }).count
			).toBe(64)
			store.close()
			await store.open()

			const reopened = new GroupReceiptAggregateStore(store.handle('msgstore.db'))
			expect(reopened.pendingAliases()).toHaveLength(64)
			while (reopened.pendingAliases().length) reopened.applyAliasBatch(reopened.pendingAliases())
			expect(
				(
					store.handle('msgstore.db').prepare('SELECT COUNT(*) AS count FROM engine_group_alias_pending').get() as {
						count: number
					}
				).count
			).toBe(0)
		})

		it('keeps receipt ingest durable when alias reconciliation fails separately', () => {
			const raw = store.handle('msgstore.db')
			const ledger = new GroupReceiptAggregateStore(raw, SELF)
			raw.exec(
				"CREATE TRIGGER reject_alias BEFORE INSERT ON engine_group_receipt_alias WHEN NEW.lid = '999@lid' BEGIN SELECT RAISE(ABORT, 'fault'); END"
			)
			const key = keyFor(5)
			ledger.observeEvidence(key, proof(1))
			expect(() => ledger.applyAliasBatch([{ lid: '999@lid', pn: '556@s.whatsapp.net' }])).toThrow()
			expect(() => ledger.ingestReceipt(key, '555@s.whatsapp.net', 'read')).not.toThrow()
			expect(ledger.get(key)).toMatchObject({ readCount: 1, allRead: true })
			raw.exec('DROP TRIGGER reject_alias')
		})

		it('marks an over-cap key incomplete instead of dropping toward a false all-*', () => {
			const raw = store.handle('msgstore.db')
			const ledger = new GroupReceiptAggregateStore(raw)
			const key = keyFor(6)
			ledger.observeEvidence(key, proof(5000))
			for (let i = 0; i < 4096; i++) ledger.ingestReceipt(key, `${i}@s.whatsapp.net`, 'read')
			expect(() => ledger.ingestReceipt(key, '9999@s.whatsapp.net', 'read')).toThrow(RangeError)
			expect(ledger.get(key)).toMatchObject({ evidenceState: 'unknown', allRead: null, recipientCount: null })
			const touch = raw
				.prepare(
					'SELECT incomplete, receipt_count FROM engine_group_aggregate_touch WHERE chat_jid=? AND from_me=? AND key_id=?'
				)
				.get(key.remoteJid, 1, key.id) as { incomplete: number; receipt_count: number }
			expect(touch).toMatchObject({ incomplete: 1, receipt_count: 4096 })
		}, 120_000)

		it('retains whole keys only, and eviction never resurrects a stale complete claim', () => {
			const raw = store.handle('msgstore.db')
			const ledger = new GroupReceiptAggregateStore(raw)
			for (let i = 0; i < 10_128; i++) {
				const key = keyFor(20_000 + i)
				ledger.observeEvidence(key, proof(1))
				ledger.ingestReceipt(key, '557@s.whatsapp.net', 'read')
			}

			for (let i = 0; i < 25; i++) ledger.maintain()
			const remaining = raw
				.prepare('SELECT COUNT(DISTINCT key_id) AS count FROM engine_group_aggregate_touch')
				.get() as { count: number }
			expect(remaining.count).toBeLessThanOrEqual(10_000)
			const orphanReceipts = raw
				.prepare(
					'SELECT COUNT(*) AS count FROM engine_group_receipt_state r WHERE NOT EXISTS (SELECT 1 FROM engine_group_aggregate_touch t WHERE t.chat_jid=r.chat_jid AND t.from_me=r.from_me AND t.key_id=r.key_id)'
				)
				.get() as { count: number }
			expect(orphanReceipts.count).toBe(0)
			// A freshly re-observed key must start unknown until new proof arrives.
			expect(ledger.get(keyFor(20_000))).toMatchObject({ evidenceState: 'unknown', allRead: null })
		}, 120_000)
	})
}
