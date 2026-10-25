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
import { aesEncryptGCM, hmacSign, sha256 } from '../../Utils/crypto'
import type { ILogger } from '../../Utils/logger'
import { wrapKeysWithJidMap } from '../../Utils/multi-db-sqlite/keys-with-jid-map'
import { JidMapBackend } from '../../Utils/multi-db-sqlite/lid-mapping-backend'
import { MessageAddOnBackend } from '../../Utils/multi-db-sqlite/message-addon-backend'
import {
	DELETE_TOMBSTONE_RETENTION_MS,
	MessageStoreBackend,
	type RecordMessageInput,
	STAR_FACT_PARK_MAX_ROWS,
	STAR_FACT_PARK_RETENTION_MS
} from '../../Utils/multi-db-sqlite/message-store-backend'
import { ReceiptBackend } from '../../Utils/multi-db-sqlite/receipt-backend'
import { MultiDbSqliteStore } from '../../Utils/multi-db-sqlite/store'
import type { SqliteDbLike, SqliteStatementLike } from '../../Utils/multi-db-sqlite/types'
import { OrphanQueue } from '../../Utils/orphan-queue'
import processMessage, { mirrorHistoryMessagesToStore } from '../../Utils/process-message'

/**
 * msgstore mirror of a 1:1 conversation split across its PN and LID forms
 * (history keeps the wire LID key, live traffic is normalized to PN), parked
 * star facts whose PN/LID pair is learned late, the open-time retention plans
 * and the pending range queue (PR #53 audit round 9, R9-R3-01..04 and the
 * read-only items of the same section; the queue keeps one entry per syncd
 * index and evicts none since round 18). Every case runs
 * through the production MultiDbSqliteStore boundary on each available driver.
 */

const PN_USER = '5511988887777'
const LID_USER = '123456789012345'
const PN = `${PN_USER}@s.whatsapp.net`
const LID = `${LID_USER}@lid`
const ME: Contact = { id: '5511999999999@s.whatsapp.net', name: 'me' }
const DAY = 86_400_000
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

const silentEv = { emit: () => true } as unknown as BaileysEventEmitter

const history = (id: string, chat: string, extra: Partial<WAMessage> = {}): WAMessage =>
	({
		key: { remoteJid: chat, fromMe: false, id },
		messageTimestamp: T,
		message: { conversation: `secret ${id}` },
		...extra
	}) as WAMessage

const revokeOf = (id: string, targetId: string): WAMessage =>
	({
		key: { remoteJid: PN, fromMe: false, id },
		messageTimestamp: T + 100,
		message: {
			protocolMessage: {
				type: proto.Message.ProtocolMessage.Type.REVOKE,
				key: { remoteJid: PN, fromMe: true, id: targetId }
			}
		}
	}) as WAMessage

const keyOnlyClear = (chat: string, ids: string[], deleteStarred = false): ChatMutation => ({
	index: ['clearChat', chat, deleteStarred ? '1' : '0', '0'],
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

const watermarkClear = (
	chat: string,
	lastMessageTimestamp: number,
	{ deleteStarred = false, mutationTimestamp }: { deleteStarred?: boolean; mutationTimestamp?: number } = {}
): SyncdMessageRangeDelete => ({
	action: 'clearChat',
	jid: chat,
	range: { lastMessageTimestamp, messages: [] },
	watermarkTimestamp: lastMessageTimestamp,
	deleteStarred,
	deleteMedia: false,
	isInitialSync: false,
	...(mutationTimestamp === undefined ? {} : { mutationTimestamp })
})

describe.each(drivers)('msgstore split PN/LID chats, late pairs and bounded queues (%s)', driverName => {
	let db: SqliteDbLike
	let jidMap: JidMapBackend
	let backend: MessageStoreBackend
	let addOns: MessageAddOnBackend
	let store: MultiDbSqliteStore
	let dir: string
	let previousDriver: string | undefined

	const open = async () => {
		store = new MultiDbSqliteStore({ sessionDir: dir })
		await store.open()
		db = store.handle('msgstore.db')
		jidMap = new JidMapBackend(db)
		backend = new MessageStoreBackend(db, jidMap)
		addOns = new MessageAddOnBackend(db, jidMap, backend)
	}

	const reopen = async () => {
		store.close()
		await open()
	}

	beforeEach(async () => {
		previousDriver = process.env.INFINITEAPI_SQLITE_DRIVER
		process.env.INFINITEAPI_SQLITE_DRIVER = driverName
		dir = await mkdtemp(join(tmpdir(), 'msgstore-split-chat-'))
		await open()
	})

	afterEach(async () => {
		store?.close()
		if (previousDriver === undefined) delete process.env.INFINITEAPI_SQLITE_DRIVER
		else process.env.INFINITEAPI_SQLITE_DRIVER = previousDriver
		if (dir) await rm(dir, { recursive: true, force: true })
	})

	/** Writes the pair exactly as LIDMappingStore does in production: per user, through the jid_map wrapper. */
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

	const sync = (mutation: ChatMutation) =>
		processSyncAction(mutation, silentEv, ME, undefined, makeLogger(), undefined, undefined, backend)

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

	const count = (sql: string, ...params: unknown[]) => (db.prepare(sql).get(...params) as { count: number }).count

	const evictionsOf = (chatJid: string) => backend.pendingRangeEvictions(chatJid)

	const rowsOf = (keyId: string) =>
		db
			.prepare(
				'SELECT j.raw_string AS chat, m._id AS id, m.message_type, m.text_data, m.starred FROM message m ' +
					'JOIN chat c ON c._id = m.chat_row_id JOIN jid j ON j._id = c.jid_row_id WHERE m.key_id = ? ORDER BY j.raw_string'
			)
			.all(keyId) as Array<{
			chat: string
			id: number
			message_type: number | null
			text_data: string | null
			starred: number | null
		}>

	const factsOf = (keyId: string) =>
		db
			.prepare('SELECT chat_jid, starred, parked FROM engine_message_star_fact WHERE key_id = ? ORDER BY chat_jid')
			.all(keyId)

	/** Live context: the receiver normalizes LID keys to PN; history keeps the wire LID key in the mirror. */
	const liveContext = () => {
		const events: Array<{ name: string; data: unknown }> = []
		const logger = makeLogger()
		const orphanQueue = new OrphanQueue(logger)
		const ctx: Parameters<typeof processMessage>[1] = {
			shouldProcessHistoryMsg: false,
			placeholderResendCache: undefined,
			ev: {
				emit: (name: string, data: unknown) => (events.push({ name, data }), true)
			} as unknown as BaileysEventEmitter,
			creds: { ...initAuthCreds(), me: { id: ME.id } as Contact },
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
			addOnBackend: addOns
		}
		const revokeUpdates = () =>
			events
				.filter(event => event.name === 'messages.update')
				.flatMap(event => event.data as Array<{ key: unknown; update: { messageStubType?: number } }>)
				.filter(update => update.update.messageStubType === proto.WebMessageInfo.StubType.REVOKE)
				.map(update => update.key)
		return { ctx, orphanQueue, revokeUpdates }
	}

	/** Query plans of every non-INSERT statement matching `tables` that `work` executes, with zero arguments. */
	const plansDuring = (tables: RegExp, work: () => void) => {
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

	describe('R9-R3-01 live dependents of a row stored under the other form', () => {
		it('applies a live PN revoke to the history row stored under LID', async () => {
			await mapPair()
			await mirrorHistoryMessagesToStore([history('HK', LID)], backend)
			const { ctx, orphanQueue, revokeUpdates } = liveContext()
			await processMessage(revokeOf('REVOKE-1', 'HK'), ctx)

			expect(rowsOf('HK')).toEqual([expect.objectContaining({ chat: LID, message_type: 15, text_data: null })])
			expect(count('SELECT COUNT(*) AS count FROM message_revoked WHERE revoked_key_id = ?', 'HK')).toBe(1)
			expect(revokeUpdates()).toEqual([{ remoteJid: PN, fromMe: false, id: 'HK' }])
			// Nothing waits in the orphan queue for a target that is already stored.
			expect(orphanQueue.drain({ remoteJid: PN, id: 'HK' })).toEqual([])
			// The revoked original stays deleted against a re-import under either form.
			await expect(mirrorHistoryMessagesToStore([history('HK', LID), history('HK', PN)], backend)).resolves.toEqual({
				stored: 0,
				failed: 0,
				keptDeleted: 2
			})
		})

		it('revokes every stored copy of the key when it lives under both forms', async () => {
			await mapPair()
			const { ctx, revokeUpdates } = liveContext()
			// The same message delivered live (PN) and imported by history (wire LID key).
			await processMessage(history('DUP', PN), ctx)
			await mirrorHistoryMessagesToStore([history('DUP', LID)], backend)
			expect(rowsOf('DUP').map(row => row.chat)).toEqual([LID, PN])

			await processMessage(revokeOf('REVOKE-2', 'DUP'), ctx)
			expect(rowsOf('DUP')).toEqual([
				expect.objectContaining({ chat: LID, message_type: 15, text_data: null }),
				expect.objectContaining({ chat: PN, message_type: 15, text_data: null })
			])
			expect(count('SELECT COUNT(*) AS count FROM message_revoked WHERE revoked_key_id = ?', 'DUP')).toBe(2)
			expect(revokeUpdates()).toHaveLength(1)
		})

		it('mirrors a live PN reaction onto the history row stored under LID', async () => {
			await mapPair()
			await mirrorHistoryMessagesToStore([history('HK', LID)], backend)
			const parentId = rowsOf('HK')[0]!.id
			const { ctx } = liveContext()
			await processMessage(
				{
					key: { remoteJid: PN, fromMe: false, id: 'REACT-1' },
					messageTimestamp: T + 200,
					message: {
						reactionMessage: { key: { remoteJid: PN, fromMe: false, id: 'HK' }, text: '+1', senderTimestampMs: 7 }
					}
				} as WAMessage,
				ctx
			)
			expect(
				db
					.prepare(
						'SELECT a.parent_message_row_id AS parent, r.reaction FROM message_add_on a ' +
							'JOIN message_add_on_reaction r ON r.message_add_on_row_id = a._id WHERE a.key_id = ?'
					)
					.all('REACT-1')
			).toEqual([{ parent: parentId, reaction: '+1' }])
		})

		it('mirrors a live PN poll vote onto the own poll stored under LID', async () => {
			await mapPair()
			const pollSecret = Buffer.alloc(32, 0x42)
			const { ctx } = liveContext()
			// An own poll sent to the LID chat is recorded under LID (the send key).
			await processMessage(
				{
					key: { remoteJid: LID, fromMe: true, id: 'POLL' },
					messageTimestamp: T,
					message: {
						messageContextInfo: { messageSecret: pollSecret },
						pollCreationMessageV3: {
							name: 'q',
							options: [{ optionName: 'yes' }, { optionName: 'no' }],
							selectableOptionsCount: 1
						}
					}
				} as WAMessage,
				ctx
			)
			const pollId = rowsOf('POLL')[0]!.id
			expect(rowsOf('POLL')[0]!.chat).toBe(LID)

			// The contact's vote arrives live, normalized to PN; PN addressing derives the key from PN identities.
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
			await processMessage(
				{
					key: { remoteJid: PN, fromMe: false, id: 'VOTE-1' },
					messageTimestamp: T + 1,
					message: {
						pollUpdateMessage: {
							pollCreationMessageKey: { remoteJid: PN, fromMe: true, id: 'POLL' },
							vote: { encPayload, encIv: iv },
							senderTimestampMs: 5
						}
					}
				} as WAMessage,
				ctx
			)
			expect(
				db
					.prepare(
						'SELECT a.parent_message_row_id AS parent, o.option_name FROM message_add_on a ' +
							'JOIN message_add_on_poll_vote v ON v.message_add_on_row_id = a._id ' +
							'JOIN message_add_on_poll_vote_selected_option s ON s.message_add_on_row_id = a._id ' +
							'JOIN message_poll_option o ON o._id = s.message_poll_option_id WHERE a.key_id = ?'
					)
					.all('VOTE-1')
			).toEqual([{ parent: pollId, option_name: 'yes' }])
		})

		it('invents no pair: without a jid_map pair the LID row stays distinct and the revoke waits', async () => {
			await mirrorHistoryMessagesToStore([history('HK', LID)], backend)
			const { ctx, orphanQueue, revokeUpdates } = liveContext()
			await processMessage(revokeOf('REVOKE-3', 'HK'), ctx)
			expect(rowsOf('HK')).toEqual([expect.objectContaining({ chat: LID, message_type: 0, text_data: 'secret HK' })])
			expect(count('SELECT COUNT(*) AS count FROM message_revoked')).toBe(0)
			expect(revokeUpdates()).toEqual([])
			expect(orphanQueue.drain({ remoteJid: PN, id: 'HK' })).toHaveLength(1)
			expect(backend.getMessageByKeyId(PN, false, 'HK')).toBeNull()
		})

		it('resolves getMessageByKeyId through the other form, preferring the form asked for', async () => {
			await mapPair()
			record('only-lid', LID)
			record('both', LID, { textData: 'lid copy' })
			record('both', PN, { textData: 'pn copy' })
			expect(backend.getMessageByKeyId(PN, false, 'only-lid')?._id).toBe(rowsOf('only-lid')[0]!.id)
			expect(backend.getMessageByKeyId(PN, false, 'both')?.text_data).toBe('pn copy')
			expect(backend.getMessageByKeyId(LID, false, 'both')?.text_data).toBe('lid copy')
			expect(backend.getMessageByKeyId(PN, true, 'only-lid')).toBeNull()
		})
	})

	describe('extra: receipts of an own row stored under the other form', () => {
		it('advances the LID row from a PN receipt and stores the receipt on it instead of orphaning it', async () => {
			await mapPair()
			const receipts = new ReceiptBackend(db, new JidMapBackend(db), backend)
			// An own send to the LID chat is recorded under LID; receipt keys are normalized to PN.
			backend.recordMessage({ chatJid: LID, fromMe: true, keyId: 'OUT', status: 4, timestamp: 9, messageType: 0 })
			const rowId = rowsOf('OUT')[0]!.id
			expect(backend.updateMessageStatus(PN, true, 'OUT', 5)).toBe(true)
			receipts.recordUserReceipt({
				chatJid: PN,
				fromMe: true,
				keyId: 'OUT',
				receiptUserJid: PN,
				kind: 'delivery',
				timestamp: 10
			})
			receipts.recordDeviceReceipt({
				chatJid: PN,
				fromMe: true,
				keyId: 'OUT',
				receiptDeviceJid: `${PN_USER}:2@s.whatsapp.net`,
				timestamp: 10
			})
			receipts.recordStatusOrphan({
				chatJid: PN,
				fromMe: true,
				keyId: 'OUT',
				receiptDeviceJid: `${PN_USER}:2@s.whatsapp.net`,
				androidStatus: 17,
				timestamp: 11
			})
			expect(db.prepare('SELECT status FROM message WHERE _id = ?').get(rowId)).toEqual({ status: 5 })
			expect(count('SELECT COUNT(*) AS count FROM receipt_user WHERE message_row_id = ?', rowId)).toBe(1)
			expect(count('SELECT COUNT(*) AS count FROM receipt_device WHERE message_row_id = ?', rowId)).toBe(1)
			expect(count('SELECT COUNT(*) AS count FROM receipt_orphaned')).toBe(0)
			// Without a pair nothing is widened: the receipt of an unmapped LID row still waits as an orphan.
			backend.recordMessage({ chatJid: '999999999999999@lid', fromMe: true, keyId: 'OUT2', status: 4, timestamp: 9 })
			expect(backend.updateMessageStatus('5511900000000@s.whatsapp.net', true, 'OUT2', 5)).toBe(false)
			receipts.recordUserReceipt({
				chatJid: '5511900000000@s.whatsapp.net',
				fromMe: true,
				keyId: 'OUT2',
				receiptUserJid: '5511900000000@s.whatsapp.net',
				kind: 'delivery',
				timestamp: 10
			})
			expect(count('SELECT COUNT(*) AS count FROM receipt_orphaned WHERE key_id = ?', 'OUT2')).toBe(1)
		})
	})

	describe('read-only: ACK of an own row stored under the other form', () => {
		it('neither orphans the clock nor misses the row; a provenance row gets its proof under its own form', async () => {
			await mapPair()
			const now = Date.now()
			// An own send to the LID chat is recorded under LID; the receiver normalizes the ACK key to PN.
			backend.recordMessage({ chatJid: LID, fromMe: true, keyId: 'SENT', status: 4, timestamp: 9, messageType: 0 })
			expect(backend.recordServerAckTimestamp(PN, true, 'SENT', now)).toBe(false)
			expect(count('SELECT COUNT(*) AS count FROM engine_message_ack_clock')).toBe(0)
			expect(count('SELECT COUNT(*) AS count FROM engine_message_ack_orphan')).toBe(0)

			backend.recordMessage({
				chatJid: LID,
				fromMe: true,
				keyId: 'NATIVE',
				status: 4,
				timestamp: 1,
				nativeTimestampMs: 1000,
				nativeSortId: 1
			})
			expect(backend.recordServerAckTimestamp(PN, true, 'NATIVE', 11_000)).toBe(true)
			expect(
				db
					.prepare(
						'SELECT r.receipt_server_timestamp_ms AS proof FROM engine_message_range_state r JOIN message m ON m._id = r.message_row_id WHERE m.key_id = ?'
					)
					.get('NATIVE')
			).toEqual({ proof: 11_000 })
			expect(db.prepare('SELECT chat_jid, key_id, timestamp_ms FROM engine_message_ack_clock').all()).toEqual([
				{ chat_jid: LID, key_id: 'NATIVE', timestamp_ms: 11_000 }
			])
			expect(count('SELECT COUNT(*) AS count FROM engine_message_ack_orphan')).toBe(0)
		})
	})

	describe('R9-R3-02 retention pass at open: ordered index ranges, no temporary sort', () => {
		/** Every engine-table statement the retention pass of a backend construction executes, with its plan. */
		const openPassPlans = () =>
			plansDuring(/engine_message_star_fact|engine_message_delete_tombstone|engine_pending_range_delete/, () => {
				new MessageStoreBackend(db, jidMap)
			})
		const expectOrderedRanges = (plans: Array<{ sql: string; plan: string }>) => {
			for (const { plan } of plans) {
				expect(plan).not.toMatch(/TEMP B-TREE/)
				expect(plan).not.toMatch(/SCAN engine_message_(star_fact|delete_tombstone)/)
				expect(plan).not.toMatch(/SCAN engine_pending_range_delete(?:_eviction)?\b(?! USING COVERING INDEX)/)
			}
		}

		it.each([
			['a fresh store (no statistics)', false],
			['a reopened store (close-time statistics)', true]
		])('reads the parked-star and tombstone age indexes in order on %s', async (_name, reopenFirst) => {
			const now = Date.now()
			const seed = (tag: string) => {
				const fact = db.prepare(
					'INSERT INTO engine_message_star_fact (chat_jid, from_me, key_id, starred, mutation_timestamp_ms, observed_at, parked) VALUES (?, 0, ?, 1, 1, ?, ?)'
				)
				const tombstone = db.prepare(
					'INSERT INTO engine_message_delete_tombstone (chat_jid, from_me, key_id, action, admit_if_starred, mutation_timestamp_ms, observed_at) ' +
						"VALUES (?, 0, ?, 'deleteMessageForMe', 0, NULL, ?)"
				)
				db.transaction(() => {
					for (let index = 0; index < 3000; index++) {
						const expired = index % 2 === 0
						fact.run(
							PN,
							`fact-${tag}-${index}`,
							expired ? now - STAR_FACT_PARK_RETENTION_MS - DAY - index : now,
							index % 3 ? 1 : 0
						)
						if (index < 1000)
							tombstone.run(
								PN,
								`tomb-${tag}-${index}`,
								expired ? now - DELETE_TOMBSTONE_RETENTION_MS - DAY - index : now
							)
					}
				})()
			}

			seed('a')
			if (reopenFirst) {
				// The reopen itself runs the pass (and the close recorded statistics); seed a new backlog.
				await reopen()
				seed('b')
			}

			const expiredParked = () =>
				count(
					'SELECT COUNT(*) AS count FROM engine_message_star_fact WHERE parked = 1 AND observed_at < ?',
					now - STAR_FACT_PARK_RETENTION_MS
				)
			const expiredTombstones = () =>
				count(
					'SELECT COUNT(*) AS count FROM engine_message_delete_tombstone WHERE observed_at < ?',
					now - DELETE_TOMBSTONE_RETENTION_MS
				)
			expect(expiredParked()).toBeGreaterThan(0)
			expect(expiredTombstones()).toBeGreaterThan(0)

			const plans = openPassPlans()
			const age = plans.filter(({ sql }) => /engine_message_star_fact.*observed_at < \?/.test(sql))
			expect(age).toHaveLength(1)
			expect(age[0]!.plan).toMatch(
				/^SEARCH engine_message_star_fact USING (COVERING )?INDEX engine_message_star_fact_parked_idx \(observed_at<\?\)$/
			)
			const tombstoneAge = plans.filter(({ sql }) => /engine_message_delete_tombstone.*observed_at < \?/.test(sql))
			expect(tombstoneAge).toHaveLength(1)
			expect(tombstoneAge[0]!.plan).toMatch(
				/SEARCH engine_message_delete_tombstone USING COVERING INDEX engine_message_delete_tombstone_age_idx \(observed_at<\?\)/
			)
			expectOrderedRanges(plans)
			expect(expiredParked()).toBe(0)
			expect(expiredTombstones()).toBe(0)
		})

		it('reads the parked-star rowid window through its partial index at the row cap', () => {
			const now = Date.now()
			const fact = db.prepare(
				'INSERT INTO engine_message_star_fact (chat_jid, from_me, key_id, starred, mutation_timestamp_ms, observed_at, parked) VALUES (?, 0, ?, 1, 1, ?, ?)'
			)
			db.transaction(() => {
				for (let index = 0; index < STAR_FACT_PARK_MAX_ROWS + 10; index++) fact.run(PN, `cap-${index}`, now, index % 2)
			})()
			const plans = openPassPlans()
			const window = plans.filter(({ sql }) => /engine_message_star_fact.*rowid <= \?/.test(sql))
			expect(window).toHaveLength(1)
			expect(window[0]!.plan).toMatch(
				/^SEARCH engine_message_star_fact USING INDEX engine_message_star_fact_parked_seq_idx \(parked=\? AND rowid<\?\)$/
			)
			expectOrderedRanges(plans)
			// The oldest parked rows outside the window are gone; attached facts are never evicted.
			expect(count("SELECT COUNT(*) AS count FROM engine_message_star_fact WHERE key_id = 'cap-1'")).toBe(0)
			expect(count("SELECT COUNT(*) AS count FROM engine_message_star_fact WHERE key_id = 'cap-0'")).toBe(1)
		})
	})

	describe('R9-R3-03 PN/LID pair learned after the star fact and the row', () => {
		/** Star parked under PN while the pair is unknown; the message is then recorded under LID, still unpaired. */
		const parkThenRecordUnpaired = (keyId: string, starred = true) => {
			record('anchor', LID)
			sync({
				index: ['star', PN, keyId, '0', '0'],
				syncAction: { value: { starAction: { starred }, timestamp: 1000 } },
				operation: proto.SyncdMutation.SyncdOperation.SET
			})
			record(keyId, LID)
			expect(rowsOf(keyId)).toEqual([expect.objectContaining({ chat: LID, starred: null })])
			expect(factsOf(keyId)).toEqual([{ chat_jid: PN, starred: starred ? 1 : 0, parked: 1 }])
		}

		it('keeps the message starred against a keep-starred clear once the pair is known (C34305F4h.java:190-209)', async () => {
			parkThenRecordUnpaired('P1')
			await mapPair()
			sync(keyOnlyClear(LID, ['P1']))
			expect(rowsOf('P1')).toEqual([expect.objectContaining({ chat: LID, starred: 1 })])
			expect(factsOf('P1')).toEqual([{ chat_jid: PN, starred: 1, parked: 0 }])
			expect(count('SELECT COUNT(*) AS count FROM engine_message_delete_tombstone')).toBe(0)
			// A re-import of the kept message is an ordinary duplicate.
			await expect(mirrorHistoryMessagesToStore([history('P1', LID)], backend)).resolves.toEqual({
				stored: 1,
				failed: 0,
				keptDeleted: 0
			})
		})

		it('still deletes the message when the newest fact of either form says unstarred', async () => {
			parkThenRecordUnpaired('U1', false)
			await mapPair()
			sync(keyOnlyClear(LID, ['U1']))
			expect(rowsOf('U1')).toEqual([])
			// Applied and deleted with its row: the keep-starred tombstone has no evidence left.
			expect(factsOf('U1')).toEqual([])
			await expect(mirrorHistoryMessagesToStore([history('U1', LID)], backend)).resolves.toEqual({
				stored: 0,
				failed: 0,
				keptDeleted: 1
			})
		})

		it('applies the newest fact when the open-time eviction attaches it to a row of the other form', async () => {
			parkThenRecordUnpaired('E1')
			await mapPair()
			db.prepare("UPDATE engine_message_star_fact SET observed_at = ? WHERE key_id = 'E1'").run(
				Date.now() - STAR_FACT_PARK_RETENTION_MS - DAY
			)
			await reopen()
			expect(rowsOf('E1')).toEqual([expect.objectContaining({ chat: LID, starred: 1 })])
			expect(factsOf('E1')).toEqual([{ chat_jid: PN, starred: 1, parked: 0 }])
		})

		it('attaches the parked facts of the other form before a keep-starred watermark selects', async () => {
			record('anchor', LID, { timestamp: 1, nativeTimestampMs: 1000, nativeSortId: 1 })
			for (const id of ['W1', 'W2'])
				sync({
					index: ['star', PN, id, '0', '0'],
					syncAction: { value: { starAction: { starred: true }, timestamp: 1000 } },
					operation: proto.SyncdMutation.SyncdOperation.SET
				})
			record('W1', LID, { timestamp: 2, nativeTimestampMs: 2000, nativeSortId: 2 })
			record('W2', LID, { timestamp: 3, nativeTimestampMs: 3000, nativeSortId: 3 })
			// A newer pending send (untimed in the app's local range, absent from the
			// ranges) keeps the ranges from covering the conversation: the interval decides.
			record('pending', LID, {
				fromMe: true,
				senderJid: null,
				status: 0,
				timestamp: 9,
				nativeTimestampMs: 9000,
				nativeSortId: 9
			})
			await mapPair()

			// Interval below 3 s: anchor and W1. W1 is starred by its PN fact, so the clear keeps it.
			const kept = backend.applySyncdRangeDelete(watermarkClear(LID, 3))
			expect(kept.deferred).toBeUndefined()
			expect(kept.keys).toEqual([{ remoteJid: LID, fromMe: false, id: 'anchor' }])
			expect(rowsOf('W1')).toEqual([expect.objectContaining({ starred: 1 })])
			expect(rowsOf('W2')).toEqual([expect.objectContaining({ starred: 1 })])
			expect(factsOf('W1')).toEqual([{ chat_jid: PN, starred: 1, parked: 0 }])

			// A delete-starred clear of the same interval removes W1 with its now-attached fact.
			const removed = backend.applySyncdRangeDelete(
				watermarkClear(LID, 3, { deleteStarred: true, mutationTimestamp: 40_000 })
			)
			expect(removed.keys).toEqual([{ remoteJid: LID, fromMe: false, id: 'W1' }])
			expect(factsOf('W1')).toEqual([])
			expect(rowsOf('W2')).toEqual([expect.objectContaining({ starred: 1 })])
		})

		it('never deletes a parked fact of the other form with a row removed by a range', async () => {
			// LID row, PN fact parked while the pair was unknown; delete-starred interval removes the row.
			record('anchor', LID, { timestamp: 9, nativeTimestampMs: 9000, nativeSortId: 9 })
			sync({
				index: ['star', PN, 'X1', '0', '0'],
				syncAction: { value: { starAction: { starred: true }, timestamp: 1000 } },
				operation: proto.SyncdMutation.SyncdOperation.SET
			})
			record('X1', LID, { timestamp: 1, nativeTimestampMs: 1000, nativeSortId: 1 })
			await mapPair()
			const result = backend.applySyncdRangeDelete(watermarkClear(LID, 5, { deleteStarred: true }))
			expect(result.keys).toEqual([{ remoteJid: LID, fromMe: false, id: 'X1' }])
			expect(rowsOf('X1')).toEqual([])
			expect(factsOf('X1')).toEqual([{ chat_jid: PN, starred: 1, parked: 1 }])
		})
	})

	describe('R9-R3-04 pending range queue: one entry per syncd index, never evicted (round 18)', () => {
		const defer = (chat: string, index: number, nowMs: number) =>
			backend.applySyncdRangeDelete(watermarkClear(chat, 10 + index), { nowMs })
		const byChat = () =>
			Object.fromEntries(
				(
					db
						.prepare('SELECT chat_jid, COUNT(*) AS count FROM engine_pending_range_delete GROUP BY chat_jid')
						.all() as Array<{ chat_jid: string; count: number }>
				).map(row => [row.chat_jid, row.count])
			)

		it('loses no chat event to another chat: each keeps its index entry', () => {
			for (const chat of ['a@g.us', 'b@g.us', 'small@g.us']) record(`legacy-${chat}`, chat)
			for (let index = 0; index < 100; index++) expect(defer('a@g.us', index, 1_000_000 + index).deferred).toBeDefined()
			for (let index = 0; index < 200; index++) defer('b@g.us', index, 2_000_000 + index)
			for (let index = 0; index < 10; index++) defer('small@g.us', index, 3_000_000 + index)
			backend.applySyncdRangeDelete(watermarkClear('small@g.us', 10, { deleteStarred: true }), { nowMs: 4_000_000 })
			expect(byChat()).toEqual({ 'a@g.us': 1, 'b@g.us': 1, 'small@g.us': 2 })
			// A key-less range covers any other one (the app compares keys only), so the first stays.
			expect(count("SELECT MIN(created_at) AS count FROM engine_pending_range_delete WHERE chat_jid = 'a@g.us'")).toBe(
				1_000_000
			)
			for (const chat of ['a@g.us', 'b@g.us', 'small@g.us']) expect(evictionsOf(chat)).toBeNull()
		})

		it('keeps a backlog left by an earlier revision at open and folds its index at the next deferral', async () => {
			const insert = db.prepare('INSERT INTO engine_pending_range_delete VALUES (?, ?, ?)')
			db.transaction(() => {
				for (let index = 0; index < 300; index++)
					insert.run('old@g.us', JSON.stringify(watermarkClear('old@g.us', 10 + index)), 100 + index)
				for (let index = 0; index < 5; index++) insert.run('few@g.us', JSON.stringify({ index }), 50 + index)
			})()
			await reopen()
			await reopen()
			expect(byChat()).toEqual({ 'old@g.us': 300, 'few@g.us': 5 })
			record('legacy', 'old@g.us')
			defer('old@g.us', 1000, 9_000)
			expect(byChat()).toEqual({ 'old@g.us': 1, 'few@g.us': 5 })
			expect(
				db.prepare("SELECT event_json, created_at FROM engine_pending_range_delete WHERE chat_jid = 'old@g.us'").all()
			).toEqual([{ event_json: JSON.stringify(watermarkClear('old@g.us', 10)), created_at: 100 }])
			expect(evictionsOf('old@g.us')).toBeNull()
		})

		it('reads no queued event at open: the pass only counts the eviction records, through their age index', async () => {
			const insert = db.prepare('INSERT INTO engine_pending_range_delete VALUES (?, ?, ?)')
			db.transaction(() => {
				for (let index = 0; index < 400; index++) insert.run(`chat-${index % 4}@g.us`, JSON.stringify({ index }), index)
			})()
			await reopen()
			const plans = plansDuring(/engine_pending_range_delete/, () => {
				new MessageStoreBackend(db, jidMap)
			})
			expect(plans.map(({ sql }) => sql)).toEqual([
				expect.stringMatching(
					/^SELECT COUNT\(\*\) AS count FROM \(SELECT 1 FROM engine_pending_range_delete_eviction INDEXED BY engine_pending_range_delete_eviction_age_idx LIMIT \?\)$/
				)
			])
			expect(plans[0]!.plan).toMatch(
				/SCAN engine_pending_range_delete_eviction USING COVERING INDEX engine_pending_range_delete_eviction_age_idx/
			)
			expect(Object.values(byChat()).reduce((sum, value) => sum + value, 0)).toBe(400)
		})
	})

	describe('read-only items, confirmed by test', () => {
		it('selects a watermark over the union of a split chat and still defers a chat without provenance', async () => {
			await mapPair()
			const { ctx } = liveContext()
			await processMessage(history('LIVE', PN), ctx)
			await mirrorHistoryMessagesToStore([history('HIST', LID)], backend)
			// Round 18: every row carries its native sort id, so the conversation is
			// selected whole across both forms (it covers the app's local range).
			expect(backend.applySyncdRangeDelete(watermarkClear(LID, T + 10))).toMatchObject({
				keys: [
					{ remoteJid: LID, fromMe: false, id: 'HIST' },
					{ remoteJid: PN, fromMe: false, id: 'LIVE' }
				],
				coversAll: true,
				deleteChat: false
			})
			expect(rowsOf('LIVE')).toHaveLength(0)
			expect(rowsOf('HIST')).toHaveLength(0)
			// A conversation the mirror does not hold has nothing to select; nothing is queued.
			expect(
				backend.applySyncdRangeDelete(watermarkClear('5511900000000@s.whatsapp.net', T + 10)).deferred
			).toBeUndefined()
			record('single', '5511911111111@s.whatsapp.net')
			expect(backend.applySyncdRangeDelete(watermarkClear('5511911111111@s.whatsapp.net', T + 10))).toMatchObject({
				keys: [],
				deferred: 'missing-native-range-provenance'
			})
			// Lossless: the deferred event is queued durably.
			expect(rowsOf('single')).toHaveLength(1)
			expect(count('SELECT COUNT(*) AS count FROM engine_pending_range_delete')).toBe(1)
		})

		it('keeps an expired parked star in force until a retention pass evicts it (no timer), as documented', async () => {
			const old = Date.now() - STAR_FACT_PARK_RETENTION_MS - DAY
			expect(backend.setStarred(PN, false, 'late', true, 1, old)).toBe(true)
			expect(backend.setStarred(PN, false, 'later', true, 1, old)).toBe(true)
			record('late', PN)
			expect(rowsOf('late')).toEqual([expect.objectContaining({ starred: 1 })])
			await reopen()
			expect(factsOf('later')).toEqual([])
			record('later', PN, { starred: false })
			expect(rowsOf('later')).toEqual([expect.objectContaining({ starred: 0 })])
		})
	})
})
