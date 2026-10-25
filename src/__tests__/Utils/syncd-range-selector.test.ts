import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import type { SyncdMessageRangeDelete } from '../../Types'
import { GroupReceiptAggregateStore } from '../../Utils/group-receipt-aggregate'
import { JidMapBackend } from '../../Utils/multi-db-sqlite/lid-mapping-backend'
import { MessageStoreBackend, type RecordMessageInput } from '../../Utils/multi-db-sqlite/message-store-backend'
import { MultiDbSqliteStore } from '../../Utils/multi-db-sqlite/store'
import type { SqliteDbLike } from '../../Utils/multi-db-sqlite/types'
import {
	createNativeLocalRange,
	nativeRangeClock,
	type NativeRangeMessage,
	selectNativeRange,
	syncdRangeCovers
} from '../../Utils/syncd-range-selector'

const CHAT = '5511988887777@s.whatsapp.net'
const GROUP = '120123@g.us'
const groupKey = (id: string, fromMe = true, remoteJid = GROUP) => ({ remoteJid, fromMe, id })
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
const row = (id: number, timestampMs: number, overrides: Partial<NativeRangeMessage> = {}): NativeRangeMessage => ({
	rowId: id,
	key: { remoteJid: CHAT, id: String(id), fromMe: false },
	sortId: id,
	timestampMs,
	receiptServerTimestampMs: 0,
	status: 4,
	starred: false,
	messageType: 0,
	...overrides
})

describe('native syncd selector boundaries', () => {
	it('uses server ACK clock for outgoing and zero for pending, never receive time', () => {
		const outgoing = row(1, 12345, { key: { remoteJid: CHAT, id: '1', fromMe: true }, receiptServerTimestampMs: 54321 })
		expect(nativeRangeClock(outgoing)).toBe(54321)
		expect(nativeRangeClock({ ...outgoing, status: 0 })).toBe(0)
		expect(nativeRangeClock({ ...outgoing, receiptServerTimestampMs: 0 })).toBe(12345)
		expect(nativeRangeClock(row(2, 12345, { receiptServerTimestampMs: 54321 }))).toBe(12345)
	})
	it('keeps the exact last boundary and newer rows; explicit keys bypass the boundary, not favorites', () => {
		const rows = [row(1, 9999), row(2, 10000), row(3, 10001), row(4, 9999, { starred: true })]
		expect(selectNativeRange(event(), rows).rowIds).toEqual([1])
		const explicit = event({ range: { lastMessageTimestamp: 10, messages: [{ key: rows[2]!.key, timestamp: 999 }] } })
		expect(selectNativeRange(explicit, rows).rowIds).toEqual([1, 3])
		expect(selectNativeRange(event({ deleteStarred: true }), rows).rowIds).toEqual([1, 4])
	})
	it('covers requires every untimed key; timestamp equality is covered but +1 ms is not', () => {
		const incoming = event().range
		expect(syncdRangeCovers(incoming, { messages: [{ key: row(1, 0).key, timestamp: 0 }] })).toBe(false)
		expect(syncdRangeCovers(incoming, { messages: [{ key: row(1, 0).key, timestamp: 10 }] })).toBe(true)
		expect(syncdRangeCovers(incoming, { messages: [{ key: row(1, 0).key, timestamp: 10.001 }] })).toBe(false)
		expect(createNativeLocalRange([row(1, 10001)], 0).messages[0]!.timestamp).toBe(10.001)
	})
	it('never turns an incomplete range or equal-time cache into a full-chat delete', () => {
		const deletion = event({ action: 'deleteChat', deleteStarred: true })
		expect(selectNativeRange(deletion, [row(1, 10000)]).deleteChat).toBe(false)
		expect(selectNativeRange(deletion, [row(1, 10000)], { complete: true }).deleteChat).toBe(true)
		expect(selectNativeRange(deletion, [row(1, 10001)], { complete: true }).deleteChat).toBe(false)
	})
	it('uses sort-id order, a 1000 ordinary-row window, and lower-prefix clear', () => {
		const rows = Array.from({ length: 1002 }, (_, i) => row(i + 1, i === 1001 ? 10000 : 9999))
		const selection = selectNativeRange(event(), rows)
		expect(selection.rowIds).toHaveLength(1001)
		expect(selection.lowerSortId).toBe(1001)
		expect(selection.upperSortId).toBe(1002)
	})
	it('handles 100000 rows without spread argument overflow or quadratic window membership', () => {
		const rows = Array.from({ length: 100_000 }, (_, i) => row(i + 1, 9999))
		expect(selectNativeRange(event(), rows).rowIds).toHaveLength(100_000)
	})
	it('preserves pending or newer ACK by untimed key coverage rather than local send clock', () => {
		const pending = row(1, 1000, { key: { remoteJid: CHAT, id: 'P', fromMe: true }, status: 0 })
		expect(selectNativeRange(event({ action: 'deleteChat' }), [pending], { complete: true }).deleteChat).toBe(false)
	})
	it('filters expired rows unless kept and preserves system exclusions and one-day equality', () => {
		const nowMs = 90_000_000
		const rows = [
			row(1, 10000),
			row(2, 1, { expireTimestampMs: 1 }),
			row(3, 1, { expireTimestampMs: 1, keepInChat: true }),
			row(4, 9_000, { messageType: 7, systemStubType: 67 }),
			row(5, 9_000, { messageType: 7, systemStubType: 999 })
		]
		const selection = selectNativeRange(event(), rows, { nowMs })
		expect(selection.rowIds).toEqual([3, 5])
	})
})

const drivers =
	Number(process.versions.node.split('.')[0]) >= 22
		? (['better-sqlite3', 'node:sqlite'] as const)
		: (['better-sqlite3'] as const)

describe.each(drivers)('range persistence (%s)', driverName => {
	let db: SqliteDbLike
	let backend: MessageStoreBackend
	let store: MultiDbSqliteStore
	let dir: string
	let previousDriver: string | undefined
	beforeEach(async () => {
		previousDriver = process.env.INFINITEAPI_SQLITE_DRIVER
		process.env.INFINITEAPI_SQLITE_DRIVER = driverName
		dir = await mkdtemp(join(tmpdir(), 'syncd-range-test-'))
		store = new MultiDbSqliteStore({ sessionDir: dir })
		await store.open()
		db = store.handle('msgstore.db')
		backend = new MessageStoreBackend(db, new JidMapBackend(db))
	})
	afterEach(async () => {
		store?.close()
		if (previousDriver === undefined) delete process.env.INFINITEAPI_SQLITE_DRIVER
		else process.env.INFINITEAPI_SQLITE_DRIVER = previousDriver
		if (dir) await rm(dir, { recursive: true, force: true })
	})
	const record = (keyId: string, ms: number, starred = false) =>
		backend.recordMessage({
			chatJid: CHAT,
			fromMe: false,
			keyId,
			timestamp: ms / 1000,
			nativeTimestampMs: ms,
			nativeSortId: ms,

			messageType: 0,
			starred
		})
	it('deletes content with deleteMedia=false, keeps shared blob references and starred rows, and replays idempotently', () => {
		const id = record('old', 9999)
		record('boundary', 10000)
		record('star', 9998, true)
		db.prepare('INSERT INTO message_secret VALUES (?, ?)').run(id, Buffer.from('secret'))
		db.prepare('INSERT INTO message_media (message_row_id, file_path) VALUES (?, ?)').run(id, '/shared/file')
		db.prepare('INSERT INTO media_refs(path, ref_count) VALUES (?, ?)').run('/shared/file', 2)
		const first = backend.applySyncdRangeDelete(event())
		// Every row is proven and the range covers the app's local range (its frontier
		// key is at the watermark): the whole conversation is cleared, starred kept (FJF).
		expect(first).toMatchObject({ coversAll: true, deleteChat: false })
		expect(first.keys.map(key => key.id)).toEqual(['old', 'boundary'])
		expect(backend.getMessageByKeyId(CHAT, false, 'star')).not.toBeNull()
		expect(db.prepare('SELECT * FROM message_secret').all()).toEqual([])
		expect(db.prepare('SELECT * FROM message_media').all()).toEqual([])
		expect(db.prepare('SELECT ref_count FROM media_refs').get()).toEqual({ ref_count: 2 })
		expect(backend.applySyncdRangeDelete(event()).keys).toEqual([])
	})
	it('requires explicit completeness for fullchat and never materializes unknown chats', () => {
		expect(backend.applySyncdRangeDelete(event()).keys).toEqual([])
		expect(db.prepare('SELECT * FROM jid').all()).toEqual([])
		record('old', 9000)
		const deletion = event({ action: 'deleteChat', deleteStarred: true })
		expect(backend.applySyncdRangeDelete(deletion).deleteChat).toBe(false)
		expect(db.prepare('SELECT * FROM chat').all()).toHaveLength(1)
		expect(backend.applySyncdRangeDelete(deletion, { complete: true }).deleteChat).toBe(true)
		expect(db.prepare('SELECT * FROM chat').all()).toEqual([])
	})
	it('fails closed on mixed legacy clocks while allowing exact explicit identities', () => {
		record('native', 9000)
		backend.recordMessage({ chatJid: CHAT, fromMe: true, keyId: 'legacy', timestamp: 1 })
		expect(backend.applySyncdRangeDelete(event(), { complete: true })).toMatchObject({
			rowIds: [],
			deleteChat: false,
			deferred: 'missing-native-range-provenance'
		})
		const explicit = event({
			range: { messages: [{ key: { remoteJid: CHAT, fromMe: true, id: 'legacy' }, timestamp: 0 }] }
		})
		expect(backend.applySyncdRangeDelete(explicit).keys.map(key => key.id)).toEqual(['legacy'])
		expect(backend.getMessageByKeyId(CHAT, false, 'native')).not.toBeNull()
	})
	it('keeps orphan ACK clocks durable and invalidates status-only pending transitions', () => {
		expect(backend.recordServerAckTimestamp(CHAT, true, 'ack-first', 11000)).toBe(true)
		expect(backend.recordServerAckTimestamp(CHAT, true, 'ack-first', 0)).toBe(false)
		backend.recordMessage({
			chatJid: CHAT,
			fromMe: true,
			keyId: 'ack-first',
			status: 4,
			timestamp: 1,
			nativeTimestampMs: 1000,
			nativeSortId: 20000
		})
		record('boundary', 10000)
		expect(backend.applySyncdRangeDelete(event()).keys).toEqual([])
		backend.recordMessage({
			chatJid: CHAT,
			fromMe: true,
			keyId: 'pending',
			status: 0,
			timestamp: 1,
			nativeTimestampMs: 1000,
			nativeSortId: 20000
		})
		backend.updateMessageStatus(CHAT, true, 'pending', 4)
		expect(backend.applySyncdRangeDelete(event()).deferred).toBe('missing-native-range-provenance')
		backend.recordServerAckTimestamp(CHAT, true, 'pending', 11000)
		expect(backend.applySyncdRangeDelete(event()).deferred).toBeUndefined()
	})
	it('invalidates pending zero clock on metadata-free recordMessage promotion instead of deleting it', () => {
		const id = backend.recordMessage({
			chatJid: CHAT,
			fromMe: true,
			keyId: 'P',
			status: 0,
			nativeTimestampMs: 1000,
			nativeSortId: 1
		})
		backend.recordMessage({ chatJid: CHAT, fromMe: true, keyId: 'P', status: 4 })
		expect(
			db.prepare('SELECT receipt_server_timestamp_ms FROM engine_message_range_state WHERE message_row_id = ?').get(id)
		).toEqual({ receipt_server_timestamp_ms: -1 })
		expect(backend.applySyncdRangeDelete(event())).toMatchObject({
			keys: [],
			rowIds: [],
			deferred: 'missing-native-range-provenance'
		})
		expect(backend.getMessageByKeyId(CHAT, true, 'P')).not.toBeNull()
	})
	it('preserves a proven positive ACK clock across metadata-free recordMessage promotion', () => {
		const id = backend.recordMessage({
			chatJid: CHAT,
			fromMe: true,
			keyId: 'P',
			status: 0,
			nativeTimestampMs: 1000,
			nativeSortId: 1
		})
		backend.recordServerAckTimestamp(CHAT, true, 'P', 11000)
		backend.recordMessage({ chatJid: CHAT, fromMe: true, keyId: 'P', status: 4 })
		expect(
			db.prepare('SELECT receipt_server_timestamp_ms FROM engine_message_range_state WHERE message_row_id = ?').get(id)
		).toEqual({ receipt_server_timestamp_ms: 11000 })
		expect(backend.applySyncdRangeDelete(event())).toMatchObject({ keys: [], rowIds: [] })
		expect(backend.getMessageByKeyId(CHAT, true, 'P')).not.toBeNull()
	})
	it('does not authorize interval deletion from out-of-order ingestion without native sort provenance', () => {
		backend.recordMessage({ chatJid: CHAT, fromMe: false, keyId: 'new-first', timestamp: 11, nativeTimestampMs: 11000 })
		backend.recordMessage({ chatJid: CHAT, fromMe: false, keyId: 'old-second', timestamp: 1, nativeTimestampMs: 1000 })
		expect(backend.applySyncdRangeDelete(event(), { complete: true })).toMatchObject({
			keys: [],
			deleteChat: false,
			deferred: 'missing-native-range-provenance'
		})
		expect(db.prepare('SELECT * FROM message').all()).toHaveLength(2)
	})
	const tupleTables = [
		'engine_message_ack_clock',
		'engine_group_recipient_evidence',
		'engine_group_receipt_state'
	] as const
	const seedLedger = (ledger: GroupReceiptAggregateStore, key: ReturnType<typeof groupKey>, ackMs = 9000) => {
		backend.recordServerAckTimestamp(key.remoteJid, key.fromMe, key.id, ackMs)
		ledger.observeEvidence(key, {
			source: 'message_recipient_count',
			recipientCount: 1,
			recipientJids: ['101@s.whatsapp.net'],
			authoritative: true,
			observedAt: 1
		})
		ledger.observeReceipt(key, '700@lid', 'read')
		ledger.observeReceipt(key, '101@s.whatsapp.net', 'read')
		expect(ledger.get(key)).toMatchObject({ evidenceState: 'authoritative', readCount: 1, allRead: true })
	}

	const seedGroupMessage = (key: ReturnType<typeof groupKey>, overrides: Partial<RecordMessageInput> = {}) =>
		backend.recordMessage({
			chatJid: key.remoteJid,
			fromMe: key.fromMe,
			keyId: key.id,
			status: 4,
			timestamp: 9,
			nativeTimestampMs: 9000,
			nativeSortId: 9000,
			messageType: 0,
			...overrides
		})
	const tupleRows = (key: ReturnType<typeof groupKey>) =>
		tupleTables.map(table =>
			db
				.prepare(`SELECT * FROM ${table} WHERE chat_jid = ? AND from_me = ? AND key_id = ? ORDER BY rowid`)
				.all(key.remoteJid, key.fromMe ? 1 : 0, key.id)
		)
	const expectDeletedLedger = (ledger: GroupReceiptAggregateStore, key: ReturnType<typeof groupKey>) => {
		expect(tupleRows(key)).toEqual([[], [], []])
		for (const reader of [ledger, new GroupReceiptAggregateStore(db)]) {
			expect(reader.get(key)).toMatchObject({
				evidenceState: 'unknown',
				recipientCount: null,
				deliveredCount: 0,
				readCount: 0,
				playedCount: 0,
				allDelivered: null,
				allRead: null,
				allPlayed: null,
				evidence: [],
				durable: true
			})
		}
	}

	const groupLedger = () => {
		const ledger = new GroupReceiptAggregateStore(db)
		ledger.reconcileAliases([{ lid: '700', pn: '101' }])
		return ledger
	}

	it('deletes only selected tuple ledgers and never reuses their old ACK on a new native message', () => {
		const ledger = groupLedger()
		const selected = groupKey('selected')
		const controls = [
			groupKey('selected', false),
			groupKey('selected', true, '120124@g.us'),
			groupKey('starred'),
			groupKey('boundary'),
			groupKey('excluded'),
			groupKey('ack-before-message'),
			groupKey('unknown-chat', true, '120125@g.us')
		]
		seedLedger(ledger, selected)
		seedGroupMessage(selected)
		for (const key of controls) seedLedger(ledger, key, key.id === 'boundary' ? 10000 : 9000)
		seedGroupMessage(controls[0]!, { nativeTimestampMs: 10000, nativeSortId: 10000 })
		seedGroupMessage(controls[1]!)
		seedGroupMessage(controls[2]!, { starred: true })
		seedGroupMessage(controls[3]!, { nativeTimestampMs: 10000, nativeSortId: 10000 })
		seedGroupMessage(controls[4]!, { nativeSortId: 10000, messageType: 7, systemStubType: 67 })
		// A newer pending send: its untimed key is not in the range, so the range does
		// not cover the app's local range and the interval decides (FJF.smali:221).
		seedGroupMessage(groupKey('pending-newer'), {
			status: 0,
			timestamp: 20,
			nativeTimestampMs: 20000,
			nativeSortId: 20000
		})
		const before = controls.map(tupleRows)
		const aliases = db.prepare('SELECT * FROM engine_group_receipt_alias').all()

		const deletion = event({ jid: GROUP })
		expect(backend.applySyncdRangeDelete(deletion).keys).toEqual([selected])
		expect(backend.getMessageByKeyId(GROUP, true, selected.id)).toBeNull()
		expectDeletedLedger(ledger, selected)
		expect(controls.map(tupleRows)).toEqual(before)
		for (const key of controls) {
			for (const reader of [ledger, new GroupReceiptAggregateStore(db)])
				expect(reader.get(key)).toMatchObject({ evidenceState: 'authoritative', readCount: 1, allRead: true })
		}

		expect(db.prepare('SELECT * FROM engine_group_receipt_alias').all()).toEqual(aliases)
		expect(backend.applySyncdRangeDelete(deletion).keys).toEqual([])
		const id = seedGroupMessage(selected)
		// Native sort provenance is kept, but the deleted ledger's ACK (9000) is not
		// reused: the outgoing status-4 row carries the unknown-ACK marker instead.
		expect(db.prepare('SELECT * FROM engine_message_range_state WHERE message_row_id = ?').get(id)).toEqual(
			expect.objectContaining({ native_sort_id: 9000, receipt_server_timestamp_ms: -1 })
		)
		expect(backend.applySyncdRangeDelete(deletion)).toMatchObject({
			keys: [],
			deferred: 'missing-native-range-provenance'
		})
		expect(backend.getMessageByKeyId(GROUP, true, selected.id)).not.toBeNull()
		expect(controls.map(tupleRows)).toEqual(before)
	})
	it('cleans selected tuple ledgers across the 200-row batch boundary without widening chat or direction', () => {
		const ledger = groupLedger()
		const keys = Array.from({ length: 205 }, (_, index) => groupKey(`batch-${index}`))
		const controls = [groupKey('batch-0', false), groupKey('batch-204', true, '120124@g.us')]
		db.transaction(() => {
			for (const key of keys) {
				seedLedger(ledger, key)
				seedGroupMessage(key)
			}

			for (const key of controls) seedLedger(ledger, key)
		})()
		const before = controls.map(tupleRows)
		expect(backend.applySyncdRangeDelete(event({ jid: GROUP })).keys).toEqual(keys)
		expect(controls.map(tupleRows)).toEqual(before)
		for (const table of tupleTables)
			expect(
				db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE chat_jid = ? AND from_me = 1`).get(GROUP)
			).toEqual({ count: 0 })
		expect(db.prepare('SELECT * FROM message').all()).toEqual([])
		for (const key of [keys[0]!, keys[200]!, keys[204]!]) expectDeletedLedger(ledger, key)
	})
	it('cleans explicit legacy tuples without widening to opposite directions, orphan tuples or unknown chats', () => {
		const ledger = groupLedger()
		const selected = groupKey('same')
		const opposite = groupKey('same', false)
		const orphan = groupKey('before-message')
		const unknown = groupKey('same', true, '120124@g.us')
		for (const key of [selected, opposite, orphan, unknown]) seedLedger(ledger, key)
		backend.recordMessage({ chatJid: GROUP, fromMe: true, keyId: selected.id })
		backend.recordMessage({ chatJid: GROUP, fromMe: false, keyId: opposite.id })
		const controls = [opposite, orphan, unknown]
		const before = controls.map(tupleRows)
		const counts = ['jid', 'chat'].map(table => db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get())
		const deletion = event({
			jid: GROUP,
			range: { messages: [{ key: { ...selected, participant: '999@s.whatsapp.net' }, timestamp: 0 }] }
		})
		expect(backend.applySyncdRangeDelete(deletion, { complete: true })).toMatchObject({
			keys: [selected],
			deleteChat: false,
			deferred: 'missing-native-range-provenance'
		})
		expectDeletedLedger(ledger, selected)
		expect(backend.getMessageByKeyId(GROUP, false, opposite.id)).not.toBeNull()
		expect(
			backend.applySyncdRangeDelete(event({ jid: unknown.remoteJid, action: 'deleteChat' }), { complete: true })
		).toMatchObject({ keys: [], deleteChat: false })
		expect(['jid', 'chat'].map(table => db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get())).toEqual(counts)
		expect(controls.map(tupleRows)).toEqual(before)
	})
	it.each([false, true])(
		'cleans every authorized full-chat tuple (remaining message: %s), not complete clear',
		remainingMessage => {
			const ledger = groupLedger()
			const selected = groupKey('selected')
			const ackOnly = groupKey('ack-only')
			const proofOnly = groupKey('proof-only', false)
			const receiptOnly = groupKey('receipt-only')
			const otherChat = groupKey('selected', true, '120124@g.us')
			seedLedger(ledger, selected)
			seedGroupMessage(selected)
			seedLedger(ledger, otherChat)
			backend.recordServerAckTimestamp(GROUP, ackOnly.fromMe, ackOnly.id, 9000)
			ledger.observeEvidence(proofOnly, {
				source: 'message_recipient_count',
				recipientCount: 1,
				authoritative: true,
				observedAt: 1
			})
			ledger.observeReceipt(receiptOnly, '700@lid', 'read')
			db.prepare('DELETE FROM engine_group_recipient_evidence WHERE chat_jid = ? AND key_id = ?').run(
				GROUP,
				receiptOnly.id
			)
			const orphans = [ackOnly, proofOnly, receiptOnly]
			const orphanRows = orphans.map(tupleRows)
			const controlRows = tupleRows(otherChat)
			const aliases = db.prepare('SELECT * FROM engine_group_receipt_alias').all()
			const deletion = event({ jid: GROUP, action: 'deleteChat', deleteStarred: true })

			expect(backend.applySyncdRangeDelete(deletion).deleteChat).toBe(false)
			expectDeletedLedger(ledger, selected)
			expect(orphans.map(tupleRows)).toEqual(orphanRows)
			expect(backend.applySyncdRangeDelete(event({ jid: GROUP }), { complete: true }).deleteChat).toBe(false)
			expect(orphans.map(tupleRows)).toEqual(orphanRows)
			if (remainingMessage) {
				seedLedger(ledger, selected)
				seedGroupMessage(selected)
			}

			expect(backend.applySyncdRangeDelete(deletion, { complete: true })).toMatchObject({
				keys: remainingMessage ? [selected] : [],
				deleteChat: true
			})
			for (const key of [selected, ...orphans]) expectDeletedLedger(ledger, key)
			expect(backend.getMessageByKeyId(GROUP, true, selected.id)).toBeNull()
			expect(tupleRows(otherChat)).toEqual(controlRows)
			expect(db.prepare('SELECT * FROM engine_group_receipt_alias').all()).toEqual(aliases)
			expect(backend.applySyncdRangeDelete(deletion, { complete: true }).deleteChat).toBe(false)
		}
	)
	it.each(['clearChat', 'deleteChat'] as const)(
		'rolls back tuple and content cleanup together on %s failure',
		action => {
			const ledger = groupLedger()
			const selected = groupKey('selected')
			const orphan = groupKey('before-message', false)
			seedLedger(ledger, selected)
			seedLedger(ledger, orphan)
			const orphanRows = tupleRows(orphan)
			const id = seedGroupMessage(selected)
			db.prepare('INSERT INTO message_secret VALUES (?, ?)').run(id, Buffer.from('secret'))
			const tables = [
				...tupleTables,
				'engine_group_receipt_alias',
				'engine_message_range_state',
				'message_secret',
				'message',
				'chat'
			]
			const before = tables.map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all())
			db.exec(
				"CREATE TRIGGER reject_range_delete BEFORE DELETE ON message BEGIN SELECT RAISE(ABORT, 'range delete fault'); END"
			)
			const deletion = event({ jid: GROUP, action, deleteStarred: true })
			expect(() => backend.applySyncdRangeDelete(deletion, { complete: true })).toThrow('range delete fault')
			expect(tables.map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all())).toEqual(before)
			for (const reader of [ledger, new GroupReceiptAggregateStore(db)])
				expect(reader.get(selected)).toMatchObject({ evidenceState: 'authoritative', readCount: 1, allRead: true })
			db.exec('DROP TRIGGER reject_range_delete')
			expect(backend.applySyncdRangeDelete(deletion, { complete: true }).deleteChat).toBe(action === 'deleteChat')
			expectDeletedLedger(ledger, selected)
			if (action === 'deleteChat') expectDeletedLedger(ledger, orphan)
			else expect(tupleRows(orphan)).toEqual(orphanRows)
		}
	)
	it('does not confuse same key-id in opposite directions or chats', () => {
		backend.recordMessage({ chatJid: CHAT, fromMe: true, keyId: 'same' })
		backend.recordMessage({ chatJid: CHAT, fromMe: false, keyId: 'same' })
		backend.recordMessage({ chatJid: '5511999999999@s.whatsapp.net', fromMe: true, keyId: 'same' })
		const deletion = event({
			range: { messages: [{ key: { remoteJid: CHAT, fromMe: true, id: 'same' }, timestamp: 0 }] }
		})
		expect(backend.applySyncdRangeDelete(deletion).keys).toHaveLength(1)
		expect(db.prepare('SELECT * FROM message').all()).toHaveLength(2)
	})
})
