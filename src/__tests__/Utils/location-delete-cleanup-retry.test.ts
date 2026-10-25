import { jest } from '@jest/globals'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { proto } from '../../../WAProto/index.js'
import type {
	BaileysEventEmitter,
	Contact,
	SignalKeyStoreWithTransaction,
	SignalRepositoryWithLIDStore,
	WAMessage,
	WAMessageKey
} from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import type { ILogger } from '../../Utils/logger'
import { JidMapBackend } from '../../Utils/multi-db-sqlite/lid-mapping-backend'
import {
	endLocationSharesOnMessageDelete,
	LOCATION_OPEN_ENDED_EXPIRES_MS,
	LocationBackend
} from '../../Utils/multi-db-sqlite/location-backend'
import { MessageStoreBackend } from '../../Utils/multi-db-sqlite/message-store-backend'
import { MultiDbSqliteStore } from '../../Utils/multi-db-sqlite/store'
import type { SqliteDbLike } from '../../Utils/multi-db-sqlite/types'
import { OrphanQueue } from '../../Utils/orphan-queue'
import processMessage from '../../Utils/process-message'

/**
 * PR #53 audit S-01: the location.db cleanup of a deleted message survives a
 * location.db failure. The msgstore deletion commits; the share
 * (`location_sharer`) and the cached location (`location_cache`) are removed
 * after a close/reopen, and nothing stays pending. Runs through the production
 * MultiDbSqliteStore on the driver INFINITEAPI_SQLITE_DRIVER selects; the
 * failure is a real SQLite error raised by a connection-scoped TEMP trigger on
 * location.db, gone when the store closes.
 */

const ME: Contact = { id: '5511999999999@s.whatsapp.net', name: 'me' }
const ME_LID = '100000000000009@lid'
const B = '5511911111111@s.whatsapp.net'
const C = '5511922222222@s.whatsapp.net'
const GROUP = '120363000000001@g.us'
const T = 1_770_000_000
const BASE_CREDS = initAuthCreds()
const driver = process.env.INFINITEAPI_SQLITE_DRIVER ?? 'default'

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
	}) as unknown as ILogger & { warn: jest.Mock }

const revoke = (id: string, stanza: WAMessageKey, wire: WAMessageKey): WAMessage =>
	({
		key: { fromMe: false, ...stanza, id },
		messageTimestamp: T + 100,
		message: { protocolMessage: { type: proto.Message.ProtocolMessage.Type.REVOKE, key: wire } }
	}) as WAMessage

describe(`location.db cleanup of deleted messages survives a location.db failure (${driver})`, () => {
	let dir: string
	let store: MultiDbSqliteStore
	let db: SqliteDbLike
	let backend: MessageStoreBackend
	let locations: LocationBackend
	let logger: ReturnType<typeof makeLogger>
	let unsubscribe: (() => void) | undefined

	/** Opens the store as a process start does: backends, then the deletion observer. */
	const open = async (options: { failing?: boolean } = {}) => {
		store = new MultiDbSqliteStore({ sessionDir: dir })
		await store.open()
		db = store.handle('msgstore.db')
		backend = new MessageStoreBackend(db, new JidMapBackend(db))
		locations = new LocationBackend(store.handle('location.db'))
		if (options.failing) failLocationDeletes()
		logger = makeLogger()
		unsubscribe = endLocationSharesOnMessageDelete(backend, locations, logger)
	}

	const reopen = async (options: { failing?: boolean } = {}) => {
		unsubscribe?.()
		store.close()
		await open(options)
	}

	/** Every DELETE on location_sharer fails on this connection until it closes. */
	const failLocationDeletes = () =>
		store
			.handle('location.db')
			.exec(
				'CREATE TEMP TRIGGER fail_location_sharer_delete BEFORE DELETE ON main.location_sharer ' +
					"BEGIN SELECT RAISE(ABORT, 'injected location.db failure'); END"
			)

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'location-delete-cleanup-'))
		await open()
	})

	afterEach(async () => {
		unsubscribe?.()
		store?.close()
		await rm(dir, { recursive: true, force: true })
	})

	const sharers = () =>
		locations.listLocationSharers().map(row => `${row.remoteJid}|${row.fromMe}|${row.remoteResource}|${row.messageId}`)
	const pending = () =>
		(db.prepare('SELECT COUNT(*) AS count FROM engine_pending_location_cleanup').get() as { count: number }).count
	const messageRows = (keyId: string) =>
		(db.prepare('SELECT COUNT(*) AS count FROM message WHERE key_id = ?').get(keyId) as { count: number }).count
	const tombstones = (keyId: string) =>
		(
			db.prepare('SELECT COUNT(*) AS count FROM engine_message_delete_tombstone WHERE key_id = ?').get(keyId) as {
				count: number
			}
		).count

	const receivedShare = (chat: string, sender: string, keyId: string) => {
		locations.upsertLocationSharer({
			remoteJid: chat,
			fromMe: 0,
			remoteResource: sender,
			expires: LOCATION_OPEN_ENDED_EXPIRES_MS,
			messageId: keyId
		})
		locations.upsertLocationCache({
			jid: sender,
			latitude: -23.5,
			longitude: -46.6,
			accuracy: 0,
			speed: 0,
			bearing: 0,
			locationTs: T * 1000
		})
	}

	const ownShare = (chat: string, keyId: string) =>
		locations.upsertLocationSharer({
			remoteJid: chat,
			fromMe: 1,
			remoteResource: chat,
			expires: (T + 900) * 1000,
			messageId: keyId
		})

	const recordLive = (chat: string, fromMe: boolean, keyId: string, sender?: string) =>
		backend.recordMessage({
			chatJid: chat,
			fromMe,
			keyId,
			senderJid: fromMe ? null : (sender ?? chat),
			timestamp: T,
			messageType: 16,
			textData: null
		})

	const clearChat = (chat: string, keys: WAMessageKey[]) =>
		backend.applySyncdRangeDelete({
			action: 'clearChat',
			jid: chat,
			range: { messages: keys.map(key => ({ key, timestamp: T })) },
			watermarkTimestamp: 0,
			deleteStarred: true,
			deleteMedia: false,
			mutationTimestamp: T * 1000,
			isInitialSync: false
		} as Parameters<MessageStoreBackend['applySyncdRangeDelete']>[0])

	it('delete-for-me of a stored live location: the msgstore deletion commits and the reopen ends the share and the cache', async () => {
		recordLive(B, false, 'LIVE-1', B)
		receivedShare(B, B, 'LIVE-1')
		ownShare(B, 'KEEP')
		failLocationDeletes()

		backend.applyDeleteMessageForMe(B, false, 'LIVE-1')

		// The deletion committed in msgstore.db even though location.db failed.
		expect(messageRows('LIVE-1')).toBe(0)
		expect(tombstones('LIVE-1')).toBe(1)
		expect(sharers()).toContain(`${B}|0|${B}|LIVE-1`)
		expect(logger.warn).toHaveBeenCalled()

		await reopen()

		expect(sharers()).toEqual([`${B}|1|${B}|KEEP`])
		expect(locations.getLocationCache(B)).toBeNull()
		expect(pending()).toBe(0)
	})

	it('delete-for-me of a key the store never held (absent-key notification) ends its share after the reopen', async () => {
		ownShare(B, 'ABSENT')
		failLocationDeletes()

		expect(backend.applyDeleteMessageForMe(B, true, 'ABSENT')).toEqual([])
		expect(tombstones('ABSENT')).toBe(1)
		expect(sharers()).toEqual([`${B}|1|${B}|ABSENT`])

		await reopen()

		expect(sharers()).toEqual([])
		expect(pending()).toBe(0)
	})

	it('a clear chat ends the shares of the messages it removed after the reopen', async () => {
		recordLive(B, false, 'CLR-1', B)
		recordLive(B, false, 'CLR-KEEP', B)
		receivedShare(B, B, 'CLR-1')
		failLocationDeletes()

		clearChat(B, [{ remoteJid: B, fromMe: false, id: 'CLR-1' }])

		expect(messageRows('CLR-1')).toBe(0)
		expect(messageRows('CLR-KEEP')).toBe(1)
		expect(sharers()).toEqual([`${B}|0|${B}|CLR-1`])

		await reopen()

		expect(sharers()).toEqual([])
		expect(locations.getLocationCache(B)).toBeNull()
		expect(pending()).toBe(0)
	})

	const processContext = () =>
		({
			shouldProcessHistoryMsg: false,
			placeholderResendCache: undefined,
			ev: { emit: () => true } as unknown as BaileysEventEmitter,
			creds: { ...BASE_CREDS, me: { id: ME.id, lid: ME_LID } as Contact },
			keyStore: {} as unknown as SignalKeyStoreWithTransaction,
			signalRepository: {
				lidMapping: {
					getPNForLID: async () => null,
					getKnownLIDForPN: async () => null,
					getLIDForPN: async () => null
				}
			} as unknown as SignalRepositoryWithLIDStore,
			logger,
			options: {},
			getMessage: async () => undefined,
			orphanQueue: new OrphanQueue(logger),
			messageStoreBackend: backend,
			locationBackend: locations
		}) as Parameters<typeof processMessage>[1]

	it('a revoke ends the share of the revoked live location after the reopen', async () => {
		recordLive(B, false, 'REV-1', B)
		receivedShare(B, B, 'REV-1')
		failLocationDeletes()

		await processMessage(revoke('R-1', { remoteJid: B }, { remoteJid: B, fromMe: true, id: 'REV-1' }), processContext())

		expect(sharers()).toEqual([`${B}|0|${B}|REV-1`])

		await reopen()

		expect(sharers()).toEqual([])
		expect(locations.getLocationCache(B)).toBeNull()
		expect(pending()).toBe(0)
	})

	it('a revoke whose key msgstore.db cannot queue still ends the share directly', async () => {
		receivedShare(B, B, 'REV-2')
		db.exec(
			'CREATE TEMP TRIGGER fail_location_cleanup_queue BEFORE INSERT ON main.engine_pending_location_cleanup ' +
				"BEGIN SELECT RAISE(ABORT, 'injected msgstore.db failure'); END"
		)

		await processMessage(revoke('R-2', { remoteJid: B }, { remoteJid: B, fromMe: true, id: 'REV-2' }), processContext())

		expect(sharers()).toEqual([])
		expect(locations.getLocationCache(B)).toBeNull()
		expect(pending()).toBe(0)
	})

	it('keeps one pending cleanup per key, merging a revoke limited to its author into a later delete of every share', async () => {
		receivedShare(GROUP, B, 'SAME')
		receivedShare(GROUP, C, 'SAME')
		failLocationDeletes()

		// C's revoke ends C's share only; the delete-for-me of the key ends every share of it.
		await processMessage(
			revoke('R-C', { remoteJid: GROUP, participant: C }, { remoteJid: GROUP, fromMe: true, id: 'SAME' }),
			processContext()
		)
		expect(pending()).toBe(1)
		backend.applyDeleteMessageForMe(GROUP, false, 'SAME')
		backend.applyDeleteMessageForMe(GROUP, false, 'SAME')

		expect(pending()).toBe(1)
		expect(sharers()).toHaveLength(2)

		await reopen()

		expect(sharers()).toEqual([])
		expect(locations.getLocationCache(B)).toBeNull()
		expect(locations.getLocationCache(C)).toBeNull()
		expect(pending()).toBe(0)
	})

	it('a pending revoke limited to its author ends only that author share', async () => {
		receivedShare(GROUP, B, 'ONLY-C')
		receivedShare(GROUP, C, 'ONLY-C')
		failLocationDeletes()

		await processMessage(
			revoke('R-C2', { remoteJid: GROUP, participant: C }, { remoteJid: GROUP, fromMe: true, id: 'ONLY-C' }),
			processContext()
		)
		expect(sharers()).toHaveLength(2)

		await reopen()

		expect(sharers()).toEqual([`${GROUP}|0|${B}|ONLY-C`])
		expect(locations.getLocationCache(C)).toBeNull()
		expect(locations.getLocationCache(B)).not.toBeNull()
		expect(pending()).toBe(0)
	})

	it('never drops a pending cleanup while location.db keeps failing across reopens', async () => {
		receivedShare(B, B, 'RETRY')
		failLocationDeletes()
		backend.applyDeleteMessageForMe(B, false, 'RETRY')

		for (let attempt = 0; attempt < 3; attempt++) {
			await reopen({ failing: true })
			expect(sharers()).toEqual([`${B}|0|${B}|RETRY`])
			expect(pending()).toBe(1)
		}

		await reopen()

		expect(sharers()).toEqual([])
		expect(pending()).toBe(0)
	})

	it('drains a large backlog in bounded steps: part at the open, the rest on later turns', async () => {
		const ids = Array.from({ length: 300 }, (_, index) => `BULK-${index}`)
		for (const id of ids) receivedShare(B, B, id)
		failLocationDeletes()
		for (const id of ids) backend.applyDeleteMessageForMe(B, false, id)
		expect(pending()).toBe(300)

		await reopen()

		const afterOpen = pending()
		expect(afterOpen).toBeGreaterThan(0)
		expect(afterOpen).toBeLessThan(300)
		for (let turn = 0; turn < 50 && pending() > 0; turn++) await new Promise<void>(resolve => setImmediate(resolve))

		expect(pending()).toBe(0)
		expect(sharers()).toEqual([])
		expect(locations.getLocationCache(B)).toBeNull()
	})
})
