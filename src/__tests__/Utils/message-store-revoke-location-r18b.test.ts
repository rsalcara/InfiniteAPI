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
	drainPendingLocationCleanups,
	endLocationSharesOnMessageDelete,
	LocationBackend
} from '../../Utils/multi-db-sqlite/location-backend'
import { MessageKeptDeletedError, MessageStoreBackend } from '../../Utils/multi-db-sqlite/message-store-backend'
import { MultiDbSqliteStore } from '../../Utils/multi-db-sqlite/store'
import type { SqliteDbLike } from '../../Utils/multi-db-sqlite/types'
import { OrphanQueue } from '../../Utils/orphan-queue'
import processMessage from '../../Utils/process-message'

/**
 * PR #53 re-audit of 7420c55c67, R18-L1/L2/L3: the location.db share a revoke
 * ends follows the message rows the mirror actually revoked, and a message of
 * another sender that shares the key id is not read as deleted. Every message
 * goes through processMessage on the production MultiDbSqliteStore, on the
 * driver INFINITEAPI_SQLITE_DRIVER selects.
 *
 * The app ends a received share from its deleted-messages notification, per
 * deleted message: the live-location observer reads the deleted message's
 * sender and stops that participant's share only when it is the share of the
 * deleted message (consumer 2.26.42.2 `AJJ.java:95-143`, `C1x`: `B5L()` at :134,
 * key check at :137, `C13W.A0A` at :138; `C13W.java:662-699`). The original
 * the revoke store deletes is the one it selected (`C252819r.java:576`, notified
 * at :701).
 */

const ME: Contact = { id: '5511999999999@s.whatsapp.net', name: 'me' }
const ME_LID = '100000000000009@lid'
const B = '5511911111111@s.whatsapp.net'
const B_USER = '5511911111111'
const B_LID_USER = '111111111111111'
const B_LID = `${B_LID_USER}@lid`
const C = '5511922222222@s.whatsapp.net'
const D = '5511944444444@s.whatsapp.net'
const E = '5511955555555@s.whatsapp.net'
const UNMAPPED_LID = '199999999999999@lid'
const BOT = '867051314767696555@bot'
const GROUP = '120363000000001@g.us'
const T = 1_770_000_000
const HOUR = 3600
const driver = process.env.INFINITEAPI_SQLITE_DRIVER ?? 'default'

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

/** A live location of `participant` in the group; `latitude` tells deliveries apart. */
const live = (participant: string, id: string, ts = T, latitude = -23.5): WAMessage =>
	({
		key: { remoteJid: GROUP, fromMe: false, participant, id },
		messageTimestamp: ts,
		message: { liveLocationMessage: { degreesLatitude: latitude, degreesLongitude: -46.6, sequenceNumber: 1 } }
	}) as WAMessage

const revoke = (id: string, stanza: WAMessageKey, wire: WAMessageKey, ts = T + 100, edit?: string): WAMessage =>
	({
		key: { remoteJid: GROUP, fromMe: false, ...stanza, id },
		messageTimestamp: ts,
		message: { protocolMessage: { type: proto.Message.ProtocolMessage.Type.REVOKE, key: wire } },
		...(edit ? { stanzaEdit: edit } : {})
	}) as WAMessage

/** `D`'s admin revoke (`edit="8"`) of the message of `participant`. */
const adminRevoke = (participant: string, id: string, ts = T + 100) =>
	revoke(
		`ADMIN-${participant}-${id}-${ts}`,
		{ participant: D },
		{ remoteJid: GROUP, fromMe: false, participant, id },
		ts,
		'8'
	)

/** The sender's own revoke of its message. */
const ownRevoke = (sender: string, id: string, ts = T + 100) =>
	revoke(`SELF-${id}-${ts}`, { participant: sender }, { remoteJid: GROUP, fromMe: true, id }, ts)

const verdictOf = (message: WAMessage) => (message as { revokeAuthorization?: unknown }).revokeAuthorization

describe(`live-location shares follow the rows a revoke revoked (R18-L1/L2/L3, ${driver})`, () => {
	let dir: string
	let store: MultiDbSqliteStore
	let db: SqliteDbLike
	let jidMap: JidMapBackend
	let backend: MessageStoreBackend
	let locations: LocationBackend
	let unsubscribe: () => void

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'revoke-location-r18b-'))
		store = new MultiDbSqliteStore({ sessionDir: dir })
		await store.open()
		db = store.handle('msgstore.db')
		jidMap = new JidMapBackend(db)
		backend = new MessageStoreBackend(db, jidMap)
		locations = new LocationBackend(store.handle('location.db'))
		// The socket wires the msgstore deletions to location.db the same way.
		unsubscribe = endLocationSharesOnMessageDelete(backend, locations)
	})

	afterEach(async () => {
		jest.restoreAllMocks()
		unsubscribe()
		store.close()
		await rm(dir, { recursive: true, force: true })
	})

	const context = () =>
		({
			shouldProcessHistoryMsg: false,
			placeholderResendCache: undefined,
			ev: { emit: () => true } as unknown as BaileysEventEmitter,
			creds: { ...initAuthCreds(), me: { id: ME.id, lid: ME_LID } as Contact },
			keyStore: {} as unknown as SignalKeyStoreWithTransaction,
			signalRepository: {
				lidMapping: {
					getPNForLID: async () => null,
					getKnownLIDForPN: async () => null,
					getLIDForPN: async () => {
						throw new Error('a revoke must never query the server for a LID')
					}
				}
			} as unknown as SignalRepositoryWithLIDStore,
			logger,
			options: {},
			getMessage: async () => undefined,
			orphanQueue: new OrphanQueue(logger),
			messageStoreBackend: backend,
			locationBackend: locations
		}) as Parameters<typeof processMessage>[1]

	/** The senders whose share of `id` is active, sorted. */
	const sharers = (id: string) =>
		locations
			.listLocationSharers()
			.filter(row => row.messageId === id)
			.map(row => row.remoteResource)
			.sort()
	/** Every row of `id` as [recorded sender, message_type], in row order. */
	const rows = (id: string) =>
		(
			db
				.prepare(
					"SELECT COALESCE(s.raw_string, '') AS sender, m.message_type FROM message m " +
						'LEFT JOIN jid s ON s._id = m.sender_jid_row_id WHERE m.key_id = ? ORDER BY m._id'
				)
				.all(id) as Array<{ sender: string; message_type: number }>
		).map(row => [row.sender, row.message_type])
	const recordGroupRow = (sender: string, id: string) =>
		backend.recordMessage({
			chatJid: GROUP,
			fromMe: false,
			keyId: id,
			senderJid: sender,
			timestamp: T,
			messageType: 16
		})
	/** The record gate for a message of `sender` under `id`: false when it records (upserting the row), else why it keeps it deleted. */
	const keptDeleted = (sender: string, id: string) => {
		try {
			recordGroupRow(sender, id)
			return false
		} catch (err) {
			if (err instanceof MessageKeptDeletedError) return err.reason
			throw err
		}
	}

	describe('R18-L1: a revoke ends the shares of the rows it revoked', () => {
		it("an admin revoke of B ends B's share and cache only; C's row, share and cache stay", async () => {
			const ctx = context()
			await processMessage(live(B, 'K'), ctx)
			await processMessage(live(C, 'K'), ctx)
			expect(sharers('K')).toEqual([B, C])

			const admin = adminRevoke(B, 'K')
			await processMessage(admin, ctx)

			expect(verdictOf(admin)).toEqual({ authorized: true, admin: true, basis: 'admin' })
			expect(rows('K')).toEqual([
				[B, 15],
				[C, 16]
			])
			expect(sharers('K')).toEqual([C])
			expect(locations.getLocationCache(B)).toBeNull()
			expect(locations.getLocationCache(C)).toEqual(expect.objectContaining({ latitude: -23.5 }))
			expect(backend.pendingLocationCleanups(10)).toEqual([])
		})

		it("our own device's revoke of B's message ends B's share only", async () => {
			const ctx = context()
			await processMessage(live(B, 'K'), ctx)
			await processMessage(live(C, 'K'), ctx)

			const own = revoke('OWN-R', { fromMe: true }, { remoteJid: GROUP, fromMe: false, participant: B, id: 'K' })
			await processMessage(own, ctx)

			expect(verdictOf(own)).toEqual({ authorized: true, admin: false, basis: 'own-identity' })
			expect(rows('K')).toEqual([
				[B, 15],
				[C, 16]
			])
			expect(sharers('K')).toEqual([C])
		})

		it("B's PN and LID rows are revoked together and both their shares end, never C's", async () => {
			jidMap.storeMapping(B_USER, B_LID_USER)
			const ctx = context()
			await processMessage(live(B, 'K'), ctx)
			await processMessage(live(B_LID, 'K'), ctx)
			await processMessage(live(C, 'K'), ctx)
			expect(sharers('K')).toEqual([B_LID, B, C].sort())

			await processMessage(adminRevoke(B, 'K'), ctx)

			expect(rows('K')).toEqual([
				[B, 15],
				[B_LID, 15],
				[C, 16]
			])
			expect(sharers('K')).toEqual([C])
		})

		it("a member's revoke of a bot's message ends the bot's share only", async () => {
			const ctx = context()
			await processMessage(live(C, 'K'), ctx)
			await processMessage(live(BOT, 'K'), ctx)

			const byD = revoke('BY-D', { participant: D }, { remoteJid: GROUP, fromMe: true, id: 'K' })
			await processMessage(byD, ctx)

			expect(verdictOf(byD)).toEqual({ authorized: true, admin: false, basis: 'bot-target' })
			expect(rows('K')).toEqual([
				[C, 16],
				[BOT, 15]
			])
			expect(sharers('K')).toEqual([C])
		})

		it('a revoke the drop rules keep (old, terminal), or whose author has no row, ends no share', async () => {
			const ctx = context()
			await processMessage(live(B, 'K'), ctx)
			await processMessage(live(C, 'K'), ctx)

			// revoke-drop-old: more than 72 h after the message.
			await processMessage(adminRevoke(B, 'K', T + 72 * HOUR + 1), ctx)
			// Two senders hold the key and the named participant has no row of it.
			await processMessage(adminRevoke(E, 'K'), ctx)
			expect(rows('K')).toEqual([
				[B, 16],
				[C, 16]
			])
			expect(sharers('K')).toEqual([B, C])

			await processMessage(ownRevoke(B, 'K'), ctx)
			expect(sharers('K')).toEqual([C])
			// revoke-drop-terminal: B's row is revoked already.
			await processMessage(adminRevoke(B, 'K', T + 200), ctx)
			expect(rows('K')).toEqual([
				[B, 15],
				[C, 16]
			])
			expect(sharers('K')).toEqual([C])
		})

		it('a revoke whose key the mirror holds no row of still ends the share at once', async () => {
			const ctx = context()
			// A transient msgstore failure: the share is written, the row is not.
			jest.spyOn(backend, 'recordMessage').mockImplementationOnce(() => {
				throw new Error('injected transient msgstore write failure')
			})
			await processMessage(live(B, 'K'), ctx)
			expect(rows('K')).toEqual([])
			expect(sharers('K')).toEqual([B])

			await processMessage(adminRevoke(B, 'K'), ctx)
			expect(sharers('K')).toEqual([])
		})
	})

	describe("R18-L2: another sender's revoked row does not delete C's message", () => {
		it("C delivered again after B's revoke records its message and its location", async () => {
			const ctx = context()
			await processMessage(live(B, 'K'), ctx)
			await processMessage(live(C, 'K'), ctx)
			await processMessage(adminRevoke(B, 'K'), ctx)

			await processMessage(live(C, 'K', T + 5, -10), ctx)

			// The record gate: C's own message is not deleted; B's stays deleted.
			expect(keptDeleted(C, 'K')).toBe(false)
			expect(keptDeleted(B, 'K')).toBe('revoked')
			// The location gate: the re-delivery wrote C's location.
			expect(locations.getLocationCache(C)).toEqual(expect.objectContaining({ latitude: -10 }))
			expect(sharers('K')).toEqual([C])
			expect(rows('K')).toEqual([
				[B, 15],
				[C, 16]
			])
		})

		it("B delivered again stays deleted and ends B's share only, never C's", async () => {
			const ctx = context()
			await processMessage(live(B, 'K'), ctx)
			await processMessage(live(C, 'K'), ctx)
			await processMessage(adminRevoke(B, 'K'), ctx)

			await processMessage(live(B, 'K', T + 5, -10), ctx)

			expect(rows('K')).toEqual([
				[B, 15],
				[C, 16]
			])
			expect(sharers('K')).toEqual([C])
			expect(locations.getLocationCache(B)).toBeNull()
			expect(locations.getLocationCache(C)).toEqual(expect.objectContaining({ latitude: -23.5 }))
		})

		it("the same sender's PN and LID forms stay deleted, also when no pair is known", async () => {
			jidMap.storeMapping(B_USER, B_LID_USER)
			const ctx = context()
			await processMessage(live(B, 'K'), ctx)
			await processMessage(live(C, 'K'), ctx)
			await processMessage(adminRevoke(B, 'K'), ctx)

			// The mapped LID of B: the same sender.
			await processMessage(live(B_LID, 'K', T + 5, -10), ctx)
			expect(rows('K')).toEqual([
				[B, 15],
				[C, 16]
			])
			expect(sharers('K')).toEqual([C])
			expect(keptDeleted(B_LID, 'K')).toBe('revoked')
			// B's LID is known, so another LID is provably another sender.
			expect(keptDeleted(UNMAPPED_LID, 'K')).toBe(false)

			// E has no known pair: a LID without one either may be E, and stays deleted.
			await processMessage(live(E, 'K2'), ctx)
			await processMessage(live(C, 'K2'), ctx)
			await processMessage(adminRevoke(E, 'K2'), ctx)
			expect(sharers('K2')).toEqual([C])
			expect(keptDeleted(UNMAPPED_LID, 'K2')).toBe('revoked')
			expect(keptDeleted(C, 'K2')).toBe(false)
		})

		it('a revoked row recorded without a sender keeps every sender of the key deleted', async () => {
			backend.recordMessage({
				chatJid: GROUP,
				fromMe: false,
				keyId: 'K',
				senderJid: null,
				timestamp: T,
				messageType: 0
			})
			const ctx = context()
			await processMessage(adminRevoke(B, 'K'), ctx)
			expect(rows('K')).toEqual([['', 15]])

			expect(keptDeleted(C, 'K')).toBe('revoked')
			await processMessage(live(C, 'K'), ctx)
			expect(sharers('K')).toEqual([])
		})
	})

	describe('R18-L3: the orphan replay ends the share its revoke selects', () => {
		/** The next msgstore record fails once: processMessage still writes location.db (best effort). */
		const failNextRecord = () =>
			jest.spyOn(backend, 'recordMessage').mockImplementationOnce(() => {
				throw new Error('injected transient msgstore write failure')
			})

		it("ends the share a failed first record left, once the re-delivery replays B's revoke", async () => {
			const ctx = context()
			const queued = ownRevoke(B, 'K')
			await processMessage(queued, ctx)
			expect(rows('K')).toEqual([])

			failNextRecord()
			await processMessage(live(B, 'K'), ctx)
			expect(rows('K')).toEqual([])
			expect(sharers('K')).toEqual([B])

			await processMessage(live(B, 'K'), ctx)

			expect(verdictOf(queued)).toEqual({ authorized: true, admin: false, basis: 'target-sender' })
			expect(rows('K')).toEqual([[B, 15]])
			expect(sharers('K')).toEqual([])
			expect(locations.getLocationCache(B)).toBeNull()
			expect(backend.pendingLocationCleanups(10)).toEqual([])
		})

		/** B's revoke queued, then B's and C's live locations with failed records: two shares, no row. */
		const queuedRevokeWithTwoShares = async (ctx: Parameters<typeof processMessage>[1]) => {
			await processMessage(ownRevoke(B, 'K'), ctx)
			// A recorded C would drain B's revoke (the queue is keyed by chat and id).
			failNextRecord()
			await processMessage(live(B, 'K'), ctx)
			failNextRecord()
			await processMessage(live(C, 'K'), ctx)
			expect(rows('K')).toEqual([])
			expect(sharers('K')).toEqual([B, C])
		}

		it("ends B's share only, when C shares the key id", async () => {
			const ctx = context()
			await queuedRevokeWithTwoShares(ctx)

			await processMessage(live(B, 'K'), ctx)

			expect(rows('K')).toEqual([[B, 15]])
			expect(sharers('K')).toEqual([C])
			expect(locations.getLocationCache(C)).toEqual(expect.objectContaining({ latitude: -23.5 }))
		})

		it('keeps the cleanup queued while location.db fails, and the next drain ends it', async () => {
			const ctx = context()
			await queuedRevokeWithTwoShares(ctx)

			const failing = jest.spyOn(locations, 'endDeletedMessagesLocationShares').mockImplementation(() => {
				throw new Error('injected location.db failure')
			})
			await processMessage(live(B, 'K'), ctx)
			failing.mockRestore()

			expect(rows('K')).toEqual([[B, 15]])
			expect(sharers('K')).toEqual([B, C])
			const pending = backend.pendingLocationCleanup(GROUP, false, 'K')
			expect(pending?.remoteResources).toEqual(expect.arrayContaining([B]))
			expect(pending?.remoteResources).not.toContain(C)

			drainPendingLocationCleanups(backend, locations)
			expect(sharers('K')).toEqual([C])
			expect(backend.pendingLocationCleanups(10)).toEqual([])
		})
	})
})
