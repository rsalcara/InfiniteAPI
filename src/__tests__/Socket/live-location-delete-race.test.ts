/* eslint-disable @typescript-eslint/no-explicit-any */
import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { proto } from '../../../WAProto/index.js'
import type {
	BaileysEventEmitter,
	Contact,
	SignalKeyStore,
	SignalKeyStoreWithTransaction,
	SignalRepositoryWithLIDStore,
	SocketConfig,
	WAMessage
} from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import { JidMapBackend } from '../../Utils/multi-db-sqlite/lid-mapping-backend'
import { endLocationSharesOnMessageDelete, LocationBackend } from '../../Utils/multi-db-sqlite/location-backend'
import { MessageStoreBackend } from '../../Utils/multi-db-sqlite/message-store-backend'
import { MultiDbSqliteStore } from '../../Utils/multi-db-sqlite/store'
import type { SqliteDbLike } from '../../Utils/multi-db-sqlite/types'
import { OrphanQueue } from '../../Utils/orphan-queue'
import processMessage from '../../Utils/process-message'

/**
 * PR #53 audit L-01: a live-location share must not be recorded for a message
 * deleted while the send (or the receive) awaited. Sequence: relay of the live
 * location, pause in the sender-key distribution, delete-for-me of the exact
 * key commits its tombstone (the deletion observer sees no location row yet),
 * the send resumes. Runs through the production MultiDbSqliteStore on the
 * driver INFINITEAPI_SQLITE_DRIVER selects.
 */

const ownPn = '5511000000001@s.whatsapp.net'
const ownLid = '100000000000001@lid'
const remotePn = '5511000000002@s.whatsapp.net'
const remoteLid = '100000000000002@lid'
const T = 1_770_000_000
const driver = process.env.INFINITEAPI_SQLITE_DRIVER ?? 'default'

const makeLogger = () => {
	const logger: any = {
		level: 'silent',
		child: () => logger,
		trace: jest.fn(),
		debug: jest.fn(),
		info: jest.fn(),
		warn: jest.fn(),
		error: jest.fn(),
		fatal: jest.fn()
	}
	return logger
}

const makeKeys = (): SignalKeyStore => {
	const records = new Map<string, Record<string, unknown>>()
	return {
		get: async (type: string, ids: string[]) => {
			const values = records.get(type) || {}
			return Object.fromEntries(ids.map(id => [id, values[id]]))
		},
		set: async (data: Record<string, Record<string, unknown>>) => {
			for (const [type, values] of Object.entries(data)) {
				const current = records.get(type) || {}
				for (const [id, value] of Object.entries(values)) {
					if (value === null) delete current[id]
					else current[id] = value
				}

				records.set(type, current)
			}
		},
		transaction: async (work: () => Promise<unknown>) => work()
	} as unknown as SignalKeyStore
}

/** The lower socket layers the send path uses, as in messages-send.stanza-assembly.test.ts. */
const makeFakeSocket = (logger: any, onSendNode: (node: any) => void | Promise<void>) => {
	const sent: any[] = []
	const endHandlers: Array<() => void | Promise<void>> = []
	const mapping = {
		getLIDForPN: async (jid: string) =>
			jid.startsWith('5511000000001') ? ownLid : jid.startsWith('5511000000002') ? remoteLid : null,
		getKnownLIDForPN: async (jid: string) =>
			jid.startsWith('5511000000001') ? ownLid : jid.startsWith('5511000000002') ? remoteLid : null,
		getPNForLID: async (jid: string) =>
			jid.startsWith('100000000000001') ? ownPn : jid.startsWith('100000000000002') ? remotePn : null,
		getKnownPNForLID: async (jid: string) =>
			jid.startsWith('100000000000001') ? ownPn : jid.startsWith('100000000000002') ? remotePn : null,
		getLIDsForPNs: async (jids: string[]) =>
			jids.map(jid => ({ pn: jid, lid: jid.startsWith('5511000000001') ? ownLid : remoteLid })),
		storeLIDPNMappings: async () => undefined
	}
	const signalRepository = {
		lidMapping: mapping,
		validateSession: async () => ({ exists: true }),
		encryptMessage: async ({ jid }: { jid: string }) => ({
			type: 'pkmsg' as const,
			ciphertext: Buffer.from(`ciphertext:${jid}`)
		}),
		encryptGroupMessage: async () => ({ ciphertext: new Uint8Array(), senderKeyDistributionMessage: new Uint8Array() }),
		jidToSignalProtocolAddress: (jid: string) => jid,
		getSessionInfo: async () => null,
		injectE2ESession: async () => undefined,
		deleteSession: async () => undefined,
		migrateSession: async () => ({ migrated: 0, skipped: 0, total: 0 })
	} as any
	// Live-location initiation is an official-primary-only operation: device 0.
	const authState = { creds: { me: { id: ownPn, lid: ownLid } }, keys: makeKeys() }
	const sock = {
		ev: new EventEmitter(),
		authState,
		signalRepository,
		messageMutex: { mutex: async <T>(work: () => Promise<T>) => work() },
		sessionActivityTracker: { recordActivity: () => undefined },
		upsertMessage: async () => undefined,
		fetchStartChatTrustSignals: undefined,
		query: async () => ({ tag: 'iq', attrs: {}, content: [] }),
		fetchPrivacySettings: async () => ({ readreceipts: 'all' }),
		fetchAccountReachoutTimelock: async () => undefined,
		fetchNewChatMessageCap: async () => undefined,
		groupMetadata: async () => ({ participants: [] }),
		groupToggleEphemeral: async () => undefined,
		registerSocketDrainHandler: () => undefined,
		registerSocketEndHandler: (handler: () => void | Promise<void>) => endHandlers.push(handler),
		runWithSocketOperation: async <T>(operation: () => Promise<T> | T) => operation(),
		executeUSyncQuery: async (query: any) => ({
			list: query.users.flatMap((user: any) =>
				user.id ? [{ id: user.id, devices: { deviceList: [{ id: 0, keyIndex: 1 }] } }] : []
			)
		}),
		sendNode: async (node: any) => {
			sent.push(node)
			await onSendNode(node)
		},
		generateMessageTag: () => 'tag-1',
		end: async () => {
			for (const handler of endHandlers) await handler()
		}
	}
	void logger
	return { sock, sent }
}

const makeConfig = (auth: any, multiDbStore: MultiDbSqliteStore, logger: any): SocketConfig =>
	({
		transportProfile: 'web',
		coldOutboundMode: 'legacy',
		waWebSocketUrl: 'wss://web.whatsapp.com/ws',
		connectTimeoutMs: 5_000,
		defaultQueryTimeoutMs: 5_000,
		keepAliveIntervalMs: 30_000,
		logger,
		version: [2, 3000, 1044296537],
		versionCheckIntervalMs: 0,
		browser: ['InfiniteAPI', 'Chrome', '1.0.0'],
		emitOwnEvents: false,
		customUploadHosts: [],
		retryRequestDelayMs: 0,
		maxMsgRetryCount: 3,
		auth,
		shouldSyncHistoryMessage: () => false,
		transactionOpts: { maxCommitRetries: 3, delayBetweenTriesMs: 10 },
		markOnlineOnConnect: false,
		countryCode: '55',
		syncFullHistory: false,
		fireInitQueries: false,
		generateHighQualityLinkPreview: false,
		linkPreviewImageThumbnailWidth: 100,
		options: {},
		enableAutoSessionRecreation: false,
		enableRecentMessageCache: false,
		enableCTWARecovery: false,
		enableInteractiveMessages: false,
		clearRoutingInfoOnStart: false,
		shouldIgnoreJid: () => false,
		patchMessageBeforeSending: (message: any) => message,
		appStateMacVerification: { patch: false, snapshot: false },
		getMessage: async () => undefined,
		cachedGroupMetadata: async () => undefined,
		makeSignalRepository: () => ({}) as any,
		multiDbStore
	}) as unknown as SocketConfig

let activeFakeSocket: any
jest.unstable_mockModule('../../Socket/newsletter.js', () => ({
	makeNewsletterSocket: () => activeFakeSocket
}))

const { makeMessagesSocket } = await import('../../Socket/messages-send.js')

describe(`live-location share against a concurrent delete-for-me (${driver})`, () => {
	let dir: string
	let store: MultiDbSqliteStore
	let db: SqliteDbLike
	let backend: MessageStoreBackend
	let locations: LocationBackend
	let unsubscribe: () => void

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'live-location-delete-race-'))
		store = new MultiDbSqliteStore({ sessionDir: dir })
		await store.open()
		db = store.handle('msgstore.db')
		// The chats-layer side: the msgstore deletions and their location.db observer.
		backend = new MessageStoreBackend(db, new JidMapBackend(db))
		locations = new LocationBackend(store.handle('location.db'))
		unsubscribe = endLocationSharesOnMessageDelete(backend, locations)
	})

	afterEach(async () => {
		unsubscribe()
		store.close()
		await rm(dir, { recursive: true, force: true })
	})

	const sharersOf = (messageId: string) => locations.listLocationSharers().filter(row => row.messageId === messageId)

	/** A socket whose `pauseOn` stanza waits for `release()`; `paused` resolves with the relayed message id. */
	const pausingSocket = (pauseOn: (node: any) => boolean) => {
		const logger = makeLogger()
		let release!: () => void
		let markPaused!: (messageId: string) => void
		const blocker = new Promise<void>(resolve => {
			release = resolve
		})
		const paused = new Promise<string>(resolve => {
			markPaused = resolve
		})
		let pausedOnce = false
		const fake = makeFakeSocket(logger, async node => {
			if (!pausedOnce && pauseOn(node)) {
				pausedOnce = true
				const relayed = fake.sent.find(sentNode => sentNode.tag === 'message')
				markPaused(relayed?.attrs.id)
				await blocker
			}
		})
		activeFakeSocket = fake.sock
		const socket = makeMessagesSocket(makeConfig(fake.sock.authState, store, logger) as any)
		return { socket, logger, release: () => release(), paused, fake }
	}

	const isKeyDistribution = (node: any) => node.tag === 'notification' && node.attrs.type === 'location'
	const isMessageStanza = (node: any) => node.tag === 'message'

	it('records no share nor cache for a message deleted for me during the sender-key distribution', async () => {
		const { socket, logger, release, paused } = pausingSocket(isKeyDistribution)
		try {
			const send = socket.sendLiveLocation(remotePn, { degreesLatitude: -23.5505, degreesLongitude: -46.6333 })
			const messageId = await paused
			expect(messageId).toBeTruthy()

			backend.applyDeleteMessageForMe(remotePn, true, messageId)
			release()

			const sent = await send
			expect(sent.key.id).toBe(messageId)
			expect(sharersOf(messageId)).toEqual([])
			expect(locations.getLocationCache(ownPn)).toBeNull()
			expect(logger.info).toHaveBeenCalledWith(
				expect.objectContaining({ msgId: messageId, stage: 'post-relay-location-share' }),
				expect.any(String)
			)
		} finally {
			await socket.end(new Error('test completed'))
		}
	})

	it('records no share for a message deleted for me before its relay finished', async () => {
		const { socket, release, paused } = pausingSocket(isMessageStanza)
		try {
			const send = socket.sendLiveLocation(remotePn, { degreesLatitude: -23.5505, degreesLongitude: -46.6333 })
			const messageId = await paused

			backend.applyDeleteMessageForMe(remotePn, true, messageId)
			release()

			await expect(send).resolves.toMatchObject({ key: { id: messageId } })
			expect(sharersOf(messageId)).toEqual([])
			expect(locations.getLocationCache(ownPn)).toBeNull()
		} finally {
			await socket.end(new Error('test completed'))
		}
	})

	it('keeps the share of a repeated send whose message was not deleted', async () => {
		const first = pausingSocket(() => false)
		let kept: string
		try {
			kept = (await first.socket.sendLiveLocation(remotePn, { degreesLatitude: 1, degreesLongitude: 2 })).key.id!
			expect(sharersOf(kept)).toEqual([
				expect.objectContaining({ remoteJid: remotePn, fromMe: 1, remoteResource: remotePn })
			])
		} finally {
			await first.socket.end(new Error('test completed'))
		}

		const second = pausingSocket(isKeyDistribution)
		try {
			const send = second.socket.sendLiveLocation(remotePn, { degreesLatitude: 3, degreesLongitude: 4 })
			const deleted = await second.paused
			expect(deleted).not.toBe(kept)
			backend.applyDeleteMessageForMe(remotePn, true, deleted)
			second.release()
			await send

			expect(sharersOf(deleted)).toEqual([])
			expect(sharersOf(kept)).toHaveLength(1)
			expect(locations.getLocationCache(ownPn)).toMatchObject({ latitude: 1, longitude: 2 })
		} finally {
			await second.socket.end(new Error('test completed'))
		}
	})
})

describe(`received live-location share against a concurrent delete-for-me (${driver})`, () => {
	const ME: Contact = { id: '5511999999999@s.whatsapp.net', name: 'me' }
	const ME_LID = '100000000000009@lid'
	const B = '5511911111111@s.whatsapp.net'
	const B_LID = '111111111111111@lid'
	let dir: string
	let store: MultiDbSqliteStore
	let backend: MessageStoreBackend
	let locations: LocationBackend
	let unsubscribe: () => void

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'live-location-receive-race-'))
		store = new MultiDbSqliteStore({ sessionDir: dir })
		await store.open()
		const db = store.handle('msgstore.db')
		backend = new MessageStoreBackend(db, new JidMapBackend(db))
		locations = new LocationBackend(store.handle('location.db'))
		unsubscribe = endLocationSharesOnMessageDelete(backend, locations)
	})

	afterEach(async () => {
		unsubscribe()
		store.close()
		await rm(dir, { recursive: true, force: true })
	})

	it('records no share nor cache when the message is deleted for me while its queued dependents replay', async () => {
		const logger = makeLogger()
		const orphanQueue = new OrphanQueue(logger)
		const key = { remoteJid: B, fromMe: false, id: 'RECV-1' }
		// A queued event response for this message: its replay awaits a LID lookup,
		// during which the app-state delete-for-me of the message commits.
		orphanQueue.enqueue(key, 'event-response', {
			key: { remoteJid: B, fromMe: false, id: 'RESP-1' },
			message: { encEventResponseMessage: { eventCreationMessageKey: { remoteJid: B_LID, id: 'RECV-1' } } }
		} as WAMessage)
		const ctx = {
			shouldProcessHistoryMsg: false,
			placeholderResendCache: undefined,
			ev: { emit: () => true } as unknown as BaileysEventEmitter,
			creds: { ...initAuthCreds(), me: { id: ME.id, lid: ME_LID } as Contact },
			keyStore: {} as unknown as SignalKeyStoreWithTransaction,
			signalRepository: {
				lidMapping: {
					getPNForLID: async () => {
						backend.applyDeleteMessageForMe(B, false, 'RECV-1')
						return null
					},
					getKnownLIDForPN: async () => null,
					getLIDForPN: async () => null
				}
			} as unknown as SignalRepositoryWithLIDStore,
			logger,
			options: {},
			getMessage: async () => undefined,
			orphanQueue,
			messageStoreBackend: backend,
			locationBackend: locations
		} as Parameters<typeof processMessage>[1]

		await processMessage(
			{
				key,
				messageTimestamp: T,
				message: { liveLocationMessage: { degreesLatitude: -23.5, degreesLongitude: -46.6, sequenceNumber: 1 } }
			} as WAMessage,
			ctx
		)

		expect(locations.listLocationSharers()).toEqual([])
		expect(locations.getLocationCache(B)).toBeNull()
	})

	it('ends the share of an own live location that our device revoked while its send was paused', async () => {
		// Re-audit L-01b: the revoke arrives before the own message is recorded (it
		// is queued as an orphan and finds no share to end), the paused send then
		// writes its share, and the own record replays the revoke onto the row.
		const logger = makeLogger()
		const orphanQueue = new OrphanQueue(logger)
		const ctx = {
			shouldProcessHistoryMsg: false,
			placeholderResendCache: undefined,
			ev: { emit: () => true } as unknown as BaileysEventEmitter,
			creds: { ...initAuthCreds(), me: { id: ME.id, lid: ME_LID } as Contact },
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
			orphanQueue,
			messageStoreBackend: backend,
			locationBackend: locations
		} as Parameters<typeof processMessage>[1]

		await processMessage(
			{
				key: { remoteJid: B, fromMe: true, id: 'OWN-REVOKE-1' },
				messageTimestamp: T + 5,
				message: {
					protocolMessage: {
						type: proto.Message.ProtocolMessage.Type.REVOKE,
						key: { remoteJid: B, fromMe: true, id: 'OWN-LIVE-1' }
					}
				}
			} as WAMessage,
			ctx
		)
		// The paused send resumes: its share is written for the already revoked key.
		locations.upsertLocationSharer({
			remoteJid: B,
			fromMe: 1,
			remoteResource: B,
			expires: (T + 3600) * 1000,
			messageId: 'OWN-LIVE-1'
		})
		expect(locations.listLocationSharers()).toHaveLength(1)

		await processMessage(
			{
				key: { remoteJid: B, fromMe: true, id: 'OWN-LIVE-1' },
				messageTimestamp: T,
				message: { liveLocationMessage: { degreesLatitude: -23.5, degreesLongitude: -46.6, sequenceNumber: 1 } }
			} as WAMessage,
			ctx
		)

		expect(backend.getMessageByKeyId(B, true, 'OWN-LIVE-1')?.message_type).toBe(15)
		expect(locations.listLocationSharers()).toEqual([])
	})
})
