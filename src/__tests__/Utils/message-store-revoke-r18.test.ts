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
import { LocationBackend } from '../../Utils/multi-db-sqlite/location-backend'
import { MessageAddOnBackend } from '../../Utils/multi-db-sqlite/message-addon-backend'
import { MessageStoreBackend } from '../../Utils/multi-db-sqlite/message-store-backend'
import { MultiDbSqliteStore } from '../../Utils/multi-db-sqlite/store'
import type { SqliteDbLike, SqliteStatementLike } from '../../Utils/multi-db-sqlite/types'
import { OrphanQueue } from '../../Utils/orphan-queue'
import processMessage from '../../Utils/process-message'

/**
 * PR #53 audit round 18, msgstore revoke mirror (R-01, A6, A4), through the
 * production MultiDbSqliteStore and processMessage on each available driver:
 *
 * - R-01: a revoke revokes only the rows of the target's author, among rows of
 *   other senders that share its key id, and its verdict reads that author's row.
 * - A6: a target row recorded without a sender is not revoked on a claimed author.
 * - A4: the app's drop rules (`revoke-drop-old`, `revoke-drop-terminal`; Business
 *   2.26.40.73 smali `X/18a.1.smali:1719-1853`, consumer 2.26.42.2
 *   `X/19r.1.smali:2748-2973`) keep the target row, its satellites and its share.
 *
 * The messages.update REVOKE and the revokeAuthorization verdict stay as before.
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
const BOT = '867051314767696555@bot'
const GROUP = '120363000000001@g.us'
const STATUS = 'status@broadcast'
const NEWSLETTER = '120363000000009@newsletter'
const T = 1_770_000_000
const HOUR = 3600
const place = { degreesLatitude: -23.5, degreesLongitude: -46.6 }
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

/** A REVOKE stanza; `ts` is its messageTimestamp in seconds (`null`: none). */
const revoke = (id: string, stanza: WAMessageKey, wire: WAMessageKey, ts: number | null = T + 100, edit?: string) =>
	({
		key: { fromMe: false, ...stanza, id },
		...(ts === null ? {} : { messageTimestamp: ts }),
		message: { protocolMessage: { type: proto.Message.ProtocolMessage.Type.REVOKE, key: wire } },
		...(edit ? { stanzaEdit: edit } : {})
	}) as WAMessage

const verdictOf = (message: WAMessage) => (message as { revokeAuthorization?: unknown }).revokeAuthorization
const accepted = (basis: string, admin = false) => ({ authorized: true, admin, basis })

describe.each(drivers)('msgstore revoke mirror, audit round 18 (%s)', driverName => {
	let store: MultiDbSqliteStore
	let dir: string
	let db: SqliteDbLike
	let jidMap: JidMapBackend
	let backend: MessageStoreBackend
	let addOns: MessageAddOnBackend
	let locations: LocationBackend
	let previousDriver: string | undefined

	beforeAll(async () => {
		previousDriver = process.env.INFINITEAPI_SQLITE_DRIVER
		process.env.INFINITEAPI_SQLITE_DRIVER = driverName
		dir = await mkdtemp(join(tmpdir(), 'msgstore-revoke-r18-'))
		store = new MultiDbSqliteStore({ sessionDir: dir })
		await store.open()
	})

	beforeEach(() => {
		for (const file of ['msgstore.db', 'location.db'] as const) emptyTables(store.handle(file))
		db = store.handle('msgstore.db')
		jidMap = new JidMapBackend(db)
		backend = new MessageStoreBackend(db, jidMap)
		addOns = new MessageAddOnBackend(db, jidMap, backend)
		locations = new LocationBackend(store.handle('location.db'))
	})

	afterAll(async () => {
		store?.close()
		if (previousDriver === undefined) delete process.env.INFINITEAPI_SQLITE_DRIVER
		else process.env.INFINITEAPI_SQLITE_DRIVER = previousDriver
		if (dir) await rm(dir, { recursive: true, force: true })
	})

	const context = (extra: Partial<Parameters<typeof processMessage>[1]> = {}) => {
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
					}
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
		return { ctx, revokeUpdates }
	}

	/** Every row of a key id, by recorded sender (`''` for a row recorded without one). */
	const rows = (id: string) =>
		db
			.prepare(
				"SELECT COALESCE(s.raw_string, '') AS sender, m.message_type, m.text_data, " +
					'(SELECT COUNT(*) FROM message_revoked r WHERE r.message_row_id = m._id) AS revoked, ' +
					'(SELECT COUNT(*) FROM message_secret x WHERE x.message_row_id = m._id) + ' +
					'(SELECT COUNT(*) FROM message_vcard v WHERE v.message_row_id = m._id) AS satellites ' +
					'FROM message m LEFT JOIN jid s ON s._id = m.sender_jid_row_id WHERE m.key_id = ? ORDER BY m._id'
			)
			.all(id) as Array<{
			sender: string
			message_type: number
			text_data: string | null
			revoked: number
			satellites: number
		}>
	const intactRow = (sender: string, id: string) => ({
		sender,
		message_type: 0,
		text_data: id,
		revoked: 0,
		satellites: 2
	})
	const revokedRow = (sender: string) => ({ sender, message_type: 15, text_data: null, revoked: 1, satellites: 0 })
	const revokedFacts = (id: string) =>
		db
			.prepare(
				'SELECT r.revoke_timestamp, (SELECT raw_string FROM jid WHERE _id = r.admin_jid_row_id) AS admin ' +
					'FROM message_revoked r JOIN message m ON m._id = r.message_row_id WHERE m.key_id = ?'
			)
			.all(id)

	/** A row of `sender` (`''`: none recorded) with two content satellites (message_secret, message_vcard). */
	const stored = (chat: string, id: string, sender: string | null, timestamp = T, fromMe = false) => {
		const rowId = backend.recordMessage({
			chatJid: chat,
			fromMe,
			keyId: id,
			senderJid: sender,
			timestamp,
			messageType: 0,
			textData: id,
			messageSecret: Buffer.from(`secret-${id}`)
		})
		addOns.recordVcard({ messageRowId: rowId, vcard: `BEGIN:VCARD\nFN:${id}\nEND:VCARD` })
		return rowId
	}

	const text = (key: WAMessageKey, ts = T): WAMessage =>
		({ key, messageTimestamp: ts, message: { conversation: key.id } }) as WAMessage
	const live = (key: WAMessageKey, ts = T): WAMessage =>
		({ key, messageTimestamp: ts, message: { liveLocationMessage: { ...place, sequenceNumber: 1 } } }) as WAMessage

	describe('R-01 a revoke revokes only the rows of the target author', () => {
		it("B's revoke revokes only B's row, and C's revoke only C's, of rows sharing the key id", async () => {
			stored(GROUP, 'DUP', B)
			stored(GROUP, 'DUP', C)
			const { ctx, revokeUpdates } = context()
			const byB = revoke('RB', { remoteJid: GROUP, participant: B }, { remoteJid: GROUP, fromMe: true, id: 'DUP' })
			await processMessage(byB, ctx)
			expect(verdictOf(byB)).toEqual(accepted('target-sender'))
			expect(rows('DUP')).toEqual([revokedRow(B), intactRow(C, 'DUP')])

			emptyTables(db)
			stored(GROUP, 'DUP', B)
			stored(GROUP, 'DUP', C)
			// The verdict reads the row of the revoke's author, not an arbitrary row of the key.
			const byC = revoke('RC', { remoteJid: GROUP, participant: C }, { remoteJid: GROUP, fromMe: true, id: 'DUP' })
			await processMessage(byC, ctx)
			expect(verdictOf(byC)).toEqual(accepted('target-sender'))
			expect(rows('DUP')).toEqual([intactRow(B, 'DUP'), revokedRow(C)])
			expect(revokeUpdates().map(update => update.key)).toEqual([
				{ remoteJid: GROUP, fromMe: false, participant: B, id: 'DUP' },
				{ remoteJid: GROUP, fromMe: false, participant: C, id: 'DUP' }
			])
		})

		it("revokes the author's rows under its PN and LID forms, never another sender's", async () => {
			jidMap.storeMapping(B_USER, B_LID_USER)
			stored(GROUP, 'DUP2', B)
			stored(GROUP, 'DUP2', B_LID)
			stored(GROUP, 'DUP2', C)
			const { ctx } = context()
			const byB = revoke('RB', { remoteJid: GROUP, participant: B }, { remoteJid: GROUP, fromMe: true, id: 'DUP2' })
			await processMessage(byB, ctx)
			expect(verdictOf(byB)).toEqual(accepted('target-sender'))
			expect(rows('DUP2')).toEqual([revokedRow(B), revokedRow(B_LID), intactRow(C, 'DUP2')])
		})

		it('an edit="8" admin revoke revokes only the row of the participant its key names, with admin_jid', async () => {
			stored(GROUP, 'DUP3', B)
			stored(GROUP, 'DUP3', C)
			const { ctx } = context()
			const admin = revoke(
				'RA',
				{ remoteJid: GROUP, participant: D },
				{ remoteJid: GROUP, fromMe: false, participant: C, id: 'DUP3' },
				T + 100,
				'8'
			)
			await processMessage(admin, ctx)
			expect(verdictOf(admin)).toEqual(accepted('admin', true))
			expect(rows('DUP3')).toEqual([intactRow(B, 'DUP3'), revokedRow(C)])
			expect(revokedFacts('DUP3')).toEqual([{ revoke_timestamp: T + 100, admin: D }])
		})

		it('an admin revoke whose participant has no row revokes the single sender of the key, and none of several', async () => {
			// A LID-recorded sender the PN participant is not mapped to: the key names one message.
			stored(GROUP, 'ONE', B_LID)
			stored(GROUP, 'TWO', B)
			stored(GROUP, 'TWO', C)
			const { ctx, revokeUpdates } = context()
			for (const [rid, id] of [
				['RA1', 'ONE'],
				['RA2', 'TWO']
			] as const)
				await processMessage(
					revoke(
						rid,
						{ remoteJid: GROUP, participant: D },
						{ remoteJid: GROUP, fromMe: false, participant: id === 'ONE' ? B : E, id },
						T + 100,
						'8'
					),
					ctx
				)
			expect(rows('ONE')).toEqual([revokedRow(B_LID)])
			expect(rows('TWO')).toEqual([intactRow(B, 'TWO'), intactRow(C, 'TWO')])
			expect(revokeUpdates()).toHaveLength(2)
		})

		it("a member's revoke of a bot's message revokes only the bot's row", async () => {
			stored(GROUP, 'DUP4', C)
			stored(GROUP, 'DUP4', BOT)
			const { ctx } = context()
			const byD = revoke('RD', { remoteJid: GROUP, participant: D }, { remoteJid: GROUP, fromMe: true, id: 'DUP4' })
			await processMessage(byD, ctx)
			expect(verdictOf(byD)).toEqual(accepted('bot-target'))
			expect(rows('DUP4')).toEqual([intactRow(C, 'DUP4'), revokedRow(BOT)])
		})

		it("an orphan replay revokes the arriving target's rows only", async () => {
			const { ctx, revokeUpdates } = context()
			// Queued: no row of the key yet.
			await processMessage(
				revoke('RB', { remoteJid: GROUP, participant: B }, { remoteJid: GROUP, fromMe: true, id: 'LATE' }),
				ctx
			)
			// A history row of another sender with the same id (history import does not drain the queue).
			stored(GROUP, 'LATE', C)
			await processMessage(text({ remoteJid: GROUP, fromMe: false, participant: B, id: 'LATE' }), ctx)
			expect(revokeUpdates().map(update => update.update.revokeAuthorization)).toEqual([accepted('target-sender')])
			expect(rows('LATE')).toEqual([
				intactRow(C, 'LATE'),
				{ sender: B, message_type: 15, text_data: null, revoked: 1, satellites: 0 }
			])
		})

		it('our own message and our own device revoke are unchanged', async () => {
			stored(GROUP, 'MINE', null, T, true)
			stored(GROUP, 'B-BY-ME', B)
			stored(GROUP, 'B-BY-ME', C)
			const { ctx } = context()
			await processMessage(
				revoke('RO1', { remoteJid: GROUP, fromMe: true }, { remoteJid: GROUP, fromMe: true, id: 'MINE' }),
				ctx
			)
			await processMessage(
				revoke(
					'RO2',
					{ remoteJid: GROUP, fromMe: true },
					{ remoteJid: GROUP, fromMe: false, participant: B, id: 'B-BY-ME' }
				),
				ctx
			)
			expect(rows('MINE')).toEqual([revokedRow('')])
			expect(rows('B-BY-ME')).toEqual([revokedRow(B), intactRow(C, 'B-BY-ME')])
		})
	})

	describe('A6 a target row recorded without a sender is not revoked on a claimed author', () => {
		it('keeps the row and its satellites, while the update still carries the claimed-author verdict', async () => {
			stored(GROUP, 'NO-SENDER', '')
			const { ctx, revokeUpdates } = context()
			const claim = revoke(
				'RX',
				{ remoteJid: GROUP, participant: C },
				{ remoteJid: GROUP, fromMe: false, participant: C, id: 'NO-SENDER' }
			)
			await processMessage(claim, ctx)
			expect(verdictOf(claim)).toEqual(accepted('claimed-author'))
			expect(revokeUpdates().map(update => update.update.revokeAuthorization)).toEqual([accepted('claimed-author')])
			expect(rows('NO-SENDER')).toEqual([intactRow('', 'NO-SENDER')])
		})

		it('controls: a row with a sender refuses another member and is revoked by its author', async () => {
			stored(GROUP, 'WITH-SENDER', B)
			const { ctx } = context()
			const other = revoke(
				'RX',
				{ remoteJid: GROUP, participant: C },
				{ remoteJid: GROUP, fromMe: false, participant: C, id: 'WITH-SENDER' }
			)
			await processMessage(other, ctx)
			expect(verdictOf(other)).toEqual({ authorized: false, reason: 'not-target-author' })
			expect(rows('WITH-SENDER')).toEqual([intactRow(B, 'WITH-SENDER')])
			const author = revoke(
				'RB',
				{ remoteJid: GROUP, participant: B },
				{ remoteJid: GROUP, fromMe: true, id: 'WITH-SENDER' }
			)
			await processMessage(author, ctx)
			expect(verdictOf(author)).toEqual(accepted('target-sender'))
			expect(rows('WITH-SENDER')).toEqual([revokedRow(B)])
		})

		it('our own message recorded without a sender is still revoked by our own device', async () => {
			stored(GROUP, 'OWN', null, T, true)
			const { ctx } = context()
			await processMessage(
				revoke('RO', { remoteJid: GROUP, fromMe: true }, { remoteJid: GROUP, fromMe: true, id: 'OWN' }),
				ctx
			)
			expect(rows('OWN')).toEqual([revokedRow('')])
		})
	})

	describe('A4 the app drop rules keep the target', () => {
		it('a peer revoke more than 72 h after its message keeps the row; up to 72 h it applies', async () => {
			stored(B, 'OLD-80', B)
			stored(B, 'OLD-72-1', B)
			stored(B, 'AT-72', B)
			stored(B, 'NEW-71', B)
			const { ctx, revokeUpdates } = context()
			const attempts = [
				revoke('R1', { remoteJid: B }, { remoteJid: B, fromMe: true, id: 'OLD-80' }, T + 80 * HOUR),
				revoke('R2', { remoteJid: B }, { remoteJid: B, fromMe: true, id: 'OLD-72-1' }, T + 72 * HOUR + 1),
				revoke('R3', { remoteJid: B }, { remoteJid: B, fromMe: true, id: 'AT-72' }, T + 72 * HOUR),
				revoke('R4', { remoteJid: B }, { remoteJid: B, fromMe: true, id: 'NEW-71' }, T + 71 * HOUR)
			]
			for (const attempt of attempts) await processMessage(attempt, ctx)
			expect(rows('OLD-80')).toEqual([intactRow(B, 'OLD-80')])
			expect(rows('OLD-72-1')).toEqual([intactRow(B, 'OLD-72-1')])
			expect(rows('AT-72')).toEqual([revokedRow(B)])
			expect(rows('NEW-71')).toEqual([revokedRow(B)])
			// The update and its verdict are unchanged: the platform applies its own 72 h rule.
			expect(revokeUpdates().map(update => update.update.revokeAuthorization)).toEqual(
				attempts.map(() => accepted('one-to-one'))
			)
		})

		it('in a group: the author and an admin revoking an old message of someone else keep it', async () => {
			stored(GROUP, 'G-OLD', B)
			stored(GROUP, 'G-OLD-ADMIN', B)
			const { ctx } = context()
			await processMessage(
				revoke(
					'R1',
					{ remoteJid: GROUP, participant: B },
					{ remoteJid: GROUP, fromMe: true, id: 'G-OLD' },
					T + 80 * HOUR
				),
				ctx
			)
			await processMessage(
				revoke(
					'R2',
					{ remoteJid: GROUP, participant: D },
					{ remoteJid: GROUP, fromMe: false, participant: B, id: 'G-OLD-ADMIN' },
					T + 80 * HOUR,
					'8'
				),
				ctx
			)
			expect(rows('G-OLD')).toEqual([intactRow(B, 'G-OLD')])
			expect(rows('G-OLD-ADMIN')).toEqual([intactRow(B, 'G-OLD-ADMIN')])
		})

		it('our own message: our device revokes it at any age; an admin revoke of it obeys the rules', async () => {
			stored(GROUP, 'MY-OLD', null, T, true)
			stored(GROUP, 'MY-OLD-ADMIN', null, T, true)
			stored(GROUP, 'MY-NEW-ADMIN', null, T, true)
			const { ctx } = context()
			await processMessage(
				revoke(
					'R1',
					{ remoteJid: GROUP, fromMe: true },
					{ remoteJid: GROUP, fromMe: true, id: 'MY-OLD' },
					T + 80 * HOUR
				),
				ctx
			)
			for (const [rid, id, ts] of [
				['R2', 'MY-OLD-ADMIN', T + 80 * HOUR],
				['R3', 'MY-NEW-ADMIN', T + HOUR]
			] as const)
				await processMessage(
					revoke(
						rid,
						{ remoteJid: GROUP, participant: D },
						{ remoteJid: GROUP, fromMe: false, participant: ME_LID, id },
						ts,
						'8'
					),
					ctx
				)
			expect(rows('MY-OLD')).toEqual([revokedRow('')])
			expect(rows('MY-OLD-ADMIN')).toEqual([intactRow('', 'MY-OLD-ADMIN')])
			expect(rows('MY-NEW-ADMIN')).toEqual([revokedRow('')])
		})

		it('a revoke of a row already revoked (terminal) changes nothing; our own re-revoke of our message still applies', async () => {
			stored(GROUP, 'TERM', B)
			stored(GROUP, 'MY-TERM', null, T, true)
			const { ctx } = context()
			await processMessage(
				revoke('R1', { remoteJid: GROUP, participant: B }, { remoteJid: GROUP, fromMe: true, id: 'TERM' }, T + 10),
				ctx
			)
			await processMessage(
				revoke(
					'R2',
					{ remoteJid: GROUP, participant: D },
					{ remoteJid: GROUP, fromMe: false, participant: B, id: 'TERM' },
					T + 20,
					'8'
				),
				ctx
			)
			expect(revokedFacts('TERM')).toEqual([{ revoke_timestamp: T + 10, admin: null }])
			for (const ts of [T + 10, T + 20])
				await processMessage(
					revoke(`RO-${ts}`, { remoteJid: GROUP, fromMe: true }, { remoteJid: GROUP, fromMe: true, id: 'MY-TERM' }, ts),
					ctx
				)
			expect(revokedFacts('MY-TERM')).toEqual([{ revoke_timestamp: T + 20, admin: null }])
		})

		it('applies when either time is unknown, in a newsletter, and to our own device revoke of a status of someone else', async () => {
			stored(B, 'NO-REVOKE-TS', B)
			stored(B, 'NO-ROW-TS', B, 0)
			stored(NEWSLETTER, 'NL-OLD', NEWSLETTER)
			stored(STATUS, 'ST-BY-ME', B)
			stored(STATUS, 'ST-BY-B', B)
			const { ctx } = context()
			await processMessage(
				revoke('R1', { remoteJid: B }, { remoteJid: B, fromMe: true, id: 'NO-REVOKE-TS' }, null),
				ctx
			)
			await processMessage(
				revoke('R2', { remoteJid: B }, { remoteJid: B, fromMe: true, id: 'NO-ROW-TS' }, T + 80 * HOUR),
				ctx
			)
			await processMessage(
				revoke('R3', { remoteJid: NEWSLETTER }, { remoteJid: NEWSLETTER, fromMe: true, id: 'NL-OLD' }, T + 80 * HOUR),
				ctx
			)
			// Business 2.26.40.73 smali X/18a.1.smali:1533-1547: our own revoke of a status of someone else skips the rules.
			await processMessage(
				revoke(
					'R4',
					{ remoteJid: STATUS, fromMe: true },
					{ remoteJid: STATUS, fromMe: false, participant: B, id: 'ST-BY-ME' },
					T + 80 * HOUR
				),
				ctx
			)
			await processMessage(
				revoke(
					'R5',
					{ remoteJid: STATUS, participant: B },
					{ remoteJid: STATUS, fromMe: true, id: 'ST-BY-B' },
					T + 80 * HOUR
				),
				ctx
			)
			expect(rows('NO-REVOKE-TS')).toEqual([revokedRow(B)])
			expect(rows('NO-ROW-TS')).toEqual([revokedRow(B)])
			expect(rows('NL-OLD')).toEqual([revokedRow(NEWSLETTER)])
			expect(rows('ST-BY-ME')).toEqual([revokedRow(B)])
			expect(rows('ST-BY-B')).toEqual([intactRow(B, 'ST-BY-B')])
		})

		it('a dropped revoke does not end the live-location share; an applied one does', async () => {
			const { ctx } = context({ locationBackend: locations })
			await processMessage(live({ remoteJid: B, fromMe: false, id: 'LIVE-OLD' }), ctx)
			await processMessage(live({ remoteJid: B, fromMe: false, id: 'LIVE-NEW' }), ctx)
			expect(locations.listLocationSharers()).toHaveLength(2)
			await processMessage(
				revoke('R1', { remoteJid: B }, { remoteJid: B, fromMe: true, id: 'LIVE-OLD' }, T + 80 * HOUR),
				ctx
			)
			await processMessage(
				revoke('R2', { remoteJid: B }, { remoteJid: B, fromMe: true, id: 'LIVE-NEW' }, T + HOUR),
				ctx
			)
			expect(locations.listLocationSharers().map(sharer => sharer.messageId)).toEqual(['LIVE-OLD'])
			expect(rows('LIVE-OLD')).toEqual([expect.objectContaining({ message_type: 16, revoked: 0 })])
		})

		it('an orphan revoke replayed against an arriving target more than 72 h older keeps it', async () => {
			const { ctx, revokeUpdates } = context()
			await processMessage(
				revoke('R1', { remoteJid: B }, { remoteJid: B, fromMe: true, id: 'LATE-OLD' }, T + 80 * HOUR),
				ctx
			)
			await processMessage(text({ remoteJid: B, fromMe: false, id: 'LATE-OLD' }, T), ctx)
			expect(revokeUpdates()).toHaveLength(1)
			expect(rows('LATE-OLD')).toEqual([
				{ sender: B, message_type: 0, text_data: 'LATE-OLD', revoked: 0, satellites: 0 }
			])
		})
	})
})
