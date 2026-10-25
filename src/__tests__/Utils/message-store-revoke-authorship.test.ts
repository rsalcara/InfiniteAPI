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
import * as locationModule from '../../Utils/multi-db-sqlite/location-backend'
import { MessageAddOnBackend } from '../../Utils/multi-db-sqlite/message-addon-backend'
import { MessageStoreBackend } from '../../Utils/multi-db-sqlite/message-store-backend'
import { MultiDbSqliteStore } from '../../Utils/multi-db-sqlite/store'
import type { SqliteDbLike, SqliteStatementLike } from '../../Utils/multi-db-sqlite/types'
import { OrphanQueue } from '../../Utils/orphan-queue'
import processMessage, * as processMessageModule from '../../Utils/process-message'

/**
 * PR #53 audit round 13, msgstore area (R13-R3-01..05, R13-R4-05), through the
 * production MultiDbSqliteStore and processMessage on each available driver:
 * revoke authorship in chats of several authors (the target's sender, admin
 * revokes only with edit="8"), interop groups, location.db under both chat
 * forms and on delete-for-me / clear chat, the content left on rows revoked by
 * an earlier revision, and the verdict attached to the revoke.
 */

const { LocationBackend } = locationModule
/** Present once deletions reach location.db (R13-R3-04); looked up so the file also runs on earlier revisions. */
const linkLocationToDeletes = (locationModule as Record<string, unknown>).endLocationSharesOnMessageDelete as
	| ((store: MessageStoreBackend, locations: InstanceType<typeof LocationBackend>) => () => void)
	| undefined
/** Present once the send side picks edit="8" by the admin-revoke chats (R15-R3-03); looked up like the hook above. */
const getRevokeStanzaEdit = (processMessageModule as Record<string, unknown>).getRevokeStanzaEdit as (
	key: WAMessageKey
) => string

const ME: Contact = { id: '5511999999999@s.whatsapp.net', name: 'me' }
const ME_LID = '100000000000009@lid'
const B = '5511911111111@s.whatsapp.net'
const B_USER = '5511911111111'
const B_LID_USER = '111111111111111'
const B_LID = `${B_LID_USER}@lid`
const C = '5511922222222@s.whatsapp.net'
const GROUP = '120363000000001@g.us'
const OTHER_GROUP = '120363000000002@g.us'
const INTEROP = '123456@interop.g.us'
const STATUS = 'status@broadcast'
const T = 1_770_000_000
const place = { degreesLatitude: -23.5, degreesLongitude: -46.6 }
// Generated once: initAuthCreds() derives key pairs, most of a case's cost; processMessage never mutates creds.
const BASE_CREDS = initAuthCreds()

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

/** Deletes every row of every table of a database (and its AUTOINCREMENT counters), keeping the schema. */
const emptyStatements = new WeakMap<SqliteDbLike, SqliteStatementLike[]>()
const emptyTables = (handle: SqliteDbLike) => {
	let statements = emptyStatements.get(handle)
	if (!statements) {
		const tables = handle
			.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
			.all() as Array<{ name: string }>
		const sequence = handle.prepare("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'").get()
		statements = [
			...tables.map(({ name }) => handle.prepare(`DELETE FROM "${name}"`)),
			...(sequence ? [handle.prepare('DELETE FROM sqlite_sequence')] : [])
		]
		emptyStatements.set(handle, statements)
	}

	handle.transaction(() => {
		for (const statement of statements) statement.run()
	})()
}

const revoke = (id: string, stanza: WAMessageKey, wire: WAMessageKey, edit?: string): WAMessage =>
	({
		key: { fromMe: false, ...stanza, id },
		messageTimestamp: T + 100,
		message: { protocolMessage: { type: proto.Message.ProtocolMessage.Type.REVOKE, key: wire } },
		...(edit ? { stanzaEdit: edit } : {})
	}) as WAMessage

const verdictOf = (message: WAMessage) => (message as { revokeAuthorization?: unknown }).revokeAuthorization

describe.each(drivers)('msgstore revoke authorship and deleted-message state (%s)', driverName => {
	let store: MultiDbSqliteStore
	let dir: string
	let db: SqliteDbLike
	let jidMap: JidMapBackend
	let backend: MessageStoreBackend
	let addOns: MessageAddOnBackend
	let locations: InstanceType<typeof LocationBackend>
	let previousDriver: string | undefined

	const backends = () => {
		db = store.handle('msgstore.db')
		jidMap = new JidMapBackend(db)
		backend = new MessageStoreBackend(db, jidMap)
		addOns = new MessageAddOnBackend(db, jidMap, backend)
		locations = new LocationBackend(store.handle('location.db'))
	}

	// One production store per driver; every case starts from empty msgstore.db
	// and location.db tables and new backends.
	beforeAll(async () => {
		previousDriver = process.env.INFINITEAPI_SQLITE_DRIVER
		process.env.INFINITEAPI_SQLITE_DRIVER = driverName
		dir = await mkdtemp(join(tmpdir(), 'msgstore-revoke-authorship-'))
		store = new MultiDbSqliteStore({ sessionDir: dir })
		await store.open()
	})

	beforeEach(() => {
		for (const file of ['msgstore.db', 'location.db'] as const) emptyTables(store.handle(file))
		backends()
	})

	afterAll(async () => {
		store?.close()
		if (previousDriver === undefined) delete process.env.INFINITEAPI_SQLITE_DRIVER
		else process.env.INFINITEAPI_SQLITE_DRIVER = previousDriver
		if (dir) await rm(dir, { recursive: true, force: true })
	})

	const context = (
		extra: Partial<Parameters<typeof processMessage>[1]> = {},
		lidMapping: Record<string, (jid: string) => Promise<string | null>> = {}
	) => {
		const events: Array<{ name: string; data: unknown }> = []
		const ctx = {
			shouldProcessHistoryMsg: false,
			placeholderResendCache: undefined,
			ev: {
				emit: (name: string, data: unknown) => (events.push({ name, data }), true)
			} as unknown as BaileysEventEmitter,
			creds: { ...BASE_CREDS, me: { id: ME.id, lid: ME_LID } as Contact },
			keyStore: {} as unknown as SignalKeyStoreWithTransaction,
			signalRepository: {
				lidMapping: {
					getPNForLID: async () => null,
					getKnownLIDForPN: async () => null,
					getLIDForPN: async () => {
						throw new Error('a revoke verdict must never query the server for a LID')
					},
					...lidMapping
				}
			} as unknown as SignalRepositoryWithLIDStore,
			logger,
			options: {},
			getMessage: async () => undefined,
			orphanQueue: new OrphanQueue(logger),
			messageStoreBackend: backend,
			addOnBackend: addOns,
			...extra
		} as Parameters<typeof processMessage>[1]
		const revokeUpdates = () =>
			events
				.filter(event => event.name === 'messages.update')
				.flatMap(
					event =>
						event.data as Array<{
							key: WAMessageKey
							update: { messageStubType?: number; revokeAuthorization?: unknown }
						}>
				)
				.filter(update => update.update.messageStubType === proto.WebMessageInfo.StubType.REVOKE)
		const revokes = () => revokeUpdates().map(update => update.key)
		return { ctx, revokes, revokeUpdates }
	}

	const rows = (id: string) =>
		db
			.prepare(
				'SELECT j.raw_string AS chat, m.from_me, m.message_type, m.text_data FROM message m ' +
					'JOIN chat c ON c._id = m.chat_row_id JOIN jid j ON j._id = c.jid_row_id WHERE m.key_id = ?'
			)
			.all(id)
	const intact = (id: string) => expect(rows(id)).toEqual([expect.objectContaining({ message_type: 0, text_data: id })])
	const revokedAdmin = (id: string) =>
		db
			.prepare(
				'SELECT (SELECT raw_string FROM jid WHERE _id = r.admin_jid_row_id) AS admin FROM message_revoked r ' +
					'JOIN message m ON m._id = r.message_row_id WHERE m.key_id = ?'
			)
			.all(id)
	const theirs = (chat: string, id: string, sender: string) =>
		backend.recordMessage({
			chatJid: chat,
			fromMe: false,
			keyId: id,
			senderJid: sender,
			timestamp: T,
			messageType: 0,
			textData: id
		})
	const mine = (chat: string, id: string) =>
		backend.recordMessage({ chatJid: chat, fromMe: true, keyId: id, timestamp: T, messageType: 0, textData: id })

	describe('R13-R3-01 a revoke must come from the target sender; an admin revoke needs edit="8"', () => {
		it('G1/G2/G3/S1: refuses a member revoking another member, an admin-shaped key without edit and a contact revoking another contact status', async () => {
			theirs(GROUP, 'B-MSG', B)
			theirs(GROUP, 'B-MSG2', B)
			mine(GROUP, 'MY-MSG')
			theirs(STATUS, 'B-ST', B)
			const { ctx, revokes } = context()
			const attempts = [
				// G1: C claims B's message as its own (wire fromMe=true).
				revoke('RC1', { remoteJid: GROUP, participant: C }, { remoteJid: GROUP, fromMe: true, id: 'B-MSG' }),
				// G2: an admin-shaped wire key naming B, without edit="8".
				revoke(
					'RC2',
					{ remoteJid: GROUP, participant: C },
					{ remoteJid: GROUP, fromMe: false, participant: B, id: 'B-MSG2' }
				),
				// G3: an admin-shaped wire key naming us, without edit="8".
				revoke(
					'RC3',
					{ remoteJid: GROUP, participant: C },
					{ remoteJid: GROUP, fromMe: false, participant: ME.id, id: 'MY-MSG' }
				),
				// S1: contact C revokes contact B's status.
				revoke('RS1', { remoteJid: STATUS, participant: C }, { remoteJid: STATUS, fromMe: true, id: 'B-ST' })
			]
			for (const attempt of attempts) await processMessage(attempt, ctx)
			expect(revokes()).toEqual([])
			for (const id of ['B-MSG', 'B-MSG2', 'MY-MSG', 'B-ST']) intact(id)
			expect(db.prepare('SELECT COUNT(*) AS count FROM message_revoked').get()).toEqual({ count: 0 })
			// R13-R4-05: the verdict rides on the revoke.
			expect(attempts.map(verdictOf)).toEqual([
				{ authorized: false, reason: 'not-target-author' },
				{ authorized: false, reason: 'not-target-author' },
				{ authorized: false, reason: 'own-target-other-author' },
				{ authorized: false, reason: 'not-target-author' }
			])
		})

		it('applies the author revoking its own message, an edit="8" admin revoke (with admin_jid) and our own device revoke', async () => {
			theirs(GROUP, 'B-OWN', B)
			theirs(GROUP, 'B-BY-ADMIN', B)
			mine(GROUP, 'MY-BY-ADMIN')
			theirs(GROUP, 'B-BY-ME', B)
			theirs(STATUS, 'B-ST', B)
			const { ctx, revokes } = context()
			const accepted = [
				revoke('R1', { remoteJid: GROUP, participant: B }, { remoteJid: GROUP, fromMe: true, id: 'B-OWN' }),
				revoke(
					'R2',
					{ remoteJid: GROUP, participant: C },
					{ remoteJid: GROUP, fromMe: false, participant: B, id: 'B-BY-ADMIN' },
					'8'
				),
				revoke(
					'R3',
					{ remoteJid: GROUP, participant: C },
					{ remoteJid: GROUP, fromMe: false, participant: ME_LID, id: 'MY-BY-ADMIN' },
					'8'
				),
				revoke(
					'R4',
					{ remoteJid: GROUP, fromMe: true, participant: ME.id },
					{ remoteJid: GROUP, fromMe: false, participant: B, id: 'B-BY-ME' }
				),
				revoke('R5', { remoteJid: STATUS, participant: B }, { remoteJid: STATUS, fromMe: true, id: 'B-ST' })
			]
			for (const message of accepted) await processMessage(message, ctx)
			expect(revokes()).toEqual([
				{ remoteJid: GROUP, fromMe: false, participant: B, id: 'B-OWN' },
				{ remoteJid: GROUP, fromMe: false, participant: B, id: 'B-BY-ADMIN' },
				{ remoteJid: GROUP, fromMe: true, id: 'MY-BY-ADMIN' },
				{ remoteJid: GROUP, fromMe: false, participant: B, id: 'B-BY-ME' },
				{ remoteJid: STATUS, fromMe: false, participant: B, id: 'B-ST' }
			])
			for (const id of ['B-OWN', 'B-BY-ADMIN', 'MY-BY-ADMIN', 'B-BY-ME', 'B-ST'])
				expect(rows(id)).toEqual([expect.objectContaining({ message_type: 15, text_data: null })])
			// admin_jid names the author of an admin revoke only.
			expect(revokedAdmin('B-OWN')).toEqual([{ admin: null }])
			expect(revokedAdmin('B-BY-ADMIN')).toEqual([{ admin: C }])
			expect(revokedAdmin('MY-BY-ADMIN')).toEqual([{ admin: C }])
			expect(revokedAdmin('B-BY-ME')).toEqual([{ admin: null }])
			expect(accepted.map(verdictOf)).toEqual([
				{ authorized: true, admin: false, basis: 'target-sender' },
				{ authorized: true, admin: true, basis: 'admin' },
				{ authorized: true, admin: true, basis: 'admin' },
				{ authorized: true, admin: false, basis: 'own-identity' },
				{ authorized: true, admin: false, basis: 'target-sender' }
			])
		})

		it('matches a PN author with a LID-recorded sender only through a known mapping', async () => {
			theirs(GROUP, 'B-LID-1', B_LID)
			const { ctx, revokes } = context()
			// No pair known yet: the PN author is not the LID sender.
			await processMessage(
				revoke('R1', { remoteJid: GROUP, participant: B }, { remoteJid: GROUP, fromMe: true, id: 'B-LID-1' }),
				ctx
			)
			expect(revokes()).toEqual([])
			intact('B-LID-1')
			// The jid_map pair (as LIDMappingStore writes it) links them.
			jidMap.storeMapping(B_USER, B_LID_USER)
			await processMessage(
				revoke('R2', { remoteJid: GROUP, participant: B }, { remoteJid: GROUP, fromMe: true, id: 'B-LID-1' }),
				ctx
			)
			// So does the LID mapping store alone, read without a server query.
			emptyTables(db)
			backends()
			theirs(GROUP, 'B-LID-2', B_LID)
			const viaStore = context(
				{ messageStoreBackend: backend },
				{ getKnownLIDForPN: async jid => (jid === B ? B_LID : null) }
			)
			await processMessage(
				revoke('R3', { remoteJid: GROUP, participant: B }, { remoteJid: GROUP, fromMe: true, id: 'B-LID-2' }),
				viaStore.ctx
			)
			expect(revokes()).toEqual([{ remoteJid: GROUP, fromMe: false, participant: B, id: 'B-LID-1' }])
			expect(viaStore.revokes()).toEqual([{ remoteJid: GROUP, fromMe: false, participant: B, id: 'B-LID-2' }])
		})

		it('refuses an edit="8" stanza that is not the app admin form', async () => {
			theirs(GROUP, 'G', B)
			theirs(B, 'DM', B)
			const { ctx, revokes } = context()
			const attempts = [
				// 1:1 chat.
				revoke('A1', { remoteJid: B }, { remoteJid: B, fromMe: false, participant: B, id: 'DM' }, '8'),
				// wire fromMe=true.
				revoke(
					'A2',
					{ remoteJid: GROUP, participant: C },
					{ remoteJid: GROUP, fromMe: true, participant: B, id: 'G' },
					'8'
				),
				// no participant.
				revoke('A3', { remoteJid: GROUP, participant: C }, { remoteJid: GROUP, fromMe: false, id: 'G' }, '8'),
				// the wire key names another chat.
				revoke(
					'A4',
					{ remoteJid: GROUP, participant: C },
					{ remoteJid: OTHER_GROUP, fromMe: false, participant: B, id: 'G' },
					'8'
				)
			]
			for (const attempt of attempts) await processMessage(attempt, ctx)
			expect(revokes()).toEqual([])
			intact('G')
			intact('DM')
			for (const attempt of attempts)
				expect(verdictOf(attempt)).toEqual({ authorized: false, reason: 'invalid-admin-revoke' })
		})

		it('without a stored target checks the author the target key names, and decides again when the target arrives', async () => {
			// No mirror at all: the consumer's getMessage has the original.
			const known = context({
				messageStoreBackend: undefined,
				addOnBackend: undefined,
				getMessage: async () => ({ conversation: 'x' })
			})
			const refused = revoke(
				'R1',
				{ remoteJid: GROUP, participant: C },
				{ remoteJid: GROUP, fromMe: false, participant: B, id: 'X1' }
			)
			const claimed = revoke('R2', { remoteJid: GROUP, participant: C }, { remoteJid: GROUP, fromMe: true, id: 'X2' })
			await processMessage(refused, known.ctx)
			await processMessage(claimed, known.ctx)
			// The emitted key names the author it was accepted on.
			expect(known.revokes()).toEqual([{ remoteJid: GROUP, fromMe: false, participant: C, id: 'X2' }])
			expect(verdictOf(refused)).toEqual({ authorized: false, reason: 'not-target-author' })
			expect(verdictOf(claimed)).toEqual({ authorized: true, admin: false, basis: 'claimed-author' })

			// Orphans: C claims B's message before it arrives, B revokes its own; then both targets arrive.
			const { ctx, revokes } = context()
			await processMessage(
				revoke('R3', { remoteJid: GROUP, participant: C }, { remoteJid: GROUP, fromMe: true, id: 'LATE-B' }),
				ctx
			)
			await processMessage(
				revoke('R4', { remoteJid: GROUP, participant: B }, { remoteJid: GROUP, fromMe: true, id: 'LATE-B2' }),
				ctx
			)
			for (const id of ['LATE-B', 'LATE-B2'])
				await processMessage(
					{
						key: { remoteJid: GROUP, fromMe: false, participant: B, id },
						messageTimestamp: T,
						message: { conversation: id }
					},
					ctx
				)
			expect(revokes()).toEqual([{ remoteJid: GROUP, fromMe: false, participant: B, id: 'LATE-B2' }])
			intact('LATE-B')
			expect(rows('LATE-B2')).toEqual([expect.objectContaining({ message_type: 15 })])
		})
	})

	describe('R13-R3-02 an interop group resolves like a group', () => {
		it('I1/I2: applies an edit="8" admin revoke of a member message and keeps the member as the author of its own revoke', async () => {
			theirs(INTEROP, 'B-INT', B)
			theirs(INTEROP, 'B-INT2', B)
			const { ctx, revokes } = context()
			await processMessage(
				revoke(
					'RI1',
					{ remoteJid: INTEROP, participant: C },
					{ remoteJid: INTEROP, fromMe: false, participant: B, id: 'B-INT' },
					'8'
				),
				ctx
			)
			await processMessage(
				revoke('RI2', { remoteJid: INTEROP, participant: B }, { remoteJid: INTEROP, fromMe: true, id: 'B-INT2' }),
				ctx
			)
			expect(revokes()).toEqual([
				{ remoteJid: INTEROP, fromMe: false, participant: B, id: 'B-INT' },
				{ remoteJid: INTEROP, fromMe: false, participant: B, id: 'B-INT2' }
			])
			for (const id of ['B-INT', 'B-INT2']) expect(rows(id)).toEqual([expect.objectContaining({ message_type: 15 })])
		})
	})

	const live = (key: WAMessageKey, ts = T): WAMessage =>
		({ key, messageTimestamp: ts, message: { liveLocationMessage: { ...place, sequenceNumber: 1 } } }) as WAMessage

	describe('R13-R3-03 a revoke ends the share under both chat forms', () => {
		it('L1: ends a share recorded under the LID chat for a revoke addressed to the PN chat', async () => {
			const { ctx } = context({ locationBackend: locations })
			await processMessage(live({ remoteJid: B_LID, fromMe: false, id: 'LL' }), ctx)
			expect(locations.listLocationSharers()).toHaveLength(1)
			jidMap.storeMapping(B_USER, B_LID_USER)
			await processMessage(revoke('R-LL', { remoteJid: B }, { remoteJid: B, fromMe: true, id: 'LL' }), ctx)
			expect(locations.listLocationSharers()).toEqual([])
			expect(locations.getLocationCache(B_LID)).toBeNull()
			expect(rows('LL')).toEqual([expect.objectContaining({ chat: B_LID, message_type: 15 })])
		})

		it('ends only the revoke author share of a message in a group', async () => {
			const { ctx } = context({ locationBackend: locations, messageStoreBackend: undefined, addOnBackend: undefined })
			// Two members' shares carry the same id (the store holds no row to tell them apart).
			locations.upsertLocationSharer({
				remoteJid: GROUP,
				fromMe: 0,
				remoteResource: B,
				expires: T * 1000,
				messageId: 'SAME'
			})
			locations.upsertLocationSharer({
				remoteJid: GROUP,
				fromMe: 0,
				remoteResource: C,
				expires: T * 1000,
				messageId: 'SAME'
			})
			await processMessage(
				revoke('R', { remoteJid: GROUP, participant: C }, { remoteJid: GROUP, fromMe: true, id: 'SAME' }),
				ctx
			)
			expect(locations.listLocationSharers()).toEqual([
				expect.objectContaining({ remoteResource: B, messageId: 'SAME' })
			])
		})
	})

	describe('R13-R3-04 delete-for-me and clear chat end the share and the cache', () => {
		const wire = () => linkLocationToDeletes?.(backend, locations)

		it('L2/L3: delete-for-me of a received and of an own live location ends both shares; re-delivery recreates nothing', async () => {
			wire()
			const { ctx } = context({ locationBackend: locations })
			await processMessage(live({ remoteJid: B, fromMe: false, id: 'LD' }), ctx)
			await processMessage(live({ remoteJid: B, fromMe: true, id: 'LM' }), ctx)
			expect(locations.listLocationSharers()).toHaveLength(2)
			expect(locations.getLocationCache(B)).not.toBeNull()
			backend.applyDeleteMessageForMe(B, false, 'LD')
			backend.applyDeleteMessageForMe(B, true, 'LM')
			expect(locations.listLocationSharers()).toEqual([])
			expect(locations.getLocationCache(B)).toBeNull()
			await processMessage(live({ remoteJid: B, fromMe: false, id: 'LD' }, T + 5), ctx)
			expect(locations.listLocationSharers()).toEqual([])
			expect(rows('LD')).toEqual([])
		})

		it('ends the share of a message a clear chat removes, under the other chat form too', async () => {
			wire()
			const { ctx } = context({ locationBackend: locations })
			await processMessage(live({ remoteJid: B_LID, fromMe: false, id: 'LC' }), ctx)
			await processMessage(live({ remoteJid: B, fromMe: false, id: 'KEEP' }), ctx)
			jidMap.storeMapping(B_USER, B_LID_USER)
			backend.applySyncdRangeDelete({
				action: 'clearChat',
				jid: B,
				range: { messages: [{ key: { remoteJid: B, fromMe: false, id: 'LC' }, timestamp: T }] },
				watermarkTimestamp: 0,
				deleteStarred: true,
				deleteMedia: false,
				mutationTimestamp: T * 1000,
				isInitialSync: false
			})
			expect(rows('LC')).toEqual([])
			expect(locations.listLocationSharers()).toEqual([expect.objectContaining({ messageId: 'KEEP' })])
		})
	})

	describe('R13-R3-05 content an earlier revision left on revoked rows', () => {
		/** A row revoked as an earlier revision did: type 15 and message_revoked, its satellites kept. */
		const legacyRevoked = (id: string) => {
			const rowId = theirs(B, id, B)
			addOns.recordLocation({
				messageRowId: rowId,
				chatJid: B,
				latitude: -23.5,
				longitude: -46.6,
				placeName: 'secret place',
				placeAddress: 'secret address',
				url: null,
				liveLocationShareDurationSecs: null,
				liveLocationSequenceNumber: null,
				liveLocationFinalLatitude: null,
				liveLocationFinalLongitude: null,
				liveLocationFinalTimestampMs: null,
				mapDownloadStatus: 0
			})
			addOns.recordVcard({ messageRowId: rowId, vcard: 'BEGIN:VCARD\nFN:Secret\nEND:VCARD' })
			db.prepare('UPDATE message SET message_type = 15, text_data = NULL WHERE _id = ?').run(rowId)
			db.prepare('INSERT INTO message_revoked (message_row_id, revoked_key_id, revoke_timestamp) VALUES (?, ?, ?)').run(
				rowId,
				id,
				T
			)
			return rowId
		}

		const satellites = () => ({
			location: (db.prepare('SELECT COUNT(*) AS count FROM message_location').get() as { count: number }).count,
			vcard: (db.prepare('SELECT COUNT(*) AS count FROM message_vcard').get() as { count: number }).count
		})

		it('removes them when a backend opens, and leaves the content of a row that is not revoked', () => {
			legacyRevoked('OLD-REV')
			const kept = theirs(B, 'KEPT', B)
			addOns.recordVcard({ messageRowId: kept, vcard: 'BEGIN:VCARD\nFN:Kept\nEND:VCARD' })
			expect(satellites()).toEqual({ location: 1, vcard: 2 })
			new MessageStoreBackend(db, jidMap)
			expect(satellites()).toEqual({ location: 0, vcard: 1 })
			expect(db.prepare('SELECT message_row_id FROM message_vcard').all()).toEqual([{ message_row_id: kept }])
			expect(rows('OLD-REV')).toEqual([expect.objectContaining({ message_type: 15, text_data: null })])
		})

		it('sweeps a large backlog within a budget per open, through primary keys and indexes', () => {
			db.transaction(() => {
				for (let index = 0; index < 1100; index++) legacyRevoked(`OLD-${index}`)
			})()
			const prepare = db.prepare.bind(db)
			const executed = new Set<string>()
			db.prepare = (sql: string): SqliteStatementLike => {
				const statement = prepare(sql)
				const note = () => executed.add(sql)
				return {
					run: (...args) => (note(), statement.run(...args)),
					get: (...args) => (note(), statement.get(...args)),
					all: (...args) => (note(), statement.all(...args)),
					iterate: (...args) => (note(), statement.iterate(...args))
				}
			}

			try {
				new MessageStoreBackend(db, jidMap)
			} finally {
				db.prepare = prepare
			}

			// One open sweeps at most 1024 revoked rows; the next one the rest.
			expect(satellites().location).toBe(1100 - 1024)
			new MessageStoreBackend(db, jidMap)
			expect(satellites()).toEqual({ location: 0, vcard: 0 })
			const sweep = [...executed].filter(sql =>
				/message_revoked r|engine_revoked_content_sweep|message_row_id IN \(/.test(sql)
			)
			expect(sweep.some(sql => /FROM message_revoked r/.test(sql))).toBe(true)
			for (const sql of sweep.filter(statement => !/^INSERT/.test(statement))) {
				const plan = (
					prepare(`EXPLAIN QUERY PLAN ${sql}`).all(
						...sql
							.split('?')
							.slice(1)
							.map(() => 0)
					) as Array<{ detail: string }>
				)
					.map(row => row.detail)
					.join(' | ')
				expect(plan).not.toMatch(/\bSCAN (?!.*USING (COVERING )?INDEX)/)
				expect(plan).not.toMatch(/TEMP B-TREE/)
			}
		})
	})

	/**
	 * PR #53 audit round 15, msgstore area (R15-R3-01..04), through the production
	 * store and processMessage. Parity: consumer 2.26.42.2, Business 2.26.40.73.
	 */
	const BOT = '867051314767696555@bot'
	const BOT_PN = '13135550002@s.whatsapp.net'
	const LIST = '1700000000@broadcast'
	const HOSTED = '5511933333333@hosted'
	const HOSTED_PN = '5511933333333@s.whatsapp.net'
	const bot = (verdict: 'bot-target' | 'claimed-author') => ({ authorized: true, admin: false, basis: verdict })
	const text = (key: WAMessageKey, ts = T): WAMessage =>
		({ key, messageTimestamp: ts, message: { conversation: key.id } }) as WAMessage
	const queued = (ctx: Parameters<typeof processMessage>[1]) =>
		(ctx.orphanQueue as unknown as { pending: { size: number } }).pending.size

	describe('R15-R3-01 a revoke of a bot message needs no sender check', () => {
		// consumer 2.26.42.2 C252819r.java:353 (`... || AbstractC19950u6.A03(original.B5L())`, smali
		// 19r.1.smali:2399-2428) with AbstractC19950u6.java:81-121; Business 2.26.40.73 C250118a.java:390.
		it('N2: applies a member revoke of a message the mirror recorded from a bot user or a PN bot-range user', async () => {
			theirs(GROUP, 'BOT-MSG', BOT)
			theirs(GROUP, 'BOTPN-MSG', BOT_PN)
			theirs(GROUP, 'BOT-ODD-KEY', BOT)
			const { ctx, revokes } = context()
			const accepted = [
				revoke(
					'RB1',
					{ remoteJid: GROUP, participant: C },
					{ remoteJid: GROUP, fromMe: false, participant: BOT, id: 'BOT-MSG' },
					'7'
				),
				revoke(
					'RB2',
					{ remoteJid: GROUP, participant: C },
					{ remoteJid: GROUP, fromMe: false, participant: BOT_PN, id: 'BOTPN-MSG' }
				),
				// The recorded sender decides, not the key: the app reads the original's sender.
				revoke('RB3', { remoteJid: GROUP, participant: C }, { remoteJid: GROUP, fromMe: true, id: 'BOT-ODD-KEY' })
			]
			for (const message of accepted) await processMessage(message, ctx)
			expect(revokes()).toEqual([
				{ remoteJid: GROUP, fromMe: false, participant: BOT, id: 'BOT-MSG' },
				{ remoteJid: GROUP, fromMe: false, participant: BOT_PN, id: 'BOTPN-MSG' },
				{ remoteJid: GROUP, fromMe: false, participant: C, id: 'BOT-ODD-KEY' }
			])
			for (const id of ['BOT-MSG', 'BOTPN-MSG', 'BOT-ODD-KEY']) {
				expect(rows(id)).toEqual([expect.objectContaining({ message_type: 15, text_data: null })])
				expect(revokedAdmin(id)).toEqual([{ admin: null }])
			}

			expect(accepted.map(verdictOf)).toEqual([bot('bot-target'), bot('bot-target'), bot('bot-target')])
		})

		it('N2b: without a stored target accepts a key naming a bot as claimed and decides again on the arriving target', async () => {
			const known = context({
				messageStoreBackend: undefined,
				addOnBackend: undefined,
				getMessage: async () => ({ conversation: 'bot answer' })
			})
			const claimed = [
				revoke(
					'RB1',
					{ remoteJid: GROUP, participant: C },
					{ remoteJid: GROUP, fromMe: false, participant: BOT, id: 'BOT-X' },
					'7'
				),
				revoke(
					'RB2',
					{ remoteJid: GROUP, participant: C },
					{ remoteJid: GROUP, fromMe: false, participant: '13135550002:4@s.whatsapp.net', id: 'BOTPN-X' }
				)
			]
			for (const message of claimed) await processMessage(message, known.ctx)
			expect(known.revokes()).toEqual([
				{ remoteJid: GROUP, fromMe: false, participant: BOT, id: 'BOT-X' },
				{ remoteJid: GROUP, fromMe: false, participant: BOT_PN, id: 'BOTPN-X' }
			])
			expect(claimed.map(verdictOf)).toEqual([bot('claimed-author'), bot('claimed-author')])

			// Orphans: the bot's message arrives later; a key naming a bot whose id arrives from a member.
			const { ctx, revokes } = context()
			await processMessage(
				revoke(
					'RB3',
					{ remoteJid: GROUP, participant: C },
					{ remoteJid: GROUP, fromMe: false, participant: BOT, id: 'LATE-BOT' }
				),
				ctx
			)
			await processMessage(
				revoke(
					'RB4',
					{ remoteJid: GROUP, participant: C },
					{ remoteJid: GROUP, fromMe: false, participant: BOT, id: 'LATE-B' }
				),
				ctx
			)
			await processMessage(text({ remoteJid: GROUP, fromMe: false, participant: BOT, id: 'LATE-BOT' }), ctx)
			await processMessage(text({ remoteJid: GROUP, fromMe: false, participant: B, id: 'LATE-B' }), ctx)
			expect(revokes()).toEqual([{ remoteJid: GROUP, fromMe: false, participant: BOT, id: 'LATE-BOT' }])
			expect(rows('LATE-BOT')).toEqual([expect.objectContaining({ message_type: 15, text_data: null })])
			intact('LATE-B')
		})

		it('keeps refusing members and contacts (G1, G2, S1), a bot-named key on a member row and identities outside the bot predicate', async () => {
			theirs(GROUP, 'B-MSG', B)
			theirs(GROUP, 'B-MSG2', B)
			theirs(STATUS, 'B-ST', B)
			// Just outside the PN bot ranges, and a bot number on another server (AbstractC19950u6.A06 needs a PhoneUserJid).
			const near = [
				['NEAR-1', '13135560000@s.whatsapp.net'],
				['NEAR-2', '13165550100@s.whatsapp.net'],
				['NEAR-3', '13135550002@lid'],
				['NEAR-4', '13135550002@hosted']
			] as const
			for (const [id, sender] of near) theirs(GROUP, id, sender)
			const { ctx, revokes } = context()
			const attempts = [
				revoke('G1', { remoteJid: GROUP, participant: C }, { remoteJid: GROUP, fromMe: true, id: 'B-MSG' }),
				revoke(
					'G2',
					{ remoteJid: GROUP, participant: C },
					{ remoteJid: GROUP, fromMe: false, participant: B, id: 'B-MSG2' }
				),
				revoke('S1', { remoteJid: STATUS, participant: C }, { remoteJid: STATUS, fromMe: true, id: 'B-ST' }),
				// The key names a bot, the recorded sender is a member.
				revoke(
					'R1',
					{ remoteJid: GROUP, participant: C },
					{ remoteJid: GROUP, fromMe: false, participant: BOT, id: 'B-MSG' }
				),
				// The key names the recorded sender itself.
				...near.map(([id, sender], index) =>
					revoke(
						`R${index + 2}`,
						{ remoteJid: GROUP, participant: C },
						{ remoteJid: GROUP, fromMe: false, participant: sender, id }
					)
				)
			]
			for (const attempt of attempts) await processMessage(attempt, ctx)
			expect(revokes()).toEqual([])
			for (const id of ['B-MSG', 'B-MSG2', 'B-ST', 'NEAR-1', 'NEAR-2', 'NEAR-3', 'NEAR-4']) intact(id)
			expect(attempts.map(verdictOf)).toEqual(
				Array.from({ length: attempts.length }, () => ({ authorized: false, reason: 'not-target-author' }))
			)

			// Without a mirror, a key naming a near-bot identity or a hosted form of a bot number stays refused.
			const bare = context({
				messageStoreBackend: undefined,
				addOnBackend: undefined,
				getMessage: async () => ({ conversation: 'x' })
			})
			const bareAttempts = ['13135560000@s.whatsapp.net', '13135550002@lid', '13135550002:3@hosted'].map(
				(participant, index) =>
					revoke(
						`RX${index}`,
						{ remoteJid: GROUP, participant: C },
						{ remoteJid: GROUP, fromMe: false, participant, id: `X${index}` }
					)
			)
			for (const attempt of bareAttempts) await processMessage(attempt, bare.ctx)
			expect(bare.revokes()).toEqual([])
			for (const attempt of bareAttempts)
				expect(verdictOf(attempt)).toEqual({ authorized: false, reason: 'not-target-author' })
		})

		it('ends the bot share of the revoked message, not the revoking member share with the same id', async () => {
			const withMirror = context({ locationBackend: locations })
			await processMessage(live({ remoteJid: GROUP, fromMe: false, participant: BOT, id: 'BOT-LIVE' }), withMirror.ctx)
			locations.upsertLocationSharer({
				remoteJid: GROUP,
				fromMe: 0,
				remoteResource: C,
				expires: T * 1000,
				messageId: 'BOT-LIVE'
			})
			await processMessage(
				revoke(
					'RL1',
					{ remoteJid: GROUP, participant: C },
					{ remoteJid: GROUP, fromMe: false, participant: BOT, id: 'BOT-LIVE' }
				),
				withMirror.ctx
			)
			expect(withMirror.revokes()).toHaveLength(1)
			expect(locations.listLocationSharers()).toEqual([
				expect.objectContaining({ remoteResource: C, messageId: 'BOT-LIVE' })
			])

			// Without a mirror (claimed on a key naming the bot), the same.
			const bare = context({ locationBackend: locations, messageStoreBackend: undefined, addOnBackend: undefined })
			for (const resource of [BOT, C])
				locations.upsertLocationSharer({
					remoteJid: GROUP,
					fromMe: 0,
					remoteResource: resource,
					expires: T * 1000,
					messageId: 'BOT-LIVE2'
				})
			await processMessage(
				revoke(
					'RL2',
					{ remoteJid: GROUP, participant: C },
					{ remoteJid: GROUP, fromMe: false, participant: BOT, id: 'BOT-LIVE2' }
				),
				bare.ctx
			)
			expect(locations.listLocationSharers().filter(sharer => sharer.messageId === 'BOT-LIVE2')).toEqual([
				expect.objectContaining({ remoteResource: C })
			])
		})
	})

	describe('R15-R3-02 the REVOKE update tells a verified revoke from one the key alleges', () => {
		it('N1/N1b: carries the verdict the engine applied: target-sender against the mirror, claimed-author without it, and the replay verdict', async () => {
			theirs(GROUP, 'B-STORED', B)
			const stored = context()
			await processMessage(
				revoke('R1', { remoteJid: GROUP, participant: B }, { remoteJid: GROUP, fromMe: true, id: 'B-STORED' }),
				stored.ctx
			)
			// Mirror configured, no row of the target, the consumer's getMessage has an original: emitted now, as claimed.
			const consumerOnly = context({ getMessage: async () => ({ conversation: 'consumer copy' }) })
			await processMessage(
				revoke('R2', { remoteJid: GROUP, participant: C }, { remoteJid: GROUP, fromMe: true, id: 'B-X' }),
				consumerOnly.ctx
			)
			// No mirror at all: the same.
			const bare = context({
				messageStoreBackend: undefined,
				addOnBackend: undefined,
				getMessage: async () => ({ conversation: 'consumer copy' })
			})
			await processMessage(
				revoke('R3', { remoteJid: STATUS, participant: C }, { remoteJid: STATUS, fromMe: true, id: 'B-ST' }),
				bare.ctx
			)
			// Orphan: decided again against the arriving target.
			const orphan = context()
			await processMessage(
				revoke('R4', { remoteJid: GROUP, participant: B }, { remoteJid: GROUP, fromMe: true, id: 'LATE' }),
				orphan.ctx
			)
			await processMessage(text({ remoteJid: GROUP, fromMe: false, participant: B, id: 'LATE' }), orphan.ctx)
			const verdicts = (updates: ReturnType<ReturnType<typeof context>['revokeUpdates']>) =>
				updates.map(update => [update.key.participant, update.update.revokeAuthorization])
			expect(verdicts(stored.revokeUpdates())).toEqual([
				[B, { authorized: true, admin: false, basis: 'target-sender' }]
			])
			expect(verdicts(consumerOnly.revokeUpdates())).toEqual([
				[C, { authorized: true, admin: false, basis: 'claimed-author' }]
			])
			expect(verdicts(bare.revokeUpdates())).toEqual([[C, { authorized: true, admin: false, basis: 'claimed-author' }]])
			expect(verdicts(orphan.revokeUpdates())).toEqual([
				[B, { authorized: true, admin: false, basis: 'target-sender' }]
			])
		})
	})

	describe('R15-R3-03 an admin revoke records its admin, also from this socket and over an earlier revoke', () => {
		it('N3: records our PN as the admin of our own edit="8" revoke and keeps a row revoked before as it is', async () => {
			theirs(GROUP, 'B-Y', B)
			theirs(GROUP, 'B-Z', B)
			const { ctx, revokes } = context()
			// The own event of an admin revoke this socket sent (messages-send copies edit into stanzaEdit).
			const own = revoke(
				'RV-OWN',
				{ remoteJid: GROUP, fromMe: true },
				{ remoteJid: GROUP, fromMe: false, participant: B, id: 'B-Y' },
				'8'
			)
			await processMessage(own, ctx)
			// B-Z: revoked first without an admin (a copy of the revoke without its edit attribute), then as admin.
			await processMessage(
				revoke(
					'RV-1',
					{ remoteJid: GROUP, fromMe: true, participant: '5511999999999:3@s.whatsapp.net' },
					{ remoteJid: GROUP, fromMe: false, participant: B, id: 'B-Z' }
				),
				ctx
			)
			expect(revokedAdmin('B-Z')).toEqual([{ admin: null }])
			await processMessage(
				revoke(
					'RV-2',
					{ remoteJid: GROUP, participant: C },
					{ remoteJid: GROUP, fromMe: false, participant: B, id: 'B-Z' },
					'8'
				),
				ctx
			)
			expect(revokes()).toHaveLength(3)
			expect(verdictOf(own)).toEqual({ authorized: true, admin: true, basis: 'own-identity' })
			expect(revokedAdmin('B-Y')).toEqual([{ admin: ME.id }])
			// R18 (A4): a revoke of someone else's message the mirror already revoked is
			// dropped (`revoke-drop-terminal`, Business 2.26.40.73 smali X/18a.1.smali:1795-1853):
			// the update is still emitted, the row keeps the first revoke's facts.
			expect(revokedAdmin('B-Z')).toEqual([{ admin: null }])
			await processMessage(
				revoke('RV-3', { remoteJid: GROUP, participant: B }, { remoteJid: GROUP, fromMe: true, id: 'B-Z' }),
				ctx
			)
			expect(revokedAdmin('B-Z')).toEqual([{ admin: null }])
		})

		it('updates admin_jid_row_id of an existing message_revoked row through recordRevoke', () => {
			theirs(GROUP, 'B-R', B)
			backend.recordRevoke({ chatJid: GROUP, fromMe: false, revokedKeyId: 'B-R', revokeTimestamp: T + 1 })
			backend.recordRevoke({ chatJid: GROUP, fromMe: false, revokedKeyId: 'B-R', revokeTimestamp: T + 2, adminJid: C })
			expect(revokedAdmin('B-R')).toEqual([{ admin: C }])
			backend.recordRevoke({ chatJid: GROUP, fromMe: false, revokedKeyId: 'B-R', revokeTimestamp: T + 3 })
			expect(revokedAdmin('B-R')).toEqual([{ admin: C }])
			expect(
				db
					.prepare(
						'SELECT r.revoke_timestamp FROM message_revoked r JOIN message m ON m._id = r.message_row_id WHERE m.key_id = ?'
					)
					.all('B-R')
			).toEqual([{ revoke_timestamp: T + 3 }])
		})

		it('sends edit="8" for someone else message in a g.us, temp or interop.g.us group and edit="7" otherwise', () => {
			const edit = (remoteJid: string, fromMe: boolean, participant?: string) =>
				getRevokeStanzaEdit({ remoteJid, fromMe, id: 'X', ...(participant ? { participant } : {}) })
			for (const chat of [GROUP, '12345-67890@temp', INTEROP]) {
				expect(edit(chat, false, B)).toBe('8')
				expect(edit(chat, true)).toBe('7')
			}

			for (const chat of [B, B_LID, HOSTED, STATUS, LIST, '123@newsletter', BOT]) expect(edit(chat, false, B)).toBe('7')
		})
	})

	describe('R15-R3-04 a revoke finds its target in the chat the row was recorded under', () => {
		it('N7: a broadcast-list revoke by the author revokes the row recorded under the sender, ends the share and queues nothing', async () => {
			const { ctx, revokes } = context({ locationBackend: locations })
			await processMessage(text({ remoteJid: LIST, fromMe: false, participant: B, id: 'BL-1' }), ctx)
			await processMessage(live({ remoteJid: LIST, fromMe: false, participant: B, id: 'BL-LIVE' }), ctx)
			expect(rows('BL-1')).toEqual([expect.objectContaining({ chat: B, message_type: 0 })])
			expect(locations.listLocationSharers()).toHaveLength(1)
			const accepted = [
				revoke('RBL', { remoteJid: LIST, participant: B }, { remoteJid: LIST, fromMe: true, id: 'BL-1' }),
				revoke('RBL2', { remoteJid: LIST, participant: B }, { remoteJid: LIST, fromMe: true, id: 'BL-LIVE' })
			]
			for (const message of accepted) await processMessage(message, ctx)
			expect(revokes()).toEqual([
				{ remoteJid: LIST, fromMe: false, id: 'BL-1' },
				{ remoteJid: LIST, fromMe: false, id: 'BL-LIVE' }
			])
			for (const id of ['BL-1', 'BL-LIVE']) {
				expect(rows(id)).toEqual([expect.objectContaining({ chat: B, message_type: 15, text_data: null })])
				expect(revokedAdmin(id)).toEqual([{ admin: null }])
			}

			expect(accepted.map(verdictOf)).toEqual([
				{ authorized: true, admin: false, basis: 'target-sender' },
				{ authorized: true, admin: false, basis: 'target-sender' }
			])
			expect(locations.listLocationSharers()).toEqual([])
			expect(queued(ctx)).toBe(0)
		})

		it('a broadcast-list revoke by another contact, or by our own device, never reaches the author row', async () => {
			const { ctx, revokes } = context()
			await processMessage(text({ remoteJid: LIST, fromMe: false, participant: B, id: 'BL-B' }), ctx)
			const attempt = revoke('RC', { remoteJid: LIST, participant: C }, { remoteJid: LIST, fromMe: true, id: 'BL-B' })
			await processMessage(attempt, ctx)
			expect(revokes()).toEqual([])
			intact('BL-B')
			// Looked up in C's own chat, where no such row is stored: an orphan, decided again if it ever arrives.
			expect(queued(ctx)).toBe(1)

			// Our own device's list revoke stays in the list chat, where our own list message is recorded.
			mine(LIST, 'MY-LIST')
			for (const [id, wire] of [
				['RO1', { remoteJid: LIST, fromMe: true, id: 'MY-LIST' }],
				['RO2', { remoteJid: LIST, fromMe: false, participant: B, id: 'BL-B' }]
			] as const)
				await processMessage(revoke(id, { remoteJid: LIST, fromMe: true }, wire), ctx)
			expect(rows('MY-LIST')).toEqual([expect.objectContaining({ chat: LIST, message_type: 15, text_data: null })])
			intact('BL-B')
		})

		it('N8: a hosted 1:1 revoke revokes the row recorded under the hosted chat and ends its share', async () => {
			const { ctx, revokes } = context({ locationBackend: locations })
			await processMessage(text({ remoteJid: HOSTED, fromMe: false, id: 'H-1' }), ctx)
			await processMessage(live({ remoteJid: HOSTED, fromMe: false, id: 'H-LIVE' }), ctx)
			expect(rows('H-1')).toEqual([expect.objectContaining({ chat: HOSTED, message_type: 0 })])
			expect(locations.listLocationSharers()).toHaveLength(1)
			const accepted = [
				revoke('RH', { remoteJid: HOSTED }, { remoteJid: HOSTED, fromMe: true, id: 'H-1' }),
				revoke('RH2', { remoteJid: HOSTED }, { remoteJid: HOSTED, fromMe: true, id: 'H-LIVE' })
			]
			for (const message of accepted) await processMessage(message, ctx)
			expect(revokes()).toEqual([
				{ remoteJid: HOSTED_PN, fromMe: false, id: 'H-1' },
				{ remoteJid: HOSTED_PN, fromMe: false, id: 'H-LIVE' }
			])
			for (const id of ['H-1', 'H-LIVE']) {
				expect(rows(id)).toEqual([expect.objectContaining({ chat: HOSTED, message_type: 15, text_data: null })])
				expect(revokedAdmin(id)).toEqual([{ admin: null }])
			}

			expect(locations.listLocationSharers()).toEqual([])
			expect(queued(ctx)).toBe(0)

			// A history row kept under the hosted chat, revoked live in the PN form cleanMessage gives it.
			theirs(HOSTED, 'H-HIST', HOSTED)
			await processMessage(
				revoke('RH3', { remoteJid: HOSTED_PN }, { remoteJid: HOSTED_PN, fromMe: true, id: 'H-HIST' }),
				ctx
			)
			expect(rows('H-HIST')).toEqual([expect.objectContaining({ chat: HOSTED, message_type: 15, text_data: null })])
			expect(queued(ctx)).toBe(0)
		})
	})
})
