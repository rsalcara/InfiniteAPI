import { jest } from '@jest/globals'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { proto } from '../../../WAProto/index.js'
import type {
	BaileysEventEmitter,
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
import { wrapKeysWithJidMap } from '../../Utils/multi-db-sqlite/keys-with-jid-map'
import { JidMapBackend } from '../../Utils/multi-db-sqlite/lid-mapping-backend'
import { MessageStoreBackend } from '../../Utils/multi-db-sqlite/message-store-backend'
import { MultiDbSqliteStore } from '../../Utils/multi-db-sqlite/store'
import type { SqliteDbLike } from '../../Utils/multi-db-sqlite/types'
import { OrphanQueue } from '../../Utils/orphan-queue'
import processMessage, { mirrorHistoryMessagesToStore } from '../../Utils/process-message'
import { type NativeRangeMessage, selectNativeRange } from '../../Utils/syncd-range-selector'

/**
 * Native sort-id producer of the msgstore mirror (PR #53 audit finding A5):
 * companion history rows take the app's `next_sort_id_for_companion_history_sync`
 * counter from the native `props` table, live rows their own row id, and a
 * clear/delete of a conversation whose rows were all recorded this way is applied
 * at once with exactly the native selection (coverage branch included, the chat
 * row kept). Deferred events keep one entry per syncd index and are never
 * dropped. Every case runs through the production MultiDbSqliteStore boundary
 * (processMessage, the history mirror and processSyncAction) on each available
 * SQLite driver.
 */

const CHAT = '5511988887777@s.whatsapp.net'
const PN_USER = '5511977776666'
const LID_USER = '123456789012345'
const PN = `${PN_USER}@s.whatsapp.net`
const LID = `${LID_USER}@lid`
const GROUP = '120363000000000077@g.us'
const MEMBER = '5511966665555@s.whatsapp.net'
const ME: Contact = { id: '5511999999999@s.whatsapp.net', name: 'me' }
const T = 1_770_000_000
const COUNTER = 'next_sort_id_for_companion_history_sync'

const drivers =
	Number(process.versions.node.split('.')[0]) >= 22
		? (['better-sqlite3', 'node:sqlite'] as const)
		: (['better-sqlite3'] as const)

const makeLogger = () =>
	({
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
	}) as unknown as ILogger

/** A history-sync message as the history parser hands it to the mirror (wire key, seconds). */
const hist = (id: string, chat: string, seconds: number, extra: Partial<WAMessage> = {}): WAMessage =>
	({
		key: { remoteJid: chat, fromMe: false, id },
		messageTimestamp: seconds,
		message: { conversation: `history ${id}` },
		...extra
	}) as WAMessage

const ownHist = (id: string, chat: string, seconds: number, extra: Partial<WAMessage> = {}): WAMessage =>
	hist(id, chat, seconds, {
		key: { remoteJid: chat, fromMe: true, id },
		status: proto.WebMessageInfo.Status.SERVER_ACK,
		...extra
	})

type RangeKey = { remoteJid: string; fromMe: boolean; id: string }
type RangeEntry = { key: RangeKey; timestamp: number }

const rangeMutation = (
	action: 'clearChat' | 'deleteChat',
	chat: string,
	range: { lastMessageTimestamp?: number; messages?: RangeEntry[] },
	{ deleteStarred = false, timestamp = 30_000 }: { deleteStarred?: boolean; timestamp?: number } = {}
): ChatMutation => ({
	index: action === 'clearChat' ? ['clearChat', chat, deleteStarred ? '1' : '0', '0'] : ['deleteChat', chat, '0'],
	syncAction: {
		value: {
			timestamp,
			...(action === 'clearChat'
				? { clearChatAction: { messageRange: { messages: [], ...range } } }
				: { deleteChatAction: { messageRange: { messages: [], ...range } } })
		}
	},
	operation: proto.SyncdMutation.SyncdOperation.SET
})

const watermark = (
	chat: string,
	lastMessageTimestamp: number,
	messages: RangeEntry[] = [],
	overrides: Partial<SyncdMessageRangeDelete> = {}
): SyncdMessageRangeDelete => ({
	action: 'clearChat',
	jid: chat,
	range: { lastMessageTimestamp, messages },
	watermarkTimestamp: lastMessageTimestamp,
	deleteStarred: false,
	deleteMedia: false,
	isInitialSync: false,
	...overrides
})

describe.each(drivers)('msgstore native sort-id producer (%s)', driverName => {
	let db: SqliteDbLike
	let jidMap: JidMapBackend
	let backend: MessageStoreBackend
	let store: MultiDbSqliteStore
	let dir: string
	let previousDriver: string | undefined

	const open = async () => {
		store = new MultiDbSqliteStore({ sessionDir: dir })
		await store.open()
		db = store.handle('msgstore.db')
		jidMap = new JidMapBackend(db)
		backend = new MessageStoreBackend(db, jidMap)
	}

	const reopen = async () => {
		store.close()
		await open()
	}

	beforeEach(async () => {
		previousDriver = process.env.INFINITEAPI_SQLITE_DRIVER
		process.env.INFINITEAPI_SQLITE_DRIVER = driverName
		dir = await mkdtemp(join(tmpdir(), 'msgstore-native-sort-'))
		await open()
	})

	afterEach(async () => {
		store?.close()
		if (previousDriver === undefined) delete process.env.INFINITEAPI_SQLITE_DRIVER
		else process.env.INFINITEAPI_SQLITE_DRIVER = previousDriver
		if (dir) await rm(dir, { recursive: true, force: true })
	})

	/** Writes the pair exactly as LIDMappingStore does in production: per user, through the jid_map wrapper. */
	const mapPair = async () => {
		const inner = {
			get: async () => ({}),
			set: async () => {},
			isInTransaction: () => false,
			transaction: async <R>(work: () => Promise<R>) => work()
		} as unknown as SignalKeyStoreWithTransaction
		await wrapKeysWithJidMap(inner, jidMap).set({
			'lid-mapping': { [PN_USER]: LID_USER, [`${LID_USER}_reverse`]: PN_USER }
		})
	}

	const liveContext = () => {
		const logger = makeLogger()
		const ctx: Parameters<typeof processMessage>[1] = {
			shouldProcessHistoryMsg: false,
			placeholderResendCache: undefined,
			ev: { emit: () => true } as unknown as BaileysEventEmitter,
			creds: { ...initAuthCreds(), me: { id: ME.id } as Contact },
			keyStore: {} as unknown as SignalKeyStoreWithTransaction,
			signalRepository: {
				lidMapping: {
					getPNForLID: async (jid: string) => (jid === LID ? PN : null),
					getLIDForPN: async (jid: string) => (jid === PN ? LID : null),
					getKnownLIDForPN: async (jid: string) => (jid === PN ? LID : null)
				}
			} as unknown as SignalRepositoryWithLIDStore,
			logger,
			options: {},
			getMessage: async () => undefined,
			orphanQueue: new OrphanQueue(logger),
			messageStoreBackend: backend
		}
		return ctx
	}

	const live = (
		ctx: Parameters<typeof processMessage>[1],
		id: string,
		chat: string,
		seconds: number,
		extra: Partial<WAMessage> = {}
	) =>
		processMessage(
			{
				key: { remoteJid: chat, fromMe: false, id },
				message: { conversation: `live ${id}` },
				messageTimestamp: seconds,
				...extra
			} as WAMessage,
			ctx
		)

	const ownPending = (chat: string, id: string): Partial<WAMessage> => ({
		key: { remoteJid: chat, fromMe: true, id },
		status: proto.WebMessageInfo.Status.PENDING
	})

	/** processSyncAction exactly as the app-state sync calls it; returns the range event it emitted. */
	const sync = (mutation: ChatMutation) => {
		const emitted: SyncdMessageRangeDelete[] = []
		const ev = {
			emit: (name: string, data: unknown) => {
				if (name === 'messages.range-delete') emitted.push(...(data as SyncdMessageRangeDelete[]))
				return true
			}
		} as unknown as BaileysEventEmitter
		processSyncAction(mutation, ev, ME, undefined, makeLogger(), undefined, undefined, backend)
		return emitted[0]!
	}

	const counter = () =>
		(db.prepare('SELECT value FROM props WHERE key = ?').get(COUNTER) as { value: string } | undefined)?.value

	const stateOf = (keyId: string, chat: string) =>
		db
			.prepare(
				'SELECT m._id AS id, r.native_sort_id AS sort, r.timestamp_ms AS ms, r.receipt_server_timestamp_ms AS ack ' +
					'FROM message m JOIN chat c ON c._id = m.chat_row_id JOIN jid j ON j._id = c.jid_row_id ' +
					'LEFT JOIN engine_message_range_state r ON r.message_row_id = m._id WHERE j.raw_string = ? AND m.key_id = ?'
			)
			.get(chat, keyId) as { id: number; sort: number | null; ms: number | null; ack: number | null } | undefined

	const sortOf = (keyId: string, chat: string) => stateOf(keyId, chat)?.sort

	const keysIn = (chats: string[]) =>
		(
			db
				.prepare(
					'SELECT m.key_id FROM message m JOIN chat c ON c._id = m.chat_row_id JOIN jid j ON j._id = c.jid_row_id ' +
						`WHERE j.raw_string IN (${chats.map(() => '?').join(', ')}) ORDER BY m.key_id`
				)
				.all(...chats) as Array<{ key_id: string }>
		).map(row => row.key_id)

	const chatRows = () => (db.prepare('SELECT COUNT(*) AS count FROM chat').get() as { count: number }).count

	/** The rows the native selector sees, read independently of the backend (union of the chat forms). */
	const nativeRowsOf = (eventJid: string, chats: string[]): NativeRangeMessage[] =>
		(
			db
				.prepare(
					'SELECT m._id, m.from_me, m.key_id, m.status, m.starred, m.message_type, m.view_mode, r.timestamp_ms, ' +
						'r.receipt_server_timestamp_ms, r.native_sort_id, r.system_stub_type, r.expire_timestamp_ms, r.keep_in_chat ' +
						'FROM message m JOIN chat c ON c._id = m.chat_row_id JOIN jid j ON j._id = c.jid_row_id ' +
						'JOIN engine_message_range_state r ON r.message_row_id = m._id ' +
						`WHERE j.raw_string IN (${chats.map(() => '?').join(', ')})`
				)
				.all(...chats) as Array<{
				_id: number
				from_me: number
				key_id: string
				status: number | null
				starred: number | null
				message_type: number | null
				view_mode: number | null
				timestamp_ms: number
				receipt_server_timestamp_ms: number
				native_sort_id: number
				system_stub_type: number | null
				expire_timestamp_ms: number | null
				keep_in_chat: number
			}>
		).map(row => ({
			rowId: row._id,
			key: { remoteJid: eventJid, fromMe: row.from_me === 1, id: row.key_id },
			sortId: row.native_sort_id,
			timestampMs: row.timestamp_ms,
			receiptServerTimestampMs: row.receipt_server_timestamp_ms,
			status: row.status,
			starred: row.starred === 1,
			messageType: row.message_type,
			viewMode: row.view_mode,
			...(row.system_stub_type !== null ? { systemStubType: row.system_stub_type } : {}),
			expireTimestampMs: row.expire_timestamp_ms,
			keepInChat: row.keep_in_chat === 1
		}))

	/** The app's decision on its own complete conversation: coverage (FJF) or the interval (8VJ). */
	const nativeSelection = (event: SyncdMessageRangeDelete, rows: NativeRangeMessage[]) => {
		const ids = new Set(selectNativeRange(event, rows, { complete: true, nowMs: Date.now() }).rowIds)
		return [
			...new Set(
				rows
					.filter(row => ids.has(row.rowId))
					.map(row => row.key.id!)
					.sort()
			)
		]
	}

	const removedBy = (chats: string[], work: () => void) => {
		const before = [...new Set(keysIn(chats))]
		work()
		const after = keysIn(chats)
		return before.filter(key => !after.includes(key))
	}

	const pending = () =>
		db.prepare('SELECT chat_jid, event_json FROM engine_pending_range_delete ORDER BY rowid').all() as Array<{
			chat_jid: string
			event_json: string
		}>

	describe('companion history counter', () => {
		it('assigns -2, -3, ... in chunk order, consumed only by an inserted row, and survives a reopen', async () => {
			expect(
				await mirrorHistoryMessagesToStore(
					[hist('h1', CHAT, T + 3), hist('h2', CHAT, T + 2), hist('h3', CHAT, T + 1)],
					backend
				)
			).toEqual({ stored: 3, failed: 0, keptDeleted: 0 })
			expect([sortOf('h1', CHAT), sortOf('h2', CHAT), sortOf('h3', CHAT)]).toEqual([-2, -3, -4])
			expect(counter()).toBe('-5')
			expect(db.prepare('SELECT key, value FROM props').all()).toEqual([{ key: COUNTER, value: '-5' }])

			// An explicit-key clear keeps the absent key deleted: neither it nor an
			// already stored key consumes a value (the app's insert of either fails).
			sync(
				rangeMutation('clearChat', CHAT, {
					messages: [{ key: { remoteJid: CHAT, fromMe: false, id: 'gone' }, timestamp: 0 }]
				})
			)
			expect(
				await mirrorHistoryMessagesToStore(
					[hist('h2', CHAT, T + 2), hist('gone', CHAT, T), hist('h4', CHAT, T)],
					backend
				)
			).toEqual({ stored: 2, failed: 0, keptDeleted: 1 })
			expect(sortOf('h2', CHAT)).toBe(-3)
			expect(sortOf('h4', CHAT)).toBe(-5)
			expect(counter()).toBe('-6')

			await reopen()
			await mirrorHistoryMessagesToStore([hist('h5', CHAT, T - 1)], backend)
			expect(sortOf('h5', CHAT)).toBe(-6)
			expect(counter()).toBe('-7')
		})

		it('stores no system row, so a me-joined group stub consumes no value and the app gap is not reproduced', async () => {
			await mirrorHistoryMessagesToStore(
				[
					hist('g-new', GROUP, T + 2, { key: { remoteJid: GROUP, fromMe: false, id: 'g-new', participant: MEMBER } }),
					{
						key: { remoteJid: GROUP, fromMe: false, id: 'g-added', participant: MEMBER },
						messageTimestamp: T + 1,
						messageStubType: proto.WebMessageInfo.StubType.GROUP_PARTICIPANT_ADD,
						messageStubParameters: [ME.id]
					} as WAMessage,
					hist('g-old', GROUP, T, { key: { remoteJid: GROUP, fromMe: false, id: 'g-old', participant: MEMBER } })
				],
				backend
			)
			expect(stateOf('g-added', GROUP)).toBeUndefined()
			// The app inserts the stub (one value) and then skips AB 16346 (default 200)
			// values; the mirror keeps only the relative order of the rows it stores.
			expect([sortOf('g-new', GROUP), sortOf('g-old', GROUP)]).toEqual([-2, -3])
			expect(counter()).toBe('-4')
		})

		it('gives an own history row no server clock (its clock is its timestamp), except the poll-add-option C2S rule', async () => {
			await mirrorHistoryMessagesToStore(
				[
					ownHist('own', CHAT, T + 5),
					ownHist('own-opt', CHAT, T + 4, {
						message: { pollAddOptionMessage: { addOption: { optionName: 'x' } } } as proto.IMessage,
						messageC2STimestamp: T + 9
					}),
					ownHist('own-pending', CHAT, T + 3, { status: proto.WebMessageInfo.Status.PENDING })
				],
				backend
			)
			expect(stateOf('own', CHAT)).toMatchObject({ sort: -2, ms: (T + 5) * 1000, ack: 0 })
			expect(stateOf('own-opt', CHAT)).toMatchObject({ sort: -3, ack: (T + 9) * 1000 })
			expect(stateOf('own-pending', CHAT)).toMatchObject({ sort: -4, ack: 0 })
			// The native status-downgrade guard refuses a late ACK for a row at rank >= 4 with a known clock.
			expect(backend.recordServerAckTimestamp(CHAT, true, 'own', (T + 7) * 1000)).toBe(false)
			expect(stateOf('own', CHAT)!.ack).toBe(0)
		})
	})

	describe('live rows', () => {
		it('take the row id once, on insert; a re-delivery keeps it and peer own rows carry no server clock', async () => {
			const ctx = liveContext()
			await live(ctx, 'l1', CHAT, T + 10)
			const first = stateOf('l1', CHAT)!
			expect(first.sort).toBe(first.id)
			expect(first.ms).toBe((T + 10) * 1000)
			await live(ctx, 'l1', CHAT, T + 10)
			expect(stateOf('l1', CHAT)).toEqual(first)

			// An own message delivered by another of our devices: no ACK reaches this device.
			await live(ctx, 'peer-own', CHAT, T + 11, {
				key: { remoteJid: CHAT, fromMe: true, id: 'peer-own' },
				status: proto.WebMessageInfo.Status.SERVER_ACK
			})
			expect(stateOf('peer-own', CHAT)).toMatchObject({ ack: 0 })
			expect(stateOf('peer-own', CHAT)!.sort).toBe(stateOf('peer-own', CHAT)!.id)

			// An own send of this socket: pending clock 0 until its ACK arrives.
			await live(ctx, 'sent', CHAT, T + 12, ownPending(CHAT, 'sent'))
			expect(stateOf('sent', CHAT)).toMatchObject({ ack: 0 })
			expect(backend.recordServerAckTimestamp(CHAT, true, 'sent', (T + 12) * 1000 + 7)).toBe(true)
			expect(stateOf('sent', CHAT)!.ack).toBe((T + 12) * 1000 + 7)

			// Newsletters keep their own server order (the app skips sort_id = _id for jid type 21).
			await live(ctx, 'news', '120363111111111111@newsletter', T + 13)
			expect(stateOf('news', '120363111111111111@newsletter')).toMatchObject({ sort: null })
		})
	})

	describe('clear/delete applied at once with the native selection', () => {
		/**
		 * History chunk (newest first, as the app lists it), live rows (one below the
		 * watermark, the frontier, a late one with an old timestamp, an own pending
		 * send) and a system row.
		 */
		const seed = async (chat: string) => {
			await mirrorHistoryMessagesToStore(
				[
					hist('a', chat, T + 40),
					hist('b', chat, T + 30, { starred: true }),
					hist('c', chat, T + 25),
					ownHist('d', chat, T + 20),
					hist('e', chat, T + 10)
				],
				backend
			)
			const ctx = liveContext()
			await live(ctx, 'p', chat, T + 42)
			await live(ctx, 'f', chat, T + 60)
			await live(ctx, 'g', chat, T + 35)
			await live(ctx, 'o', chat, T + 70, ownPending(chat, 'o'))
			// The live/history mirrors record no system rows; this one exercises the
			// system branch of the selection over producer-ordered rows.
			backend.recordMessage({
				chatJid: chat,
				fromMe: true,
				keyId: 'sys',
				timestamp: T + 44,
				nativeTimestampMs: (T + 44) * 1000,
				nativeSortProducer: 'live',
				systemStubType: 1,
				messageType: 7
			})
		}

		const range = (chat: string) => ({
			lastMessageTimestamp: T + 45,
			messages: [{ key: { remoteJid: chat, fromMe: false, id: 'f' }, timestamp: T + 60 }]
		})

		it.each([
			['clearChat keeping starred', 'clearChat', false, ['a', 'c', 'd', 'e', 'f', 'g', 'o', 'p', 'sys']],
			['clearChat deleting starred', 'clearChat', true, ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'o', 'p', 'sys']],
			['deleteChat', 'deleteChat', true, ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'o', 'p', 'sys']]
		] as const)('interval branch: %s', async (_name, action, deleteStarred, expected) => {
			await seed(CHAT)
			expect([sortOf('a', CHAT), sortOf('e', CHAT)]).toEqual([-2, -6])
			expect(sortOf('p', CHAT)).toBe(stateOf('p', CHAT)!.id)
			const rows = nativeRowsOf(CHAT, [CHAT])
			expect(rows).toHaveLength(keysIn([CHAT]).length)
			let event!: SyncdMessageRangeDelete
			const removed = removedBy([CHAT], () => {
				event = sync(rangeMutation(action, CHAT, range(CHAT), { deleteStarred }))
			})
			expect(removed).toEqual(nativeSelection(event, rows))
			expect(removed).toEqual([...expected])
			expect(pending()).toEqual([])
			expect(chatRows()).toBe(1)
		})

		it('takes the coverage branch for a history-only conversation and keeps the chat row of a deleteChat', async () => {
			const history = [hist('a2', CHAT, T + 40), hist('b2', CHAT, T + 30, { starred: true }), hist('c2', CHAT, T + 20)]
			await mirrorHistoryMessagesToStore(history, backend)
			const covering = {
				lastMessageTimestamp: T + 40,
				messages: [{ key: { remoteJid: CHAT, fromMe: false, id: 'a2' }, timestamp: T + 40 }]
			}
			const rows = nativeRowsOf(CHAT, [CHAT])
			let event!: SyncdMessageRangeDelete
			// The interval alone would remove only 'a2': history sort ids are below
			// the -1 lower bound, which the app never prefix-clears (8VJ.smali:1704-1728).
			expect(selectNativeRange(watermark(CHAT, T + 40, covering.messages), rows, { nowMs: Date.now() }).rowIds).toEqual(
				[stateOf('a2', CHAT)!.id]
			)
			expect(
				removedBy([CHAT], () => {
					event = sync(rangeMutation('clearChat', CHAT, covering))
				})
			).toEqual(['a2', 'c2'])
			expect(nativeSelection(event, rows)).toEqual(['a2', 'c2'])

			await mirrorHistoryMessagesToStore([hist('d2', CHAT, T + 10)], backend)
			expect(
				removedBy([CHAT], () => {
					event = sync(rangeMutation('deleteChat', CHAT, covering))
				})
			).toEqual(['b2', 'd2'])
			// Removing the conversation itself stays behind the trusted complete assertion.
			expect(chatRows()).toBe(1)
		})

		it('selects over the union of a conversation stored under its PN and LID forms', async () => {
			await mapPair()
			await mirrorHistoryMessagesToStore(
				[hist('la', LID, T + 40), hist('lb', LID, T + 30), hist('twin', LID, T + 20)],
				backend
			)
			const ctx = liveContext()
			await live(ctx, 'pc', PN, T + 42)
			await live(ctx, 'pa', PN, T + 60)
			await live(ctx, 'pb', PN, T + 44)
			// The same key delivered again under the other form is the app's one row:
			// it takes the stored row's sort id and consumes nothing.
			await live(ctx, 'twin', PN, T + 20)
			expect(sortOf('twin', PN)).toBe(sortOf('twin', LID))
			expect(counter()).toBe('-5')
			await live(ctx, 'po', PN, T + 70, ownPending(PN, 'po'))

			const rows = nativeRowsOf(PN, [PN, LID])
			let event!: SyncdMessageRangeDelete
			const removed = removedBy([PN, LID], () => {
				event = sync(
					rangeMutation('clearChat', PN, {
						lastMessageTimestamp: T + 45,
						messages: [{ key: { remoteJid: PN, fromMe: false, id: 'pa' }, timestamp: T + 60 }]
					})
				)
			})
			expect(removed).toEqual(nativeSelection(event, rows))
			expect(keysIn([PN, LID])).toEqual(['po'])
			expect(pending()).toEqual([])
		})

		it('keeps deferring a conversation that holds a row recorded before the producer (negative control)', async () => {
			await seed(CHAT)
			// A row as earlier revisions wrote it: converted timestamp, no native sort id.
			backend.recordMessage({
				chatJid: CHAT,
				fromMe: false,
				keyId: 'legacy',
				senderJid: CHAT,
				timestamp: T + 1,
				nativeTimestampMs: (T + 1) * 1000,
				messageType: 0
			})
			let event!: SyncdMessageRangeDelete
			expect(
				removedBy([CHAT], () => {
					event = sync(rangeMutation('clearChat', CHAT, range(CHAT)))
				})
			).toEqual([])
			expect(pending()).toEqual([{ chat_jid: CHAT, event_json: JSON.stringify(event) }])
			expect(stateOf('legacy', CHAT)).toMatchObject({ sort: null })
		})

		it('applies a range to a conversation the mirror does not hold as the app does: nothing to remove', () => {
			const unknown = '5511955554444@s.whatsapp.net'
			const result = backend.applySyncdRangeDelete(
				watermark(unknown, T + 10, [{ key: { remoteJid: unknown, fromMe: false, id: 'k' }, timestamp: T + 20 }])
			)
			expect(result.deferred).toBeUndefined()
			expect(pending()).toEqual([])
			expect(db.prepare('SELECT chat_jid, key_id FROM engine_message_delete_tombstone').all()).toEqual([
				{ chat_jid: unknown, key_id: 'k' }
			])
			expect(db.prepare('SELECT COUNT(*) AS count FROM jid').get()).toEqual({ count: 0 })
		})
	})

	describe('pending queue without loss', () => {
		const legacyChat = (chat: string) =>
			backend.recordMessage({ chatJid: chat, fromMe: false, keyId: `legacy-${chat}`, senderJid: chat, timestamp: T })

		it('keeps every event of more than 128 distinct indexes', () => {
			const chats = Array.from({ length: 140 }, (_, index) => `${5511900000000 + index}@s.whatsapp.net`)
			for (const chat of chats) legacyChat(chat)
			const results: Array<Record<string, unknown>> = chats.map(chat =>
				backend.applySyncdRangeDelete(watermark(chat, T + 10))
			)
			expect(results.every(result => result.deferred === 'missing-native-range-provenance')).toBe(true)
			expect(results.some(result => 'evictedPendingRanges' in result)).toBe(false)
			expect(pending()).toHaveLength(140)
			expect(new Set(pending().map(row => row.chat_jid))).toEqual(new Set(chats))
			// Other flags are other indexes of the same chat.
			backend.applySyncdRangeDelete(watermark(chats[0]!, T + 10, [], { deleteStarred: true }))
			backend.applySyncdRangeDelete(watermark(chats[0]!, T + 10, [], { action: 'deleteChat', deleteStarred: true }))
			expect(pending().filter(row => row.chat_jid === chats[0])).toHaveLength(3)
			expect(pending()).toHaveLength(142)
			expect(backend.pendingRangeEvictions(chats[0]!)).toBeNull()
		})

		it('merges events of the same index as the app compares and merges syncd ranges', () => {
			legacyChat(CHAT)
			const key = (id: string) => ({ remoteJid: CHAT, fromMe: false, id })
			const entry = () => {
				const rows = pending()
				expect(rows).toHaveLength(1)
				return JSON.parse(rows[0]!.event_json) as SyncdMessageRangeDelete
			}

			backend.applySyncdRangeDelete(
				watermark(CHAT, T + 10, [{ key: key('k1'), timestamp: T + 20 }], { mutationTimestamp: 1 })
			)
			// The new range covers the queued one (0): the union keeps both deletions.
			backend.applySyncdRangeDelete(
				watermark(CHAT, T + 30, [{ key: key('k2'), timestamp: T + 40 }], { mutationTimestamp: 2 })
			)
			expect(entry()).toMatchObject({
				range: { lastMessageTimestamp: T + 30, messages: [{ key: key('k2'), timestamp: T + 40 }] },
				watermarkTimestamp: T + 30,
				mutationTimestamp: 2
			})
			// The queued range covers the new one (1): the queued one stays.
			const covering = entry()
			backend.applySyncdRangeDelete(
				watermark(CHAT, T + 5, [{ key: key('k0'), timestamp: T + 6 }], { mutationTimestamp: 3 })
			)
			expect(entry()).toEqual(covering)
			// Equal coverage (2), e.g. the same mutation again: unchanged.
			backend.applySyncdRangeDelete(covering)
			expect(entry()).toEqual(covering)
			// Neither covers the other (3): the app's union (C29349Ctm.A01).
			backend.applySyncdRangeDelete(
				watermark(CHAT, T + 35, [{ key: key('k5'), timestamp: T + 50 }], { mutationTimestamp: 4 })
			)
			expect(entry()).toMatchObject({
				range: {
					lastMessageTimestamp: T + 35,
					messages: [
						{ key: key('k5'), timestamp: T + 50 },
						{ key: key('k2'), timestamp: T + 40 }
					]
				},
				watermarkTimestamp: T + 35,
				mutationTimestamp: 4
			})
		})

		it('applies the merged entry once the conversation is provable and the trusted replay applies the rest', async () => {
			legacyChat(CHAT)
			const ctx = liveContext()
			await live(ctx, 'x', CHAT, T + 1)
			await live(ctx, 'y', CHAT, T + 20)
			backend.applySyncdRangeDelete(watermark(CHAT, T + 10))
			backend.applySyncdRangeDelete(watermark(CHAT, T + 10, [], { action: 'deleteChat', deleteStarred: true }))
			expect(pending()).toHaveLength(2)
			// The legacy row leaves the conversation (delete-for-me): every row is now proven.
			backend.applyDeleteMessageForMe(CHAT, false, `legacy-${CHAT}`)
			const applied = backend.applySyncdRangeDelete(watermark(CHAT, T + 5))
			expect(applied.deferred).toBeUndefined()
			expect(keysIn([CHAT])).toEqual(['y'])
			expect(pending().map(row => (JSON.parse(row.event_json) as SyncdMessageRangeDelete).action)).toEqual([
				'deleteChat'
			])
			expect(await backend.replayPendingSyncdRanges(CHAT)).toBe(1)
			expect(pending()).toEqual([])
			expect(keysIn([CHAT])).toEqual(['y'])
		})
	})

	describe('schema upgrade', () => {
		it('creates the native props table additively on a msgstore without it, idempotently across opens', async () => {
			// A database of an earlier revision (develop included) has rows and no props table.
			backend.recordMessage({ chatJid: CHAT, fromMe: false, keyId: 'old', senderJid: CHAT, timestamp: T })
			db.exec('DROP TABLE props')
			await reopen()
			await reopen()
			expect(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'props'").get()).toEqual({
				sql: expect.stringMatching(/_id INTEGER PRIMARY KEY AUTOINCREMENT,\s+key TEXT UNIQUE,\s+value TEXT/)
			})
			// The stored row keeps no provenance; the counter starts at -2 for the first history row.
			expect(stateOf('old', CHAT)).toMatchObject({ sort: null })
			await mirrorHistoryMessagesToStore([hist('new', CHAT, T + 1)], backend)
			expect(sortOf('new', CHAT)).toBe(-2)
			await reopen()
			expect(counter()).toBe('-3')
		})
	})

	describe('auditor probe D4 on producer rows', () => {
		const G = '120363000000000000@g.us'

		it('removes the watermark-enclosed message and loses no deferral', async () => {
			await live(liveContext(), 'D4-MSG', G, T, {
				key: { remoteJid: G, fromMe: false, id: 'D4-MSG', participant: MEMBER }
			})
			sync(rangeMutation('clearChat', G, { lastMessageTimestamp: T + 10 }))
			expect(stateOf('D4-MSG', G)).toBeUndefined()
			expect(pending()).toEqual([])

			// A row recorded before the producer makes every later event of G deferred.
			backend.recordMessage({ chatJid: G, fromMe: false, keyId: 'legacy', senderJid: MEMBER, timestamp: T })
			const frontier = (i: number) => ({
				key: { remoteJid: G, fromMe: false, id: `k${i}`, participant: MEMBER },
				timestamp: T + 1001 + i
			})
			let evicted = 0
			for (let i = 1; i <= 140; i++) {
				const result: Record<string, unknown> = backend.applySyncdRangeDelete(watermark(G, T + 1000 + i, [frontier(i)]))
				evicted += typeof result.evictedPendingRanges === 'number' ? result.evictedPendingRanges : 0
			}

			expect(evicted).toBe(0)
			expect(pending()).toHaveLength(1)
			expect(JSON.parse(pending()[0]!.event_json)).toMatchObject({
				range: { lastMessageTimestamp: T + 1140, messages: [frontier(140), frontier(139)] }
			})
			expect(backend.pendingRangeEvictions(G)).toBeNull()
		})
	})
})
