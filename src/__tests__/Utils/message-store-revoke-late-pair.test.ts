import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { proto } from '../../../WAProto/index.js'
import type { LIDMappingStore } from '../../Signal/lid-mapping'
import type {
	BaileysEventEmitter,
	Contact,
	SignalKeyStoreWithTransaction,
	SignalRepositoryWithLIDStore,
	WAMessage
} from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import type { ILogger } from '../../Utils/logger'
import { createLIDMappingStoreWithSqlite } from '../../Utils/multi-db-sqlite/factories'
import { wrapKeysWithJidMap } from '../../Utils/multi-db-sqlite/keys-with-jid-map'
import { JidMapBackend } from '../../Utils/multi-db-sqlite/lid-mapping-backend'
import { endLocationSharesOnMessageDelete, LocationBackend } from '../../Utils/multi-db-sqlite/location-backend'
import * as backendModule from '../../Utils/multi-db-sqlite/message-store-backend'
import {
	type DeletedMessageKey,
	MessageKeptDeletedError,
	MessageStoreBackend
} from '../../Utils/multi-db-sqlite/message-store-backend'
import { MultiDbSqliteStore } from '../../Utils/multi-db-sqlite/store'
import type { SqliteDbLike, SqliteStatementLike } from '../../Utils/multi-db-sqlite/types'
import { OrphanQueue } from '../../Utils/orphan-queue'
import processMessage, { mirrorHistoryMessagesToStore } from '../../Utils/process-message'

/**
 * PR #53 re-audit N1: a 1:1 conversation stored under its PN and its LID form,
 * a revoke applied before `jid_map` knew the pair, and the pair learned later.
 * - R1: the key is revoked under one form and a copy is recorded under the
 *   other (a history re-import): the copy keeps its content.
 * - R2: the revoke finds the key under neither form it can see (the mirror holds
 *   it only under the other form): nothing is revoked.
 * Once the pair is learned the app holds one chat for both forms (consumer
 * 2.26.42.2 `C463123p.java:194-226`, `C09690cU.java:95-106,132-141`), so the
 * copy is the revoked message. Every case runs on each available SQLite driver
 * through the production MultiDbSqliteStore and processMessage, with pairs
 * written by LIDMappingStore over `jid_map` and announced through
 * `lid-mapping.committed`, and location.db wired as the socket wires it.
 */

const PN_USER = '5511988887777'
const LID_USER = '123456789012345'
const PN = `${PN_USER}@s.whatsapp.net`
const LID = `${LID_USER}@lid`
const OTHER_PN_USER = '5511977776666'
const OTHER_LID_USER = '987654321098765'
const OTHER_LID = `${OTHER_LID_USER}@lid`
const ME: Contact = { id: '5511999999999@s.whatsapp.net', name: 'me' }
const QUEUE = 'engine_delete_tombstone_alias_queue'
const UNMATCHED = 'engine_unmatched_revoke'
const T = 1_770_000_000
const HOUR = 3600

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

/** The key store under the jid_map wrapper: lid-mapping reads and writes never reach it here. */
const innerKeys = () =>
	({
		get: async () => ({}),
		set: async () => {},
		isInTransaction: () => false,
		transaction: async <T>(work: () => Promise<T>) => work()
	}) as unknown as SignalKeyStoreWithTransaction

type LearnedPairWiring = (messageStore: MessageStoreBackend, ev: BaileysEventEmitter, logger?: ILogger) => () => void
/** The wiring `src/Socket/chats.ts` applies to the socket's backend. */
const wireLearnedPairs = (backendModule as unknown as { reconcileTombstonesOnLearnedPairs?: LearnedPairWiring })
	.reconcileTombstonesOnLearnedPairs

const text = (chat: string, id: string, ts = T, fromMe = false): WAMessage =>
	({
		key: { remoteJid: chat, fromMe, id },
		messageTimestamp: ts,
		message: { conversation: `content ${id}` }
	}) as WAMessage

const liveLocation = (chat: string, id: string, ts = T): WAMessage =>
	({
		key: { remoteJid: chat, fromMe: false, id },
		messageTimestamp: ts,
		message: { liveLocationMessage: { degreesLatitude: -23.5, degreesLongitude: -46.6, sequenceNumber: 1 } }
	}) as WAMessage

/** The peer's revoke of its own message `id` in the 1:1 chat `chat`. */
const peerRevoke = (chat: string, id: string, ts = T + 60): WAMessage =>
	({
		key: { remoteJid: chat, fromMe: false, id: `RV-${id}-${ts}` },
		messageTimestamp: ts,
		message: {
			protocolMessage: { type: proto.Message.ProtocolMessage.Type.REVOKE, key: { remoteJid: chat, fromMe: true, id } }
		}
	}) as WAMessage

/** Our own device's revoke of our message `id` in `chat`. */
const ownRevoke = (chat: string, id: string, ts = T + 60): WAMessage =>
	({
		key: { remoteJid: chat, fromMe: true, id: `ORV-${id}-${ts}` },
		messageTimestamp: ts,
		message: {
			protocolMessage: { type: proto.Message.ProtocolMessage.Type.REVOKE, key: { remoteJid: chat, fromMe: true, id } }
		}
	}) as WAMessage

/**
 * The `remote_resource` forms of the peer's share whose row was recorded with
 * `sender` (the recorded jid, its other PN/LID form, each with its hosted form):
 * the share a revoke of that row ends (re-audit F54-03).
 */
const peerShares = (sender: string) =>
	sender === LID
		? [LID, PN, `${LID_USER}@hosted.lid`, `${PN_USER}@hosted`]
		: [PN, LID, `${PN_USER}@hosted`, `${LID_USER}@hosted.lid`]

const verdictOf = (message: WAMessage) => (message as { revokeAuthorization?: unknown }).revokeAuthorization

describe.each(drivers)('msgstore revoke and a PN/LID pair learned later (%s)', driverName => {
	let dir: string
	let previousDriver: string | undefined
	let store: MultiDbSqliteStore
	let db: SqliteDbLike
	let jidMap: JidMapBackend
	let backend: MessageStoreBackend
	let lidMapping: LIDMappingStore
	let locations: LocationBackend
	let ev: BaileysEventEmitter
	let unwire: (() => void) | undefined
	let unwireLocations: (() => void) | undefined
	let deleted: DeletedMessageKey[]
	/** What the consumer's getMessage returns (the platform's own store). */
	let originals: Map<string, WAMessage>

	/** Opens the production store and wires it as the socket does (socket.ts + chats.ts). */
	const open = async () => {
		store = new MultiDbSqliteStore({ sessionDir: dir })
		await store.open()
		db = store.handle('msgstore.db')
		jidMap = new JidMapBackend(db)
		backend = new MessageStoreBackend(db, jidMap)
		locations = new LocationBackend(store.handle('location.db'))
		ev = new EventEmitter() as unknown as BaileysEventEmitter
		lidMapping = createLIDMappingStoreWithSqlite({ innerKeys: innerKeys(), store, logger })
		lidMapping.onMappingsCommitted(pairs => ev.emit('lid-mapping.committed', pairs))
		backend.onMessagesDeleted(keys => deleted.push(...keys))
		unwireLocations = endLocationSharesOnMessageDelete(backend, locations, logger)
		unwire = wireLearnedPairs?.(backend, ev, logger)
	}

	const close = async () => {
		unwire?.()
		unwireLocations?.()
		await lidMapping?.destroy()
		store?.close()
	}

	const reopen = async () => {
		await close()
		await open()
	}

	beforeEach(async () => {
		previousDriver = process.env.INFINITEAPI_SQLITE_DRIVER
		process.env.INFINITEAPI_SQLITE_DRIVER = driverName
		dir = await mkdtemp(join(tmpdir(), 'msgstore-revoke-late-pair-'))
		deleted = []
		originals = new Map()
		await open()
	})

	afterEach(async () => {
		await close()
		if (previousDriver === undefined) delete process.env.INFINITEAPI_SQLITE_DRIVER
		else process.env.INFINITEAPI_SQLITE_DRIVER = previousDriver
		if (dir) await rm(dir, { recursive: true, force: true })
	})

	const context = () =>
		({
			shouldProcessHistoryMsg: false,
			placeholderResendCache: undefined,
			ev: { emit: () => true } as unknown as BaileysEventEmitter,
			creds: { ...initAuthCreds(), me: { id: ME.id } as Contact },
			keyStore: {} as unknown as SignalKeyStoreWithTransaction,
			signalRepository: { lidMapping } as unknown as SignalRepositoryWithLIDStore,
			logger,
			options: {},
			getMessage: async (key: { id?: string | null }) => originals.get(key.id ?? '')?.message ?? undefined,
			orphanQueue: new OrphanQueue(logger),
			messageStoreBackend: backend,
			locationBackend: locations
		}) as unknown as Parameters<typeof processMessage>[1]

	/** Learns a pair through the production mapping store (jid_map write + lid-mapping.committed). */
	const learnPair = async (pnUser = PN_USER, lidUser = LID_USER) => {
		const result = await lidMapping.storeLIDPNMappings([{ lid: `${lidUser}@lid`, pn: `${pnUser}@s.whatsapp.net` }])
		expect(result.stored).toBe(1)
	}

	/** Writes the pair as LIDMappingStore writes it, without any commit announcement. */
	const writePairUnannounced = async (pnUser = PN_USER, lidUser = LID_USER) => {
		await wrapKeysWithJidMap(innerKeys(), jidMap).set({
			'lid-mapping': { [pnUser]: lidUser, [`${lidUser}_reverse`]: pnUser }
		})
	}

	const history = (messages: WAMessage[]) => mirrorHistoryMessagesToStore(messages, backend, logger)

	/** The record gate for a peer message `id` under `chat`. */
	const gate = (chat: string, id: string, fromMe = false) => {
		try {
			backend.recordMessage({
				chatJid: chat,
				fromMe,
				keyId: id,
				senderJid: fromMe ? null : chat,
				timestamp: T,
				messageType: 0,
				textData: 'again'
			})
			return 'recorded'
		} catch (err) {
			return err instanceof MessageKeptDeletedError ? `kept:${err.reason}` : String(err)
		}
	}

	/** Every stored row of a key as `chat type text`, by chat text. */
	const rowsOf = (keyId: string) =>
		(
			db
				.prepare(
					'SELECT j.raw_string AS chat, m.message_type AS type, m.text_data AS text FROM message m ' +
						'JOIN chat c ON c._id = m.chat_row_id JOIN jid j ON j._id = c.jid_row_id WHERE m.key_id = ? ' +
						'ORDER BY j.raw_string'
				)
				.all(keyId) as Array<{ chat: string; type: number; text: string | null }>
		).map(row => `${row.chat} ${row.type} ${row.text}`)

	const rowIdOf = (keyId: string, chat: string) =>
		(
			db
				.prepare(
					'SELECT m._id FROM message m JOIN chat c ON c._id = m.chat_row_id JOIN jid j ON j._id = c.jid_row_id ' +
						'WHERE j.raw_string = ? AND m.key_id = ?'
				)
				.get(chat, keyId) as { _id: number }
		)._id

	const revokedOf = (rowId: number) =>
		db
			.prepare(
				'SELECT revoked_key_id, admin_jid_row_id, revoke_timestamp FROM message_revoked WHERE message_row_id = ?'
			)
			.get(rowId) as { revoked_key_id: string; admin_jid_row_id: number | null; revoke_timestamp: number } | undefined

	const count = (sql: string, ...params: unknown[]) => (db.prepare(sql).get(...params) as { count: number }).count

	const sharers = (id: string) =>
		locations
			.listLocationSharers()
			.filter(row => row.messageId === id)
			.map(row => row.remoteJid)
			.sort()

	describe('R1: a key revoked under one form, its copy recorded under the other before the pair', () => {
		it.each([
			['under PN, the copy under LID', PN, LID],
			['under LID, the copy under PN', LID, PN]
		])('revokes the copy once the pair is learned (revoked %s)', async (_name, revokedChat, copyChat) => {
			const ctx = context()
			await processMessage(text(revokedChat, 'K1'), ctx)
			const revoke = peerRevoke(revokedChat, 'K1')
			await processMessage(revoke, ctx)
			expect(verdictOf(revoke)).toEqual({ authorized: true, admin: false, basis: 'one-to-one' })
			expect(rowsOf('K1')).toEqual([`${revokedChat} 15 null`])

			// Before the pair is known the other form does not see the revoked row: the
			// re-import is recorded (unchanged behaviour), and its upsert keeps a secret.
			await expect(history([text(copyChat, 'K1')])).resolves.toEqual({ stored: 1, failed: 0, keptDeleted: 0 })
			const copyId = backend.recordMessage({
				chatJid: copyChat,
				fromMe: false,
				keyId: 'K1',
				senderJid: copyChat,
				timestamp: T,
				messageType: 0,
				textData: 'content K1',
				messageSecret: Buffer.alloc(32, 7)
			})
			expect(rowsOf('K1')).toEqual([
				`${LID} ${revokedChat === LID ? '15 null' : '0 content K1'}`,
				`${PN} ${revokedChat === PN ? '15 null' : '0 content K1'}`
			])
			expect(count('SELECT COUNT(*) AS count FROM message_secret WHERE message_row_id = ?', copyId)).toBe(1)
			deleted = []

			await learnPair()

			// The copy is the revoked message: a tombstone with the revoke's facts and no content.
			expect(rowsOf('K1')).toEqual([`${LID} 15 null`, `${PN} 15 null`])
			expect(revokedOf(copyId)).toEqual({ revoked_key_id: 'K1', admin_jid_row_id: null, revoke_timestamp: T + 60 })
			expect(count('SELECT COUNT(*) AS count FROM message_secret WHERE message_row_id = ?', copyId)).toBe(0)
			// Its deletion is reported, as the app's revoke store notifies the original it
			// deletes (C252819r.java:701), and its location.db cleanup was drained.
			expect(deleted).toEqual([
				{
					chatJid: copyChat,
					chatForms: [copyChat, revokedChat],
					fromMe: false,
					keyId: 'K1',
					remoteResources: peerShares(copyChat)
				}
			])
			expect(backend.pendingLocationCleanups(10)).toEqual([])
			// The key stays revoked under both forms.
			expect(gate(PN, 'K1')).toBe('kept:revoked')
			expect(gate(LID, 'K1')).toBe('kept:revoked')
			await expect(history([text(PN, 'K1'), text(LID, 'K1')])).resolves.toEqual({
				stored: 0,
				failed: 0,
				keptDeleted: 2
			})
			expect(count(`SELECT COUNT(*) AS count FROM ${QUEUE}`)).toBe(0)
		})

		it('control: with the pair known first the re-import is refused and nothing is stored', async () => {
			await learnPair()
			const ctx = context()
			await processMessage(text(PN, 'K2'), ctx)
			await processMessage(peerRevoke(PN, 'K2'), ctx)
			await expect(history([text(LID, 'K2')])).resolves.toEqual({ stored: 0, failed: 0, keptDeleted: 1 })
			expect(rowsOf('K2')).toEqual([`${PN} 15 null`])
		})

		it('revokes only the copies of the revoked message: a provably different sender keeps its row', async () => {
			// The other user's pair is known, so OTHER_LID is provably not the peer.
			await learnPair(OTHER_PN_USER, OTHER_LID_USER)
			const ctx = context()
			await processMessage(text(PN, 'K3'), ctx)
			await processMessage(peerRevoke(PN, 'K3'), ctx)
			const own = backend.recordMessage({
				chatJid: LID,
				fromMe: false,
				keyId: 'K3',
				senderJid: LID,
				timestamp: T,
				messageType: 0,
				textData: 'peer copy'
			})
			const other = backend.recordMessage({
				chatJid: LID,
				fromMe: false,
				keyId: 'K3',
				senderJid: OTHER_LID,
				timestamp: T,
				messageType: 0,
				textData: 'other sender'
			})
			deleted = []

			await learnPair()

			expect(backend.getMessageByRowId(own)?.message_type).toBe(15)
			expect(backend.getMessageByRowId(other)).toEqual(
				expect.objectContaining({ message_type: 0, text_data: 'other sender' })
			)
			expect(revokedOf(other)).toBeUndefined()
			expect(deleted).toEqual([
				{ chatJid: LID, chatForms: [LID, PN], fromMe: false, keyId: 'K3', remoteResources: peerShares(LID) }
			])
		})

		it('changes nothing without the pair, and a pair of another user does not widen the revoke', async () => {
			const ctx = context()
			await processMessage(text(PN, 'K4'), ctx)
			await processMessage(peerRevoke(PN, 'K4'), ctx)
			await history([text(LID, 'K4'), text(OTHER_LID, 'K4')])
			deleted = []

			await learnPair(OTHER_PN_USER, OTHER_LID_USER)
			expect(rowsOf('K4')).toEqual([`${LID} 0 content K4`, `${PN} 15 null`, `${OTHER_LID} 0 content K4`])
			expect(deleted).toEqual([])

			await learnPair()
			expect(rowsOf('K4')).toEqual([`${LID} 15 null`, `${PN} 15 null`, `${OTHER_LID} 0 content K4`])
			expect(deleted).toEqual([
				{ chatJid: LID, chatForms: [LID, PN], fromMe: false, keyId: 'K4', remoteResources: peerShares(LID) }
			])
		})

		it("ends the copy's live-location share once the pair is learned", async () => {
			const ctx = context()
			await processMessage(liveLocation(LID, 'K5'), ctx)
			await processMessage(liveLocation(PN, 'K5'), ctx)
			expect(sharers('K5')).toEqual([LID, PN].sort())

			await processMessage(peerRevoke(PN, 'K5'), ctx)
			// Without the pair the revoke ends the share of the form it revoked only.
			const typesOf = (keyId: string) => rowsOf(keyId).map(row => row.split(' ').slice(0, 2).join(' '))
			expect(typesOf('K5')).toEqual([`${LID} 16`, `${PN} 15`])
			expect(sharers('K5')).toEqual([LID])

			await learnPair()

			expect(typesOf('K5')).toEqual([`${LID} 15`, `${PN} 15`])
			expect(sharers('K5')).toEqual([])
			expect(backend.pendingLocationCleanups(10)).toEqual([])
		})
	})

	describe('R2: a revoke that finds the key only under the other form before the pair', () => {
		it.each([
			['the row under LID, the revoke under PN', LID, PN],
			['the row under PN, the revoke under LID', PN, LID]
		])('revokes the row once the pair is learned (%s)', async (_name, rowChat, revokeChat) => {
			await history([text(rowChat, 'K6')])
			// The consumer holds the original, so the REVOKE is emitted, while the mirror's
			// lookup of the revoke's chat (no pair yet) finds no row.
			originals.set('K6', text(revokeChat, 'K6'))
			const revoke = peerRevoke(revokeChat, 'K6')
			await processMessage(revoke, context())
			expect(verdictOf(revoke)).toEqual({ authorized: true, admin: false, basis: 'one-to-one' })
			expect(rowsOf('K6')).toEqual([`${rowChat} 0 content K6`])
			const rowId = rowIdOf('K6', rowChat)
			deleted = []

			await learnPair()

			expect(rowsOf('K6')).toEqual([`${rowChat} 15 null`])
			expect(revokedOf(rowId)).toEqual({ revoked_key_id: 'K6', admin_jid_row_id: null, revoke_timestamp: T + 60 })
			expect(deleted).toEqual([
				{
					chatJid: rowChat,
					chatForms: [rowChat, revokeChat],
					fromMe: false,
					keyId: 'K6',
					remoteResources: peerShares(rowChat)
				}
			])
			expect(gate(PN, 'K6')).toBe('kept:revoked')
			expect(gate(LID, 'K6')).toBe('kept:revoked')
			// The durable record is consumed by the pair it waited for.
			expect(count(`SELECT COUNT(*) AS count FROM ${UNMATCHED}`)).toBe(0)
			expect(count(`SELECT COUNT(*) AS count FROM ${QUEUE}`)).toBe(0)
		})

		it('keeps a peer message the drop rules keep: a revoke more than 72 h after it (revoke-drop-old)', async () => {
			await history([text(LID, 'K7')])
			originals.set('K7', text(PN, 'K7'))
			await processMessage(peerRevoke(PN, 'K7', T + 72 * HOUR + 1), context())
			deleted = []

			await learnPair()

			expect(rowsOf('K7')).toEqual([`${LID} 0 content K7`])
			expect(deleted).toEqual([])
			expect(count(`SELECT COUNT(*) AS count FROM ${UNMATCHED}`)).toBe(0)
		})

		it('revokes our own message whatever its age (the drop rules do not decide our own revoke)', async () => {
			await history([text(LID, 'K8', T, true)])
			originals.set('K8', text(PN, 'K8', T, true))
			await processMessage(ownRevoke(PN, 'K8', T + 100 * HOUR), context())
			expect(rowsOf('K8')).toEqual([`${LID} 0 content K8`])

			await learnPair()

			expect(rowsOf('K8')).toEqual([`${LID} 15 null`])
			expect(deleted).toEqual([{ chatJid: LID, chatForms: [LID, PN], fromMe: true, keyId: 'K8' }])
			expect(gate(PN, 'K8', true)).toBe('kept:revoked')
		})

		it('control: with the pair known first the revoke reaches the row at once and records nothing', async () => {
			await learnPair()
			await history([text(LID, 'K9')])
			originals.set('K9', text(PN, 'K9'))
			await processMessage(peerRevoke(PN, 'K9'), context())
			expect(rowsOf('K9')).toEqual([`${LID} 15 null`])
			expect(count(`SELECT COUNT(*) AS count FROM ${UNMATCHED}`)).toBe(0)
		})

		it('is durable: a pair written while nothing listened is reconciled when the store is reopened', async () => {
			await history([text(LID, 'K10')])
			originals.set('K10', text(PN, 'K10'))
			await processMessage(peerRevoke(PN, 'K10'), context())
			unwire?.()
			unwire = undefined
			await writePairUnannounced()
			expect(rowsOf('K10')).toEqual([`${LID} 0 content K10`])

			await reopen()

			expect(rowsOf('K10')).toEqual([`${LID} 15 null`])
			expect(count(`SELECT COUNT(*) AS count FROM ${UNMATCHED}`)).toBe(0)
		})

		it('records only a 1:1 revoke without a known pair, under each chat it looked up, bounded by age', async () => {
			originals.set('K11', text(PN, 'K11'))
			await processMessage(peerRevoke(PN, 'K11'), context())
			// The chat and its hosted form, where the revoke looked the target up (decision 22).
			// One record per revoke stanza (its own key), with the target key apart.
			const stanza = { revoke_from_me: 0, revoke_key_id: `RV-K11-${T + 60}` }
			expect(
				db
					.prepare(
						'SELECT chat_jid, revoke_from_me, revoke_key_id, from_me, key_id, revoke_timestamp, drop_old_or_terminal ' +
							`FROM ${UNMATCHED} ORDER BY chat_jid`
					)
					.all()
			).toEqual([
				{
					chat_jid: `${PN_USER}@hosted`,
					...stanza,
					from_me: 0,
					key_id: 'K11',
					revoke_timestamp: T + 60,
					drop_old_or_terminal: 1
				},
				{ chat_jid: PN, ...stanza, from_me: 0, key_id: 'K11', revoke_timestamp: T + 60, drop_old_or_terminal: 1 }
			])

			// A group has no PN/LID forms: a revoke without its target records nothing.
			const group = '120363000000001@g.us'
			originals.set('G1', {
				key: { remoteJid: group, fromMe: true, id: 'G1' },
				message: { conversation: 'g' }
			} as WAMessage)
			await processMessage(
				{
					key: { remoteJid: group, fromMe: true, id: 'RV-G1' },
					messageTimestamp: T + 60,
					message: {
						protocolMessage: {
							type: proto.Message.ProtocolMessage.Type.REVOKE,
							key: { remoteJid: group, fromMe: true, id: 'G1' }
						}
					}
				} as WAMessage,
				context()
			)
			expect(count(`SELECT COUNT(*) AS count FROM ${UNMATCHED}`)).toBe(2)

			// The retention pass every backend construction runs evicts them once expired.
			const retention = (backendModule as unknown as { UNMATCHED_REVOKE_RETENTION_MS?: number })
				.UNMATCHED_REVOKE_RETENTION_MS
			expect(retention).toBeGreaterThan(0)
			expect(backend.pruneRetention(Date.now() + retention! + 1)).toEqual(
				expect.objectContaining({ unmatchedRevokes: 2 })
			)
			expect(count(`SELECT COUNT(*) AS count FROM ${UNMATCHED}`)).toBe(0)
		})
	})

	describe('re-audit of bbaa1772e6 (F54-01..03)', () => {
		const typeOf = (keyId: string, chat: string) =>
			(
				db
					.prepare(
						'SELECT m.message_type AS type FROM message m JOIN chat c ON c._id = m.chat_row_id ' +
							'JOIN jid j ON j._id = c.jid_row_id WHERE j.raw_string = ? AND m.key_id = ?'
					)
					.get(chat, keyId) as { type: number }
			).type

		it.each([
			['the row under LID, the revoke under PN', LID, PN],
			['the row under PN, the revoke under LID', PN, LID]
		])(
			'F54-01: records the revoke when neither the consumer nor the mirror finds the original (%s)',
			async (_name, rowChat, revokeChat) => {
				await history([text(rowChat, 'F1')])
				// The default getMessage: nothing at the consumer, so the revoke goes to the orphan queue.
				const revoke = peerRevoke(revokeChat, 'F1')
				await processMessage(revoke, context())
				expect(verdictOf(revoke)).toEqual({ authorized: true, admin: false, basis: 'one-to-one' })
				expect(count(`SELECT COUNT(*) AS count FROM ${UNMATCHED} WHERE chat_jid = ?`, revokeChat)).toBe(1)
				expect(rowsOf('F1')).toEqual([`${rowChat} 0 content F1`])

				await learnPair()
				expect(rowsOf('F1')).toEqual([`${rowChat} 15 null`])
				await reopen()
				expect(rowsOf('F1')).toEqual([`${rowChat} 15 null`])
				expect(count(`SELECT COUNT(*) AS count FROM ${UNMATCHED}`)).toBe(0)
			}
		)

		it('F54-01: records it without an orphan queue too, and records nothing for a refused revoke', async () => {
			await history([text(LID, 'F2'), text(LID, 'F3', T, true)])
			await processMessage(peerRevoke(PN, 'F2'), { ...context(), orphanQueue: undefined })
			// The peer cannot revoke our message: refused, nothing recorded.
			const refused = {
				key: { remoteJid: PN, fromMe: false, id: 'RV-F3' },
				messageTimestamp: T + 60,
				message: {
					protocolMessage: {
						type: proto.Message.ProtocolMessage.Type.REVOKE,
						key: { remoteJid: PN, fromMe: false, id: 'F3' }
					}
				}
			} as WAMessage
			await processMessage(refused, context())
			expect(verdictOf(refused)).toEqual(expect.objectContaining({ authorized: false }))
			expect(
				db.prepare(`SELECT DISTINCT key_id FROM ${UNMATCHED} ORDER BY key_id`).all() as Array<{ key_id: string }>
			).toEqual([{ key_id: 'F2' }])

			await learnPair()

			expect(typeOf('F2', LID)).toBe(15)
			expect(typeOf('F3', LID)).toBe(0)
		})

		it.each([
			['the valid revoke first', [T + 60, T + 100 * HOUR]],
			['the valid revoke last', [T + 100 * HOUR, T + 60]]
		])('F54-02: a later revoke stanza of the key does not replace a valid earlier one (%s)', async (_name, times) => {
			await history([text(LID, 'F4')])
			// The consumer holds the original: the records come from emitRevokeUpdate.
			originals.set('F4', text(PN, 'F4'))
			for (const ts of times) await processMessage(peerRevoke(PN, 'F4', ts), context())
			// A redelivered stanza is one record, not two.
			await processMessage(peerRevoke(PN, 'F4', times[0]), context())
			expect(count(`SELECT COUNT(*) AS count FROM ${UNMATCHED} WHERE chat_jid = ?`, PN)).toBe(2)

			await learnPair()

			expect(rowsOf('F4')).toEqual([`${LID} 15 null`])
			// The revoke applied is the one the drop rules let through.
			expect(revokedOf(rowIdOf('F4', LID))).toEqual(expect.objectContaining({ revoke_timestamp: T + 60 }))
			expect(count(`SELECT COUNT(*) AS count FROM ${UNMATCHED}`)).toBe(0)
		})

		it('F54-02: exactly 72 h applies, one second more keeps', async () => {
			await history([text(LID, 'F5'), text(LID, 'F6')])
			originals.set('F5', text(PN, 'F5'))
			originals.set('F6', text(PN, 'F6'))
			await processMessage(peerRevoke(PN, 'F5', T + 72 * HOUR), context())
			await processMessage(peerRevoke(PN, 'F6', T + 72 * HOUR + 1), context())

			await learnPair()

			expect(typeOf('F5', LID)).toBe(15)
			expect(typeOf('F6', LID)).toBe(0)
		})

		it("F54-03: ends only the revoked sender's share and cache, also after a location.db failure", async () => {
			// A pair of the other sender is known, so it is provably not the peer.
			await learnPair(OTHER_PN_USER, OTHER_LID_USER)
			const ctx = context()
			await processMessage(text(PN, 'F7'), ctx)
			await processMessage(peerRevoke(PN, 'F7'), ctx)
			const withParticipant = (participant: string): WAMessage =>
				({
					key: { remoteJid: LID, fromMe: false, id: 'F7', participant },
					messageTimestamp: T,
					message: { conversation: 'content F7' }
				}) as WAMessage
			await expect(history([text(LID, 'F7'), withParticipant(OTHER_LID)])).resolves.toEqual({
				stored: 2,
				failed: 0,
				keptDeleted: 0
			})
			for (const participant of [LID, OTHER_LID])
				await processMessage(
					{
						key: { remoteJid: LID, fromMe: false, id: 'F7', participant },
						messageTimestamp: T,
						message: { liveLocationMessage: { degreesLatitude: 1, degreesLongitude: 2, sequenceNumber: 1 } }
					} as WAMessage,
					ctx
				)
			const resources = () =>
				locations
					.listLocationSharers()
					.filter(row => row.messageId === 'F7')
					.map(row => row.remoteResource)
					.sort()
			expect(resources()).toEqual([LID, OTHER_LID].sort())

			// location.db fails once: the cleanup stays queued, restricted to the revoked sender.
			const failing = jest.spyOn(locations, 'endDeletedMessagesLocationShares').mockImplementationOnce(() => {
				throw new Error('location.db unavailable')
			})
			await learnPair()
			expect(failing).toHaveBeenCalled()
			failing.mockRestore()
			const pending = backend.pendingLocationCleanups(10)
			expect(pending).toHaveLength(1)
			expect(pending[0]).toEqual(expect.objectContaining({ chatJid: LID, fromMe: false, keyId: 'F7' }))
			expect(pending[0]!.remoteResources).toEqual(expect.arrayContaining([LID, PN]))
			expect(pending[0]!.remoteResources).not.toContain(OTHER_LID)
			expect(resources()).toEqual([LID, OTHER_LID].sort())

			// The retry at the next open ends the peer's share only.
			await reopen()
			expect(backend.pendingLocationCleanups(10)).toEqual([])
			expect(resources()).toEqual([OTHER_LID])
			expect(locations.getLocationCache(OTHER_LID)).not.toBeNull()
			expect(locations.getLocationCache(LID)).toBeNull()
			const senders = db
				.prepare(
					'SELECT s.raw_string AS sender, m.message_type AS type FROM message m JOIN jid s ON s._id = m.sender_jid_row_id ' +
						"WHERE m.key_id = 'F7' ORDER BY s.raw_string"
				)
				.all()
			expect(senders).toEqual([
				{ sender: LID, type: 15 },
				{ sender: PN, type: 15 },
				{ sender: OTHER_LID, type: 16 }
			])
		})

		it('F54-02: upgrades the per-target table of bbaa1772e6, keeping its records', async () => {
			await history([text(LID, 'F8')])
			// The shape the first revision of this change created and its v13 record.
			db.exec(`DROP TABLE ${UNMATCHED}`)
			db.exec(
				`CREATE TABLE ${UNMATCHED} (chat_jid TEXT NOT NULL, from_me INTEGER NOT NULL, key_id TEXT NOT NULL, ` +
					'revoke_timestamp INTEGER NOT NULL, admin_jid TEXT, drop_old_or_terminal INTEGER NOT NULL, ' +
					'observed_at INTEGER NOT NULL, PRIMARY KEY(chat_jid, from_me, key_id))'
			)
			db.exec(`CREATE INDEX IF NOT EXISTS engine_unmatched_revoke_age_idx ON ${UNMATCHED}(observed_at)`)
			db.prepare(`INSERT INTO ${UNMATCHED} VALUES (?, 0, 'F8', ?, NULL, 1, ?)`).run(PN, T + 60, Date.now())
			db.prepare('DELETE FROM schema_migrations WHERE version > 13').run()
			unwire?.()
			unwire = undefined

			await reopen()

			const columns = (db.prepare(`PRAGMA table_info(${UNMATCHED})`).all() as Array<{ name: string }>).map(
				column => column.name
			)
			expect(columns).toEqual(expect.arrayContaining(['revoke_from_me', 'revoke_key_id', 'from_me', 'key_id']))
			expect(count(`SELECT COUNT(*) AS count FROM ${UNMATCHED} WHERE chat_jid = ? AND key_id = 'F8'`, PN)).toBe(1)
			expect(
				count(
					"SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'index' AND name = 'engine_unmatched_revoke_age_idx'"
				)
			).toBe(1)

			await learnPair()

			expect(rowsOf('F8')).toEqual([`${LID} 15 null`])
			expect(revokedOf(rowIdOf('F8', LID))).toEqual(expect.objectContaining({ revoke_timestamp: T + 60 }))
			await reopen()
			expect(rowsOf('F8')).toEqual([`${LID} 15 null`])
		})
	})

	it('reconciles once, on upgrade, a revoke whose late pair an earlier revision (without the revoke queue) learned', async () => {
		const ctx = context()
		await processMessage(text(PN, 'K12'), ctx)
		await processMessage(peerRevoke(PN, 'K12'), ctx)
		await history([text(LID, 'K12')])
		// The earlier revision: triggers that queue only while a delete tombstone
		// exists (there is none), no migration 13, nothing listening.
		unwire?.()
		unwire = undefined
		for (const action of ['insert', 'update', 'delete'])
			db.prepare(`DROP TRIGGER IF EXISTS engine_delete_tombstone_alias_${action}_trigger`).run()
		db.prepare('DELETE FROM schema_migrations WHERE version = 13').run()
		await writePairUnannounced()
		expect(count(`SELECT COUNT(*) AS count FROM ${QUEUE}`)).toBe(0)
		expect(rowsOf('K12')).toEqual([`${LID} 0 content K12`, `${PN} 15 null`])
		deleted = []

		await reopen()

		expect(rowsOf('K12')).toEqual([`${LID} 15 null`, `${PN} 15 null`])
		expect(deleted).toEqual([
			{ chatJid: LID, chatForms: [LID, PN], fromMe: false, keyId: 'K12', remoteResources: peerShares(LID) }
		])
		expect(count('SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 13')).toBe(1)
		expect(count(`SELECT COUNT(*) AS count FROM ${QUEUE}`)).toBe(0)
	})

	it('keeps repeated and retargeted pairs writable while revoked rows exist (UPSERT clause in the triggers)', async () => {
		const ctx = context()
		await processMessage(text(PN, 'K13'), ctx)
		await processMessage(peerRevoke(PN, 'K13'), ctx)
		expect(count('SELECT COUNT(*) AS count FROM engine_message_delete_tombstone')).toBe(0)
		unwire?.()
		unwire = undefined

		await writePairUnannounced()
		await writePairUnannounced()
		await writePairUnannounced(PN_USER, OTHER_LID_USER)
		expect(jidMap.getLidForPn(PN_USER)).toBe(OTHER_LID_USER)
		expect(count(`SELECT COUNT(*) AS count FROM ${QUEUE}`)).toBeGreaterThan(0)
	})

	it('reconciles a learned pair with indexed seeks only', async () => {
		// Volume around the target: many rows of both forms and other chats' revokes.
		const ctx = context()
		backend.recordMessages(
			Array.from({ length: 300 }, (_, index) => ({
				chatJid: index % 2 ? LID : PN,
				fromMe: false,
				keyId: `row-${index}`,
				senderJid: index % 2 ? LID : PN,
				timestamp: T,
				messageType: 0
			}))
		)
		for (let index = 0; index < 20; index++) {
			const chat = `55119${index}@s.whatsapp.net`
			await processMessage(text(chat, `other-${index}`), ctx)
			await processMessage(peerRevoke(chat, `other-${index}`), ctx)
		}

		await processMessage(text(PN, 'K14'), ctx)
		await processMessage(peerRevoke(PN, 'K14'), ctx)
		await history([text(LID, 'K14'), text(PN, 'K15')])
		originals.set('K15', text(LID, 'K15'))
		await processMessage(peerRevoke(LID, 'K15'), ctx)

		// Statements executed by a backend wired inside the tracked window.
		unwire?.()
		unwire = undefined
		const prepare = db.prepare.bind(db)
		const executed = new Set<string>()
		let active = false
		db.prepare = (sql: string): SqliteStatementLike => {
			const statement = prepare(sql)
			const note = () => {
				if (active) executed.add(sql)
			}

			return {
				run: (...args) => (note(), statement.run(...args)),
				get: (...args) => (note(), statement.get(...args)),
				all: (...args) => (note(), statement.all(...args)),
				iterate: (...args) => (note(), statement.iterate(...args))
			}
		}

		let stop: (() => void) | undefined
		try {
			const tracked = new MessageStoreBackend(db, jidMap)
			stop = wireLearnedPairs?.(tracked, ev, logger)
			active = true
			await learnPair()
		} finally {
			active = false
			db.prepare = prepare
			stop?.()
		}

		expect(rowsOf('K14')).toEqual([`${LID} 15 null`, `${PN} 15 null`])
		expect(rowsOf('K15')).toEqual([`${PN} 15 null`])
		const plans = [...executed]
			.filter(sql => new RegExp(`${QUEUE}|${UNMATCHED}|message_revoked`).test(sql) && !/^INSERT/.test(sql))
			.map(sql => ({
				sql,
				plan: (
					db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(
						...sql
							.split('?')
							.slice(1)
							.map(() => 0)
					) as { detail: string }[]
				)
					.map(row => row.detail)
					.join(' | ')
			}))
		expect(plans.length).toBeGreaterThan(0)
		for (const { sql, plan } of plans) {
			// The queue is read in bounded pages (rowid order with LIMIT); nothing else is scanned.
			if (new RegExp(`FROM ${QUEUE}`).test(sql) && /^SELECT/.test(sql)) expect(sql).toMatch(/LIMIT \?$/)
			expect(plan.replace(new RegExp(`SCAN (\\w+ AS )?(q|${QUEUE})\\b`, 'g'), '')).not.toMatch(/\bSCAN\b/)
		}

		// The other form's revoked rows are read through the revoked-row index of
		// their chat, and its unmatched revokes by primary-key prefix; each meets the
		// message natural key in full, never the whole chat.
		const revoked = plans.find(({ sql }) => /JOIN message_revoked/.test(sql) && /CROSS JOIN message/.test(sql))
		expect(revoked?.plan).toMatch(/engine_message_revoked_chat_idx \(chat_row_id=\?\)/)
		expect(revoked?.plan).toMatch(/message_natural_key_idx \(chat_row_id=\? AND from_me=\? AND key_id=\?\)/)
		const unmatched = plans.find(({ sql }) => new RegExp(`FROM ${UNMATCHED}`).test(sql) && /JOIN message/.test(sql))
		expect(unmatched?.plan).toMatch(new RegExp(`${UNMATCHED}.*\\(chat_jid=\\?\\)`))
		expect(unmatched?.plan).toMatch(/message_natural_key_idx \(chat_row_id=\? AND from_me=\? AND key_id=\?\)/)
	})
})
