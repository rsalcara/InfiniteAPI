import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import type { SyncdMessageRangeDelete } from '../../Types'
import { JidMapBackend } from '../../Utils/multi-db-sqlite/lid-mapping-backend'
import { MessageStoreBackend } from '../../Utils/multi-db-sqlite/message-store-backend'
import { MultiDbSqliteStore } from '../../Utils/multi-db-sqlite/store'
import type { SqliteDbLike, SqliteStatementLike } from '../../Utils/multi-db-sqlite/types'

const CHAT = '5511888887777@s.whatsapp.net'
const drivers =
	Number(process.versions.node.split('.')[0]) >= 22
		? (['better-sqlite3', 'node:sqlite'] as const)
		: (['better-sqlite3'] as const)

const event = (overrides: Partial<SyncdMessageRangeDelete> = {}): SyncdMessageRangeDelete => ({
	action: 'clearChat',
	jid: CHAT,
	range: { lastMessageTimestamp: 10, messages: [] },
	watermarkTimestamp: 10,
	deleteStarred: false,
	deleteMedia: false,
	isInitialSync: false,
	...overrides
})

describe.each(drivers)('syncd range volume (%s)', driverName => {
	let db: SqliteDbLike
	let backend: MessageStoreBackend
	let store: MultiDbSqliteStore
	let dir: string
	let previousDriver: string | undefined
	let rangeLoadQueries: number

	beforeEach(async () => {
		previousDriver = process.env.INFINITEAPI_SQLITE_DRIVER
		process.env.INFINITEAPI_SQLITE_DRIVER = driverName
		dir = await mkdtemp(join(tmpdir(), 'syncd-range-volume-'))
		store = new MultiDbSqliteStore({ sessionDir: dir })
		await store.open()
		db = store.handle('msgstore.db')
		rangeLoadQueries = 0
		const prepare = db.prepare.bind(db)
		db.prepare = (sql: string): SqliteStatementLike => {
			const statement = prepare(sql)
			if (!sql.startsWith('SELECT m._id, m.from_me, m.key_id')) return statement
			return {
				run: (...args) => statement.run(...args),
				get: (...args) => statement.get(...args),
				all: (...args) => {
					rangeLoadQueries++
					return statement.all(...args)
				},
				iterate: (...args) => statement.iterate(...args)
			}
		}

		backend = new MessageStoreBackend(db, new JidMapBackend(db))
	})

	afterEach(async () => {
		store?.close()
		if (previousDriver === undefined) delete process.env.INFINITEAPI_SQLITE_DRIVER
		else process.env.INFINITEAPI_SQLITE_DRIVER = previousDriver
		if (dir) await rm(dir, { recursive: true, force: true })
	})

	it('uses bounded indexed explicit lookup for 1000 keys among 100000 rows', () => {
		const chatId = backend.resolveChatRowId(CHAT)
		const insert = db.prepare(
			'INSERT INTO message (chat_row_id, from_me, key_id, sender_jid_row_id, status, timestamp, sort_id) VALUES (?, 0, ?, 0, 4, 1, ?)'
		)
		db.transaction(() => {
			for (let index = 0; index < 100_000; index++) insert.run(chatId, `k-${index}`, index + 1)
		})()
		const explicit = Array.from({ length: 1000 }, (_, index) => ({
			key: { remoteJid: CHAT, fromMe: false, id: `k-${index}` },
			timestamp: 0
		}))
		rangeLoadQueries = 0
		expect(backend.applySyncdRangeDelete(event({ range: { messages: explicit } })).keys).toHaveLength(1000)
		// 1000 explicit identities / 200 slots per query = 5, independent of chat size.
		expect(rangeLoadQueries).toBe(5)
		expect(db.prepare('SELECT COUNT(*) AS count FROM message').get()).toEqual({ count: 99_000 })
	})

	it('defers a mixed-provenance event as one unit and replays after explicit backfill', async () => {
		backend.recordMessage({
			chatJid: CHAT,
			fromMe: false,
			keyId: 'legacy',
			status: 4,
			timestamp: 9,
			nativeTimestampMs: 9000,
			nativeSortId: 1
		})
		backend.recordMessage({ chatJid: CHAT, fromMe: true, keyId: 'legacy-only', status: 4, timestamp: 9 })
		const deferred = backend.applySyncdRangeDelete(event(), { complete: true })
		expect(deferred).toMatchObject({ keys: [], rowIds: [], deferred: 'missing-native-range-provenance' })
		expect(db.prepare('SELECT COUNT(*) AS count FROM message').get()).toEqual({ count: 2 })
		expect(
			db.prepare('SELECT COUNT(*) AS count FROM engine_pending_range_delete WHERE chat_jid = ?').get(CHAT)
		).toEqual({ count: 1 })

		const legacy = backend.getMessageByKeyId(CHAT, true, 'legacy-only')!
		db.prepare(
			'INSERT INTO engine_message_range_state (message_row_id, timestamp_ms, receipt_server_timestamp_ms, native_sort_id) VALUES (?, 9000, 0, 2)'
		).run(legacy._id)
		expect(await backend.replayPendingSyncdRanges(CHAT, { complete: true })).toBe(1)
		expect(db.prepare('SELECT COUNT(*) AS count FROM message').get()).toEqual({ count: 0 })
		expect(db.prepare('SELECT COUNT(*) AS count FROM engine_pending_range_delete').get()).toEqual({ count: 0 })
	})

	it('yields between bounded pending pages', async () => {
		// A row without native provenance keeps every replayed event of the chat deferred.
		backend.recordMessage({ chatJid: 'missing@example.com', fromMe: true, keyId: 'legacy', status: 4, timestamp: 9 })
		const insert = db.prepare('INSERT INTO engine_pending_range_delete VALUES (?, ?, ?)')
		db.transaction(() => {
			for (let index = 0; index < 65; index++)
				insert.run(
					'missing@example.com',
					JSON.stringify(event({ jid: 'missing@example.com', watermarkTimestamp: index })),
					index
				)
		})()
		let running = true
		let turns = 0
		const tick = () => {
			if (!running) return
			turns++
			setImmediate(tick)
		}

		tick()
		expect(await backend.replayPendingSyncdRanges('missing@example.com')).toBe(0)
		running = false
		expect(turns).toBeGreaterThanOrEqual(2)
	})

	it('retains replay proof but bounds and ages orphan ACK clocks', () => {
		const nowMs = 2_000_000_000_000
		const insertOrphan = db.prepare('INSERT OR REPLACE INTO engine_message_ack_orphan VALUES (?, 1, ?, ?)')
		const insertClock = db.prepare('INSERT OR REPLACE INTO engine_message_ack_clock VALUES (?, 1, ?, ?)')
		db.transaction(() => {
			for (let index = 0; index < 4100; index++) {
				insertOrphan.run(CHAT, `overflow-${index}`, nowMs)
				insertClock.run(CHAT, `overflow-${index}`, nowMs)
			}

			for (const id of ['old-1', 'old-2', 'old-3']) {
				insertOrphan.run(CHAT, id, nowMs - 8 * 86_400_000)
				insertClock.run(CHAT, id, nowMs)
			}
		})()
		const removed = backend.pruneOrphanAckClocks(nowMs)
		expect(removed).toBeGreaterThanOrEqual(7)
		const retained = db.prepare('SELECT COUNT(*) AS count FROM engine_message_ack_orphan').get() as { count: number }
		expect(retained.count).toBeLessThanOrEqual(4096)
		expect(
			db.prepare("SELECT COUNT(*) AS count FROM engine_message_ack_orphan WHERE key_id LIKE 'old-%'").get()
		).toEqual({ count: 0 })

		const rowId = backend.recordMessage({
			chatJid: CHAT,
			fromMe: true,
			keyId: 'replay-proof',
			status: 0,
			nativeTimestampMs: 1000,
			nativeSortId: 1
		})
		db.prepare('INSERT OR REPLACE INTO engine_message_ack_clock VALUES (?, 1, ?, ?)').run(CHAT, 'replay-proof', nowMs)
		db.prepare('INSERT OR REPLACE INTO engine_message_ack_orphan VALUES (?, 1, ?, ?)').run(
			CHAT,
			'replay-proof',
			nowMs - 8 * 86_400_000
		)
		backend.pruneOrphanAckClocks(nowMs)
		expect(
			db
				.prepare('SELECT receipt_server_timestamp_ms FROM engine_message_range_state WHERE message_row_id = ?')
				.get(rowId)
		).toEqual({ receipt_server_timestamp_ms: 0 })
		expect(
			db.prepare("SELECT COUNT(*) AS count FROM engine_message_ack_clock WHERE key_id = 'replay-proof'").get()
		).toEqual({ count: 1 })
	})

	it('applies the native status downgrade guard and rejects broadcast/inbound ACK clocks', () => {
		backend.recordMessage({
			chatJid: CHAT,
			fromMe: true,
			keyId: 'delivered',
			status: 5,
			timestamp: 1,
			nativeTimestampMs: 1000,
			nativeSortId: 1,
			receiptServerTimestampMs: 2000
		})
		expect(backend.recordServerAckTimestamp(CHAT, true, 'delivered', 3000)).toBe(false)
		expect(backend.recordServerAckTimestamp(CHAT, true, 'delivered', 3000)).toBe(false)
		expect(backend.recordServerAckTimestamp('status@broadcast', true, 'broadcast', 3000)).toBe(false)
		expect(backend.recordServerAckTimestamp(CHAT, false, 'inbound', 3000)).toBe(false)
		expect(db.prepare('SELECT COUNT(*) AS count FROM engine_message_ack_clock').get()).toEqual({ count: 0 })
	})

	it('removes chat-scoped quarantines, orphan edits and parentless add-ons, preserving global evidence', () => {
		const chatId = backend.resolveChatRowId(CHAT)
		const id = backend.recordMessage({
			chatJid: CHAT,
			fromMe: true,
			keyId: 'selected',
			status: 4,
			timestamp: 9,
			nativeTimestampMs: 9000,
			nativeSortId: 9000,
			receiptServerTimestampMs: 9000
		})
		db.prepare('INSERT INTO message_quarantine (key_id, from_me, chat_row_id, quarantined_at) VALUES (?, 1, ?, 1)').run(
			'quarantine',
			chatId
		)
		db.prepare(
			'INSERT INTO message_orphaned_edit (_id, key_id, from_me, chat_row_id, message_type) VALUES (1, ?, 1, ?, 0)'
		).run('edit', chatId)
		db.prepare(
			'INSERT INTO message_add_on (chat_row_id, from_me, key_id, message_add_on_type) VALUES (?, 1, ?, 1)'
		).run(chatId, 'orphan')
		db.prepare('INSERT INTO engine_message_ack_clock VALUES (?, 1, ?, 9000)').run(CHAT, 'selected')
		db.prepare('INSERT INTO engine_message_ack_orphan VALUES (?, 1, ?, 1)').run(CHAT, 'selected')
		db.prepare('INSERT INTO engine_group_recipient_evidence VALUES (?, 1, ?, ?)').run(CHAT, 'selected', '{}')
		db.prepare('INSERT INTO engine_group_receipt_state VALUES (?, 1, ?, ?, ?)').run(CHAT, 'selected', 'u', 'read')
		db.prepare('INSERT INTO engine_group_evidence_lid VALUES (?, ?, 1, ?)').run('lid', CHAT, 'selected')
		db.prepare('INSERT INTO engine_group_aggregate_touch VALUES (?, 1, ?, 1, 2, 0)').run(CHAT, 'selected')
		for (const [table, sql] of [
			['engine_group_receipt_alias', 'INSERT INTO engine_group_receipt_alias VALUES (?, ?)'],
			['engine_group_alias_pending', 'INSERT INTO engine_group_alias_pending VALUES (?, ?)']
		] as const)
			db.prepare(sql).run(`${table}-lid`, `${table}-pn`)
		db.prepare('INSERT INTO engine_group_aggregate_meta VALUES (?, 1)').run('cap')
		db.prepare('INSERT INTO media_refs(path, ref_count) VALUES (?, 2)').run('/shared')

		const deletion = event({ action: 'deleteChat', deleteStarred: true })
		expect(backend.applySyncdRangeDelete(deletion, { complete: true }).deleteChat).toBe(true)
		expect(db.prepare('SELECT COUNT(*) AS count FROM message').get()).toEqual({ count: 0 })
		for (const table of [
			'message_quarantine',
			'message_orphaned_edit',
			'message_add_on',
			'engine_message_ack_clock',
			'engine_message_ack_orphan',
			'engine_group_recipient_evidence',
			'engine_group_receipt_state',
			'engine_group_evidence_lid',
			'engine_group_aggregate_touch'
		])
			expect(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 0 })
		expect(db.prepare('SELECT COUNT(*) AS count FROM engine_group_receipt_alias').get()).toEqual({ count: 1 })
		expect(db.prepare('SELECT COUNT(*) AS count FROM engine_group_alias_pending').get()).toEqual({ count: 1 })
		expect(db.prepare('SELECT COUNT(*) AS count FROM engine_group_aggregate_meta').get()).toEqual({ count: 1 })
		expect(db.prepare('SELECT ref_count FROM media_refs').get()).toEqual({ ref_count: 2 })
		expect(id).toBeGreaterThan(0)
	})
})
