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
import { aesEncryptGCM, hmacSign, sha256 } from '../../Utils/crypto'
import type { ILogger } from '../../Utils/logger'
import { JidMapBackend } from '../../Utils/multi-db-sqlite/lid-mapping-backend'
import { LocationBackend } from '../../Utils/multi-db-sqlite/location-backend'
import { MessageAddOnBackend } from '../../Utils/multi-db-sqlite/message-addon-backend'
import { MessageMediaBackend } from '../../Utils/multi-db-sqlite/message-media-backend'
import {
	MessageStoreBackend,
	PENDING_RANGE_EVICTION_RECORD_MAX_ROWS,
	type RecordMessageInput
} from '../../Utils/multi-db-sqlite/message-store-backend'
import { MultiDbSqliteStore } from '../../Utils/multi-db-sqlite/store'
import type { SqliteDbLike, SqliteStatementLike } from '../../Utils/multi-db-sqlite/types'
import { OrphanQueue } from '../../Utils/orphan-queue'
import processMessage, { isRevokeAuthorizedForTarget, mirrorHistoryMessagesToStore } from '../../Utils/process-message'

/**
 * Revoked rows and the bounded eviction records (PR #53 audit round 11,
 * R11-R3-01..04): a revoked row never regains content, a revoke removes the
 * content satellites of every row it revokes, a 1:1 revoke by the other party
 * never reaches a message of ours, and the per-chat eviction records of the
 * pending range queue stay within their bound. Every case runs through the
 * production MultiDbSqliteStore boundary on each available driver.
 */

const PN_USER = '5511988887777'
const LID_USER = '123456789012345'
const PN = `${PN_USER}@s.whatsapp.net`
const LID = `${LID_USER}@lid`
const ME: Contact = { id: '5511999999999@s.whatsapp.net', name: 'me' }
const ME_LID = '100000000000009@lid'
const GROUP = '120363000000001@g.us'
const T = 1_770_000_000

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

// Generated once: initAuthCreds() derives key pairs, most of a case's cost; processMessage never mutates creds.
const BASE_CREDS = initAuthCreds()

const place = { degreesLatitude: -23.5, degreesLongitude: -46.6, name: 'secret place' }

const revoke = (id: string, stanza: WAMessageKey, wire: WAMessageKey): WAMessage =>
	({
		key: { fromMe: false, ...stanza, id },
		messageTimestamp: T + 100,
		message: { protocolMessage: { type: proto.Message.ProtocolMessage.Type.REVOKE, key: wire } }
	}) as WAMessage

/** An admin revoke: the stanza carries edit="8" (R13-R3-01; an admin-shaped wire key alone is no admin revoke). */
const adminRevoke = (id: string, stanza: WAMessageKey, wire: WAMessageKey): WAMessage => ({
	...revoke(id, stanza, wire),
	stanzaEdit: '8'
})

/** The other party revokes its own message: its wire key says fromMe=true. */
const peerRevokesOwn = (id: string, targetId: string, chat = PN) =>
	revoke(id, { remoteJid: chat }, { remoteJid: chat, fromMe: true, id: targetId })

/** The other party's revoke whose wire key points at one of our messages. */
const peerRevokesMine = (id: string, targetId: string, chat = PN) =>
	revoke(id, { remoteJid: chat }, { remoteJid: chat, fromMe: false, id: targetId })

const CONTENT_TABLES = [
	'message_secret',
	'message_album',
	'message_sticker_pack',
	'message_sticker_pack_stickers',
	'message_media',
	'message_view_once_media',
	'message_thumbnail',
	'message_poll',
	'message_poll_option',
	'message_location',
	'message_vcard',
	'message_vcard_jid',
	'audio_data',
	'transcription_segment',
	'message_streaming_sidecar',
	'mms_thumbnail_metadata',
	'message_ui_elements'
] as const

const ROW_TABLES = ['message_details', 'message_send_count', 'receipt_user', 'engine_message_range_state'] as const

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

describe.each(drivers)('msgstore revoked rows and bounded eviction records (%s)', driverName => {
	let db: SqliteDbLike
	let jidMap: JidMapBackend
	let backend: MessageStoreBackend
	let addOns: MessageAddOnBackend
	let media: MessageMediaBackend
	let locations: LocationBackend
	let store: MultiDbSqliteStore
	let dir: string
	let previousDriver: string | undefined

	const backends = () => {
		db = store.handle('msgstore.db')
		jidMap = new JidMapBackend(db)
		backend = new MessageStoreBackend(db, jidMap)
		addOns = new MessageAddOnBackend(db, jidMap, backend)
		media = new MessageMediaBackend(db)
		locations = new LocationBackend(store.handle('location.db'))
	}

	const open = async () => {
		store = new MultiDbSqliteStore({ sessionDir: dir })
		await store.open()
		backends()
	}

	const reopen = async () => {
		store.close()
		await open()
	}

	// One production store per driver: opening its database files was most of
	// each case's cost. Every case starts from empty msgstore.db and location.db
	// tables (AUTOINCREMENT counters included) and new backends, which run their
	// open-time passes as a fresh open does.
	beforeAll(async () => {
		previousDriver = process.env.INFINITEAPI_SQLITE_DRIVER
		process.env.INFINITEAPI_SQLITE_DRIVER = driverName
		dir = await mkdtemp(join(tmpdir(), 'msgstore-revoke-content-'))
		await open()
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

	const mapPair = () => jidMap.storeMapping(PN_USER, LID_USER)

	const count = (sql: string, ...params: unknown[]) => (db.prepare(sql).get(...params) as { count: number }).count

	const rowsOf = (keyId: string) =>
		db
			.prepare(
				'SELECT j.raw_string AS chat, m._id AS id, m.from_me, m.message_type, m.text_data FROM message m ' +
					'JOIN chat c ON c._id = m.chat_row_id JOIN jid j ON j._id = c.jid_row_id WHERE m.key_id = ? ORDER BY j.raw_string'
			)
			.all(keyId) as Array<{
			chat: string
			id: number
			from_me: number
			message_type: number | null
			text_data: string | null
		}>

	const locationRows = () =>
		db
			.prepare(
				'SELECT message_row_id, place_name, live_location_final_latitude AS final_latitude FROM message_location ORDER BY message_row_id'
			)
			.all()

	const satellitesOf = (tables: readonly string[], rowId: number) =>
		Object.fromEntries(
			tables.map(table => [table, count(`SELECT COUNT(*) AS count FROM ${table} WHERE message_row_id = ?`, rowId)])
		)

	const addOnsOf = (rowId: number) =>
		count('SELECT COUNT(*) AS count FROM message_add_on WHERE parent_message_row_id = ?', rowId) +
		count(
			'SELECT COUNT(*) AS count FROM message_add_on_reaction WHERE message_add_on_row_id IN ' +
				'(SELECT _id FROM message_add_on WHERE parent_message_row_id = ?)',
			rowId
		)

	const liveContext = (meLid?: string, extra: Partial<Parameters<typeof processMessage>[1]> = {}) => {
		const events: Array<{ name: string; data: unknown }> = []
		const logger = makeLogger()
		const orphanQueue = new OrphanQueue(logger)
		const ctx: Parameters<typeof processMessage>[1] = {
			shouldProcessHistoryMsg: false,
			placeholderResendCache: undefined,
			ev: {
				emit: (name: string, data: unknown) => (events.push({ name, data }), true)
			} as unknown as BaileysEventEmitter,
			creds: { ...BASE_CREDS, me: { id: ME.id, ...(meLid ? { lid: meLid } : {}) } as Contact },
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
			orphanQueue,
			messageStoreBackend: backend,
			addOnBackend: addOns,
			...extra
		}
		const revokeUpdates = () =>
			events
				.filter(event => event.name === 'messages.update')
				.flatMap(event => event.data as Array<{ key: unknown; update: { messageStubType?: number } }>)
				.filter(update => update.update.messageStubType === proto.WebMessageInfo.StubType.REVOKE)
				.map(update => update.key)
		const reactions = () =>
			events.filter(event => event.name === 'messages.reaction').flatMap(event => event.data as unknown[])
		return { ctx, orphanQueue, revokeUpdates, reactions }
	}

	describe('R11-R3-01 a revoked row never regains a location', () => {
		it('writes no location for an original re-delivered under PN after a revoke hit its LID history row', async () => {
			mapPair()
			await mirrorHistoryMessagesToStore(
				[
					{
						key: { remoteJid: LID, fromMe: false, id: 'LOC' },
						messageTimestamp: T,
						message: { locationMessage: place }
					}
				],
				backend,
				makeLogger()
			)
			const { ctx, revokeUpdates } = liveContext()
			await processMessage(peerRevokesOwn('REV', 'LOC'), ctx)
			expect(rowsOf('LOC')).toEqual([expect.objectContaining({ chat: LID, message_type: 15, text_data: null })])
			expect(revokeUpdates()).toHaveLength(1)

			// The live copy arrives after the revoke (offline catch-up, out of order).
			await processMessage(
				{ key: { remoteJid: PN, fromMe: false, id: 'LOC' }, messageTimestamp: T, message: { locationMessage: place } },
				ctx
			)
			expect(rowsOf('LOC')).toEqual([expect.objectContaining({ chat: LID, message_type: 15, text_data: null })])
			expect(locationRows()).toEqual([])
		})

		it('writes no location for a re-delivered live location of a row revoked in the same form', async () => {
			const { ctx } = liveContext()
			const live = (extra: Partial<WAMessage> = {}): WAMessage => ({
				key: { remoteJid: PN, fromMe: false, id: 'LIVE' },
				messageTimestamp: T,
				message: { liveLocationMessage: { ...place, sequenceNumber: 1 } },
				...extra
			})
			await processMessage(live(), ctx)
			expect(locationRows()).toEqual([expect.objectContaining({ message_row_id: rowsOf('LIVE')[0]!.id })])
			await processMessage(peerRevokesOwn('REV', 'LIVE'), ctx)
			await processMessage(live({ finalLiveLocation: { degreesLatitude: -1, degreesLongitude: -2 } }), ctx)
			expect(rowsOf('LIVE')).toEqual([expect.objectContaining({ chat: PN, message_type: 15 })])
			expect(locationRows()).toEqual([])
		})

		it('never writes a final location onto a revoked row, under either form, even one an earlier revision left a location on', async () => {
			mapPair()
			// Revoked rows that still carry a location, as a revoke of an earlier revision left them.
			const lidRow = backend.recordMessage({
				chatJid: LID,
				fromMe: false,
				keyId: 'OLD-LID',
				timestamp: T,
				messageType: 16
			})
			const pnRow = backend.recordMessage({
				chatJid: PN,
				fromMe: false,
				keyId: 'OLD-PN',
				timestamp: T,
				messageType: 16
			})
			const kept = backend.recordMessage({ chatJid: PN, fromMe: false, keyId: 'KEPT', timestamp: T, messageType: 16 })
			backend.recordRevoke({ chatJid: LID, fromMe: false, revokedKeyId: 'OLD-LID', revokeTimestamp: T + 1 })
			backend.recordRevoke({ chatJid: PN, fromMe: false, revokedKeyId: 'OLD-PN', revokeTimestamp: T + 1 })
			for (const messageRowId of [lidRow, pnRow, kept])
				addOns.recordLocation({ messageRowId, chatJid: PN, latitude: 1, longitude: 2, placeName: 'left over' })

			const { ctx } = liveContext()
			// A stanza that only carries the final location of a share: no content, so no record.
			for (const id of ['OLD-LID', 'OLD-PN', 'KEPT'])
				await processMessage(
					{
						key: { remoteJid: PN, fromMe: false, id },
						messageTimestamp: T + 5,
						finalLiveLocation: { degreesLatitude: -9, degreesLongitude: -8 }
					} as WAMessage,
					ctx
				)
			expect(locationRows()).toEqual([
				{ message_row_id: lidRow, place_name: 'left over', final_latitude: null },
				{ message_row_id: pnRow, place_name: 'left over', final_latitude: null },
				// The path itself still works for a row that is not revoked.
				{ message_row_id: kept, place_name: 'left over', final_latitude: -9 }
			])
		})
	})

	describe('R11-R3-02 a revoke removes the content satellites', () => {
		/** A row of `keyId` under `chatJid` with every content and row satellite the mirror stores. */
		const fullRow = (chatJid: string, keyId: string): number => {
			const input: RecordMessageInput = {
				chatJid,
				fromMe: false,
				keyId,
				senderJid: chatJid,
				timestamp: T,
				nativeTimestampMs: T * 1000,
				nativeSortId: 7,
				messageType: 1,
				textData: 'caption text',
				viewMode: 0,
				viewOnceState: 0,
				authorDeviceJid: `${chatJid.split('@')[0]}:3@${chatJid.split('@')[1]}`,
				messageSecret: Buffer.alloc(32, 7),
				album: { expectedImageCount: 2, expectedVideoCount: 0 },
				stickerPack: {
					stickerPackId: 'pack',
					trayIconFileName: 'tray.png',
					packName: 'Pack',
					packDescription: null,
					publisher: 'me',
					imageDataHash: null,
					stickerPackSize: 1,
					stickerPackOrigin: null,
					fileLength: 1,
					mediaKey: null,
					mediaKeyTimestamp: null,
					directPath: null,
					fileSha256: null,
					fileEncSha256: null,
					stickers: [
						{
							fileName: 'a.webp',
							isAnimated: false,
							emojis: '',
							accessibilityLabel: null,
							isLottie: false,
							mimetype: 'image/webp'
						}
					]
				}
			}
			const rowId = backend.recordMessage(input)
			media.recordMedia({ messageRowId: rowId, mimeType: 'image/jpeg', directPath: '/v/t62', caption: 'caption text' })
			media.recordThumbnail({ messageRowId: rowId, thumbnail: Buffer.from('thumb') })
			media.recordMmsThumbnail({ messageRowId: rowId, directPath: '/thumb', microThumbnail: Buffer.from('micro') })
			media.recordAudioData({ messageRowId: rowId, waveform: Buffer.alloc(64, 9) })
			media.recordStreamingSidecar({ messageRowId: rowId, sidecar: Buffer.from('sidecar'), timestamp: T })
			db.prepare(
				'INSERT INTO transcription_segment (message_row_id, substring_start, substring_length) VALUES (?, 0, 4)'
			).run(rowId)
			addOns.recordPoll({ messageRowId: rowId, encKey: Buffer.alloc(32, 1), selectableOptionsCount: 1 })
			const option = addOns.recordPollOption({ messageRowId: rowId, optionSha256: 'hash', optionName: 'yes' })
			addOns.recordLocation({ messageRowId: rowId, chatJid, latitude: 1, longitude: 2, placeName: 'home' })
			addOns.recordVcard({ messageRowId: rowId, vcard: 'BEGIN:VCARD\nTEL;waid=5511911112222:+55\nEND:VCARD' })
			addOns.recordUiElements(rowId, [{ elementType: 1, elementContent: 'button' }])
			addOns.recordReaction({
				chatJid,
				fromMe: false,
				keyId: `${keyId}-REACT`,
				senderJid: chatJid,
				parentMessageRowId: rowId,
				timestamp: T + 1,
				reaction: '+1',
				senderTimestamp: T + 1
			})
			addOns.recordPollVote({
				chatJid,
				fromMe: false,
				keyId: `${keyId}-VOTE`,
				senderJid: chatJid,
				parentMessageRowId: rowId,
				timestamp: T + 2,
				senderTimestamp: T + 2,
				selectedOptionRowIds: [option]
			})
			backend.recordSendAttempt(rowId)
			db.prepare(
				'INSERT INTO receipt_user (message_row_id, receipt_user_jid_row_id, receipt_timestamp) VALUES (?, 1, ?)'
			).run(rowId, T)
			return rowId
		}

		it('removes every content satellite, add-on and UI element of the revoked rows under both forms, and keeps the row satellites', () => {
			mapPair()
			const pnRow = fullRow(PN, 'K')
			const lidRow = fullRow(LID, 'K')
			const otherRow = fullRow(PN, 'OTHER')
			const everything = Object.fromEntries(
				[...CONTENT_TABLES, ...ROW_TABLES].map(table => [table, expect.any(Number)])
			)
			for (const rowId of [pnRow, lidRow]) {
				const before = satellitesOf([...CONTENT_TABLES, ...ROW_TABLES], rowId)
				expect(before).toEqual(everything)
				expect(Object.values(before).every(value => value > 0)).toBe(true)
				expect(addOnsOf(rowId)).toBeGreaterThan(0)
			}

			backend.recordRevoke({ chatJid: PN, fromMe: false, revokedKeyId: 'K', revokeTimestamp: T + 100 })

			expect(rowsOf('K')).toEqual([
				expect.objectContaining({ chat: LID, message_type: 15, text_data: null }),
				expect.objectContaining({ chat: PN, message_type: 15, text_data: null })
			])
			for (const rowId of [pnRow, lidRow]) {
				expect(satellitesOf(CONTENT_TABLES, rowId)).toEqual(Object.fromEntries(CONTENT_TABLES.map(table => [table, 0])))
				expect(addOnsOf(rowId)).toBe(0)
				expect(Object.values(satellitesOf(ROW_TABLES, rowId)).every(value => value > 0)).toBe(true)
				expect(count('SELECT COUNT(*) AS count FROM message_revoked WHERE message_row_id = ?', rowId)).toBe(1)
			}

			// Nothing of another message is touched; no orphaned children are left behind.
			expect(Object.values(satellitesOf([...CONTENT_TABLES, ...ROW_TABLES], otherRow)).every(value => value > 0)).toBe(
				true
			)
			expect(addOnsOf(otherRow)).toBeGreaterThan(0)
			expect(
				count(
					'SELECT COUNT(*) AS count FROM message_add_on_poll_vote_selected_option WHERE message_poll_option_id NOT IN ' +
						'(SELECT _id FROM message_poll_option)'
				)
			).toBe(0)
			expect(
				count(
					'SELECT COUNT(*) AS count FROM message_ui_element_context WHERE ui_element_row_id NOT IN (SELECT _id FROM message_ui_elements)'
				)
			).toBe(0)
		})

		it('removes the location of a live location revoked through processMessage', async () => {
			const { ctx, revokeUpdates } = liveContext()
			await processMessage(
				{ key: { remoteJid: PN, fromMe: false, id: 'L2' }, messageTimestamp: T, message: { locationMessage: place } },
				ctx
			)
			expect(locationRows()).toHaveLength(1)
			await processMessage(peerRevokesOwn('REV2', 'L2'), ctx)
			expect(revokeUpdates()).toEqual([{ remoteJid: PN, fromMe: false, id: 'L2' }])
			expect(rowsOf('L2')).toEqual([expect.objectContaining({ chat: PN, message_type: 15, text_data: null })])
			expect(locationRows()).toEqual([])
		})
	})

	describe('R11-R3-03 a 1:1 revoke by the other party never reaches a message of ours', () => {
		it('keeps both stored copies of our message and emits nothing for a peer revoke whose wire key says fromMe=false', async () => {
			mapPair()
			await mirrorHistoryMessagesToStore(
				[
					{
						key: { remoteJid: LID, fromMe: true, id: 'MINE' },
						messageTimestamp: T,
						message: { conversation: 'my text' }
					}
				],
				backend,
				makeLogger()
			)
			backend.recordMessage({
				chatJid: PN,
				fromMe: true,
				keyId: 'MINE',
				timestamp: T,
				messageType: 0,
				textData: 'my text'
			})
			const { ctx, orphanQueue, revokeUpdates } = liveContext()
			await processMessage(peerRevokesMine('PEER-REVOKE', 'MINE'), ctx)

			expect(rowsOf('MINE')).toEqual([
				expect.objectContaining({ chat: LID, from_me: 1, message_type: 0, text_data: 'my text' }),
				expect.objectContaining({ chat: PN, from_me: 1, message_type: 0, text_data: 'my text' })
			])
			expect(count('SELECT COUNT(*) AS count FROM message_revoked')).toBe(0)
			expect(revokeUpdates()).toEqual([])
			expect(orphanQueue.drain({ remoteJid: PN, fromMe: true, id: 'MINE' })).toEqual([])
		})

		it('refuses it whatever names us on the wire, under a LID chat too, and queues nothing for a later copy', async () => {
			const { ctx, revokeUpdates } = liveContext(ME_LID)
			// The wire participant names our PN, then our LID; the chat is PN, then LID.
			await processMessage(
				revoke('R1', { remoteJid: PN }, { remoteJid: PN, fromMe: false, participant: ME.id, id: 'A' }),
				ctx
			)
			await processMessage(
				revoke('R2', { remoteJid: LID }, { remoteJid: LID, fromMe: false, participant: ME_LID, id: 'B' }),
				ctx
			)
			await processMessage(peerRevokesMine('R3', 'C', LID), ctx)
			// Our messages arrive after the revokes (self-sync of our own sends).
			for (const [chat, id] of [
				[PN, 'A'],
				[LID, 'B'],
				[LID, 'C']
			] as const)
				await processMessage(
					{ key: { remoteJid: chat, fromMe: true, id }, messageTimestamp: T, message: { conversation: `mine ${id}` } },
					ctx
				)
			expect(revokeUpdates()).toEqual([])
			for (const id of ['A', 'B', 'C'])
				expect(rowsOf(id)).toEqual([expect.objectContaining({ from_me: 1, message_type: 0, text_data: `mine ${id}` })])
		})

		it('still applies a peer revoke of its own message, our own device revoke and a group admin revoke of our message', async () => {
			const { ctx, revokeUpdates } = liveContext(ME_LID)
			backend.recordMessage({
				chatJid: PN,
				fromMe: false,
				keyId: 'THEIRS',
				senderJid: PN,
				timestamp: T,
				messageType: 0,
				textData: 'x'
			})
			backend.recordMessage({ chatJid: PN, fromMe: true, keyId: 'OWN', timestamp: T, messageType: 0, textData: 'y' })
			backend.recordMessage({
				chatJid: GROUP,
				fromMe: true,
				keyId: 'GROUP-OWN',
				timestamp: T,
				messageType: 0,
				textData: 'z'
			})

			await processMessage(peerRevokesOwn('R-THEIRS', 'THEIRS'), ctx)
			// Self-sync: our other device revokes our message in the 1:1 chat.
			await processMessage(
				revoke('R-OWN', { remoteJid: PN, fromMe: true }, { remoteJid: PN, fromMe: true, id: 'OWN' }),
				ctx
			)
			// An admin revokes our group message: an edit="8" stanza whose wire key (fromMe=false) names our LID.
			await processMessage(
				adminRevoke(
					'R-ADMIN',
					{ remoteJid: GROUP, participant: PN },
					{ remoteJid: GROUP, fromMe: false, participant: ME_LID, id: 'GROUP-OWN' }
				),
				ctx
			)
			expect(revokeUpdates()).toEqual([
				{ remoteJid: PN, fromMe: false, id: 'THEIRS' },
				{ remoteJid: PN, fromMe: true, id: 'OWN' },
				{ remoteJid: GROUP, fromMe: true, id: 'GROUP-OWN' }
			])
			for (const id of ['THEIRS', 'OWN', 'GROUP-OWN'])
				expect(rowsOf(id)).toEqual([expect.objectContaining({ message_type: 15, text_data: null })])
		})

		it('decides authorization from the revoke author, the chat kind and, in a group, the admin-revoke wire key', () => {
			const mine = (remoteJid: string): WAMessageKey => ({ remoteJid, fromMe: true, id: 'X' })
			const authorized = (
				revokeKey: WAMessageKey,
				target: WAMessageKey,
				wire: WAMessageKey = { fromMe: false },
				edit?: string
			) => isRevokeAuthorizedForTarget(revokeKey, wire, target, ME.id, ME_LID, { edit })
			const adminShaped = { fromMe: false, participant: ME.id }
			// Every chat but a group: another author never reaches our message, whatever the wire key names
			// (R11-R3-03 for 1:1, round 11 extras for status and broadcast lists).
			for (const chat of [
				PN,
				LID,
				'5511988887777@hosted',
				'123456789012345@hosted.lid',
				'1313555000@bot',
				'1-1@interop',
				'status@broadcast',
				'123@broadcast'
			]) {
				expect(authorized({ remoteJid: chat, fromMe: false, participant: PN }, mine(chat), adminShaped)).toBe(false)
				expect(authorized({ remoteJid: chat, fromMe: false }, mine(chat))).toBe(false)
				expect(authorized({ remoteJid: chat, fromMe: true }, mine(chat))).toBe(true)
				// R13-R3-01: someone else's message, revoked by another author.
				const theirs = { ...mine(chat), fromMe: false }
				if (chat.endsWith('@broadcast')) {
					// Status and broadcast lists hold several authors: the target's author must be the revoke's
					// author, and a target whose author is unknown (no participant) is refused.
					expect(authorized({ remoteJid: chat, fromMe: false }, theirs)).toBe(false)
					expect(authorized({ remoteJid: chat, fromMe: false, participant: PN }, { ...theirs, participant: PN })).toBe(
						true
					)
					expect(authorized({ remoteJid: chat, fromMe: false, participant: LID }, { ...theirs, participant: PN })).toBe(
						false
					)
				} else {
					// 1:1: the peer is the only other author.
					expect(authorized({ remoteJid: chat, fromMe: false }, theirs)).toBe(true)
				}
			}

			// A stanza authored by one of our identities (device aliases and hosted forms included).
			for (const author of ['5511999999999:7@s.whatsapp.net', '5511999999999@hosted', '100000000000009:3@lid'])
				expect(authorized({ remoteJid: PN, fromMe: false, participant: author }, mine(PN))).toBe(true)
			// Same digits on the other server is not one of our identities.
			expect(authorized({ remoteJid: PN, fromMe: false, participant: '5511999999999@lid' }, mine(PN))).toBe(false)
			// Our self chat: the author is the chat, which is us.
			expect(authorized({ remoteJid: ME.id, fromMe: false }, mine(ME.id))).toBe(true)
			// Groups (g.us, temp, interop.g.us): an admin revoke (edit="8") whose wire key names one of our identities;
			// R13-R3-01: the same wire key without edit="8" is no admin revoke.
			for (const chat of [GROUP, '12345-67890@temp', '123@interop.g.us']) {
				const peer = { remoteJid: chat, fromMe: false, participant: PN }
				for (const wireAuthor of [ME.id, '5511999999999:7@s.whatsapp.net', ME_LID, '100000000000009@hosted.lid']) {
					const wire = { remoteJid: chat, fromMe: false, participant: wireAuthor }
					expect(authorized(peer, mine(chat), wire, '8')).toBe(true)
					expect(authorized(peer, mine(chat), wire)).toBe(false)
				}

				expect(authorized(peer, mine(chat), { fromMe: false, participant: PN })).toBe(false)
				expect(authorized(peer, mine(chat), { fromMe: false })).toBe(false)
				expect(authorized(peer, mine(chat), { fromMe: true, participant: ME.id })).toBe(false)
			}

			// A newsletter target is matched in either direction by the app: unchanged.
			expect(authorized({ remoteJid: '123@newsletter', fromMe: false }, mine('123@newsletter'))).toBe(true)
		})
	})

	describe('R11-R3-04 the eviction records of the pending range queue are bounded', () => {
		const defer = (chat: string, index: number, nowMs: number) =>
			backend.applySyncdRangeDelete(
				{
					action: 'clearChat',
					jid: chat,
					range: { lastMessageTimestamp: 10 + index, messages: [] },
					watermarkTimestamp: 10 + index,
					deleteStarred: false,
					deleteMedia: false,
					isInitialSync: false
				},
				{ nowMs }
			)
		const records = () => count('SELECT COUNT(*) AS count FROM engine_pending_range_delete_eviction')
		const insertRecords = (from: number, to: number, at: (index: number) => number) => {
			const insert = db.prepare('INSERT INTO engine_pending_range_delete_eviction VALUES (?, ?, ?)')
			db.transaction(() => {
				for (let index = from; index < to; index++) insert.run(`r${index}@g.us`, 1, at(index))
			})()
		}

		/** Query plans of every non-INSERT statement on the eviction records that `work` executes. */
		const recordPlansDuring = (work: () => void) => {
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
				work()
			} finally {
				db.prepare = prepare
			}

			return [...executed]
				.filter(sql => /engine_pending_range_delete_eviction/.test(sql) && !/^INSERT/.test(sql))
				.map(sql =>
					(
						db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(
							...sql
								.split('?')
								.slice(1)
								.map(() => 0)
						) as { detail: string }[]
					)
						.map(row => row.detail)
						.join(' | ')
				)
		}

		/** A row stored before the sort-id producer: every watermark event of its chat is deferred. */
		const legacyRow = (chat: string) =>
			backend.recordMessage({ chatJid: chat, fromMe: true, keyId: 'legacy', status: 4, timestamp: 9 })

		it('keeps the deferral of every chat (no queue cap since round 18) and writes no eviction record', () => {
			expect(PENDING_RANGE_EVICTION_RECORD_MAX_ROWS).toBe(1024)
			const chats = 128 + PENDING_RANGE_EVICTION_RECORD_MAX_ROWS + 200
			// One outer transaction: each deferral is still its own (nested) transaction, only the commits are batched.
			db.transaction(() => {
				for (let index = 0; index < chats; index++) {
					legacyRow(`c${index}@g.us`)
					expect(defer(`c${index}@g.us`, index, 1_000_000 + index)).not.toHaveProperty('evictedPendingRanges')
				}
			})()
			expect(count('SELECT COUNT(*) AS count FROM engine_pending_range_delete')).toBe(chats)
			expect(records()).toBe(0)
			expect(backend.pendingRangeEvictions('c0@g.us')).toBeNull()
		})

		it('never evicts the record of a chat that still has queued events', async () => {
			// The oldest record belongs to a chat whose queue still holds events.
			legacyRow('kept@g.us')
			for (let index = 0; index < 3; index++) defer('kept@g.us', index, 10 + index)
			expect(count("SELECT COUNT(*) AS count FROM engine_pending_range_delete WHERE chat_jid = 'kept@g.us'")).toBe(1)
			db.prepare('INSERT INTO engine_pending_range_delete_eviction VALUES (?, ?, ?)').run('kept@g.us', 5, 1)
			insertRecords(0, PENDING_RANGE_EVICTION_RECORD_MAX_ROWS + 10, index => 100 + index)
			await reopen()
			expect(records()).toBe(PENDING_RANGE_EVICTION_RECORD_MAX_ROWS)
			expect(backend.pendingRangeEvictions('kept@g.us')).toEqual({ evicted: 5, lastEvictedAt: 1 })
			// The 11 oldest records of chats without queued events went instead.
			expect(backend.pendingRangeEvictions('r10@g.us')).toBeNull()
			expect(backend.pendingRangeEvictions('r11@g.us')).toEqual({ evicted: 1, lastEvictedAt: 111 })
		})

		it('trims an over-bound backlog left by an earlier revision when the backend opens, within a budget, through the age index', async () => {
			insertRecords(0, 3000, index => 1_000 + index)
			const plans = recordPlansDuring(() => {
				new MessageStoreBackend(db, jidMap)
			})
			// One open evicts at most its budget (1024), oldest first.
			expect(records()).toBe(3000 - 1024)
			expect(backend.pendingRangeEvictions('r1023@g.us')).toBeNull()
			expect(backend.pendingRangeEvictions('r1024@g.us')).not.toBeNull()
			await reopen()
			expect(records()).toBe(PENDING_RANGE_EVICTION_RECORD_MAX_ROWS)
			await reopen()
			expect(records()).toBe(PENDING_RANGE_EVICTION_RECORD_MAX_ROWS)
			expect(backend.pendingRangeEvictions(`r${3000 - PENDING_RANGE_EVICTION_RECORD_MAX_ROWS}@g.us`)).not.toBeNull()

			expect(plans).toHaveLength(2)
			for (const plan of plans) {
				expect(plan).toMatch(/engine_pending_range_delete_eviction_age_idx/)
				expect(plan).not.toMatch(
					/SCAN e\b(?! USING)|SCAN engine_pending_range_delete_eviction(?! USING COVERING INDEX)/
				)
				expect(plan).not.toMatch(/TEMP B-TREE/)
			}

			// The queued-events check seeks the per-chat age index.
			expect(plans.join(' | ')).toMatch(/engine_pending_range_delete_chat_age_idx \(chat_jid=\?\)/)
		})
	})

	describe('R11 extras: add-ons of revoked parents, revoke authorship outside 1:1, location.db', () => {
		const ownPoll = async (ctx: Parameters<typeof processMessage>[1], pollSecret: Buffer) => {
			await processMessage(
				{
					key: { remoteJid: PN, fromMe: true, id: 'POLL' },
					messageTimestamp: T,
					message: {
						messageContextInfo: { messageSecret: pollSecret },
						pollCreationMessageV3: { name: 'q', options: [{ optionName: 'yes' }], selectableOptionsCount: 1 }
					}
				} as WAMessage,
				ctx
			)
		}

		/** The contact's real AES-GCM vote for the own poll POLL of the PN chat. */
		const voteFor = (pollSecret: Buffer, id: string): WAMessage => {
			const iv = Buffer.alloc(12, 0x24)
			const sign = Buffer.concat([
				Buffer.from('POLL'),
				Buffer.from(ME.id),
				Buffer.from(PN),
				Buffer.from('Poll Vote'),
				Buffer.from([1])
			])
			const encKey = hmacSign(sign, hmacSign(pollSecret, Buffer.alloc(32), 'sha256'), 'sha256')
			const encPayload = aesEncryptGCM(
				proto.Message.PollVoteMessage.encode({ selectedOptions: [sha256(Buffer.from('yes'))] }).finish(),
				encKey,
				iv,
				Buffer.from(`POLL\u0000${PN}`)
			)
			return {
				key: { remoteJid: PN, fromMe: false, id },
				messageTimestamp: T + 2,
				message: {
					pollUpdateMessage: {
						pollCreationMessageKey: { remoteJid: PN, fromMe: true, id: 'POLL' },
						vote: { encPayload, encIv: iv },
						senderTimestampMs: 5
					}
				}
			} as WAMessage
		}

		const reaction = (id: string, target: WAMessageKey, chat = PN): WAMessage =>
			({
				key: { remoteJid: chat, fromMe: false, id },
				messageTimestamp: T + 3,
				message: { reactionMessage: { key: target, text: '+1', senderTimestampMs: 7 } }
			}) as WAMessage

		const addOnRows = () => count('SELECT COUNT(*) AS count FROM message_add_on')

		it('mirrors no reaction onto a revoked parent, under either form, and keeps the public reaction event', async () => {
			mapPair()
			await mirrorHistoryMessagesToStore(
				[{ key: { remoteJid: LID, fromMe: false, id: 'HIST' }, messageTimestamp: T, message: { conversation: 'h' } }],
				backend,
				makeLogger()
			)
			backend.recordMessage({ chatJid: PN, fromMe: false, keyId: 'LIVE', senderJid: PN, timestamp: T, messageType: 0 })
			backend.recordMessage({ chatJid: PN, fromMe: false, keyId: 'KEPT', senderJid: PN, timestamp: T, messageType: 0 })
			const { ctx, reactions } = liveContext()
			await processMessage(peerRevokesOwn('R1', 'HIST'), ctx)
			await processMessage(peerRevokesOwn('R2', 'LIVE'), ctx)
			for (const [id, target] of [
				['REACT-HIST', 'HIST'],
				['REACT-LIVE', 'LIVE'],
				['REACT-KEPT', 'KEPT']
			] as const)
				await processMessage(reaction(id, { remoteJid: PN, fromMe: false, id: target }), ctx)

			expect(reactions()).toHaveLength(3)
			// Only the parent that is not revoked gets the add-on.
			expect(
				db
					.prepare(
						'SELECT a.key_id, m.key_id AS parent FROM message_add_on a JOIN message m ON m._id = a.parent_message_row_id'
					)
					.all()
			).toEqual([{ key_id: 'REACT-KEPT', parent: 'KEPT' }])
		})

		it('mirrors no poll vote onto a revoked poll, even one that kept its secret from an earlier revision', async () => {
			const pollSecret = Buffer.alloc(32, 0x42)
			const { ctx } = liveContext()
			await ownPoll(ctx, pollSecret)
			const pollId = rowsOf('POLL')[0]!.id
			// Our own device revokes the poll (self-sync).
			await processMessage(
				revoke('R-POLL', { remoteJid: PN, fromMe: true }, { remoteJid: PN, fromMe: true, id: 'POLL' }),
				ctx
			)
			expect(rowsOf('POLL')).toEqual([expect.objectContaining({ message_type: 15 })])
			await processMessage(voteFor(pollSecret, 'VOTE-1'), ctx)
			// A revoke of an earlier revision left the secret in place.
			db.prepare('INSERT OR REPLACE INTO message_secret (message_row_id, message_secret) VALUES (?, ?)').run(
				pollId,
				pollSecret
			)
			await processMessage(voteFor(pollSecret, 'VOTE-2'), ctx)
			expect(addOnRows()).toBe(0)
		})

		it('refuses a revoke by a contact of our status or of our message in a broadcast list or an interop group', async () => {
			const { ctx, revokeUpdates } = liveContext(ME_LID)
			for (const [chat, id] of [
				['status@broadcast', 'MY-STATUS'],
				['123@broadcast', 'MY-BROADCAST'],
				['123@interop.g.us', 'MY-INTEROP']
			] as const)
				backend.recordMessage({ chatJid: chat, fromMe: true, keyId: id, timestamp: T, messageType: 0, textData: id })
			// The contact's stanza names our identity on the wire (status) or points at our message (broadcast list,
			// and an interop group key naming a third party, which is no admin revoke of ours).
			await processMessage(
				revoke(
					'RS',
					{ remoteJid: 'status@broadcast', participant: PN },
					{ remoteJid: 'status@broadcast', fromMe: false, participant: ME_LID, id: 'MY-STATUS' }
				),
				ctx
			)
			await processMessage(
				revoke(
					'RB',
					{ remoteJid: '123@broadcast', participant: PN },
					{ remoteJid: '123@broadcast', fromMe: false, participant: ME.id, id: 'MY-BROADCAST' }
				),
				ctx
			)
			await processMessage(
				revoke(
					'RI',
					{ remoteJid: '123@interop.g.us', participant: PN },
					{
						remoteJid: '123@interop.g.us',
						fromMe: false,
						participant: '5511333333333@s.whatsapp.net',
						id: 'MY-INTEROP'
					}
				),
				ctx
			)
			expect(revokeUpdates()).toEqual([])
			for (const id of ['MY-STATUS', 'MY-BROADCAST', 'MY-INTEROP'])
				expect(rowsOf(id)).toEqual([expect.objectContaining({ from_me: 1, message_type: 0, text_data: id })])

			// Controls: the contact revokes its own status; an interop-group admin revoke names our identity.
			backend.recordMessage({
				chatJid: 'status@broadcast',
				fromMe: false,
				keyId: 'THEIR-STATUS',
				senderJid: PN,
				timestamp: T,
				messageType: 0
			})
			await processMessage(
				revoke(
					'RS2',
					{ remoteJid: 'status@broadcast', participant: PN },
					{ remoteJid: 'status@broadcast', fromMe: true, id: 'THEIR-STATUS' }
				),
				ctx
			)
			await processMessage(
				adminRevoke(
					'RI2',
					{ remoteJid: '123@interop.g.us', participant: PN },
					{ remoteJid: '123@interop.g.us', fromMe: false, participant: ME_LID, id: 'MY-INTEROP' }
				),
				ctx
			)
			expect(revokeUpdates()).toEqual([
				{ remoteJid: 'status@broadcast', fromMe: false, participant: PN, id: 'THEIR-STATUS' },
				{ remoteJid: '123@interop.g.us', fromMe: true, id: 'MY-INTEROP' }
			])
			expect(rowsOf('THEIR-STATUS')).toEqual([expect.objectContaining({ message_type: 15 })])
			expect(rowsOf('MY-INTEROP')).toEqual([expect.objectContaining({ message_type: 15 })])
		})

		const live = (id: string, extra: Partial<WAMessage> = {}): WAMessage => ({
			key: { remoteJid: PN, fromMe: false, id },
			messageTimestamp: T,
			message: { liveLocationMessage: { ...place, sequenceNumber: 1 } },
			...extra
		})

		it('ends the share of a revoked live location, clears the cached location of a sender left without a share, and recreates nothing on re-delivery', async () => {
			const { ctx } = liveContext(undefined, { locationBackend: locations })
			await processMessage(live('LIVE'), ctx)
			expect(locations.listLocationSharers()).toEqual([
				expect.objectContaining({ remoteJid: PN, fromMe: 0, messageId: 'LIVE' })
			])
			expect(locations.getLocationCache(PN)).not.toBeNull()

			await processMessage(peerRevokesOwn('REV', 'LIVE'), ctx)
			expect(locations.listLocationSharers()).toEqual([])
			expect(locations.getLocationCache(PN)).toBeNull()

			// The original is delivered again (offline catch-up): nothing comes back.
			await processMessage(live('LIVE', { messageTimestamp: T + 10 }), ctx)
			await processMessage(
				live('LIVE', { messageTimestamp: T + 11, finalLiveLocation: { degreesLatitude: -1, degreesLongitude: -2 } }),
				ctx
			)
			expect(locations.listLocationSharers()).toEqual([])
			expect(locations.getLocationCache(PN)).toBeNull()
			expect(locationRows()).toEqual([])
		})

		it('keeps the cached location of a sender who still shares through another message, and ends an own revoked share', async () => {
			const { ctx } = liveContext(undefined, { locationBackend: locations })
			await processMessage(live('OLD'), ctx)
			await processMessage(live('NEW', { messageTimestamp: T + 1 }), ctx)
			await processMessage(peerRevokesOwn('REV', 'OLD'), ctx)
			expect(locations.listLocationSharers()).toEqual([expect.objectContaining({ messageId: 'NEW' })])
			expect(locations.getLocationCache(PN)).not.toBeNull()

			// Our primary's live location, mirrored by self-sync, then revoked by our own device.
			await processMessage(live('MINE', { key: { remoteJid: PN, fromMe: true, id: 'MINE' } }), ctx)
			expect(locations.listLocationSharers()).toEqual(
				expect.arrayContaining([expect.objectContaining({ fromMe: 1, messageId: 'MINE' })])
			)
			await processMessage(
				revoke('R-MINE', { remoteJid: PN, fromMe: true }, { remoteJid: PN, fromMe: true, id: 'MINE' }),
				ctx
			)
			expect(locations.listLocationSharers()).toEqual([expect.objectContaining({ fromMe: 0, messageId: 'NEW' })])
		})

		it('writes neither the share, the cache nor the location of an original whose queued revoke is replayed in the same call', async () => {
			const { ctx, revokeUpdates } = liveContext(undefined, { locationBackend: locations })
			// The revoke arrives before its live location (out of order): queued as an orphan.
			await processMessage(peerRevokesOwn('REV', 'LATE'), ctx)
			expect(revokeUpdates()).toEqual([])
			await processMessage(live('LATE'), ctx)
			expect(revokeUpdates()).toEqual([{ remoteJid: PN, fromMe: false, id: 'LATE' }])
			expect(rowsOf('LATE')).toEqual([expect.objectContaining({ message_type: 15 })])
			expect(locationRows()).toEqual([])
			expect(locations.listLocationSharers()).toEqual([])
			expect(locations.getLocationCache(PN)).toBeNull()
		})
	})
})
