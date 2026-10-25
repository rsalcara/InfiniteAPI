import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { JidMapBackend } from '../../Utils/multi-db-sqlite/lid-mapping-backend'
import { MessageStoreBackend } from '../../Utils/multi-db-sqlite/message-store-backend'
import { PLANNER_NO_STATISTICS_ROWS } from '../../Utils/multi-db-sqlite/planner-statistics'
import { ReceiptBackend } from '../../Utils/multi-db-sqlite/receipt-backend'
import { MultiDbSqliteStore } from '../../Utils/multi-db-sqlite/store'
import type { SqliteDbLike, SqliteStatementLike } from '../../Utils/multi-db-sqlite/types'

/**
 * Message lookups by `(chat_row_id, from_me, key_id)` must seek the natural key
 * whatever statistics the planner has. Without statistics, a receipt's
 * `ORDER BY _id DESC LIMIT 1` lookup and the explicit-key range selection
 * (`chat_row_id … AND (… OR …)`) both chose `message_chat_row_id_idx` and walked
 * the whole chat; with the small-table statistics a close-time
 * `PRAGMA optimize` records, the receipt lookup left the natural key too and
 * the range selection scanned `jid` once per row for its sender join. The store
 * now bounds what that close stores (planner-statistics.ts), so a reopen plans
 * with the small table's averages and a bounded table size; the small-table
 * statistics themselves still apply on the connection that analyzed them, or
 * wherever the best-effort bound did not run. Each case grows one chat to
 * 20,000 rows on the same connection and checks the plan of the statement the
 * API actually executes, with its real arguments.
 */

const CHAT = '5511988887777@s.whatsapp.net'
const GROWN_ROWS = 20_000
const NATURAL_KEY_SEEK =
	/^SEARCH (m|message) USING (COVERING )?INDEX message_natural_key_idx \(chat_row_id=\? AND from_me=\? AND key_id=\?\)/
const drivers =
	Number(process.versions.node.split('.')[0]) >= 22
		? (['better-sqlite3', 'node:sqlite'] as const)
		: (['better-sqlite3'] as const)

describe.each(drivers)('message key lookup plans (%s)', driverName => {
	let dir: string
	let store: MultiDbSqliteStore | undefined
	let previousDriver: string | undefined

	const open = async () => {
		store = new MultiDbSqliteStore({ sessionDir: dir })
		await store.open()
		const db = store.handle('msgstore.db')
		return { db, messages: new MessageStoreBackend(db, new JidMapBackend(db)) }
	}

	const statOf = (db: SqliteDbLike) => {
		const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'sqlite_stat1'").get()
		return table
			? (db.prepare("SELECT idx, stat FROM sqlite_stat1 WHERE tbl = 'message'").all() as {
					idx: string
					stat: string
				}[])
			: []
	}

	/** No statistics: a fresh store has never analyzed `message`. */
	const withoutStatistics = async () => {
		const opened = await open()
		expect(statOf(opened.db)).toEqual([])
		return opened
	}

	/** A 4-row chat whose lookups ran on this connection, so `PRAGMA optimize` analyzes `message`. */
	const openWithSmallChat = async () => {
		const opened = await open()
		const { db, messages } = opened
		for (let index = 0; index < 4; index++)
			messages.recordMessage({ chatJid: CHAT, fromMe: true, keyId: `small-${index}`, status: 4, timestamp: index })
		new ReceiptBackend(db, new JidMapBackend(db), messages).recordUserReceipt({
			chatJid: CHAT,
			fromMe: true,
			keyId: 'small-0',
			receiptUserJid: CHAT,
			kind: 'delivery',
			timestamp: 1
		})
		messages.applySyncdRangeDelete(keyOnly(['absent']))
		return opened
	}

	const chatIndexStat = (db: SqliteDbLike) => {
		const stat = statOf(db).find(row => row.idx === 'message_chat_row_id_idx')
		expect(stat).toBeDefined()
		// Integers only: a bounded entry also carries the measured count as a trailing argument.
		return stat!.stat
			.split(' ')
			.filter(token => /^\d+$/.test(token))
			.map(Number)
	}

	/** Small-table statistics in effect: what the close-time PRAGMA optimize records, before any bound. */
	const withSmallTableStatistics = async () => {
		const opened = await openWithSmallChat()
		// ANALYZE (run by optimize) loads its result into the connection that ran it.
		opened.db.exec('PRAGMA optimize')
		expect(chatIndexStat(opened.db)[0]).toBeLessThan(100)
		return opened
	}

	/** The real close path records the 4-row chat; the reopen plans with the bounded table size. */
	const afterSmallTableCloseAndReopen = async () => {
		await openWithSmallChat()
		store!.close()
		const opened = await open()
		const [rows, ...averages] = chatIndexStat(opened.db)
		expect(rows).toBe(PLANNER_NO_STATISTICS_ROWS)
		// The small table's per-prefix averages are what the bound keeps.
		expect(averages.length).toBeGreaterThan(0)
		expect(averages.every(average => average < 100)).toBe(true)
		return opened
	}

	const grow = (db: SqliteDbLike, messages: MessageStoreBackend) => {
		const chatRowId = messages.resolveChatRowId(CHAT)
		const insert = db.prepare(
			'INSERT INTO message (chat_row_id, from_me, key_id, sender_jid_row_id, status, timestamp, sort_id) VALUES (?, 1, ?, 0, 4, ?, ?)'
		)
		db.transaction(() => {
			for (let index = 0; index < GROWN_ROWS; index++) insert.run(chatRowId, `grown-${index}`, index, index)
		})()
	}

	const keyOnly = (ids: string[]) => ({
		action: 'clearChat' as const,
		jid: CHAT,
		range: { messages: ids.map(id => ({ key: { remoteJid: CHAT, fromMe: true, id }, timestamp: 0 })) },
		watermarkTimestamp: 0,
		deleteStarred: false,
		deleteMedia: false,
		isInitialSync: false
	})

	/** Runs `work` while recording every executed statement with its last arguments. */
	const executedDuring = (db: SqliteDbLike, work: () => void) => {
		const prepare = db.prepare.bind(db)
		const executed = new Map<string, unknown[]>()
		db.prepare = (sql: string): SqliteStatementLike => {
			const statement = prepare(sql)
			const note = (args: unknown[]) => executed.set(sql, args)
			return {
				run: (...args) => (note(args), statement.run(...args)),
				get: (...args) => (note(args), statement.get(...args)),
				all: (...args) => (note(args), statement.all(...args)),
				iterate: (...args) => (note(args), statement.iterate(...args))
			}
		}

		try {
			work()
		} finally {
			db.prepare = prepare
		}

		return executed
	}

	const planOf = (db: SqliteDbLike, sql: string, args: unknown[]) =>
		(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map(row => row.detail).join(' | ')

	beforeEach(async () => {
		previousDriver = process.env.INFINITEAPI_SQLITE_DRIVER
		process.env.INFINITEAPI_SQLITE_DRIVER = driverName
		dir = await mkdtemp(join(tmpdir(), 'message-key-lookup-plans-'))
	})

	afterEach(async () => {
		store?.close()
		store = undefined
		if (previousDriver === undefined) delete process.env.INFINITEAPI_SQLITE_DRIVER
		else process.env.INFINITEAPI_SQLITE_DRIVER = previousDriver
		if (dir) await rm(dir, { recursive: true, force: true })
	})

	it.each([
		['without statistics', withoutStatistics],
		['with small-table statistics', withSmallTableStatistics],
		['after a small-table close and reopen', afterSmallTableCloseAndReopen]
	])('receipt target lookup seeks the natural key %s', async (_name, prepareStore) => {
		const { db, messages } = await prepareStore()
		grow(db, messages)
		const executed = executedDuring(db, () => {
			new ReceiptBackend(db, new JidMapBackend(db), messages).recordUserReceipt({
				chatJid: CHAT,
				fromMe: true,
				keyId: 'grown-0',
				receiptUserJid: CHAT,
				kind: 'read',
				timestamp: 2
			})
		})
		const lookups = [...executed].filter(([sql]) => /^SELECT _id FROM message\b/.test(sql))
		expect(lookups).toHaveLength(1)
		const plan = planOf(db, ...lookups[0]!)
		expect(plan).toMatch(NATURAL_KEY_SEEK)
		expect(plan).not.toMatch(/message_chat_row_id_idx|message_chat_sort_idx|SCAN message/)
		// Same result: the receipt reached the oldest grown row.
		const target = messages.getMessageByKeyId(CHAT, true, 'grown-0')!
		expect(
			db
				.prepare('SELECT COUNT(*) AS count FROM receipt_user WHERE message_row_id = ? AND read_timestamp = 2')
				.get(target._id)
		).toEqual({ count: 1 })
	})

	it.each([
		['without statistics', withoutStatistics],
		['with small-table statistics', withSmallTableStatistics],
		['after a small-table close and reopen', afterSmallTableCloseAndReopen]
	])('revoke target lookup seeks the natural key %s', async (_name, prepareStore) => {
		const { db, messages } = await prepareStore()
		grow(db, messages)
		let senders: Array<string | null> = []
		const executed = executedDuring(db, () => {
			senders = messages.getMessageSenderJids(CHAT, true, 'grown-0')
		})
		const lookups = [...executed].filter(([sql]) => sql.startsWith('SELECT m._id AS id'))
		expect(lookups).toHaveLength(1)
		const plan = planOf(db, ...lookups[0]!)
		expect(plan).toMatch(NATURAL_KEY_SEEK)
		expect(plan).not.toMatch(/message_chat_row_id_idx|message_chat_sort_idx|\bSCAN\b/)
		expect(senders).toEqual([null])
	})

	it.each([
		['without statistics', withoutStatistics],
		['with small-table statistics', withSmallTableStatistics],
		['after a small-table close and reopen', afterSmallTableCloseAndReopen]
	])('explicit-key range selection seeks the natural key %s', async (_name, prepareStore) => {
		const { db, messages } = await prepareStore()
		grow(db, messages)
		let removed: string[] = []
		const executed = executedDuring(db, () => {
			removed = messages
				.applySyncdRangeDelete(keyOnly(['grown-0', 'grown-1', 'grown-19999', 'absent-key']))
				.keys.map(key => key.id!)
		})
		const selections = [...executed].filter(([sql]) => sql.startsWith('SELECT m._id, m.from_me, m.key_id'))
		expect(selections).toHaveLength(1)
		const plan = planOf(db, ...selections[0]!)
		expect(plan).toMatch(NATURAL_KEY_SEEK)
		// No table of the join is scanned: the sender join stays a rowid lookup too.
		expect(plan).not.toMatch(/message_chat_row_id_idx|message_chat_sort_idx|\bSCAN\b/)
		expect(removed).toEqual(['grown-0', 'grown-1', 'grown-19999'])
		expect(db.prepare('SELECT COUNT(*) AS count FROM message').get()).toEqual({
			count: GROWN_ROWS - 3 + (prepareStore === withoutStatistics ? 0 : 4)
		})
	})
})
