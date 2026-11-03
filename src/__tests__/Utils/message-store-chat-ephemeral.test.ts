import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import type {
	AuthenticationCreds,
	BaileysEventEmitter,
	BaileysEventMap,
	Contact,
	SignalKeyStoreWithTransaction,
	SignalRepositoryWithLIDStore,
	WAMessage
} from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import { wrapKeysWithJidMap } from '../../Utils/multi-db-sqlite/keys-with-jid-map'
import { JidMapBackend } from '../../Utils/multi-db-sqlite/lid-mapping-backend'
import { MessageStoreBackend } from '../../Utils/multi-db-sqlite/message-store-backend'
import { MultiDbSqliteStore } from '../../Utils/multi-db-sqlite/store'
import type { SqliteDbLike } from '../../Utils/multi-db-sqlite/types'
import processMessage from '../../Utils/process-message'

/**
 * The app takes a sync response only with a setting time at least as new as its own
 * (W4B 2.26.40.73 X/AnonymousClass197.java:83). The chat's setting lives in msgstore's
 * `chat.ephemeral_*`, in ms as the app keeps it, and is read across the chat's PN and LID
 * rows. Every case runs through the production store boundary on each available driver.
 */

const PN_USER = '5511988887777'
const LID_USER = '123456789012345'
const PN = `${PN_USER}@s.whatsapp.net`
const LID = `${LID_USER}@lid`
const ENVELOPE = 1_790_000_000
const NEWER = ENVELOPE - 100
const OLDER = ENVELOPE - 3600
const WEEK = 604800
const DAY = 86400

const drivers =
	Number(process.versions.node.split('.')[0]) >= 22
		? (['better-sqlite3', 'node:sqlite'] as const)
		: (['better-sqlite3'] as const)

const silent = P({ level: 'silent' })

describe.each(drivers)('chat disappearing setting in msgstore (%s)', driverName => {
	let db: SqliteDbLike
	let jidMap: JidMapBackend
	let backend: MessageStoreBackend
	let store: MultiDbSqliteStore
	let dir: string
	let previousDriver: string | undefined
	let chatUpdates: BaileysEventMap['chats.update'][]

	beforeEach(async () => {
		previousDriver = process.env.INFINITEAPI_SQLITE_DRIVER
		process.env.INFINITEAPI_SQLITE_DRIVER = driverName
		dir = await mkdtemp(join(tmpdir(), 'msgstore-chat-ephemeral-'))
		store = new MultiDbSqliteStore({ sessionDir: dir })
		await store.open()
		db = store.handle('msgstore.db')
		jidMap = new JidMapBackend(db)
		backend = new MessageStoreBackend(db, jidMap)
		chatUpdates = []
	})

	afterEach(async () => {
		store?.close()
		if (previousDriver === undefined) delete process.env.INFINITEAPI_SQLITE_DRIVER
		else process.env.INFINITEAPI_SQLITE_DRIVER = previousDriver
		if (dir) await rm(dir, { recursive: true, force: true })
	})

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

	const deliver = async (
		protocolMessage: proto.Message.IProtocolMessage,
		remoteJid = PN,
		messageTimestamp = ENVELOPE
	): Promise<void> => {
		const events = new EventEmitter() as unknown as BaileysEventEmitter
		events.on('chats.update', update => chatUpdates.push(update))
		const creds: AuthenticationCreds = {
			...initAuthCreds(),
			me: { id: '5511888888888@s.whatsapp.net', lid: '200000000000002@lid' } as Contact
		}
		const message: WAMessage = {
			key: { remoteJid, fromMe: false, id: `control-${chatUpdates.length}` },
			message: { protocolMessage },
			messageTimestamp
		}
		await processMessage(message, {
			shouldProcessHistoryMsg: false,
			placeholderResendCache: undefined,
			ev: events,
			creds,
			keyStore: {} as unknown as SignalKeyStoreWithTransaction,
			signalRepository: {
				lidMapping: { getPNForLID: async (jid: string) => jid }
			} as unknown as SignalRepositoryWithLIDStore,
			logger: silent,
			options: {},
			getMessage: async () => undefined,
			messageStoreBackend: backend
		})
	}

	const syncResponse = (settingSeconds: number, expiration = WEEK, afterReadDuration?: number) => ({
		type: proto.Message.ProtocolMessage.Type.EPHEMERAL_SYNC_RESPONSE,
		ephemeralExpiration: expiration,
		ephemeralSettingTimestamp: settingSeconds,
		afterReadDuration
	})

	const setting = (expiration = WEEK, afterReadDuration?: number) => ({
		type: proto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING,
		ephemeralExpiration: expiration,
		afterReadDuration
	})

	const stored = (jid: string) =>
		db
			.prepare(
				'SELECT c.ephemeral_expiration AS expiration, c.ephemeral_after_read_duration AS afterRead, ' +
					'c.ephemeral_setting_timestamp AS at FROM chat c JOIN jid j ON j._id = c.jid_row_id ' +
					'WHERE j.user = ? AND j.server = ?'
			)
			.get(...jid.split('@')) as { expiration: number; afterRead: number; at: number } | undefined

	it('keeps the setting in the chat row, in ms', async () => {
		await deliver(syncResponse(NEWER, WEEK, DAY))

		expect(stored(PN)).toEqual({ expiration: WEEK, afterRead: DAY, at: NEWER * 1000 })
		expect(chatUpdates).toEqual([
			[{ id: PN, ephemeralSettingTimestamp: NEWER, ephemeralExpiration: WEEK, afterReadDuration: DAY }]
		])
	})

	it('drops a late response older than the setting the chat holds', async () => {
		await deliver(syncResponse(NEWER, WEEK))
		await deliver(syncResponse(OLDER, DAY))

		expect(chatUpdates).toHaveLength(1)
		expect(stored(PN)).toEqual({ expiration: WEEK, afterRead: 0, at: NEWER * 1000 })
	})

	it('takes a response as new as the setting the chat holds, as the app', async () => {
		await deliver(syncResponse(NEWER, WEEK))
		await deliver(syncResponse(NEWER, DAY))

		expect(chatUpdates).toHaveLength(2)
		expect(stored(PN)?.expiration).toBe(DAY)
	})

	it('a newer response replaces an older one', async () => {
		await deliver(syncResponse(OLDER, DAY))
		await deliver(syncResponse(NEWER, WEEK))

		expect(chatUpdates).toHaveLength(2)
		expect(stored(PN)).toEqual({ expiration: WEEK, afterRead: 0, at: NEWER * 1000 })
	})

	it('a timer change holds against a late response about the previous one', async () => {
		await deliver(setting(DAY))
		await deliver(syncResponse(OLDER, WEEK))

		expect(chatUpdates).toHaveLength(1)
		expect(stored(PN)).toEqual({ expiration: DAY, afterRead: 0, at: ENVELOPE * 1000 })
	})

	it('a timer change turned off is kept as off', async () => {
		await deliver(setting(0))

		expect(stored(PN)).toEqual({ expiration: 0, afterRead: 0, at: ENVELOPE * 1000 })
	})

	it('reaches the setting held under the other form of the chat', async () => {
		await mapPair()
		await deliver(syncResponse(NEWER, WEEK), LID)
		await deliver(syncResponse(OLDER, DAY), PN)

		expect(chatUpdates).toHaveLength(1)
		expect(stored(PN)).toBeUndefined()
		expect(stored(LID)?.expiration).toBe(WEEK)
	})

	it('an old EPHEMERAL_SETTING still goes out, without undoing what the chat holds', async () => {
		await deliver(setting(WEEK))
		await deliver(setting(DAY), PN, ENVELOPE - 3600)

		expect(chatUpdates).toHaveLength(2)
		expect(stored(PN)).toEqual({ expiration: WEEK, afterRead: 0, at: ENVELOPE * 1000 })
	})

	it('a store failure does not lose the timer', async () => {
		const failing = jest.spyOn(backend, 'applyChatEphemeralSetting').mockImplementation(() => {
			throw new Error('disk')
		})

		await deliver(syncResponse(NEWER, WEEK))

		expect(failing).toHaveBeenCalled()
		expect(chatUpdates).toHaveLength(1)
	})
})
