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
import * as utilsIndex from '../../Utils/index'
import type { ILogger } from '../../Utils/logger'
import * as multiDbIndex from '../../Utils/multi-db-sqlite/index'
import { wrapKeysWithJidMap } from '../../Utils/multi-db-sqlite/keys-with-jid-map'
import { JidMapBackend } from '../../Utils/multi-db-sqlite/lid-mapping-backend'
import * as backendModule from '../../Utils/multi-db-sqlite/message-store-backend'
import {
	DELETE_TOMBSTONE_MAX_ROWS,
	DELETE_TOMBSTONE_RETENTION_MS,
	MessageKeptDeletedError,
	MessageStoreBackend,
	type RecordMessageInput,
	STAR_FACT_PARK_MAX_ROWS,
	STAR_FACT_PARK_RETENTION_MS
} from '../../Utils/multi-db-sqlite/message-store-backend'
import { MultiDbSqliteStore } from '../../Utils/multi-db-sqlite/store'
import type { SqliteDbLike, SqliteStatementLike } from '../../Utils/multi-db-sqlite/types'
import { OrphanQueue } from '../../Utils/orphan-queue'
import processMessage, { mirrorHistoryMessagesToStore } from '../../Utils/process-message'

/**
 * msgstore mirror consistency across the PN and LID forms of a 1:1 chat, the
 * keep-starred admission rule, bounded retention and the kept-deleted contract
 * (PR #53 audit round 8, R3-01..R3-09 and R4-07). Every case runs through the
 * production MultiDbSqliteStore boundary on each available SQLite driver.
 */

const PN_USER = '5511988887777'
const LID_USER = '123456789012345'
const PN = `${PN_USER}@s.whatsapp.net`
const LID = `${LID_USER}@lid`
const OTHER_PN = '5511977776666@s.whatsapp.net'
const ME: Contact = { id: '5511999999999@s.whatsapp.net', name: 'me' }
const DAY = 86_400_000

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

const starMutation = (chat: string, keyId: string, starred: boolean, timestampMs: number): ChatMutation => ({
	index: ['star', chat, keyId, '0', '0'],
	syncAction: { value: { starAction: { starred }, timestamp: timestampMs } },
	operation: proto.SyncdMutation.SyncdOperation.SET
})

const deleteForMe = (chat: string, keyId: string, fromMe = false): ChatMutation => ({
	index: ['deleteMessageForMe', chat, keyId, fromMe ? '1' : '0', '0'],
	syncAction: { value: { timestamp: 60_000, deleteMessageForMeAction: { deleteMedia: false, messageTimestamp: 9 } } },
	operation: proto.SyncdMutation.SyncdOperation.SET
})

const keyOnlyClear = (
	chat: string,
	ids: string[],
	{ deleteStarred = false, timestamp = 30_000 } = {}
): ChatMutation => ({
	index: ['clearChat', chat, deleteStarred ? '1' : '0', '0'],
	syncAction: {
		value: {
			timestamp,
			clearChatAction: {
				messageRange: { messages: ids.map(id => ({ key: { remoteJid: chat, fromMe: false, id }, timestamp: 0 })) }
			}
		}
	},
	operation: proto.SyncdMutation.SyncdOperation.SET
})

const watermarkClear = (chat: string, lastMessageTimestamp: number): SyncdMessageRangeDelete => ({
	action: 'clearChat',
	jid: chat,
	range: { lastMessageTimestamp, messages: [] },
	watermarkTimestamp: lastMessageTimestamp,
	deleteStarred: false,
	deleteMedia: false,
	isInitialSync: false
})

const history = (id: string, chat: string, starred?: boolean): WAMessage =>
	({
		key: { remoteJid: chat, fromMe: false, id },
		messageTimestamp: 9,
		message: { conversation: `history ${id}` },
		...(starred === undefined ? {} : { starred })
	}) as WAMessage

describe.each(drivers)('msgstore alias forms and bounded retention (%s)', driverName => {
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
		dir = await mkdtemp(join(tmpdir(), 'msgstore-alias-retention-'))
		await open()
	})

	afterEach(async () => {
		store?.close()
		if (previousDriver === undefined) delete process.env.INFINITEAPI_SQLITE_DRIVER
		else process.env.INFINITEAPI_SQLITE_DRIVER = previousDriver
		if (dir) await rm(dir, { recursive: true, force: true })
	})

	/** Writes the pair exactly as LIDMappingStore does in production: per user, through the jid_map wrapper. */
	const mapPair = async (pnUser = PN_USER, lidUser = LID_USER) => {
		const inner = {
			get: async () => ({}),
			set: async () => {},
			isInTransaction: () => false,
			transaction: async <T>(work: () => Promise<T>) => work()
		} as unknown as SignalKeyStoreWithTransaction
		await wrapKeysWithJidMap(inner, jidMap).set({
			'lid-mapping': { [pnUser]: lidUser, [`${lidUser}_reverse`]: pnUser }
		})
	}

	const sync = (mutation: ChatMutation, logger: ILogger = makeLogger()) =>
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

	const starredOf = (keyId: string, chat: string) =>
		(
			db
				.prepare(
					'SELECT m.starred FROM message m JOIN chat c ON c._id = m.chat_row_id JOIN jid j ON j._id = c.jid_row_id ' +
						'WHERE j.raw_string = ? AND m.key_id = ?'
				)
				.get(chat, keyId) as { starred: number | null } | undefined
		)?.starred

	const count = (sql: string, ...params: unknown[]) => (db.prepare(sql).get(...params) as { count: number }).count

	/**
	 * Runs `work` on a backend whose every statement execution is recorded, and
	 * returns the query plan of each executed non-INSERT statement matching `tables`.
	 */
	const plansDuring = (tables: RegExp, work: (tracked: MessageStoreBackend) => void) => {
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

		try {
			const tracked = new MessageStoreBackend(db, jidMap)
			active = true
			work(tracked)
		} finally {
			active = false
			db.prepare = prepare
		}

		return [...executed]
			.filter(sql => tables.test(sql) && !/^INSERT/.test(sql))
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
	}

	describe('R3-01 PN/LID alias forms', () => {
		it.each([
			['LID-addressed mutations meet rows stored under PN', PN, LID],
			['PN-addressed mutations meet rows stored under LID', LID, PN]
		])('%s (user-level jid_map pairs)', async (_name, storedChat, mutationChat) => {
			await mapPair()
			record('anchor', storedChat)
			record('m-star', storedChat)
			record('m-del', storedChat)
			record('m-clear', storedChat)

			sync(starMutation(mutationChat, 'm-star', true, 1000))
			sync(deleteForMe(mutationChat, 'm-del'))
			sync(keyOnlyClear(mutationChat, ['m-clear']))
			sync(deleteForMe(mutationChat, 'late-del'))
			sync(keyOnlyClear(mutationChat, ['late-clear']))

			expect(starredOf('m-star', storedChat)).toBe(1)
			expect(backend.getMessageByKeyId(storedChat, false, 'm-del')).toBeNull()
			expect(backend.getMessageByKeyId(storedChat, false, 'm-clear')).toBeNull()
			expect(backend.getMessageByKeyId(storedChat, false, 'anchor')).not.toBeNull()
			// A late record of a tombstoned key under the other form stays deleted.
			expect(outcome(() => record('late-del', storedChat))).toBe('kept:delete-tombstone')
			expect(outcome(() => record('late-clear', storedChat))).toBe('kept:delete-tombstone')
			// The kept-deleted check reaches history batches too.
			await expect(
				mirrorHistoryMessagesToStore([history('late-del', storedChat), history('late-clear', storedChat)], backend)
			).resolves.toEqual({ stored: 0, failed: 0, keptDeleted: 2 })
		})

		it.each([
			['parked under LID, parent recorded under PN', LID, PN],
			['parked under PN, parent recorded under LID', PN, LID]
		])('applies a star fact %s', async (_name, factChat, rowChat) => {
			await mapPair()
			sync(starMutation(factChat, 'late-star', true, 1000))
			sync(starMutation(factChat, 'late-unstar', false, 1000))
			await mirrorHistoryMessagesToStore(
				[history('late-star', rowChat, false), history('late-unstar', rowChat, true)],
				backend
			)
			expect(starredOf('late-star', rowChat)).toBe(1)
			expect(starredOf('late-unstar', rowChat)).toBe(0)
			expect(count('SELECT COUNT(*) AS count FROM engine_message_star_fact WHERE parked = 1')).toBe(0)
		})

		it('orders star facts across both forms by mutation timestamp', async () => {
			await mapPair()
			record('lww', PN)
			sync(starMutation(LID, 'lww', true, 2000))
			sync(starMutation(PN, 'lww', false, 1000))
			expect(starredOf('lww', PN)).toBe(1)
			sync(starMutation(PN, 'lww', false, 3000))
			expect(starredOf('lww', PN)).toBe(0)
			// The newer fact supersedes the other form's fact: one fact per key remains.
			expect(db.prepare('SELECT chat_jid, starred FROM engine_message_star_fact').all()).toEqual([
				{ chat_jid: PN, starred: 0 }
			])
		})

		it('lets a delete-for-me addressed by either form win over a later star of the other form', async () => {
			await mapPair()
			record('anchor', PN)
			sync(deleteForMe(LID, 'gone'))
			expect(backend.setStarred(PN, false, 'gone', true, 70_000)).toBe(false)
			expect(count('SELECT COUNT(*) AS count FROM engine_message_star_fact')).toBe(0)
		})

		it('keeps a revoked row deleted against a re-import under the other form', async () => {
			await mapPair()
			record('revoked', LID, { textData: 'secret' })
			backend.recordRevoke({ chatJid: LID, fromMe: false, revokedKeyId: 'revoked', revokeTimestamp: 10 })
			expect(outcome(() => record('revoked', PN, { textData: 'secret' }))).toBe('kept:revoked')
		})

		it('honours a full-JID jid_map pair written directly through JidMapBackend', () => {
			jidMap.storeMapping(PN, LID)
			record('m-star', PN)
			sync(starMutation(LID, 'm-star', true, 1000))
			sync(deleteForMe(LID, 'late'))
			expect(starredOf('m-star', PN)).toBe(1)
			expect(outcome(() => record('late', PN))).toBe('kept:delete-tombstone')
		})

		it('never widens to an unmapped chat or another user', async () => {
			record('same', PN)
			record('same', OTHER_PN)
			sync(starMutation(LID, 'same', true, 1000))
			sync(deleteForMe(LID, 'same'))
			// Without a jid_map pair the LID and PN chats stay distinct.
			expect(starredOf('same', PN)).toBeNull()
			expect(backend.getMessageByKeyId(PN, false, 'same')).not.toBeNull()

			await mapPair()
			sync(deleteForMe(LID, 'same'))
			sync(deleteForMe(LID, 'absent'))
			expect(backend.getMessageByKeyId(PN, false, 'same')).toBeNull()
			expect(backend.getMessageByKeyId(OTHER_PN, false, 'same')).not.toBeNull()
			// Another user's chat is not an alias form, so the LID tombstone never reaches it.
			expect(outcome(() => record('absent', OTHER_PN))).toBe('recorded')
			expect(outcome(() => record('absent', PN))).toBe('kept:delete-tombstone')
		})

		it('selects a watermark event over the union of a chat stored under both forms (round 18)', async () => {
			await mapPair()
			for (const [chat, ms] of [
				[PN, 1000],
				[LID, 2000]
			] as const)
				backend.recordMessage({
					chatJid: chat,
					fromMe: false,
					keyId: `native-${chat}`,
					timestamp: ms / 1000,
					nativeTimestampMs: ms,
					nativeSortId: ms,
					messageType: 0
				})
			// The app holds one conversation: the range covers its local range, so it is cleared whole.
			const result = backend.applySyncdRangeDelete(watermarkClear(PN, 10), { complete: true })
			expect(result.deferred).toBeUndefined()
			expect(result).toMatchObject({ coversAll: true, deleteChat: false })
			expect(result.keys).toEqual([
				{ remoteJid: PN, fromMe: false, id: `native-${PN}` },
				{ remoteJid: LID, fromMe: false, id: `native-${LID}` }
			])
			expect(count('SELECT COUNT(*) AS count FROM message')).toBe(0)
		})

		it('applies a watermark event addressed by the other form to the single stored chat', async () => {
			await mapPair()
			for (const [id, ms] of [
				['old', 9000],
				['boundary', 10_000]
			] as const)
				backend.recordMessage({
					chatJid: PN,
					fromMe: false,
					keyId: id,
					timestamp: ms / 1000,
					nativeTimestampMs: ms,
					nativeSortId: ms,
					messageType: 0
				})
			// A newer pending send (its untimed key is not in the range) keeps the
			// range from covering the conversation: the interval decides.
			backend.recordMessage({
				chatJid: PN,
				fromMe: true,
				keyId: 'pending',
				status: 0,
				timestamp: 20,
				nativeTimestampMs: 20_000,
				nativeSortId: 20_000
			})
			const result = backend.applySyncdRangeDelete(watermarkClear(LID, 10))
			expect(result.deferred).toBeUndefined()
			expect(result.keys).toEqual([{ remoteJid: PN, fromMe: false, id: 'old' }])
			expect(backend.getMessageByKeyId(PN, false, 'boundary')).not.toBeNull()
		})
	})

	describe('R3-02 keep-starred admission', () => {
		it('admits a re-import after star, absent key-only keep-starred clear and a later unstar (P9)', async () => {
			record('anchor', PN)
			sync(starMutation(PN, 'M', true, 1000))
			sync(keyOnlyClear(PN, ['M'], { timestamp: 2000 }))
			sync(starMutation(PN, 'M', false, 3000))
			await expect(mirrorHistoryMessagesToStore([history('M', PN, false)], backend)).resolves.toEqual({
				stored: 1,
				failed: 0,
				keptDeleted: 0
			})
			expect(starredOf('M', PN)).toBe(0)
		})

		it('never hides permanently a present target whose star was unknown at a keep-starred clear (P10)', async () => {
			record('anchor', PN)
			record('M', PN) // star unknown (NULL)
			// Snapshot records are not time-ordered: the clear (t=2000) decodes before the star (t=1000).
			sync(keyOnlyClear(PN, ['M'], { timestamp: 2000 }))
			expect(backend.getMessageByKeyId(PN, false, 'M')).toBeNull()
			expect(backend.setStarred(PN, false, 'M', true, 1000)).toBe(true)
			await expect(mirrorHistoryMessagesToStore([history('M', PN, true)], backend)).resolves.toEqual({
				stored: 1,
				failed: 0,
				keptDeleted: 0
			})
			expect(starredOf('M', PN)).toBe(1)
		})

		it('still blocks a deleted target without star evidence, and delete-starred or deleteChat targets', async () => {
			record('anchor', PN)
			record('plain', PN)
			record('starred-gone', PN)
			sync(starMutation(PN, 'starred-gone', true, 1000))
			sync(keyOnlyClear(PN, ['plain']))
			sync(keyOnlyClear(PN, ['starred-gone'], { deleteStarred: true }))
			backend.applySyncdRangeDelete({
				...watermarkClear(PN, 0),
				action: 'deleteChat',
				range: { messages: [{ key: { remoteJid: PN, fromMe: false, id: 'chat-gone' }, timestamp: 0 }] }
			})
			expect(backend.setStarred(PN, false, 'starred-gone', true, 40_000)).toBe(false)
			expect(backend.setStarred(PN, false, 'chat-gone', true, 40_000)).toBe(false)
			await expect(
				mirrorHistoryMessagesToStore(
					[history('plain', PN), history('starred-gone', PN, true), history('chat-gone', PN, true)],
					backend
				)
			).resolves.toEqual({ stored: 0, failed: 0, keptDeleted: 3 })
		})
	})

	describe('R3-03 / R3-05 retention independent of later writes and of reconnects', () => {
		it('ignores a delete tombstone older than the retention at admission, without any later write', () => {
			record('anchor', PN)
			backend.applyDeleteMessageForMe(PN, false, 'old-key', { nowMs: Date.now() - DELETE_TOMBSTONE_RETENTION_MS - DAY })
			backend.applyDeleteMessageForMe(PN, false, 'fresh-key', {
				nowMs: Date.now() - DELETE_TOMBSTONE_RETENTION_MS + DAY
			})
			expect(outcome(() => record('old-key', PN))).toBe('recorded')
			expect(outcome(() => record('fresh-key', PN))).toBe('kept:delete-tombstone')
			// An expired blocking tombstone does not reject a star fact either.
			backend.applyDeleteMessageForMe(PN, false, 'old-star', {
				nowMs: Date.now() - DELETE_TOMBSTONE_RETENTION_MS - DAY
			})
			expect(backend.setStarred(PN, false, 'old-star', true, 1000)).toBe(true)
		})

		it('evicts expired tombstones and parked star facts when the backend opens, regardless of write counts', async () => {
			const old = Date.now() - Math.max(STAR_FACT_PARK_RETENTION_MS, DELETE_TOMBSTONE_RETENTION_MS) - DAY
			let parked = 0
			for (let restart = 0; restart < 3; restart++) {
				for (let index = 0; index < 255; index++) {
					backend.setStarred(PN, false, `absent-${restart}-${index}`, true, 1, old)
					parked++
				}

				backend.applyDeleteMessageForMe(PN, false, `old-tombstone-${restart}`, { nowMs: old })
				await reopen()
			}

			backend.setStarred(PN, false, 'fresh', true, 1)
			expect(parked).toBe(765)
			expect(
				count('SELECT COUNT(*) AS count FROM engine_message_star_fact WHERE parked = 1 AND observed_at < ?', old + DAY)
			).toBe(0)
			expect(count('SELECT COUNT(*) AS count FROM engine_message_delete_tombstone')).toBe(0)
			expect(db.prepare('SELECT key_id FROM engine_message_star_fact').all()).toEqual([{ key_id: 'fresh' }])
		})
	})

	describe('R3-04 constant-cost row caps', () => {
		it('keeps tombstone and parked-fact caps without OFFSET scans and evicts the oldest insertions', () => {
			const now = Date.now()
			const insertTombstone = db.prepare(
				'INSERT INTO engine_message_delete_tombstone (chat_jid, from_me, key_id, action, admit_if_starred, mutation_timestamp_ms, observed_at) ' +
					"VALUES (?, 0, ?, 'deleteMessageForMe', 0, NULL, ?)"
			)
			const insertFact = db.prepare(
				'INSERT INTO engine_message_star_fact (chat_jid, from_me, key_id, starred, mutation_timestamp_ms, observed_at, parked) VALUES (?, 0, ?, 1, 1, ?, 1)'
			)
			db.transaction(() => {
				for (let index = 0; index < DELETE_TOMBSTONE_MAX_ROWS + 10; index++)
					insertTombstone.run(PN, `pre-${index}`, now)
				for (let index = 0; index < STAR_FACT_PARK_MAX_ROWS + 10; index++) insertFact.run(PN, `pre-${index}`, now)
			})()
			record('anchor', PN)
			const plans = plansDuring(/engine_message_delete_tombstone|engine_message_star_fact/, tracked => {
				tracked.applyDeleteMessageForMe(PN, false, 'new-tombstone', { nowMs: now })
				tracked.setStarred(PN, false, 'new-fact', true, 1, now)
			})
			expect(plans.length).toBeGreaterThan(0)
			for (const { sql, plan } of plans) {
				expect(sql).not.toMatch(/OFFSET/)
				expect(plan).not.toMatch(/SCAN engine_message_delete_tombstone|SCAN engine_message_star_fact/)
			}

			expect(count('SELECT COUNT(*) AS count FROM engine_message_delete_tombstone')).toBe(DELETE_TOMBSTONE_MAX_ROWS)
			expect(count('SELECT COUNT(*) AS count FROM engine_message_star_fact WHERE parked = 1')).toBe(
				STAR_FACT_PARK_MAX_ROWS
			)
			for (const table of ['engine_message_delete_tombstone', 'engine_message_star_fact']) {
				expect(count(`SELECT COUNT(*) AS count FROM ${table} WHERE key_id = 'pre-0'`)).toBe(0)
				expect(count(`SELECT COUNT(*) AS count FROM ${table} WHERE key_id = 'pre-11'`)).toBe(1)
			}

			expect(outcome(() => record('new-tombstone', PN))).toBe('kept:delete-tombstone')
		})
	})

	describe('R3-06 ACK clocks only with a consumer', () => {
		it('stores no ACK clock for a present row without native provenance and drops an attached orphan clock', () => {
			const now = Date.now()
			for (let index = 0; index < 50; index++) {
				backend.recordMessage({
					chatJid: PN,
					fromMe: true,
					keyId: `send-${index}`,
					status: 0,
					timestamp: 9,
					messageType: 0
				})
				expect(backend.recordServerAckTimestamp(PN, true, `send-${index}`, now + index)).toBe(false)
			}

			expect(backend.recordServerAckTimestamp(PN, true, 'ack-before-row', now)).toBe(true)
			backend.recordMessage({ chatJid: PN, fromMe: true, keyId: 'ack-before-row', status: 4, timestamp: 9 })
			expect(count('SELECT COUNT(*) AS count FROM engine_message_ack_clock')).toBe(0)
			expect(count('SELECT COUNT(*) AS count FROM engine_message_ack_orphan')).toBe(0)

			// A row with native provenance keeps its ACK proof (first observation wins).
			backend.recordMessage({
				chatJid: PN,
				fromMe: true,
				keyId: 'native',
				status: 0,
				timestamp: 1,
				nativeTimestampMs: 1000,
				nativeSortId: 1
			})
			expect(backend.recordServerAckTimestamp(PN, true, 'native', 11_000)).toBe(true)
			expect(db.prepare('SELECT key_id, timestamp_ms FROM engine_message_ack_clock').all()).toEqual([
				{ key_id: 'native', timestamp_ms: 11_000 }
			])
		})
	})

	describe('R3-07 / R4-07 pending range queue (one entry per syncd index since round 18)', () => {
		it('keeps one deferred entry per index, evicts none and reads it through the per-chat age index', () => {
			expect(backendModule).not.toHaveProperty('PENDING_RANGE_DELETE_MAX_ROWS')
			record('legacy', PN) // no native provenance: every watermark event is deferred
			const results = Array.from({ length: 131 }, (_, index) =>
				backend.applySyncdRangeDelete(watermarkClear(PN, 10 + index), { nowMs: 1_000_000 + index })
			)
			expect(results.every(result => result.deferred === 'missing-native-range-provenance')).toBe(true)
			expect(results.some(result => 'evictedPendingRanges' in result)).toBe(false)
			// Key-less ranges cover each other (the app compares keys only): the first stays.
			expect(db.prepare('SELECT event_json, created_at FROM engine_pending_range_delete').all()).toEqual([
				{ event_json: JSON.stringify(watermarkClear(PN, 10)), created_at: 1_000_000 }
			])
			// Every other index of the chat gets its own entry.
			backend.applySyncdRangeDelete({ ...watermarkClear(PN, 10), deleteStarred: true }, { nowMs: 1_000_200 })
			backend.applySyncdRangeDelete({ ...watermarkClear(PN, 10), deleteMedia: true }, { nowMs: 1_000_201 })
			backend.applySyncdRangeDelete(
				{ ...watermarkClear(PN, 10), action: 'deleteChat', deleteStarred: true },
				{ nowMs: 1_000_202 }
			)
			expect(count('SELECT COUNT(*) AS count FROM engine_pending_range_delete')).toBe(4)

			// The lookup of the chat's entries seeks the per-chat age index (no table scan).
			const plans = plansDuring(/engine_pending_range_delete/, tracked => {
				expect(tracked.applySyncdRangeDelete(watermarkClear(PN, 10 + 301), { nowMs: 1_000_302 })).toMatchObject({
					deferred: 'missing-native-range-provenance'
				})
			})
			expect(plans.map(({ plan }) => plan).join(' | ')).toMatch(
				/engine_pending_range_delete_chat_age_idx \(chat_jid=\?\)/
			)
			for (const { plan } of plans)
				expect(plan).not.toMatch(/SCAN engine_pending_range_delete(?:_eviction)?\b(?! USING COVERING INDEX)/)
		})

		it('keeps every deferral from processSyncAction and logs no eviction', () => {
			record('legacy', PN)
			const logger = makeLogger()
			for (let index = 0; index <= 128; index++)
				sync(
					{
						index: ['clearChat', PN, '0', '0'],
						syncAction: {
							value: {
								timestamp: 30_000 + index,
								clearChatAction: {
									messageRange: {
										lastMessageTimestamp: 10 + index,
										messages: [
											{ key: { remoteJid: PN, fromMe: false, id: `frontier-${index}` }, timestamp: 11 + index }
										]
									}
								}
							}
						},
						operation: proto.SyncdMutation.SyncdOperation.SET
					},
					logger
				)
			expect(logger.warn).not.toHaveBeenCalled()
			// Each new range covers the queued one: the entry is their union (the newest watermark).
			const entries = db.prepare('SELECT event_json FROM engine_pending_range_delete').all() as Array<{
				event_json: string
			}>
			expect(entries).toHaveLength(1)
			expect(JSON.parse(entries[0]!.event_json)).toMatchObject({
				range: { lastMessageTimestamp: 138 },
				mutationTimestamp: 30_128
			})
		})
	})

	describe('R3-08 / R3-09 kept-deleted contract and observability', () => {
		it('exports the kept-deleted error and keeps recordMessages one result per input', () => {
			expect((multiDbIndex as Record<string, unknown>).MessageKeptDeletedError).toBe(MessageKeptDeletedError)
			expect((utilsIndex as Record<string, unknown>).MessageKeptDeletedError).toBe(MessageKeptDeletedError)
			backend.applyDeleteMessageForMe(PN, false, 'gone')
			const input = { chatJid: PN, fromMe: false, keyId: 'gone', senderJid: PN, timestamp: 9 }
			const ids = backend.recordMessages([input, { ...input, keyId: 'kept' }, input])
			expect(ids).toHaveLength(3)
			expect(ids[0]).toBeNull()
			expect(ids[2]).toBeNull()
			expect(ids[1]).toBe(backend.getMessageByKeyId(PN, false, 'kept')?._id)
		})

		it('keeps an own send that reuses a tombstoned id out of the mirror and logs it at info', async () => {
			const logger = makeLogger()
			const ctx: Parameters<typeof processMessage>[1] = {
				shouldProcessHistoryMsg: false,
				placeholderResendCache: undefined,
				ev: silentEv,
				creds: { ...initAuthCreds(), me: { id: ME.id } as Contact },
				keyStore: {} as unknown as SignalKeyStoreWithTransaction,
				signalRepository: {
					lidMapping: { getPNForLID: async (jid: string) => jid }
				} as unknown as SignalRepositoryWithLIDStore,
				logger,
				options: {},
				getMessage: async () => undefined,
				orphanQueue: new OrphanQueue(logger),
				messageStoreBackend: backend
			}
			backend.recordMessage({ chatJid: PN, fromMe: true, keyId: 'CUSTOM-ID', status: 4, timestamp: 9, messageType: 0 })
			backend.applyDeleteMessageForMe(PN, true, 'CUSTOM-ID')
			await processMessage(
				{
					key: { remoteJid: PN, fromMe: true, id: 'CUSTOM-ID' },
					message: { conversation: 'new send' },
					messageTimestamp: 1_770_000_000
				},
				ctx
			)
			expect(backend.getMessageByKeyId(PN, true, 'CUSTOM-ID')).toBeNull()
			expect(logger.info).toHaveBeenCalledWith(
				expect.objectContaining({ messageId: 'CUSTOM-ID', fromMe: true, reason: 'delete-tombstone' }),
				'multi-db-sqlite: message kept deleted in the mirror'
			)
		})
	})
})
