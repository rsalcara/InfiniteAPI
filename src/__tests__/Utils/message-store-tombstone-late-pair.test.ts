import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { proto } from '../../../WAProto/index.js'
import type { LIDMappingStore } from '../../Signal/lid-mapping'
import type { BaileysEventEmitter, ChatMutation, Contact, SignalKeyStoreWithTransaction, WAMessage } from '../../Types'
import { processSyncAction } from '../../Utils/chat-utils'
import type { ILogger } from '../../Utils/logger'
import { createLIDMappingStoreWithSqlite } from '../../Utils/multi-db-sqlite/factories'
import { wrapKeysWithJidMap } from '../../Utils/multi-db-sqlite/keys-with-jid-map'
import { JidMapBackend } from '../../Utils/multi-db-sqlite/lid-mapping-backend'
import * as backendModule from '../../Utils/multi-db-sqlite/message-store-backend'
import {
	type DeletedMessageKey,
	MessageKeptDeletedError,
	MessageStoreBackend,
	type RecordMessageInput
} from '../../Utils/multi-db-sqlite/message-store-backend'
import { MultiDbSqliteStore } from '../../Utils/multi-db-sqlite/store'
import type { SqliteDbLike, SqliteStatementLike } from '../../Utils/multi-db-sqlite/types'
import { mirrorHistoryMessagesToStore } from '../../Utils/process-message'

/**
 * PR #53 audit A3: a delete tombstone written under one PN/LID form of a 1:1
 * chat while `jid_map` did not know the pair, a copy of the same key recorded
 * under the other form, and the pair learned afterwards. Every case runs on
 * each available SQLite driver through the production MultiDbSqliteStore, with
 * pairs written by LIDMappingStore over `jid_map` and announced through
 * `lid-mapping.committed`, as the socket wires them.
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
	}) as unknown as ILogger & Record<'trace' | 'debug' | 'info' | 'warn' | 'error', jest.Mock>

const silentEv = { emit: () => true } as unknown as BaileysEventEmitter

/** The key store under the jid_map wrapper: lid-mapping reads and writes never reach it here. */
const innerKeys = () =>
	({
		get: async () => ({}),
		set: async () => {},
		isInTransaction: () => false,
		transaction: async <T>(work: () => Promise<T>) => work()
	}) as unknown as SignalKeyStoreWithTransaction

type LearnedPairWiring = (messageStore: MessageStoreBackend, ev: BaileysEventEmitter, logger?: ILogger) => () => void
/** The wiring `src/Socket/chats.ts` applies to the socket's backend (absent before the fix). */
const wireLearnedPairs = (backendModule as unknown as { reconcileTombstonesOnLearnedPairs?: LearnedPairWiring })
	.reconcileTombstonesOnLearnedPairs

const deleteForMe = (chat: string, keyId: string): ChatMutation => ({
	index: ['deleteMessageForMe', chat, keyId, '0', '0'],
	syncAction: { value: { timestamp: 60_000, deleteMessageForMeAction: { deleteMedia: false, messageTimestamp: 9 } } },
	operation: proto.SyncdMutation.SyncdOperation.SET
})

/** Key-only clear that keeps starred messages (admitting tombstones for its targets). */
const keepStarredClear = (chat: string, ids: string[]): ChatMutation => ({
	index: ['clearChat', chat, '0', '0'],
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

const starMutation = (chat: string, keyId: string, starred: boolean, timestampMs: number): ChatMutation => ({
	index: ['star', chat, keyId, '0', '0'],
	syncAction: { value: { starAction: { starred }, timestamp: timestampMs } },
	operation: proto.SyncdMutation.SyncdOperation.SET
})

const history = (id: string, chat: string, starred?: boolean): WAMessage =>
	({
		key: { remoteJid: chat, fromMe: false, id },
		messageTimestamp: 9,
		message: { conversation: `history ${id}` },
		...(starred === undefined ? {} : { starred })
	}) as WAMessage

describe.each(drivers)('msgstore delete tombstone and a PN/LID pair learned later (%s)', driverName => {
	let dir: string
	let previousDriver: string | undefined
	let store: MultiDbSqliteStore
	let db: SqliteDbLike
	let jidMap: JidMapBackend
	let backend: MessageStoreBackend
	let lidMapping: LIDMappingStore
	let ev: BaileysEventEmitter
	let unwire: (() => void) | undefined
	let deleted: DeletedMessageKey[]
	const logger = makeLogger()

	/** Opens the production store and wires it as the socket does (socket.ts + chats.ts). */
	const open = async () => {
		store = new MultiDbSqliteStore({ sessionDir: dir })
		await store.open()
		db = store.handle('msgstore.db')
		jidMap = new JidMapBackend(db)
		backend = new MessageStoreBackend(db, jidMap)
		ev = new EventEmitter() as unknown as BaileysEventEmitter
		lidMapping = createLIDMappingStoreWithSqlite({ innerKeys: innerKeys(), store, logger })
		lidMapping.onMappingsCommitted(pairs => ev.emit('lid-mapping.committed', pairs))
		backend.onMessagesDeleted(keys => deleted.push(...keys))
		unwire = wireLearnedPairs?.(backend, ev, logger)
	}

	const close = async () => {
		unwire?.()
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
		dir = await mkdtemp(join(tmpdir(), 'msgstore-tombstone-late-pair-'))
		deleted = []
		await open()
	})

	afterEach(async () => {
		await close()
		if (previousDriver === undefined) delete process.env.INFINITEAPI_SQLITE_DRIVER
		else process.env.INFINITEAPI_SQLITE_DRIVER = previousDriver
		if (dir) await rm(dir, { recursive: true, force: true })
	})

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

	const sync = (mutation: ChatMutation) =>
		processSyncAction(mutation, silentEv, ME, undefined, logger, undefined, undefined, backend)

	const record = (keyId: string, chatJid: string, overrides: Partial<RecordMessageInput> = {}) =>
		backend.recordMessage({
			chatJid,
			fromMe: false,
			keyId,
			senderJid: chatJid,
			timestamp: 9,
			messageType: 0,
			...overrides
		})

	const outcome = (fn: () => unknown): string => {
		try {
			fn()
			return 'recorded'
		} catch (err) {
			return err instanceof MessageKeptDeletedError ? `kept:${err.reason}` : String(err)
		}
	}

	/** Every stored row of a key, as `chat-text` strings. */
	const rowsOf = (keyId: string) =>
		(
			db
				.prepare(
					'SELECT j.raw_string AS chat FROM message m JOIN chat c ON c._id = m.chat_row_id ' +
						'JOIN jid j ON j._id = c.jid_row_id WHERE m.key_id = ? ORDER BY j.raw_string'
				)
				.all(keyId) as Array<{ chat: string }>
		).map(row => row.chat)

	const count = (sql: string, ...params: unknown[]) => (db.prepare(sql).get(...params) as { count: number }).count

	const starredOf = (keyId: string, chat: string) =>
		(
			db
				.prepare(
					'SELECT m.starred FROM message m JOIN chat c ON c._id = m.chat_row_id JOIN jid j ON j._id = c.jid_row_id ' +
						'WHERE j.raw_string = ? AND m.key_id = ?'
				)
				.get(chat, keyId) as { starred: number | null } | undefined
		)?.starred

	const tombstones = () =>
		db.prepare('SELECT chat_jid, key_id FROM engine_message_delete_tombstone ORDER BY key_id').all() as Array<{
			chat_jid: string
			key_id: string
		}>

	it.each([
		['under PN, the copy recorded under LID', PN, LID],
		['under LID, the copy recorded under PN', LID, PN]
	])(
		'removes a key tombstoned %s once the pair is learned, with its satellites, under both forms',
		async (_name, tombstoneChat, rowChat) => {
			const anchorId = record('anchor', rowChat)
			sync(deleteForMe(tombstoneChat, 'K1'))
			expect(tombstones()).toEqual([{ chat_jid: tombstoneChat, key_id: 'K1' }])

			// Before the pair is known the other form does not see the tombstone: the
			// re-import is recorded (unchanged behaviour), and a live re-delivery
			// upserts it with satellites.
			await expect(mirrorHistoryMessagesToStore([history('K1', rowChat)], backend)).resolves.toEqual({
				stored: 1,
				failed: 0,
				keptDeleted: 0
			})
			const rowId = record('K1', rowChat, {
				messageSecret: Buffer.alloc(32, 7),
				authorDeviceJid: `${rowChat.split('@')[0]}:2@${rowChat.split('@')[1]}`
			})
			expect(count('SELECT COUNT(*) AS count FROM message_secret WHERE message_row_id = ?', rowId)).toBe(1)
			expect(count('SELECT COUNT(*) AS count FROM message_details WHERE message_row_id = ?', rowId)).toBe(1)
			expect(rowsOf('K1')).toEqual([rowChat])
			deleted = []

			await learnPair()

			expect(rowsOf('K1')).toEqual([])
			expect(backend.getMessageByKeyId(PN, false, 'K1')).toBeNull()
			expect(backend.getMessageByKeyId(LID, false, 'K1')).toBeNull()
			expect(count('SELECT COUNT(*) AS count FROM message_secret WHERE message_row_id = ?', rowId)).toBe(0)
			expect(count('SELECT COUNT(*) AS count FROM message_details WHERE message_row_id = ?', rowId)).toBe(0)
			// The chat keeps its other message and points at it again.
			expect(backend.getMessageByKeyId(rowChat, false, 'anchor')?._id).toBe(anchorId)
			expect(
				count(
					'SELECT last_message_row_id AS count FROM chat WHERE _id = (SELECT chat_row_id FROM message WHERE _id = ?)',
					anchorId
				)
			).toBe(anchorId)
			// Deletion observers (location.db) hear it like a delete-for-me.
			expect(deleted).toEqual([{ chatJid: rowChat, chatForms: [rowChat, tombstoneChat], fromMe: false, keyId: 'K1' }])
			// ...and its location.db cleanup is owed in the same commit (no drain is wired here).
			expect(
				count(
					'SELECT COUNT(*) AS count FROM engine_pending_location_cleanup WHERE chat_jid = ? AND key_id = ?',
					rowChat,
					'K1'
				)
			).toBe(1)
			// The key stays deleted under both forms, and the tombstone stays.
			expect(outcome(() => record('K1', LID))).toBe('kept:delete-tombstone')
			expect(outcome(() => record('K1', PN))).toBe('kept:delete-tombstone')
			expect(tombstones()).toEqual([{ chat_jid: tombstoneChat, key_id: 'K1' }])
			expect(count(`SELECT COUNT(*) AS count FROM ${QUEUE}`)).toBe(0)
		}
	)

	it('control: with the pair known first the re-import is refused and nothing is stored', async () => {
		await learnPair()
		record('anchor', LID)
		sync(deleteForMe(PN, 'K2'))
		expect(outcome(() => record('K2', LID))).toBe('kept:delete-tombstone')
		await expect(mirrorHistoryMessagesToStore([history('K2', LID)], backend)).resolves.toEqual({
			stored: 0,
			failed: 0,
			keptDeleted: 1
		})
		expect(rowsOf('K2')).toEqual([])
	})

	it('keeps the keep-starred exception of the gate: starred or star-fact copies stay, the others go', async () => {
		record('anchor', LID)
		// Absent targets of a clear that keeps starred messages: admitting tombstones under PN.
		sync(keepStarredClear(PN, ['starred', 'faved', 'plain']))
		// A star mutation for an absent key with an admitting tombstone is parked under PN.
		sync(starMutation(PN, 'faved', true, 1000))
		await expect(
			mirrorHistoryMessagesToStore(
				[history('starred', LID, true), history('faved', LID), history('plain', LID, false)],
				backend
			)
		).resolves.toEqual({ stored: 3, failed: 0, keptDeleted: 0 })
		deleted = []

		await learnPair()

		expect(backend.getMessageByKeyId(LID, false, 'starred')).not.toBeNull()
		expect(backend.getMessageByKeyId(LID, false, 'faved')).not.toBeNull()
		expect(starredOf('faved', LID)).toBe(1)
		expect(count('SELECT COUNT(*) AS count FROM engine_message_star_fact WHERE parked = 1')).toBe(0)
		expect(backend.getMessageByKeyId(LID, false, 'plain')).toBeNull()
		expect(rowsOf('plain')).toEqual([])
		// Admission removed the tombstones of the kept keys, as the gate does.
		expect(tombstones()).toEqual([{ chat_jid: PN, key_id: 'plain' }])
		expect(deleted).toEqual([{ chatJid: LID, chatForms: [LID, PN], fromMe: false, keyId: 'plain' }])
	})

	it('changes nothing without the pair, and a pair of another user does not widen the tombstone', async () => {
		record('anchor', LID)
		record('anchor', OTHER_LID)
		sync(deleteForMe(PN, 'K3'))
		await expect(
			mirrorHistoryMessagesToStore([history('K3', LID), history('K3', OTHER_LID)], backend)
		).resolves.toEqual({ stored: 2, failed: 0, keptDeleted: 0 })
		deleted = []

		// Another user's pair: neither of its forms holds the tombstone.
		await learnPair(OTHER_PN_USER, OTHER_LID_USER)
		expect(rowsOf('K3')).toEqual([LID, OTHER_LID])
		expect(deleted).toEqual([])

		// This chat's pair removes only this chat's copy.
		await learnPair()
		expect(rowsOf('K3')).toEqual([OTHER_LID])
		expect(deleted).toEqual([{ chatJid: LID, chatForms: [LID, PN], fromMe: false, keyId: 'K3' }])
		expect(outcome(() => record('K3', OTHER_LID))).toBe('recorded')
	})

	it('reconciles at open a pair written while nothing listened, and a reopen resurrects nothing', async () => {
		record('anchor', LID)
		sync(deleteForMe(PN, 'K4'))
		sync(deleteForMe(PN, 'K5'))
		await mirrorHistoryMessagesToStore([history('K4', LID), history('K5', LID)], backend)
		// The pair is written with no socket listening (before the hook was wired, or by another writer).
		unwire?.()
		unwire = undefined
		await writePairUnannounced()
		expect(rowsOf('K4')).toEqual([LID])
		deleted = []

		await reopen()

		expect(rowsOf('K4')).toEqual([])
		expect(rowsOf('K5')).toEqual([])
		expect(deleted.map(key => key.keyId).sort()).toEqual(['K4', 'K5'])

		await reopen()
		await expect(
			mirrorHistoryMessagesToStore([history('K4', LID), history('K4', PN), history('K5', LID)], backend)
		).resolves.toEqual({ stored: 0, failed: 0, keptDeleted: 3 })
		expect(rowsOf('K4')).toEqual([])
		expect(backend.getMessageByKeyId(LID, false, 'anchor')).not.toBeNull()
	})

	it('reconciles once, on upgrade, a late pair an earlier revision (without the queue triggers) wrote', async () => {
		record('anchor', LID)
		sync(deleteForMe(PN, 'K7'))
		await mirrorHistoryMessagesToStore([history('K7', LID)], backend)
		// The earlier revision: no triggers, no migration 11, nothing listening.
		unwire?.()
		unwire = undefined
		for (const action of ['insert', 'update', 'delete'])
			db.prepare(`DROP TRIGGER IF EXISTS engine_delete_tombstone_alias_${action}_trigger`).run()
		db.prepare('DELETE FROM schema_migrations WHERE version = 11').run()
		await writePairUnannounced()
		expect(count(`SELECT COUNT(*) AS count FROM ${QUEUE}`)).toBe(0)
		expect(rowsOf('K7')).toEqual([LID])
		deleted = []

		await reopen()

		expect(rowsOf('K7')).toEqual([])
		expect(deleted).toEqual([{ chatJid: LID, chatForms: [LID, PN], fromMe: false, keyId: 'K7' }])
		expect(count('SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 11')).toBe(1)
		expect(count(`SELECT COUNT(*) AS count FROM ${QUEUE}`)).toBe(0)
	})

	it('reconciles a learned pair with indexed seeks only', async () => {
		// Volume around the target: other chats' tombstones and many rows of this chat.
		const insertTombstone = db.prepare(
			'INSERT INTO engine_message_delete_tombstone (chat_jid, from_me, key_id, action, admit_if_starred, mutation_timestamp_ms, observed_at) ' +
				"VALUES (?, 0, ?, 'deleteMessageForMe', 0, NULL, ?)"
		)
		const now = Date.now()
		db.transaction(() => {
			for (let index = 0; index < 500; index++)
				insertTombstone.run(`55119${index}@s.whatsapp.net`, `other-${index}`, now)
		})()
		backend.recordMessages(
			Array.from({ length: 500 }, (_, index) => ({
				chatJid: LID,
				fromMe: false,
				keyId: `row-${index}`,
				senderJid: LID,
				timestamp: 9,
				messageType: 0
			}))
		)
		sync(deleteForMe(PN, 'K6'))
		record('K6', LID)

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

		expect(rowsOf('K6')).toEqual([])
		const plans = [...executed]
			.filter(sql => new RegExp(`${QUEUE}|engine_message_delete_tombstone`).test(sql) && !/^INSERT/.test(sql))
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

		// The other form's tombstones are read by primary-key prefix and each meets the
		// message natural key in full, never the whole chat.
		const join = plans.find(({ sql }) => /JOIN message/.test(sql))
		expect(join?.plan).toMatch(/engine_message_delete_tombstone.*\(chat_jid=\?\)/)
		expect(join?.plan).toMatch(/message_natural_key_idx \(chat_row_id=\? AND from_me=\? AND key_id=\?\)/)
	})
})
