import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { proto } from '../../../WAProto/index.js'
import type {
	BaileysEventEmitter,
	BaileysEventMap,
	ChatMutation,
	Contact,
	SignalKeyStoreWithTransaction,
	SignalRepositoryWithLIDStore,
	SyncdMessageRangeDelete,
	WAMessage
} from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import { processSyncAction } from '../../Utils/chat-utils'
import type { ILogger } from '../../Utils/logger'
import { JidMapBackend } from '../../Utils/multi-db-sqlite/lid-mapping-backend'
import {
	DELETE_TOMBSTONE_MAX_ROWS,
	DELETE_TOMBSTONE_RETENTION_MS,
	MessageKeptDeletedError,
	MessageStoreBackend,
	type RecordMessageInput,
	STAR_FACT_PARK_MAX_ROWS,
	STAR_FACT_PARK_RETENTION_MS
} from '../../Utils/multi-db-sqlite/message-store-backend'
import { ReceiptBackend } from '../../Utils/multi-db-sqlite/receipt-backend'
import { MultiDbSqliteStore } from '../../Utils/multi-db-sqlite/store'
import type { SqliteDbLike } from '../../Utils/multi-db-sqlite/types'
import { OrphanQueue } from '../../Utils/orphan-queue'
import processMessage, { mirrorHistoryMessagesToStore } from '../../Utils/process-message'

/**
 * Durable msgstore mirror facts that must survive ordering, history re-import
 * and restart: app-state star facts (F08/F09), key-only delete tombstones
 * (F10) and ACK proof repair (F11). Every case runs through the production
 * MultiDbSqliteStore boundary on each available SQLite driver.
 */

const CHAT = '5511988887777@s.whatsapp.net'
const OTHER_CHAT = '5511977776666@s.whatsapp.net'
const GROUP = '120363000000000077@g.us'
const ME: Contact = { id: '5511999999999@s.whatsapp.net', name: 'me' }

const drivers =
	Number(process.versions.node.split('.')[0]) >= 22
		? (['better-sqlite3', 'node:sqlite'] as const)
		: (['better-sqlite3'] as const)

const logger = {
	level: 'silent',
	child() {
		return this
	},
	trace: jest.fn(),
	debug: jest.fn(),
	info: jest.fn(),
	warn: jest.fn(),
	error: jest.fn(),
	fatal: jest.fn()
} as unknown as ILogger

const makeEmitter = () => {
	const emitted: Array<{ event: string; data: unknown }> = []
	const ev = {
		emit: (event: string, data: unknown) => {
			emitted.push({ event, data })
			return true
		}
	} as unknown as BaileysEventEmitter
	return { ev, emitted }
}

const starMutation = (
	keyId: string,
	starred: boolean,
	timestampMs: number,
	{ chat = CHAT, fromMe = false }: { chat?: string; fromMe?: boolean } = {}
): ChatMutation => ({
	index: ['star', chat, keyId, fromMe ? '1' : '0', '0'],
	syncAction: { value: { starAction: { starred }, timestamp: timestampMs } },
	operation: proto.SyncdMutation.SyncdOperation.SET
})

const keyOnlyClear = (
	ids: string[],
	{ chat = CHAT, deleteStarred = false }: { chat?: string; deleteStarred?: boolean } = {}
): ChatMutation => ({
	index: ['clearChat', chat, deleteStarred ? '1' : '0', '0'],
	syncAction: {
		value: {
			timestamp: 30_000,
			clearChatAction: {
				messageRange: { messages: ids.map(id => ({ key: { remoteJid: chat, fromMe: false, id }, timestamp: 0 })) }
			}
		}
	},
	operation: proto.SyncdMutation.SyncdOperation.SET
})

const keyOnlyEvent = (
	ids: string[],
	{ chat = CHAT, deleteStarred = false }: { chat?: string; deleteStarred?: boolean } = {}
): SyncdMessageRangeDelete => ({
	action: 'clearChat',
	jid: chat,
	range: { messages: ids.map(id => ({ key: { remoteJid: chat, fromMe: false, id }, timestamp: 0 })) },
	watermarkTimestamp: 0,
	deleteStarred,
	deleteMedia: false,
	isInitialSync: false
})

const watermark = (overrides: Partial<SyncdMessageRangeDelete> = {}): SyncdMessageRangeDelete => ({
	action: 'clearChat',
	jid: CHAT,
	range: { lastMessageTimestamp: 10, messages: [] },
	watermarkTimestamp: 10,
	deleteStarred: false,
	deleteMedia: false,
	isInitialSync: false,
	...overrides
})

const history = (id: string, starred?: boolean, chat = CHAT): WAMessage =>
	({
		key: { remoteJid: chat, fromMe: false, id },
		messageTimestamp: 9,
		message: { conversation: `history ${id}` },
		...(starred === undefined ? {} : { starred })
	}) as WAMessage

describe.each(drivers)('durable msgstore mirror facts (%s)', driverName => {
	let db: SqliteDbLike
	let backend: MessageStoreBackend
	let store: MultiDbSqliteStore
	let dir: string
	let previousDriver: string | undefined

	const open = async () => {
		store = new MultiDbSqliteStore({ sessionDir: dir })
		await store.open()
		db = store.handle('msgstore.db')
		backend = new MessageStoreBackend(db, new JidMapBackend(db))
	}

	const reopen = async () => {
		store.close()
		await open()
	}

	beforeEach(async () => {
		previousDriver = process.env.INFINITEAPI_SQLITE_DRIVER
		process.env.INFINITEAPI_SQLITE_DRIVER = driverName
		dir = await mkdtemp(join(tmpdir(), 'msgstore-durable-facts-'))
		await open()
	})

	afterEach(async () => {
		store?.close()
		if (previousDriver === undefined) delete process.env.INFINITEAPI_SQLITE_DRIVER
		else process.env.INFINITEAPI_SQLITE_DRIVER = previousDriver
		if (dir) await rm(dir, { recursive: true, force: true })
	})

	const sync = (mutation: ChatMutation) => {
		const { ev, emitted } = makeEmitter()
		processSyncAction(mutation, ev, ME, undefined, logger, undefined, undefined, backend)
		return emitted
	}

	const record = (keyId: string, overrides: Partial<RecordMessageInput> = {}) =>
		backend.recordMessage({
			chatJid: CHAT,
			fromMe: false,
			keyId,
			senderJid: CHAT,
			timestamp: 9,
			messageType: 0,
			...overrides
		})

	const starredOf = (keyId: string, chat = CHAT) =>
		(
			db
				.prepare(
					'SELECT m.starred FROM message m JOIN chat c ON c._id = m.chat_row_id JOIN jid j ON j._id = c.jid_row_id ' +
						'WHERE j.raw_string = ? AND m.key_id = ?'
				)
				.get(chat, keyId) as { starred: number | null } | undefined
		)?.starred

	const rowCounts = () =>
		['jid', 'chat', 'message'].map(table => db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get())

	const ackProof = (keyId: string, chat = CHAT) =>
		db
			.prepare(
				'SELECT r.receipt_server_timestamp_ms AS proof FROM engine_message_range_state r ' +
					'JOIN message m ON m._id = r.message_row_id JOIN chat c ON c._id = m.chat_row_id ' +
					'JOIN jid j ON j._id = c.jid_row_id WHERE j.raw_string = ? AND m.key_id = ?'
			)
			.get(chat, keyId) as { proof: number } | undefined

	describe('F08 star precedence', () => {
		it('keeps an app-state star across an older history snapshot and protects it from keep-starred deletion', async () => {
			// develop 949243d743 never wrote message.starred from history, so the
			// same sequence preserved 1 there; the regression is the new snapshot write.
			record('star')
			const emitted = sync(starMutation('star', true, 20_000))
			expect(emitted).toEqual([
				{
					event: 'messages.update',
					data: [{ key: { remoteJid: CHAT, id: 'star', fromMe: false }, update: { starred: true } }]
				}
			])
			expect(starredOf('star')).toBe(1)

			await mirrorHistoryMessagesToStore([history('star', false)], backend)
			expect(starredOf('star')).toBe(1)

			const deletion = backend.applySyncdRangeDelete(keyOnlyEvent(['star']))
			expect(deletion.keys).toEqual([])
			expect(backend.getMessageByKeyId(CHAT, false, 'star')).not.toBeNull()
		})

		it('orders star facts by mutation timestamp instead of arrival order', () => {
			record('lww')
			sync(starMutation('lww', false, 30_000))
			sync(starMutation('lww', true, 25_000))
			expect(starredOf('lww')).toBe(0)
			sync(starMutation('lww', true, 30_001))
			expect(starredOf('lww')).toBe(1)
		})

		it('lets history fill only an unknown star state and never overwrite a recorded one', async () => {
			await mirrorHistoryMessagesToStore([history('fill', true)], backend)
			expect(starredOf('fill')).toBe(1)
			await mirrorHistoryMessagesToStore([history('fill', false)], backend)
			expect(starredOf('fill')).toBe(1)
			await mirrorHistoryMessagesToStore([history('unset')], backend)
			expect(starredOf('unset')).toBeNull()
			await mirrorHistoryMessagesToStore([history('unset', false)], backend)
			expect(starredOf('unset')).toBe(0)
		})
	})

	describe('F09 star before parent', () => {
		it('parks a star mutation durably without a fictitious parent and applies it when the row is recorded', async () => {
			record('anchor')
			const before = rowCounts()
			sync(starMutation('late-star', true, 20_000))
			sync(starMutation('late-other-chat', true, 20_000, { chat: OTHER_CHAT }))
			expect(rowCounts()).toEqual(before)

			await reopen()
			await mirrorHistoryMessagesToStore(
				[history('late-star', false), history('late-other-chat', undefined, OTHER_CHAT)],
				backend
			)
			expect(starredOf('late-star')).toBe(1)
			expect(starredOf('late-other-chat', OTHER_CHAT)).toBe(1)
			expect(backend.applySyncdRangeDelete(keyOnlyEvent(['late-star'])).keys).toEqual([])
			expect(backend.getMessageByKeyId(CHAT, false, 'late-star')).not.toBeNull()
		})

		it('applies a parked unstar over a starred history snapshot', async () => {
			sync(starMutation('late-unstar', false, 20_000))
			await mirrorHistoryMessagesToStore([history('late-unstar', true)], backend)
			expect(starredOf('late-unstar')).toBe(0)
		})
	})

	describe('F10 key-only delete tombstones', () => {
		it('does not let history resurrect an absent or already deleted explicit target, across restart', async () => {
			record('anchor')
			record('present')
			sync(keyOnlyClear(['present', 'absent']))
			expect(backend.getMessageByKeyId(CHAT, false, 'present')).toBeNull()

			await reopen()
			await mirrorHistoryMessagesToStore([history('absent'), history('present'), history('fresh')], backend)
			expect(backend.getMessageByKeyId(CHAT, false, 'absent')).toBeNull()
			expect(backend.getMessageByKeyId(CHAT, false, 'present')).toBeNull()
			expect(backend.getMessageByKeyId(CHAT, false, 'anchor')).not.toBeNull()
			expect(backend.getMessageByKeyId(CHAT, false, 'fresh')).not.toBeNull()
		})

		it('arms a tombstone for an unknown chat without materializing jid or chat rows', async () => {
			const before = rowCounts()
			const result = backend.applySyncdRangeDelete(keyOnlyEvent(['ghost'], { chat: OTHER_CHAT }))
			expect(result.keys).toEqual([])
			expect(rowCounts()).toEqual(before)

			await reopen()
			await mirrorHistoryMessagesToStore(
				[history('ghost', false, OTHER_CHAT), history('alive', false, OTHER_CHAT)],
				backend
			)
			expect(backend.getMessageByKeyId(OTHER_CHAT, false, 'ghost')).toBeNull()
			expect(backend.getMessageByKeyId(OTHER_CHAT, false, 'alive')).not.toBeNull()
		})

		it('keeps the keep-starred exception: an absent target that arrives starred is admitted', async () => {
			record('anchor')
			sync(keyOnlyClear(['kept-star', 'snapshot-star', 'dropped']))
			sync(starMutation('kept-star', true, 40_000))
			await mirrorHistoryMessagesToStore(
				[history('kept-star'), history('snapshot-star', true), history('dropped', false)],
				backend
			)
			expect(starredOf('kept-star')).toBe(1)
			// The snapshot itself proves the star when no app-state fact exists.
			expect(starredOf('snapshot-star')).toBe(1)
			expect(backend.getMessageByKeyId(CHAT, false, 'dropped')).toBeNull()
		})

		it('never admits a starred re-import after a delete-starred tombstone', async () => {
			record('anchor')
			record('starred-gone')
			sync(starMutation('starred-gone', true, 20_000))
			sync(keyOnlyClear(['starred-gone', 'starred-absent'], { deleteStarred: true }))
			expect(backend.getMessageByKeyId(CHAT, false, 'starred-gone')).toBeNull()
			await mirrorHistoryMessagesToStore([history('starred-gone', true), history('starred-absent', true)], backend)
			expect(backend.getMessageByKeyId(CHAT, false, 'starred-gone')).toBeNull()
			expect(backend.getMessageByKeyId(CHAT, false, 'starred-absent')).toBeNull()
		})
	})

	describe('F11 ACK proof capture separated from status promotion', () => {
		const recordIncoming = (keyId: string, ms: number) =>
			record(keyId, { timestamp: ms / 1000, nativeTimestampMs: ms, nativeSortId: ms })

		it('repairs a pending -> delivered (5) invalidated proof with a late ACK, keeping status 5', () => {
			recordIncoming('old', 9000)
			recordIncoming('boundary', 10_000)
			backend.recordMessage({
				chatJid: CHAT,
				fromMe: true,
				keyId: 'pending',
				status: 0,
				timestamp: 1,
				nativeTimestampMs: 1000,
				nativeSortId: 20_000
			})
			expect(backend.updateMessageStatus(CHAT, true, 'pending', 5)).toBe(true)
			expect(ackProof('pending')).toEqual({ proof: -1 })
			expect(backend.applySyncdRangeDelete(watermark())).toMatchObject({
				keys: [],
				deferred: 'missing-native-range-provenance'
			})

			expect(backend.recordServerAckTimestamp(CHAT, true, 'pending', 11_000)).toBe(true)
			expect(backend.getMessageByKeyId(CHAT, true, 'pending')?.status).toBe(5)
			expect(ackProof('pending')).toEqual({ proof: 11_000 })
			const applied = backend.applySyncdRangeDelete(watermark())
			expect(applied.deferred).toBeUndefined()
			expect(applied.keys.map(key => key.id)).toEqual(['old'])
			expect(backend.getMessageByKeyId(CHAT, true, 'pending')).not.toBeNull()
			// A second (duplicate) ACK never replaces the first observed proof.
			expect(backend.recordServerAckTimestamp(CHAT, true, 'pending', 12_000)).toBe(false)
			expect(ackProof('pending')).toEqual({ proof: 11_000 })
		})

		it('keeps native provenance fail-closed when a parent arrives at status 4 after orphan ACK retention', async () => {
			recordIncoming('boundary', 10_000)
			expect(backend.recordServerAckTimestamp(CHAT, true, 'expired', 11_000)).toBe(true)
			backend.pruneOrphanAckClocks(Date.now() + 8 * 86_400_000)
			expect(
				db.prepare("SELECT COUNT(*) AS count FROM engine_message_ack_clock WHERE key_id = 'expired'").get()
			).toEqual({
				count: 0
			})
			backend.recordMessage({
				chatJid: CHAT,
				fromMe: true,
				keyId: 'expired',
				status: 4,
				timestamp: 1,
				nativeTimestampMs: 1000,
				nativeSortId: 20_000
			})
			// No clock is invented: the row stays deferred until a real ACK arrives.
			expect(ackProof('expired')).toEqual({ proof: -1 })
			expect(backend.applySyncdRangeDelete(watermark())).toMatchObject({
				keys: [],
				deferred: 'missing-native-range-provenance'
			})

			await reopen()
			expect(backend.recordServerAckTimestamp(CHAT, true, 'expired', 11_000)).toBe(true)
			expect(backend.getMessageByKeyId(CHAT, true, 'expired')?.status).toBe(4)
			expect(ackProof('expired')).toEqual({ proof: 11_000 })
			expect(backend.applySyncdRangeDelete(watermark()).deferred).toBeUndefined()
			expect(backend.getMessageByKeyId(CHAT, true, 'expired')).not.toBeNull()
		})

		it('invalidates the pending zero clock when the receipt aggregate promotes a group send without an ACK', () => {
			const receipts = new ReceiptBackend(db, new JidMapBackend(db), backend)
			const group = (keyId: string, ms: number) =>
				backend.recordMessage({
					chatJid: GROUP,
					fromMe: false,
					keyId,
					senderJid: '5511900000001@s.whatsapp.net',
					timestamp: ms / 1000,
					nativeTimestampMs: ms,
					nativeSortId: ms,
					messageType: 0
				})
			group('boundary', 10_000)
			backend.recordMessage({
				chatJid: GROUP,
				fromMe: true,
				keyId: 'group-pending',
				status: 0,
				timestamp: 1,
				nativeTimestampMs: 1000,
				nativeSortId: 20_000,
				recipientCount: 2,
				messageType: 0
			})
			receipts.recordUserReceipt({
				chatJid: GROUP,
				fromMe: true,
				keyId: 'group-pending',
				receiptUserJid: '5511900000002@s.whatsapp.net',
				kind: 'delivery',
				timestamp: 2
			})
			expect(backend.getMessageByKeyId(GROUP, true, 'group-pending')?.status).toBe(4)
			expect(ackProof('group-pending', GROUP)).toEqual({ proof: -1 })
			expect(backend.applySyncdRangeDelete(watermark({ jid: GROUP }))).toMatchObject({
				keys: [],
				deferred: 'missing-native-range-provenance'
			})
			expect(backend.getMessageByKeyId(GROUP, true, 'group-pending')).not.toBeNull()
			expect(backend.recordServerAckTimestamp(GROUP, true, 'group-pending', 11_000)).toBe(true)
			expect(backend.applySyncdRangeDelete(watermark({ jid: GROUP })).deferred).toBeUndefined()
			expect(backend.getMessageByKeyId(GROUP, true, 'group-pending')).not.toBeNull()
		})
	})

	describe('ordering, gating and bounded retention', () => {
		it('never lets an untimed star mutation replace a timed fact', () => {
			record('timed')
			sync(starMutation('timed', true, 20_000))
			const untimed: ChatMutation = {
				index: ['star', CHAT, 'timed', '0', '0'],
				syncAction: { value: { starAction: { starred: false } } },
				operation: proto.SyncdMutation.SyncdOperation.SET
			}
			const emitted = sync(untimed)
			expect(starredOf('timed')).toBe(1)
			// The public event keeps its legacy payload regardless of persistence.
			expect(emitted).toEqual([
				{
					event: 'messages.update',
					data: [{ key: { remoteJid: CHAT, id: 'timed', fromMe: false }, update: { starred: false } }]
				}
			])
		})

		it('persists only well-formed SET star facts while emitting the unchanged legacy event', () => {
			record('gated')
			const malformed: ChatMutation[] = [
				{ ...starMutation('gated', false, 50_000), operation: proto.SyncdMutation.SyncdOperation.REMOVE },
				{ ...starMutation('gated', false, 50_000), index: ['star', CHAT, 'gated', 'x', '0'] },
				{ ...starMutation('gated', false, 50_000), index: ['star', CHAT, 'gated', '0'] },
				{ index: ['star', CHAT, 'gated', '0', '0'], syncAction: { value: { timestamp: 50_000 } } }
			]
			sync(starMutation('gated', true, 20_000))
			for (const mutation of malformed) {
				expect(sync(mutation)).toHaveLength(1)
				expect(starredOf('gated')).toBe(1)
			}

			expect(db.prepare('SELECT starred, mutation_timestamp_ms FROM engine_message_star_fact').all()).toEqual([
				{ starred: 1, mutation_timestamp_ms: 20_000 }
			])
		})

		it('bounds parked star facts by age and row cap without touching attached facts', () => {
			const now = 10 * 86_400_000 + STAR_FACT_PARK_RETENTION_MS
			const old = now - STAR_FACT_PARK_RETENTION_MS - 1
			backend.setStarred(CHAT, false, 'old-absent', true, 1, old)
			backend.setStarred(CHAT, false, 'old-arrived', true, 1, old)
			backend.setStarred(CHAT, false, 'fresh', true, 1, now)
			record('old-arrived')
			expect(backend.pruneParkedStarFacts(now)).toBe(1)
			expect(db.prepare('SELECT key_id, parked FROM engine_message_star_fact ORDER BY key_id').all()).toEqual([
				{ key_id: 'fresh', parked: 1 },
				{ key_id: 'old-arrived', parked: 0 }
			])

			const insert = db.prepare(
				'INSERT INTO engine_message_star_fact (chat_jid, from_me, key_id, starred, mutation_timestamp_ms, observed_at, parked) ' +
					'VALUES (?, 0, ?, 1, 1, ?, 1)'
			)
			db.transaction(() => {
				for (let index = 0; index < STAR_FACT_PARK_MAX_ROWS + 5; index++) insert.run(CHAT, `cap-${index}`, now + index)
			})()
			expect(backend.pruneParkedStarFacts(now)).toBe(6)
			expect(db.prepare('SELECT COUNT(*) AS count FROM engine_message_star_fact WHERE parked = 1').get()).toEqual({
				count: STAR_FACT_PARK_MAX_ROWS
			})
			expect(db.prepare("SELECT parked FROM engine_message_star_fact WHERE key_id = 'old-arrived'").get()).toEqual({
				parked: 0
			})
		})

		it('bounds delete tombstones by age and row cap, evicting opportunistically on later deletes', () => {
			const now = 10 * 86_400_000 + DELETE_TOMBSTONE_RETENTION_MS
			record('anchor')
			backend.applySyncdRangeDelete(keyOnlyEvent(['old']), { nowMs: now - DELETE_TOMBSTONE_RETENTION_MS - 1 })
			backend.applySyncdRangeDelete(keyOnlyEvent(['fresh']), { nowMs: now })
			expect(db.prepare('SELECT key_id FROM engine_message_delete_tombstone ORDER BY key_id').all()).toEqual([
				{ key_id: 'fresh' }
			])

			const insert = db.prepare(
				'INSERT INTO engine_message_delete_tombstone ' +
					'(chat_jid, from_me, key_id, action, admit_if_starred, mutation_timestamp_ms, observed_at) ' +
					"VALUES (?, 0, ?, 'clearChat', 0, NULL, ?)"
			)
			db.transaction(() => {
				for (let index = 0; index < DELETE_TOMBSTONE_MAX_ROWS + 3; index++)
					insert.run(CHAT, `cap-${index}`, now + index)
			})()
			expect(backend.pruneDeleteTombstones(now)).toBe(4)
			expect(db.prepare('SELECT COUNT(*) AS count FROM engine_message_delete_tombstone').get()).toEqual({
				count: DELETE_TOMBSTONE_MAX_ROWS
			})
		})

		it('records tombstone provenance and keeps the stricter admission on repeats', () => {
			record('anchor')
			backend.applySyncdRangeDelete({ ...keyOnlyEvent(['repeat']), mutationTimestamp: 40_000 }, { nowMs: 1000 })
			backend.applySyncdRangeDelete(
				{ ...keyOnlyEvent(['repeat'], { deleteStarred: true }), action: 'deleteChat', mutationTimestamp: 41_000 },
				{ nowMs: 2000 }
			)
			backend.applySyncdRangeDelete(keyOnlyEvent(['repeat']), { nowMs: 1500 })
			expect(db.prepare('SELECT * FROM engine_message_delete_tombstone').all()).toEqual([
				{
					chat_jid: CHAT,
					from_me: 0,
					key_id: 'repeat',
					action: 'deleteChat',
					admit_if_starred: 0,
					mutation_timestamp_ms: 41_000,
					observed_at: 2000
				}
			])
		})

		it('throws a typed error for a single tombstoned record and skips it in a batch, without side effects', () => {
			backend.applySyncdRangeDelete(keyOnlyEvent(['gone'], { chat: OTHER_CHAT }))
			const before = rowCounts()
			const input = { chatJid: OTHER_CHAT, fromMe: false, keyId: 'gone', senderJid: OTHER_CHAT, timestamp: 9 }
			expect(() => backend.recordMessage(input)).toThrow(
				expect.objectContaining({ name: 'MessageKeptDeletedError', reason: 'delete-tombstone' })
			)
			expect(() => backend.recordMessage(input)).toThrow(MessageKeptDeletedError)
			expect(rowCounts()).toEqual(before)
			// One result per input, as on develop: null marks the input kept deleted.
			const ids = backend.recordMessages([input, { ...input, keyId: 'kept' }])
			expect(ids).toHaveLength(2)
			expect(ids[0]).toBeNull()
			expect(backend.getMessageByKeyId(OTHER_CHAT, false, 'kept')?._id).toBe(ids[1])
			expect(backend.getMessageByKeyId(OTHER_CHAT, false, 'gone')).toBeNull()
		})

		it('never restores a revoked row from a duplicate or a history re-import', async () => {
			const id = record('revoked', { textData: 'secret text' })
			backend.recordRevoke({ chatJid: CHAT, fromMe: false, revokedKeyId: 'revoked', revokeTimestamp: 10 })
			const tombstoneRow = () => db.prepare('SELECT message_type, text_data FROM message WHERE _id = ?').get(id)
			expect(tombstoneRow()).toEqual({ message_type: 15, text_data: null })

			expect(() =>
				record('revoked', { textData: 'secret text', messageSecret: Buffer.from('s'), messageType: 0 })
			).toThrow(expect.objectContaining({ name: 'MessageKeptDeletedError', reason: 'revoked' }))
			await reopen()
			const message = history('revoked')
			message.message = { conversation: 'secret text', messageContextInfo: { messageSecret: Buffer.from('s') } }
			await expect(mirrorHistoryMessagesToStore([message], backend)).resolves.toEqual({
				stored: 0,
				failed: 0,
				keptDeleted: 1
			})
			expect(tombstoneRow()).toEqual({ message_type: 15, text_data: null })
			expect(db.prepare('SELECT * FROM message_secret WHERE message_row_id = ?').all(id)).toEqual([])
			expect(db.prepare('SELECT revoked_key_id FROM message_revoked WHERE message_row_id = ?').get(id)).toEqual({
				revoked_key_id: 'revoked'
			})
		})

		it('lets a later keep-in-chat make an expired explicit target available again', () => {
			const id = record('ephemeral', { nativeTimestampMs: 9000, nativeSortId: 9000, expireTimestampMs: 1 })
			expect(backend.applySyncdRangeDelete(keyOnlyEvent(['ephemeral'])).keys).toEqual([])
			expect(db.prepare('SELECT COUNT(*) AS count FROM engine_message_delete_tombstone').get()).toEqual({ count: 0 })
			record('ephemeral', { nativeTimestampMs: 9000, nativeSortId: 9000, keepInChat: true })
			expect(
				db
					.prepare('SELECT keep_in_chat, expire_timestamp_ms FROM engine_message_range_state WHERE message_row_id = ?')
					.get(id)
			).toEqual({ keep_in_chat: 1, expire_timestamp_ms: 1 })
			expect(backend.applySyncdRangeDelete(keyOnlyEvent(['ephemeral'])).keys.map(key => key.id)).toEqual(['ephemeral'])
		})
	})

	describe('deleteMessageForMe persistence', () => {
		const deleteForMe = (
			keyId: string,
			{ operation = proto.SyncdMutation.SyncdOperation.SET, index }: { operation?: number; index?: string[] } = {}
		): ChatMutation => ({
			index: index ?? ['deleteMessageForMe', CHAT, keyId, '0', '0'],
			syncAction: {
				value: { timestamp: 60_000, deleteMessageForMeAction: { deleteMedia: false, messageTimestamp: 9 } }
			},
			operation
		})
		const legacyDelete = (keyId: string) => [
			{ event: 'messages.delete', data: { keys: [{ remoteJid: CHAT, id: keyId, fromMe: false }] } }
		]

		it('removes a present (even starred) row and keeps it and an absent target deleted across re-import and restart', async () => {
			const id = record('mine')
			db.prepare('INSERT INTO message_secret VALUES (?, ?)').run(id, Buffer.from('secret'))
			sync(starMutation('mine', true, 20_000))
			record('anchor')
			expect(sync(deleteForMe('mine'))).toEqual(legacyDelete('mine'))
			expect(sync(deleteForMe('absent'))).toEqual(legacyDelete('absent'))
			expect(backend.getMessageByKeyId(CHAT, false, 'mine')).toBeNull()
			expect(db.prepare('SELECT * FROM message_secret').all()).toEqual([])
			expect(db.prepare('SELECT * FROM engine_message_star_fact').all()).toEqual([])
			expect(
				db
					.prepare(
						'SELECT key_id, action, admit_if_starred, mutation_timestamp_ms FROM engine_message_delete_tombstone ORDER BY key_id'
					)
					.all()
			).toEqual([
				{ key_id: 'absent', action: 'deleteMessageForMe', admit_if_starred: 0, mutation_timestamp_ms: 60_000 },
				{ key_id: 'mine', action: 'deleteMessageForMe', admit_if_starred: 0, mutation_timestamp_ms: 60_000 }
			])

			await reopen()
			// Delete-for-me wins over a later star of the same key: no fact is parked.
			expect(sync(starMutation('absent', true, 70_000))).toHaveLength(1)
			expect(db.prepare('SELECT * FROM engine_message_star_fact').all()).toEqual([])
			await mirrorHistoryMessagesToStore([history('mine', true), history('absent', true)], backend)
			expect(backend.getMessageByKeyId(CHAT, false, 'mine')).toBeNull()
			expect(backend.getMessageByKeyId(CHAT, false, 'absent')).toBeNull()
			expect(backend.getMessageByKeyId(CHAT, false, 'anchor')).not.toBeNull()
		})

		it('ignores REMOVE and malformed delete-for-me mutations in the mirror while emitting the legacy event', () => {
			record('kept')
			for (const mutation of [
				deleteForMe('kept', { operation: proto.SyncdMutation.SyncdOperation.REMOVE }),
				deleteForMe('kept', { index: ['deleteMessageForMe', CHAT, 'kept', '0'] }),
				deleteForMe('kept', { index: ['deleteMessageForMe', 'not-a-jid', 'kept', '0', '0'] }),
				{ index: ['deleteMessageForMe', CHAT, 'kept', '0', '0'], syncAction: { value: { timestamp: 60_000 } } }
			]) {
				expect(sync(mutation)[0]?.event).toBe('messages.delete')
				expect(backend.getMessageByKeyId(CHAT, false, 'kept')).not.toBeNull()
			}

			expect(db.prepare('SELECT COUNT(*) AS count FROM engine_message_delete_tombstone').get()).toEqual({ count: 0 })
		})
	})

	describe('live processMessage with a tombstoned parent', () => {
		it('replays a queued revoke publicly exactly as without a mirror and keeps the row absent', async () => {
			const events = new EventEmitter() as unknown as BaileysEventEmitter
			const updates: BaileysEventMap['messages.update'][] = []
			events.on('messages.update', update => updates.push(update))
			const warn = jest.fn()
			const ctx: Parameters<typeof processMessage>[1] = {
				shouldProcessHistoryMsg: false,
				placeholderResendCache: undefined,
				ev: events,
				creds: { ...initAuthCreds(), me: { id: ME.id } as Contact },
				keyStore: {} as unknown as SignalKeyStoreWithTransaction,
				signalRepository: {
					lidMapping: { getPNForLID: async (jid: string) => jid }
				} as unknown as SignalRepositoryWithLIDStore,
				logger: { ...logger, warn } as unknown as ILogger,
				options: {},
				getMessage: async () => undefined,
				orphanQueue: new OrphanQueue(logger),
				messageStoreBackend: backend
			}
			record('anchor')
			backend.applySyncdRangeDelete(keyOnlyEvent(['revoked-target']))
			await processMessage(
				{
					key: { remoteJid: CHAT, fromMe: false, id: 'revoke-1' },
					message: {
						protocolMessage: {
							type: proto.Message.ProtocolMessage.Type.REVOKE,
							key: { remoteJid: ME.id, fromMe: true, id: 'revoked-target' }
						}
					},
					messageTimestamp: 1_770_000_000
				},
				ctx
			)
			expect(updates).toHaveLength(0)

			await processMessage(
				{
					key: { remoteJid: CHAT, fromMe: false, id: 'revoked-target' },
					message: { conversation: 'deleted for me' },
					messageTimestamp: 1_770_000_001
				},
				ctx
			)
			expect(updates).toHaveLength(1)
			expect(updates[0]?.[0]?.key.id).toBe('revoked-target')
			expect(backend.getMessageByKeyId(CHAT, false, 'revoked-target')).toBeNull()
			expect(warn).not.toHaveBeenCalledWith(expect.anything(), 'multi-db-sqlite: message mirror fallback')
		})
	})
})
