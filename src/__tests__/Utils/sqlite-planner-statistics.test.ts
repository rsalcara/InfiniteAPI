/**
 * Planner statistics across a close/reopen cycle (audit R4-01).
 *
 * Both SQLite adapters run `PRAGMA optimize` before closing. When a table is
 * tiny at that moment, ANALYZE records its tiny size; the next connection loads
 * that snapshot and keeps planning with it while open, so lookups that an index
 * serves become full-table scans as the table grows. Each case below closes
 * with a handful of rows (the real close path writes the statistics), reopens,
 * grows the table and checks the plans and the per-call cost of the real API on
 * that same connection.
 *
 * Round 9: a partial index (pending journal rows, parked star facts) is not
 * raised to the table's size, so a statement that only it serves keeps it
 * (R9-R4-01); the close re-analyzes a table only when its size changed tenfold
 * since it was measured (R9-R4-03); the connection that rewrites old statistics
 * plans with them, including indexes the old ones marked low quality
 * (R9-R4-04); a caller-owned handle keeps its own statistics (R9-R4-05).
 */
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { BufferJSON } from '../../Utils/generics'
import { GroupReceiptAggregateStore } from '../../Utils/group-receipt-aggregate'
import type { ILogger } from '../../Utils/logger'
import { MultiDbSqliteStore, SignalTypedBackend } from '../../Utils/multi-db-sqlite'
import {
	INBOUND_JOURNAL_ACCOUNT_INDEX_SQL,
	INBOUND_JOURNAL_CHAT_INDEX_SQL,
	INBOUND_JOURNAL_CLAIM_CHAT_SQL,
	INBOUND_JOURNAL_CLAIM_HEADS_SQL,
	INBOUND_JOURNAL_CONVERSATION_INDEX_SQL,
	INBOUND_JOURNAL_PENDING_CHAT_SQL,
	InboundDecryptJournalBackend
} from '../../Utils/multi-db-sqlite/inbound-decrypt-journal-backend'
import {
	boundPlannerStatistics,
	optimizePlannerStatistics,
	PLANNER_NO_STATISTICS_PARTIAL_ROWS,
	PLANNER_NO_STATISTICS_ROWS
} from '../../Utils/multi-db-sqlite/planner-statistics'
import type { SqliteDbLike } from '../../Utils/multi-db-sqlite/types'
import { useMultiDbSqliteAuthState } from '../../Utils/multi-db-sqlite/use-multi-db-sqlite-auth-state'
import { openSqliteDatabase } from '../../Utils/sqlite-driver'
import { useSqliteAuthState } from '../../Utils/use-sqlite-auth-state'

const drivers =
	Number(process.versions.node.split('.')[0]) >= 22
		? (['better-sqlite3', 'node:sqlite'] as const)
		: (['better-sqlite3'] as const)

/** SQLite's row estimate for a table that has no statistics (LogEst 200). */
const NO_STATS_ROW_ESTIMATE = 1_048_576
/** SQLite's estimate for a partial index without statistics: half of its table's (`sqlite3DefaultRowEst`). */
const NO_STATS_PARTIAL_ROW_ESTIMATE = NO_STATS_ROW_ESTIMATE / 2
/**
 * Account binding over 20k released and a few pending journal rows: microseconds
 * through the pending account index, a scan of every row (released ones
 * included) inside the binding's write transaction otherwise.
 */
const BIND_BOUND_MS = 3
/**
 * Generous per-call bounds, far above the indexed lookups and far below the
 * full scans these cases reproduce: a scan of the 10k-20k grown rows costs tens
 * of ms per key or session lookup, and over 100 ms per journal guard lookup.
 */
const SEEK_BOUND_MS = 3
const GUARD_BOUND_MS = 25
/**
 * One 256-row recovery claim over the 10k grown pending rows: about 10-25 ms on
 * the pending chat index, about 2.5-3 s with the small-table statistics (both
 * claim steps scan the table and group or sort every pending row).
 */
const CLAIM_BOUND_MS = 500

const SELF = ['5511990000000@s.whatsapp.net', '990000000000001@lid']
const GROUP = '120363400000000001@g.us'
const groupKey = (i: number) => ({ remoteJid: GROUP, fromMe: true, id: `K${String(i).padStart(6, '0')}` })
const lid = (i: number) => `${700000 + i}@lid`
const CHAT_INDEX = /CREATE INDEX IF NOT EXISTS (\w+)/.exec(INBOUND_JOURNAL_CHAT_INDEX_SQL)![1]!
const ACCOUNT_INDEX = /CREATE INDEX IF NOT EXISTS (\w+)/.exec(INBOUND_JOURNAL_ACCOUNT_INDEX_SQL)![1]!
const ACCOUNT = 'a'.repeat(64)
const CONVERSATION_INDEX = /CREATE INDEX IF NOT EXISTS (\w+)/.exec(INBOUND_JOURNAL_CONVERSATION_INDEX_SQL)![1]!

type Statement = { run(...a: unknown[]): unknown; get(...a: unknown[]): unknown; all(...a: unknown[]): unknown[] }
type Handle = { prepare(sql: string): Statement; exec(sql: string): unknown }

/** Forwards every call to `target` and records the last arguments of each prepared statement. */
const recording = <T extends object>(target: T) => {
	const statements = new Map<string, unknown[]>()
	const db = new Proxy(target, {
		get(object, property) {
			if (property === 'prepare') {
				return (sql: string) => {
					const statement = (object as unknown as Handle).prepare(sql) as unknown as Record<string | symbol, unknown>
					return new Proxy(statement, {
						get(inner, name) {
							const value = Reflect.get(inner, name, inner)
							if (typeof value !== 'function') return value
							if (name === 'run' || name === 'get' || name === 'all' || name === 'iterate') {
								return (...args: unknown[]) => {
									statements.set(sql, args)
									return (value as (...a: unknown[]) => unknown).apply(inner, args)
								}
							}

							return (value as (...a: unknown[]) => unknown).bind(inner)
						}
					})
				}
			}

			const value = Reflect.get(object, property, object)
			return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(object) : value
		}
	})
	return { db, statements }
}

const planOf = (db: Handle, sql: string, args: unknown[] = []) =>
	(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map(row => row.detail)

/** Plans every recorded statement on `tables`; returns those that fully scan one of them. */
const fullScansOf = (db: Handle, statements: Map<string, unknown[]>, tables: readonly string[]) => {
	const scans: { sql: string; plan: string[] }[] = []
	let planned = 0
	for (const [sql, args] of statements) {
		if (!/^\s*(SELECT|WITH|UPDATE|DELETE)\b/i.test(sql)) continue
		if (!tables.some(table => new RegExp(`\\b${table}\\b`).test(sql))) continue
		const plan = planOf(db, sql, args)
		planned++
		if (plan.some(detail => tables.some(table => detail === `SCAN ${table}`))) scans.push({ sql, plan })
	}

	return { planned, scans }
}

/** Median milliseconds per call over several batches, robust to scheduler noise. */
const perCallMs = (fn: (i: number) => unknown, calls = 40, batches = 5) => {
	const samples: number[] = []
	let i = 0
	for (let batch = 0; batch < batches; batch++) {
		const start = process.hrtime.bigint()
		for (let call = 0; call < calls; call++) fn(i++)
		samples.push(Number(process.hrtime.bigint() - start) / 1e6 / calls)
	}

	return samples.sort((a, b) => a - b)[Math.floor(batches / 2)]!
}

const statRows = (db: Handle, table: 'sqlite_stat1' | 'sqlite_stat4') => {
	if (!db.prepare('SELECT 1 FROM sqlite_schema WHERE type = ? AND name = ?').get('table', table)) return undefined
	return db.prepare(`SELECT * FROM ${table}`).all() as { tbl: string; idx: string | null; stat?: string }[]
}

const leadingRows = (stat: string) => Number(stat.split(' ')[0])

const partialIndexesOf = (db: Handle) =>
	new Set(
		(
			db
				.prepare(
					"SELECT il.name AS name FROM sqlite_schema AS m, pragma_index_list(m.name) AS il WHERE m.type = 'table' AND il.partial"
				)
				.all() as { name: string }[]
		).map(row => row.name)
	)

/** SQLite's own estimate without statistics for the table or index a sqlite_stat1 row describes. */
const floorOf = (partial: ReadonlySet<string>, row: { idx: string | null }) =>
	row.idx !== null && partial.has(row.idx) ? NO_STATS_PARTIAL_ROW_ESTIMATE : NO_STATS_ROW_ESTIMATE

/**
 * The plan finds journal rows only through seeks on the pending account index
 * (never a scan, never the table, never another index); the rows it found are
 * then updated by rowid.
 */
const readsJournalOnlyByAccountIndex = (plan: string[]) =>
	plan.some(detail => detail.includes(`USING INDEX ${ACCOUNT_INDEX}`)) &&
	plan.every(
		detail =>
			!/^(SCAN|SEARCH) inbound_decrypt_journal\b/.test(detail) ||
			(detail.startsWith('SEARCH ') && detail.includes(`USING INDEX ${ACCOUNT_INDEX}`)) ||
			detail === 'SEARCH inbound_decrypt_journal USING INTEGER PRIMARY KEY (rowid=?)'
	)

/** bindAccount's exclusion statement among the recorded ones. */
const bindStatementOf = (statements: Map<string, unknown[]>) => {
	const found = [...statements].filter(([sql]) => /^UPDATE inbound_decrypt_journal SET .*\baccount_key\b/.test(sql))
	expect(found).toHaveLength(1)
	return found[0]!
}

const insertJournalRows = (db: Handle, from: number, count: number, createTimeMs: (i: number) => number) => {
	const insert = db.prepare(
		'INSERT INTO inbound_decrypt_journal (journal_key, stanza_id, chat_jid, sender_jid, e2e_type, plaintext, create_time_ms, stanza_json, atomic_commit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)'
	)
	for (let i = from; i < from + count; i++) {
		const chat = `5521${String(i % 2000).padStart(7, '0')}@s.whatsapp.net`
		const stanza = JSON.stringify({
			tag: 'message',
			attrs: { id: `ID${i}`, from: chat, t: '1700000000', type: 'text' }
		})
		insert.run(`ID${i}:${i}`, `ID${i}`, chat, chat, 'msg', Buffer.alloc(16), createTimeMs(i), stanza)
	}
}

for (const driver of drivers) {
	describe(`planner statistics after a small-table close (${driver})`, () => {
		let dir: string
		let previous: string | undefined
		const open = async () => {
			const store = new MultiDbSqliteStore({ sessionDir: dir })
			await store.open()
			return store
		}

		const raw = async (file: string) =>
			(await openSqliteDatabase(join(dir, file), undefined, { driver })) as unknown as Handle & { close(): void }

		beforeEach(async () => {
			dir = await mkdtemp(join(tmpdir(), 'planner-stats-'))
			previous = process.env.INFINITEAPI_SQLITE_DRIVER
			process.env.INFINITEAPI_SQLITE_DRIVER = driver
		})

		afterEach(async () => {
			if (previous === undefined) delete process.env.INFINITEAPI_SQLITE_DRIVER
			else process.env.INFINITEAPI_SQLITE_DRIVER = previous
			await rm(dir, { recursive: true, force: true })
		})

		it('keeps group receipt lookups on their indexes after the ledger grows', async () => {
			const first = await open()
			const small = new GroupReceiptAggregateStore(first.handle('msgstore.db'), SELF)
			for (let i = 0; i < 2; i++) {
				small.observeEvidence(groupKey(900000 + i), {
					source: 'message_recipient_count',
					recipientCount: 2,
					authoritative: true,
					observedAt: 1,
					recipientJids: [lid(1)]
				})
				small.ingestReceipt(groupKey(900000 + i), lid(i), 'read')
			}

			small.get(groupKey(900000))
			first.close()

			// Read what the close persisted before any later open can rewrite it; asserted last.
			const onDisk = await raw('msgstore.db')
			let persisted: { tbl: string; idx: string | null; stat?: string }[]
			let persistedSamples: unknown[]
			let partial: ReadonlySet<string>
			try {
				persisted = statRows(onDisk, 'sqlite_stat1') ?? []
				persistedSamples = statRows(onDisk, 'sqlite_stat4') ?? []
				partial = partialIndexesOf(onDisk)
			} finally {
				onDisk.close()
			}

			const store = await open()
			try {
				const msgstore = store.handle('msgstore.db')
				const KEYS = 10_000
				msgstore.transaction(() => {
					const touch = msgstore.prepare(
						'INSERT INTO engine_group_aggregate_touch (chat_jid, from_me, key_id, touched_at, receipt_count, incomplete) VALUES (?, 1, ?, ?, 8, 0)'
					)
					const evidence = msgstore.prepare(
						"INSERT INTO engine_group_recipient_evidence (chat_jid, from_me, key_id, evidence_json) VALUES (?, 1, ?, '[]')"
					)
					const receipt = msgstore.prepare('INSERT INTO engine_group_receipt_state VALUES (?, 1, ?, ?, ?)')
					for (let i = 0; i < KEYS; i++) {
						const { id } = groupKey(i)
						touch.run(GROUP, id, 1_000 + i)
						evidence.run(GROUP, id)
						for (let r = 0; r < 8; r++) receipt.run(GROUP, id, lid((i + r) % 64), r % 2 ? 'read' : 'delivery')
					}
				})()

				const { db, statements } = recording(msgstore)
				const ledger = new GroupReceiptAggregateStore(db, SELF)
				const getMs = perCallMs(i => ledger.get(groupKey((i * 13) % KEYS)))
				const observeMs = perCallMs(i => ledger.observeReceipt(groupKey((i * 17) % KEYS), lid(100 + (i % 50)), 'read'))

				expect(
					planOf(
						msgstore,
						'SELECT user_jid, kind FROM engine_group_receipt_state WHERE chat_jid = ? AND from_me = ? AND key_id = ?',
						[GROUP, 1, 'K000001']
					)
				).toEqual([
					'SEARCH engine_group_receipt_state USING INDEX sqlite_autoindex_engine_group_receipt_state_1 (chat_jid=? AND from_me=? AND key_id=?)'
				])
				const { planned, scans } = fullScansOf(msgstore, statements, [
					'engine_group_receipt_state',
					'engine_group_recipient_evidence',
					'engine_group_aggregate_touch',
					'engine_group_evidence_lid'
				])
				expect(planned).toBeGreaterThan(3)
				expect(scans).toEqual([])
				expect(getMs).toBeLessThan(SEEK_BOUND_MS)
				expect(observeMs).toBeLessThan(SEEK_BOUND_MS)
			} finally {
				store.close()
			}

			// The close analyzed the ledger, and what it persisted never describes a table (or
			// partial index) smaller than SQLite's own estimate for one without statistics.
			expect(persisted.filter(row => row.tbl.startsWith('engine_group_')).length).toBeGreaterThan(0)
			expect(persisted.filter(row => leadingRows(row.stat!) < floorOf(partial, row))).toEqual([])
			expect(persistedSamples).toEqual([])
		}, 120_000)

		it('keeps the journal live guard and recovery claim on their indexes after the journal grows', async () => {
			const first = await open()
			const small = first.handle('axolotl.db')
			insertJournalRows(small, 0, 2, () => Date.now())
			new InboundDecryptJournalBackend(small).hasPendingForChat(['5511000000@s.whatsapp.net'], [])
			first.close()

			const store = await open()
			try {
				const axolotl = store.handle('axolotl.db')
				// Old rows: outside the guard window, so a seek finds nothing and a scan reads them all.
				axolotl.transaction(() => insertJournalRows(axolotl, 10, 10_000, i => 1_000 + i))()
				const journal = new InboundDecryptJournalBackend(axolotl)
				const guardMs = perCallMs(() =>
					journal.hasPendingForChat(['5599999999@s.whatsapp.net', '99999999@lid'], [], Date.now())
				)

				const claimStart = process.hrtime.bigint()
				const claimed = journal.claimPending!(256)
				const claimMs = Number(process.hrtime.bigint() - claimStart) / 1e6

				const guard = planOf(axolotl, INBOUND_JOURNAL_PENDING_CHAT_SQL, ['x@s.whatsapp.net', 0, 1])
				expect(guard).toEqual([
					expect.stringMatching(new RegExp(`^SEARCH inbound_decrypt_journal USING INDEX ${CHAT_INDEX} `))
				])
				// The claim rotates conversations by their oldest pending row, then reads one
				// conversation's pending rows in insertion order. Both steps read journal rows
				// only through the pending conversation index (released rows are not in it),
				// never the table itself.
				const readsJournalOffIndex = (detail: string) =>
					/^(SCAN|SEARCH) (inbound_decrypt_journal|j)\b/.test(detail) &&
					!detail.includes(`USING INDEX ${CONVERSATION_INDEX}`) &&
					!detail.includes('USING INTEGER PRIMARY KEY (rowid=?)')
				const heads = planOf(axolotl, INBOUND_JOURNAL_CLAIM_HEADS_SQL)
				expect(heads.filter(readsJournalOffIndex)).toEqual([])
				// Grouping by conversation follows the index order; the one sort orders the
				// heads (a row per conversation) by retry state, not the pending rows.
				expect(heads).toEqual(
					expect.arrayContaining([
						`SCAN inbound_decrypt_journal USING INDEX ${CONVERSATION_INDEX}`,
						'SEARCH j USING INTEGER PRIMARY KEY (rowid=?)'
					])
				)
				expect(heads.filter(detail => /TEMP B-TREE/.test(detail))).toEqual(['USE TEMP B-TREE FOR ORDER BY'])
				const chatRows = planOf(axolotl, INBOUND_JOURNAL_CLAIM_CHAT_SQL, ['5521000001@s.whatsapp.net'])
				expect(chatRows.filter(readsJournalOffIndex)).toEqual([])
				expect(chatRows[0]).toEqual(`SEARCH inbound_decrypt_journal USING INDEX ${CONVERSATION_INDEX} (<expr>=?)`)
				// Insertion order comes from the index (its entries end with the rowid):
				// nothing is sorted, not even ties.
				expect(chatRows.filter(detail => /TEMP B-TREE/.test(detail))).toEqual([])
				expect(claimed).toHaveLength(256)
				expect(guardMs).toBeLessThan(GUARD_BOUND_MS)
				expect(claimMs).toBeLessThan(CLAIM_BOUND_MS)
			} finally {
				store.close()
			}
		}, 120_000)

		it('keeps the account binding on the pending account index after the journal grows (R9-R4-01)', async () => {
			const first = await open()
			const small = first.handle('axolotl.db')
			insertJournalRows(small, 0, 2, () => Date.now())
			small.prepare('UPDATE inbound_decrypt_journal SET account_key = ?').run(ACCOUNT)
			new InboundDecryptJournalBackend(small).bindAccount!(ACCOUNT)
			first.close()

			const store = await open()
			try {
				const axolotl = store.handle('axolotl.db')
				// A long-lived journal: released rows (kept for an exact-cipher redelivery until the
				// retention prune) and a few pending rows, some written before the binding existed.
				axolotl.transaction(() => {
					insertJournalRows(axolotl, 10, 20_000, i => 1_000 + i)
					axolotl
						.prepare('UPDATE inbound_decrypt_journal SET guard_released = 1, account_key = ? WHERE journal_key LIKE ?')
						.run(ACCOUNT, 'ID%')
					insertJournalRows(axolotl, 30_000, 8, () => Date.now())
					axolotl
						.prepare('UPDATE inbound_decrypt_journal SET account_key = ? WHERE stanza_id = ?')
						.run(ACCOUNT, 'ID30000')
				})()

				const { db, statements } = recording(axolotl)
				const journal = new InboundDecryptJournalBackend(db)
				// The socket binds once per open; the first call excludes the 7 unbound pending rows.
				expect(journal.bindAccount!(ACCOUNT)).toBe(7)
				const bindMs = perCallMs(() => journal.bindAccount!(ACCOUNT), 5)

				const [bindSql, bindArgs] = bindStatementOf(statements)
				const plan = planOf(axolotl, bindSql, bindArgs)
				expect([plan, readsJournalOnlyByAccountIndex(plan)]).toEqual([plan, true])
				expect(fullScansOf(axolotl, statements, ['inbound_decrypt_journal']).scans).toEqual([])
				expect(bindMs).toBeLessThan(BIND_BOUND_MS)
			} finally {
				store.close()
			}
		}, 120_000)

		it('keeps Signal session lookups on their unique index after the session table grows', async () => {
			const first = await open()
			const small = new SignalTypedBackend(first.handle('axolotl.db'))
			for (let i = 0; i < 2; i++)
				small.putSession({ deviceId: 0, recipientAccountId: `55${i}`, recipientAccountType: 0 }, Buffer.alloc(64), 1)
			small.getSession({ deviceId: 0, recipientAccountId: '550', recipientAccountType: 0 })
			first.close()

			const store = await open()
			try {
				const axolotl = store.handle('axolotl.db')
				const SESSIONS = 20_000
				axolotl.transaction(() => {
					const insert = axolotl.prepare(
						'INSERT INTO sessions (device_id, recipient_account_id, recipient_account_type, session_type, session_scope, record, timestamp) VALUES (?, ?, 0, 0, 0, ?, 1)'
					)
					for (let i = 10; i < 10 + SESSIONS; i++) insert.run(i % 3, `55${i}`, Buffer.alloc(1200))
				})()
				const { db, statements } = recording(axolotl)
				const sessions = new SignalTypedBackend(db)
				const key = (i: number) => ({
					deviceId: (10 + i) % 3,
					recipientAccountId: `55${10 + i}`,
					recipientAccountType: 0
				})
				const singleMs = perCallMs(i => sessions.getSession(key((i * 97) % SESSIONS)))
				const manyMs = perCallMs(i =>
					sessions.getManySessions([0, 1, 2, 3, 4].map(n => key((i * 89 + n * 7) % SESSIONS)))
				)

				const { planned, scans } = fullScansOf(axolotl, statements, ['sessions'])
				expect(planned).toBeGreaterThanOrEqual(2)
				expect(scans).toEqual([])
				expect(singleMs).toBeLessThan(SEEK_BOUND_MS)
				expect(manyMs).toBeLessThan(SEEK_BOUND_MS)
			} finally {
				store.close()
			}
		}, 120_000)

		it('keeps the single-file adapter key and journal lookups on their indexes after growth', async () => {
			const dbPath = join(dir, 'auth.db')
			const first = await useSqliteAuthState({ dbPath })
			await first.state.keys.set({ session: { '550.0': Buffer.from([1]), '551.0': Buffer.from([2]) } })
			await first.state.keys.get('session', ['550.0'])
			const side = await raw('auth.db')
			try {
				insertJournalRows(side, 0, 2, () => Date.now())
			} finally {
				side.close()
			}

			first.close()

			// The adapter's close bounds what PRAGMA optimize stored.
			const onDisk = await raw('auth.db')
			let persisted: { tbl: string; idx: string | null; stat?: string }[]
			let partial: ReadonlySet<string>
			try {
				persisted = statRows(onDisk, 'sqlite_stat1') ?? []
				partial = partialIndexesOf(onDisk)
			} finally {
				onDisk.close()
			}

			expect(persisted.filter(row => row.tbl === 'inbound_decrypt_journal').length).toBeGreaterThan(0)
			expect(persisted.filter(row => leadingRows(row.stat!) < floorOf(partial, row))).toEqual([])

			const handle = await raw('auth.db')
			const { db, statements } = recording(handle)
			const auth = await useSqliteAuthState({ dbPath, database: db })
			try {
				const SESSIONS = 20_000
				const value = JSON.stringify(Buffer.alloc(600), BufferJSON.replacer)
				handle.exec('BEGIN')
				const insert = handle.prepare("INSERT INTO signal_keys (type, id, value) VALUES ('session', ?, ?)")
				for (let i = 0; i < SESSIONS; i++) insert.run(`9${i}.0`, value)
				insertJournalRows(handle, 10, 10_000, i => 1_000 + i)
				handle.exec('COMMIT')

				const keysMs = perCallMs(i => auth.state.keys.get('session', [`9${(i * 97) % SESSIONS}.0`]))
				const journal = auth.state.keys.inboundDecryptPersistence!.journal
				const guardMs = perCallMs(() => journal.hasPendingForChat!(['5599999999@s.whatsapp.net', '99999999@lid'], []))
				// The binding an atomic socket runs on open: every pending row here predates it (R9-R4-01).
				expect(journal.bindAccount!(ACCOUNT)).toBe(10_002)
				const [bindSql, bindArgs] = bindStatementOf(statements)
				const bindPlan = planOf(handle, bindSql, bindArgs)
				expect([bindPlan, readsJournalOnlyByAccountIndex(bindPlan)]).toEqual([bindPlan, true])

				const { planned, scans } = fullScansOf(handle, statements, ['signal_keys', 'inbound_decrypt_journal'])
				expect(planned).toBeGreaterThanOrEqual(3)
				expect(scans).toEqual([])
				expect(planOf(handle, INBOUND_JOURNAL_PENDING_CHAT_SQL, ['x@s.whatsapp.net', 0, 1])).toEqual([
					expect.stringMatching(new RegExp(`^SEARCH inbound_decrypt_journal USING INDEX ${CHAT_INDEX} `))
				])
				expect(keysMs).toBeLessThan(SEEK_BOUND_MS)
				expect(guardMs).toBeLessThan(GUARD_BOUND_MS)
			} finally {
				auth.close()
				handle.close()
			}
		}, 120_000)

		it('normalizes statistics another build left behind when the store opens', async () => {
			const fresh = await open()
			fresh.close()
			// Develop and earlier PR builds analyze tiny tables at close; better-sqlite3 also keeps STAT4 samples.
			const msgstore = await raw('msgstore.db')
			let before: Map<string, string>
			try {
				msgstore.exec(
					"INSERT INTO engine_group_receipt_state VALUES ('g@g.us', 1, 'k1', 'u1', 'read'), ('g@g.us', 1, 'k2', 'u2', 'read');" +
						'ANALYZE;' +
						"INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES ('message', 'message_key_id_idx', '2000000 1');" +
						"DELETE FROM sqlite_stat1 WHERE idx = 'engine_message_star_fact_parked_idx';" +
						"INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES ('engine_message_star_fact', 'engine_message_star_fact_parked_idx', '3 1');" +
						"UPDATE sqlite_stat1 SET stat = stat || ' unordered' WHERE idx = 'engine_group_receipt_user_idx';"
				)
				before = new Map(statRows(msgstore, 'sqlite_stat1')!.map(row => [`${row.tbl}/${row.idx}`, row.stat!]))
			} finally {
				msgstore.close()
			}

			expect(leadingRows(before.get('engine_group_receipt_state/sqlite_autoindex_engine_group_receipt_state_1')!)).toBe(
				2
			)

			const store = await open()
			try {
				const db = store.handle('msgstore.db')
				const after = new Map(statRows(db, 'sqlite_stat1')!.map(row => [`${row.tbl}/${row.idx}`, row.stat!]))
				expect([...after.keys()].sort()).toEqual([...before.keys()].sort())
				// Each count below SQLite's estimate without statistics (the table's, or a partial
				// index's) is raised to it; averages and options stay, and the measured count is kept
				// as a trailing argument the planner skips.
				const partial = partialIndexesOf(db)
				let raisedPartial = 0
				for (const [name, stat] of before) {
					const idx = name.slice(name.indexOf('/') + 1)
					const floor = floorOf(partial, { idx: idx === 'null' ? null : idx })
					const rest = stat.includes(' ') ? stat.slice(stat.indexOf(' ')) : ''
					const expected = leadingRows(stat) >= floor ? stat : `${floor}${rest} measured=${leadingRows(stat)}`
					if (floor === NO_STATS_PARTIAL_ROW_ESTIMATE && expected !== stat) raisedPartial++
					expect([name, after.get(name)]).toEqual([name, expected])
				}

				expect(raisedPartial).toBeGreaterThan(0)

				expect(statRows(db, 'sqlite_stat4') ?? []).toEqual([])
				// The reloaded statistics are the ones this connection plans with.
				expect(
					planOf(
						db,
						'SELECT user_jid, kind FROM engine_group_receipt_state WHERE chat_jid = ? AND from_me = ? AND key_id = ?',
						['g@g.us', 1, 'k1']
					)
				).toEqual([
					'SEARCH engine_group_receipt_state USING INDEX sqlite_autoindex_engine_group_receipt_state_1 (chat_jid=? AND from_me=? AND key_id=?)'
				])
				// A database the store never analyzed does not gain a statistics table.
				expect(statRows(store.handle('stickers.db'), 'sqlite_stat1')).toBeUndefined()
			} finally {
				store.close()
			}
		}, 120_000)

		it('plans with the rewritten statistics on the connection that rewrote them, including an index the old ones marked low quality (R9-R4-04)', async () => {
			const fresh = await open()
			fresh.close()
			// Another build closed while all 5000 mappings pointed at one jid row: its statistics
			// say the index has a single key value (with STAT4 samples on better-sqlite3), which
			// makes SQLite refuse equality seeks on it. The table has changed since.
			const msgstore = await raw('msgstore.db')
			try {
				msgstore.exec('BEGIN')
				const insert = msgstore.prepare('INSERT INTO jid_map (lid_row_id, jid_row_id, sort_id) VALUES (?, ?, ?)')
				for (let i = 1; i <= 5000; i++) insert.run(i, 1, i)
				msgstore.exec('COMMIT')
				msgstore.exec('ANALYZE')
				msgstore.exec('BEGIN')
				msgstore.exec('DELETE FROM jid_map')
				for (let i = 1; i <= 5000; i++) insert.run(i, i, i)
				msgstore.exec('COMMIT')
				expect(statRows(msgstore, 'sqlite_stat1')!.find(row => row.idx === 'jid_map_jid_row_id_idx')!.stat).toBe(
					'5000 5000'
				)
				if (driver === 'better-sqlite3') {
					expect(statRows(msgstore, 'sqlite_stat4')!.filter(row => row.tbl === 'jid_map').length).toBeGreaterThan(0)
				}
			} finally {
				msgstore.close()
			}

			const lookup = 'SELECT sort_id FROM jid_map WHERE jid_row_id = ?'
			const store = await open()
			try {
				const db = store.handle('msgstore.db')
				expect(planOf(db, lookup, [7])).toEqual(['SEARCH jid_map USING INDEX jid_map_jid_row_id_idx (jid_row_id=?)'])
				expect(statRows(db, 'sqlite_stat4') ?? []).toEqual([])
			} finally {
				store.close()
			}
		}, 120_000)

		it("raises each count to SQLite's estimate for its kind, keeping averages, options and the measured count", async () => {
			expect([PLANNER_NO_STATISTICS_ROWS, PLANNER_NO_STATISTICS_PARTIAL_ROWS]).toEqual([
				NO_STATS_ROW_ESTIMATE,
				NO_STATS_PARTIAL_ROW_ESTIMATE
			])
			const db = await raw('u.db')
			try {
				db.exec(
					'CREATE TABLE t (id INTEGER PRIMARY KEY, a INTEGER, b INTEGER, pending INTEGER NOT NULL);' +
						'CREATE INDEX t_a ON t (a); CREATE INDEX t_pend ON t (b) WHERE pending = 1;' +
						'CREATE INDEX t_pend_big ON t (a, b) WHERE pending = 1; CREATE TABLE plain (x);' +
						'ANALYZE sqlite_schema'
				)
				const stored: [string, string | null, string][] = [
					['t', 't_a', '40 2 unordered'],
					['t', 't_pend', '3 1'],
					['t', 't_pend_big', '600000 3 1'],
					['plain', null, '7'],
					['t', 'gone_idx', '5 5'],
					['other', 'other_idx', '2000000 4']
				]
				const insert = db.prepare('INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES (?, ?, ?)')
				for (const row of stored) insert.run(...row)
				const stats = () =>
					Object.fromEntries(statRows(db, 'sqlite_stat1')!.map(row => [`${row.tbl}/${row.idx}`, row.stat]))

				expect(boundPlannerStatistics(db as unknown as SqliteDbLike)).toBe(true)
				const bounded = stats()
				expect(bounded).toEqual({
					't/t_a': `${NO_STATS_ROW_ESTIMATE} 2 unordered measured=40`,
					't/t_pend': `${NO_STATS_PARTIAL_ROW_ESTIMATE} 1 measured=3`,
					// A partial index measured above its own floor keeps its count.
					't/t_pend_big': '600000 3 1',
					'plain/null': `${NO_STATS_ROW_ESTIMATE} measured=7`,
					't/gone_idx': `${NO_STATS_ROW_ESTIMATE} 5 measured=5`,
					'other/other_idx': '2000000 4'
				})
				// Idempotent: a bounded database is left as it is.
				expect(boundPlannerStatistics(db as unknown as SqliteDbLike)).toBe(false)
				expect(stats()).toEqual(bounded)
			} finally {
				db.close()
			}
		}, 120_000)

		it('writes nothing at close when no table needs a new analysis, and nothing when the maintenance fails midway', async () => {
			const db = await raw('u.db')
			// Another connection's data_version changes only when someone else commits to the file.
			const observer = await raw('u.db')
			const dataVersion = () =>
				Number((observer.prepare('PRAGMA data_version').get() as { data_version: number | bigint }).data_version)
			try {
				db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, a INTEGER); CREATE INDEX t_a ON t (a)')
				db.exec('BEGIN')
				const insert = db.prepare('INSERT INTO t (a) VALUES (?)')
				for (let i = 0; i < 3000; i++) insert.run(i % 300)
				db.exec('COMMIT')
				db.exec('ANALYZE')
				expect(boundPlannerStatistics(db as unknown as SqliteDbLike)).toBe(true)
				const before = statRows(db, 'sqlite_stat1')
				expect(before!.map(row => row.stat)).toEqual([`${NO_STATS_ROW_ESTIMATE} 10 measured=3000`])

				// PRAGMA optimize fails after the measured counts were restored in the transaction.
				const failing = new Proxy(db, {
					get(target, property) {
						if (property === 'exec') {
							return (sql: string) => {
								if (sql === 'PRAGMA optimize') throw new Error('optimize failed')
								return target.exec(sql)
							}
						}

						const value = Reflect.get(target, property, target)
						return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
					}
				})
				const version = dataVersion()
				expect(() => optimizePlannerStatistics(failing as unknown as SqliteDbLike)).toThrow('optimize failed')
				expect(statRows(db, 'sqlite_stat1')).toEqual(before)
				// The same sequence without the failure restores, finds the size unchanged and raises
				// again: the statistics end as they began, so nothing is committed.
				db.prepare('SELECT id FROM t WHERE a = ?').all(7)
				optimizePlannerStatistics(db as unknown as SqliteDbLike)
				expect(statRows(db, 'sqlite_stat1')).toEqual(before)
				expect(dataVersion()).toBe(version)

				// Twentyfold growth: this close analyzes the table again and commits the new counts.
				db.exec('BEGIN')
				for (let i = 0; i < 57_000; i++) insert.run(i % 300)
				db.exec('COMMIT')
				const grown = dataVersion()
				db.prepare('SELECT id FROM t WHERE a = ?').all(7)
				optimizePlannerStatistics(db as unknown as SqliteDbLike)
				expect(dataVersion()).not.toBe(grown)
				const [stat] = statRows(db, 'sqlite_stat1')!.map(row => row.stat!)
				expect(leadingRows(stat!)).toBe(NO_STATS_ROW_ESTIMATE)
				expect(Number(/ measured=(\d+)$/.exec(stat!)![1])).toBeGreaterThan(30_000)
			} finally {
				observer.close()
				db.close()
			}
		}, 120_000)

		it('reloads rewritten statistics into the connection that rewrote them (R9-R4-04, both adapters call this on open)', async () => {
			const db = await raw('t.db')
			try {
				db.exec('CREATE TABLE p (id INTEGER PRIMARY KEY, mid INTEGER, x TEXT); CREATE INDEX p_mid ON p (mid)')
				db.exec('BEGIN')
				const insert = db.prepare("INSERT INTO p (mid, x) VALUES (?, 'x')")
				for (let i = 0; i < 200; i++) insert.run(i)
				db.exec('COMMIT')
				db.exec('ANALYZE')
			} finally {
				db.close()
			}

			const lookup = 'SELECT * FROM p WHERE mid = ?'
			for (const stored of ['2 1', '5000 5000']) {
				const writer = await raw('t.db')
				writer.prepare("UPDATE sqlite_stat1 SET stat = ? WHERE idx = 'p_mid'").run(stored)
				writer.close()
				const conn = await raw('t.db')
				try {
					// The schema (and the stored statistics) load with the first statement. A
					// stale count below the no-statistics estimate makes an older SQLite scan
					// the table; a newer planner (node:sqlite ships SQLite 3.54+) no longer
					// trusts so small a count for an equality seek and already uses the index.
					// Either way the stored statistics are in effect, and the rewrite must
					// report a change and leave the lookup on the index afterwards.
					expect([['SCAN p'], ['SEARCH p USING INDEX p_mid (mid=?)']]).toContainEqual(planOf(conn, lookup, [5]))
					expect(boundPlannerStatistics(conn as unknown as SqliteDbLike, true)).toBe(true)
					expect([stored, planOf(conn, lookup, [5])]).toEqual([stored, ['SEARCH p USING INDEX p_mid (mid=?)']])
				} finally {
					conn.close()
				}
			}
		}, 120_000)

		it('leaves the statistics of a caller-owned handle as the caller stored them (R9-R4-05)', async () => {
			const handle = await raw('app.db')
			try {
				handle.exec(
					'CREATE TABLE app_orders (id INTEGER PRIMARY KEY, status TEXT); CREATE INDEX app_orders_status ON app_orders (status)'
				)
				handle.exec('BEGIN')
				const insert = handle.prepare('INSERT INTO app_orders (status) VALUES (?)')
				for (let i = 0; i < 500; i++) insert.run(i % 50 ? 'done' : 'open')
				handle.exec('COMMIT')
				handle.exec('ANALYZE')
				const snapshot = () => ({
					stat1: statRows(handle, 'sqlite_stat1'),
					stat4: statRows(handle, 'sqlite_stat4')
				})
				const before = snapshot()
				expect(before.stat1).toEqual([{ tbl: 'app_orders', idx: 'app_orders_status', stat: '500 250' }])
				if (driver === 'better-sqlite3') expect(before.stat4!.length).toBeGreaterThan(0)

				const auth = await useSqliteAuthState({ dbPath: join(dir, 'app.db'), database: handle })
				auth.close()
				expect(snapshot()).toEqual(before)
			} finally {
				handle.close()
			}
		}, 120_000)

		it('re-analyzes at close only the tables whose size changed tenfold since they were measured (R9-R4-03)', async () => {
			const lookups = (db: Handle) => {
				db.prepare('SELECT lid_row_id FROM jid_map WHERE jid_row_id = ?').all(5)
				db.prepare('SELECT _id FROM jid WHERE user = ? AND server = ?').all('5511', 's.whatsapp.net')
			}

			const insertJids = (db: Handle, from: number, to: number) => {
				const insert = db.prepare('INSERT INTO jid (user, server, raw_string) VALUES (?, ?, ?)')
				for (let i = from; i < to; i++) insert.run(`55${i}`, 's.whatsapp.net', `55${i}@s.whatsapp.net`)
			}

			const first = await open()
			const seeded = first.handle('msgstore.db')
			seeded.transaction(() => {
				const map = seeded.prepare('INSERT INTO jid_map (lid_row_id, jid_row_id, sort_id) VALUES (?, ?, ?)')
				for (let i = 1; i <= 20_000; i++) map.run(i, i % 7000, i)
				insertJids(seeded, 0, 2000)
			})()
			lookups(seeded)
			first.close()

			// Mark every average with a value no analysis of these tables produces: a table the
			// next close analyzes again loses it.
			const SENTINEL = '977'
			const mark = (stat: string) =>
				stat
					.split(' ')
					.map((token, i) => (i > 0 && /^\d+$/.test(token) ? SENTINEL : token))
					.join(' ')
			const averages = (stat: string) =>
				stat
					.split(' ')
					.slice(1)
					.filter(token => /^\d+$/.test(token))
			const tracked = (rows: { tbl: string }[]) => rows.filter(row => row.tbl === 'jid_map' || row.tbl === 'jid')
			const disk = await raw('msgstore.db')
			try {
				const rows = tracked(statRows(disk, 'sqlite_stat1')!)
				expect(rows.map(row => row.tbl).sort()).toEqual(['jid', 'jid', 'jid_map', 'jid_map'])
				const update = disk.prepare('UPDATE sqlite_stat1 SET stat = ? WHERE tbl = ? AND idx = ?')
				for (const row of rows as { tbl: string; idx: string; stat: string }[])
					update.run(mark(row.stat), row.tbl, row.idx)
			} finally {
				disk.close()
			}

			// Next session: jid grows twentyfold, jid_map keeps its size; both are used.
			const store = await open()
			const msgstore = store.handle('msgstore.db')
			msgstore.transaction(() => insertJids(msgstore, 2000, 40_000))()
			lookups(msgstore)
			store.close()

			const after = await raw('msgstore.db')
			try {
				const rows = tracked(statRows(after, 'sqlite_stat1')!) as { tbl: string; idx: string; stat: string }[]
				const kept = (tbl: string) =>
					rows.filter(row => row.tbl === tbl).map(row => [row.idx, averages(row.stat).every(a => a === SENTINEL)])
				// jid_map was not analyzed again: its stored averages are the ones the last analysis left.
				expect(kept('jid_map').sort()).toEqual([
					['jid_map_jid_row_id_idx', true],
					['jid_map_sort_id_idx', true]
				])
				// jid grew past tenfold its measured size and was analyzed again.
				expect(kept('jid').sort()).toEqual([
					['jid_raw_string_idx', false],
					['jid_user_server_idx', false]
				])
			} finally {
				after.close()
			}
		}, 120_000)

		// Close-time maintenance never waits for another connection's write lock (R11 close review):
		// BEGIN IMMEDIATE runs with busy_timeout 0 and the maintenance is skipped when it is busy.
		it('skips the close maintenance at once while another connection holds the write lock', async () => {
			const db = (await raw('busy.db')) as unknown as Handle & {
				pragma(source: string, options?: { simple?: boolean }): unknown
				readonly inTransaction: boolean
				close(): void
			}
			const writer = await raw('busy.db')
			try {
				db.exec(
					'PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, a INTEGER); CREATE INDEX t_a ON t (a)'
				)
				db.exec('ANALYZE')
				db.pragma('busy_timeout = 5000')
				const calls: string[] = []
				const recorded = new Proxy(db, {
					get(target, property) {
						const value = Reflect.get(target, property, target)
						if (property !== 'exec' && property !== 'pragma') {
							return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
						}

						return (sql: string, ...rest: unknown[]) => {
							calls.push(sql)
							return (value as (...a: unknown[]) => unknown).call(target, sql, ...rest)
						}
					}
				})
				writer.exec('BEGIN IMMEDIATE')
				expect(optimizePlannerStatistics(recorded as unknown as SqliteDbLike)).toBe(false)
				expect(calls).toEqual(['busy_timeout', 'busy_timeout = 0', 'BEGIN IMMEDIATE', 'busy_timeout = 5000'])
				expect(Number(db.pragma('busy_timeout', { simple: true }))).toBe(5000)
				expect(db.inTransaction).toBe(false)
				writer.exec('ROLLBACK')
				expect(optimizePlannerStatistics(db as unknown as SqliteDbLike)).toBe(true)
			} finally {
				writer.close()
				db.close()
			}
		})

		it.each([false, true])('closes an adapter (multi-db %s) without waiting on a busy file', async multi => {
			const messages: string[] = []
			const log = (_: unknown, message?: unknown) => {
				if (typeof message === 'string') messages.push(message)
			}

			const logger = { level: 'debug', trace: log, debug: log, info: log, warn: log, error: log } as never as ILogger
			;(logger as unknown as { child: () => ILogger }).child = () => logger
			let close: () => void
			let file: string
			if (multi) {
				const store = new MultiDbSqliteStore({ sessionDir: dir, logger })
				await store.open()
				await useMultiDbSqliteAuthState({ sessionDir: dir, store, logger })
				close = () => store.close()
				file = 'axolotl.db'
			} else {
				const auth = await useSqliteAuthState({ dbPath: join(dir, 'auth.db'), logger })
				close = auth.close
				file = 'auth.db'
			}

			const writer = await raw(file)
			try {
				writer.exec('BEGIN IMMEDIATE')
				close()
			} finally {
				writer.close()
			}

			expect(messages.filter(message => message.includes('planner statistics'))).toEqual(
				multi ? [] : ['sqlite auth state: planner statistics maintenance skipped, the file is busy']
			)
		})

		// R13-R4-04: busy_timeout stays 0 until the maintenance transaction ends. In a rollback-journal mode
		// the COMMIT also needs the file to itself, and one that finds a reader is rolled back as skipped;
		// in WAL a reader does not block the COMMIT.
		it.each([
			['delete', false],
			['wal', true]
		] as const)(
			'keeps busy_timeout at 0 through the COMMIT while a reader holds a %s file (ran: %s)',
			async (mode, ran) => {
				const db = (await raw(`reader-${mode}.db`)) as unknown as Handle & {
					pragma(source: string, options?: { simple?: boolean }): unknown
					readonly inTransaction: boolean
					close(): void
				}
				const reader = await raw(`reader-${mode}.db`)
				try {
					expect(db.pragma(`journal_mode = ${mode.toUpperCase()}`, { simple: true })).toBe(mode)
					db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, a INTEGER); CREATE INDEX t_a ON t (a)')
					db.exec('BEGIN')
					const insert = db.prepare('INSERT INTO t (a) VALUES (?)')
					for (let i = 0; i < 500; i++) insert.run(i % 50)
					db.exec('COMMIT')
					// t_a was never analyzed: the maintenance analyzes it and has statistics to COMMIT.
					db.prepare('SELECT id FROM t WHERE a = ?').all(7)
					db.pragma('busy_timeout = 5000')
					const execs: Array<[string, number]> = []
					const recorded = new Proxy(db, {
						get(target, property) {
							const value = Reflect.get(target, property, target)
							if (property !== 'exec') {
								return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
							}

							return (sql: string) => {
								execs.push([sql, Number(target.pragma('busy_timeout', { simple: true }))])
								return (value as (sql: string) => unknown).call(target, sql)
							}
						}
					})
					reader.exec('BEGIN')
					reader.prepare('SELECT count(*) FROM t').get()
					expect(optimizePlannerStatistics(recorded as unknown as SqliteDbLike)).toBe(ran)
					expect(execs).toEqual([
						['BEGIN IMMEDIATE', 0],
						['PRAGMA optimize', 0],
						['COMMIT', 0],
						...(ran ? [] : [['ROLLBACK', 0]])
					])
					expect(Number(db.pragma('busy_timeout', { simple: true }))).toBe(5000)
					expect(db.inTransaction).toBe(false)
					reader.exec('COMMIT')
					if (ran) {
						expect(statRows(db, 'sqlite_stat1')!.map(row => row.idx)).toEqual(['t_a'])
					} else {
						expect(statRows(db, 'sqlite_stat1')).toBeUndefined()
						// Once the reader is gone, the next maintenance commits the analysis.
						expect(optimizePlannerStatistics(db as unknown as SqliteDbLike)).toBe(true)
						expect(statRows(db, 'sqlite_stat1')!.map(row => row.idx)).toEqual(['t_a'])
					}
				} finally {
					reader.close()
					db.close()
				}
			}
		)

		it('closes both adapters in journal_mode DELETE without waiting on an external reader at COMMIT', async () => {
			for (const multi of [false, true]) {
				const sessionDir = await mkdtemp(join(dir, 'close-'))
				const messages: string[] = []
				const log = (_: unknown, message?: unknown) => {
					if (typeof message === 'string') messages.push(message)
				}

				const logger = {
					level: 'debug',
					trace: log,
					debug: log,
					info: log,
					warn: log,
					error: log
				} as never as ILogger
				;(logger as unknown as { child: () => ILogger }).child = () => logger
				const extraPragmas = ['journal_mode = DELETE']
				let close: () => void
				let file: string
				let auth: Awaited<ReturnType<typeof useSqliteAuthState>>
				if (multi) {
					const store = new MultiDbSqliteStore({ sessionDir, logger, extraPragmas })
					await store.open()
					auth = await useMultiDbSqliteAuthState({ sessionDir, store, logger })
					close = () => store.close()
					file = 'axolotl.db'
				} else {
					auth = await useSqliteAuthState({ dbPath: join(sessionDir, 'auth.db'), logger, extraPragmas })
					close = auth.close
					file = 'auth.db'
				}

				// Writes and lookups this session, so the close has statistics to commit.
				await auth.state.keys.set({ session: { 'peer.0': Buffer.from('session') } })
				await auth.state.keys.get('session', ['peer.0'])
				const external = (await openSqliteDatabase(join(sessionDir, file), undefined, {
					driver
				})) as unknown as Handle & { close(): void }
				let elapsedMs: number
				try {
					// A read transaction: the close can take the write lock, but not commit while it lasts.
					external.exec('BEGIN')
					external.prepare('SELECT count(*) FROM sqlite_schema').get()

					const started = process.hrtime.bigint()
					close()
					elapsedMs = Number(process.hrtime.bigint() - started) / 1e6
					external.exec('ROLLBACK')
				} finally {
					external.close()
				}

				// The busy timeout is 5 s: a close that waited for the external connection takes at least that.
				expect([multi, elapsedMs < 4000]).toEqual([multi, true])
				expect([multi, messages.filter(message => message.includes('planner statistics'))]).toEqual([
					multi,
					multi ? [] : ['sqlite auth state: planner statistics maintenance skipped, the file is busy']
				])
			}
		}, 60_000)
	})
}
