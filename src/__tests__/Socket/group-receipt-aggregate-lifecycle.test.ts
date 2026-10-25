import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { setImmediate as nextTurn } from 'timers'
import { DEFAULT_CONNECTION_CONFIG } from '../../Defaults'
import { LID_MAPPING_DESTROY_TIMEOUT_MS } from '../../Signal/lid-mapping'
import type {
	GroupReceiptAggregate,
	SignalDataTypeMap,
	SignalKeyStore,
	UserFacingSocketConfig,
	WAMessageKey
} from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import { GroupAggregateQueue } from '../../Utils/group-aggregate-queue'
import { MultiDbSqliteStore } from '../../Utils/multi-db-sqlite'
import type { SqliteDbLike } from '../../Utils/multi-db-sqlite/types'
import { openSqliteDatabase } from '../../Utils/sqlite-driver'

// Only the transport is replaced: socket, mapping store, durable ledger and queue stay real.
class FakeSocketClient extends EventEmitter {
	/** Delays every send callback, like a real socket whose write completes on a later tick. */
	static sendDelayMs = 0
	private closed = false
	get isOpen() {
		return !this.closed
	}
	get isClosed() {
		return this.closed
	}
	get isClosing() {
		return false
	}
	get isConnecting() {
		return false
	}
	connect() {}
	close() {
		this.closed = true
		this.emit('close', false)
	}
	send(_data: Uint8Array | string, callback?: (error?: Error) => void) {
		if (FakeSocketClient.sendDelayMs) setTimeout(() => callback?.(), FakeSocketClient.sendDelayMs)
		else callback?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/websocket', () => ({ WebSocketClient: FakeSocketClient }))
jest.unstable_mockModule('../../Socket/Client/tcp', () => ({ TcpSocketClient: FakeSocketClient }))
const makeWASocket = (await import('../../Socket')).default

const CHAT = '120363400000000001@g.us'
const lid = (i: number) => `${188_888_000_000_000 + i}@lid`
const pn = (i: number) => `55118888${String(i).padStart(5, '0')}@s.whatsapp.net`
const key = (id: string): WAMessageKey => ({ remoteJid: CHAT, fromMe: true, id })
const proof = (count: number) => ({
	source: 'message_recipient_count' as const,
	recipientCount: count,
	authoritative: true,
	observedAt: 1
})
const turn = () => new Promise<void>(resolve => nextTurn(resolve))
const silentLogger = () => {
	const logger = {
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

// Each socket owns one queue; record them in creation order to wait for the latest one to idle.
const queues: GroupAggregateQueue[] = []
const queuePrototype = GroupAggregateQueue.prototype as unknown as { settle: (this: GroupAggregateQueue) => void }
const originalSettle = queuePrototype.settle
queuePrototype.settle = function (this: GroupAggregateQueue) {
	if (!queues.includes(this)) queues.push(this)
	return originalSettle.call(this)
}

const waitFor = async (predicate: () => boolean, what: string, ms = 10_000) => {
	const deadline = Date.now() + ms
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error(`${what} did not happen within ${ms} ms`)
		await new Promise(resolve => setTimeout(resolve, 2))
	}
}

const idle = async () => {
	await new Promise(resolve => setTimeout(resolve, 20))
	const queue = queues.at(-1)!
	let quiet = 0
	const deadline = Date.now() + 30_000
	while (Date.now() < deadline) {
		await turn()
		const state = queue.diagnostics()
		if (state.scheduled || state.retrying || state.held) quiet = 0
		else if (++quiet > 20) return
	}

	throw new Error('aggregate queue never idled')
}

const sockets: ReturnType<typeof makeWASocket>[] = []
const makeSocket = (
	store?: MultiDbSqliteStore,
	logger = silentLogger(),
	overrides: Partial<UserFacingSocketConfig> = {}
) => {
	const records = new Map<string, unknown>()
	const keys: SignalKeyStore = {
		get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) =>
			Object.fromEntries(ids.map(id => [id, records.get(`${type}.${id}`)])) as { [id: string]: SignalDataTypeMap[T] },
		set: async data => {
			for (const [type, values] of Object.entries(data))
				for (const [id, value] of Object.entries(values)) records.set(`${type}.${id}`, value)
		}
	}
	const socket = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth: {
			creds: {
				...initAuthCreds(),
				me: { id: '5511999999999:3@s.whatsapp.net', lid: '1029384756:3@lid', name: 'aggregate lifecycle' },
				accountSyncCounter: 1
			},
			keys
		},
		logger,
		fireInitQueries: false,
		enableRecentMessageCache: false,
		...(store ? { multiDbStore: store } : {}),
		...overrides
	})
	sockets.push(socket)
	const aggregates: GroupReceiptAggregate[] = []
	const order: string[] = []
	socket.ev.on('message.group-receipt.aggregate', aggregate => {
		aggregates.push(aggregate)
		order.push(`aggregate:${aggregate.key.id}`)
	})
	socket.ev.on('message-receipt.update', updates => {
		for (const update of updates) order.push(`receipt:${update.key.id}`)
	})
	return { socket, aggregates, order, logger }
}

type Harness = ReturnType<typeof makeSocket>
const sendReceipt = (harness: Harness, id: string, participant: string, offline = false) =>
	harness.socket.ws.emit('CB:receipt', {
		tag: 'receipt',
		attrs: { from: CHAT, id, participant, type: 'read', t: '1789500100', ...(offline ? { offline: '1' } : {}) }
	})
/** Every aggregate publication of `id` comes after a legacy receipt of `id`. */
const expectLegacyFirst = (order: string[], ids: string[]) => {
	for (const id of ids) {
		const first = order.indexOf(`aggregate:${id}`)
		expect({ id, published: first >= 0 }).toEqual({ id, published: true })
		expect({ id, legacyBefore: order.slice(0, first).includes(`receipt:${id}`) }).toEqual({ id, legacyBefore: true })
	}
}

describe('group receipt aggregate socket lifecycle', () => {
	let dir: string
	let store: MultiDbSqliteStore
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'group-aggregate-lifecycle-'))
		store = new MultiDbSqliteStore({ sessionDir: dir })
		await store.open()
	})
	afterEach(async () => {
		FakeSocketClient.sendDelayMs = 0
		for (const socket of sockets.splice(0)) await socket.end(undefined).catch(() => {})
		store.close()
		jest.restoreAllMocks()
		await rm(dir, { recursive: true, force: true })
	})

	it('keeps a mapping committed during close in the durable inbox, so the next socket heals the key', async () => {
		const K = key('CLOSE-ALIAS')
		const a = makeSocket(store)
		a.socket.observeGroupRecipientEvidence(K, proof(2))
		sendReceipt(a, K.id!, lid(1))
		sendReceipt(a, K.id!, pn(2))
		await waitFor(() => a.order.filter(entry => entry === `receipt:${K.id}`).length >= 2, 'legacy receipts')
		await idle()
		expect(a.socket.getGroupReceiptAggregate(K)).toMatchObject({ evidenceState: 'unknown', allRead: null })
		// A mapping write still in flight (e.g. from a stanza being decrypted) when the transport closes.
		const inflight = a.socket.signalRepository.lidMapping.storeLIDPNMappings([{ lid: lid(1), pn: pn(1) }])
		void a.socket.ws.close()
		await inflight
		await a.socket.end(undefined)

		const b = makeSocket(store)
		await idle()
		expect(b.socket.getGroupReceiptAggregate(K)).toMatchObject({ evidenceState: 'authoritative', allRead: true })
		expect(b.aggregates.filter(aggregate => aggregate.key.id === K.id).at(-1)).toMatchObject({
			evidenceState: 'authoritative',
			allRead: true
		})
	}, 60_000)

	it('publishes the unknown state of a refused trusted proof before rethrowing the refusal', async () => {
		const h = makeSocket(store)
		const K = key('REFUSED')
		h.socket.observeGroupRecipientEvidence(K, proof(2))
		for (let r = 1; r < 32; r++)
			h.socket.observeGroupRecipientEvidence(K, {
				source: 'sender_snapshot',
				recipientCount: null,
				authoritative: false,
				observedAt: 1,
				reason: `r${r}`
			})
		sendReceipt(h, K.id!, pn(1))
		sendReceipt(h, K.id!, pn(2))
		await waitFor(
			() => h.aggregates.some(aggregate => aggregate.key.id === K.id && aggregate.allRead === true),
			'complete aggregate'
		)
		await idle()
		const seen = h.aggregates.length
		// The 33rd record is refused; it is a trusted proof, so the key fails closed first.
		expect(() => h.socket.observeGroupRecipientEvidence(K, proof(3))).toThrow(RangeError)
		expect(h.aggregates.slice(seen)).toEqual([
			expect.objectContaining({ key: K, evidenceState: 'unknown', allRead: null, recipientCount: null })
		])

		// One trusted record beyond the audience cap: refused as a cap, published unknown, then thrown.
		const K2 = key('OVERSIZED')
		h.socket.observeGroupRecipientEvidence(K2, proof(1))
		sendReceipt(h, K2.id!, pn(1))
		await waitFor(
			() => h.aggregates.some(aggregate => aggregate.key.id === K2.id && aggregate.allRead === true),
			'complete second aggregate'
		)
		await idle()
		const seen2 = h.aggregates.length
		expect(() =>
			h.socket.observeGroupRecipientEvidence(K2, {
				...proof(4097),
				recipientJids: Array.from({ length: 4097 }, (_, i) => pn(i + 1))
			})
		).toThrow(RangeError)
		expect(h.aggregates.slice(seen2)).toEqual([
			expect.objectContaining({ key: K2, evidenceState: 'unknown', allRead: null })
		])
		// A refused untrusted record changed nothing: no publication.
		const seen3 = h.aggregates.length
		expect(() =>
			h.socket.observeGroupRecipientEvidence(K, {
				source: 'sender_snapshot',
				recipientCount: null,
				authoritative: false,
				observedAt: 2
			})
		).toThrow(RangeError)
		expect(h.aggregates).toHaveLength(seen3)
	}, 60_000)

	it('publishes offline receipts held in the event buffer only after their legacy receipts', async () => {
		const h = makeSocket(store)
		const ids = ['OFF-1', 'OFF-2']
		for (const id of ids) h.socket.observeGroupRecipientEvidence(key(id), proof(2))
		await idle()
		// Hold the event buffer as the offline phase does (until CB:ib,,offline or its 2 s safety
		// flush); offline stanzas are processed without a per-stanza flush.
		h.socket.ev.flush()
		h.socket.ev.buffer()
		h.order.length = 0
		h.aggregates.length = 0
		for (const id of ids) sendReceipt(h, id, pn(1), true)
		await waitFor(() => ids.every(id => h.socket.getGroupReceiptAggregate(key(id)).readCount === 1), 'ingest')
		await new Promise(resolve => setTimeout(resolve, 60))
		// Neither the legacy receipts nor their aggregates have been delivered yet.
		expect(h.order).toEqual([])
		// What the end of the offline phase does.
		h.socket.ev.flush()
		await waitFor(() => h.aggregates.length >= ids.length, 'aggregates after the flush')
		expectLegacyFirst(h.order, ids)
	}, 30_000)

	it('publishes a live receipt only after its legacy receipt even when the stanza ack completes late', async () => {
		const h = makeSocket(store)
		const ids = ['LATE-1', 'LATE-2', 'LATE-3']
		for (const id of ids) h.socket.observeGroupRecipientEvidence(key(id), proof(2))
		await idle()
		h.order.length = 0
		h.aggregates.length = 0
		// The legacy receipt is flushed when its stanza handler (and its ack) completes.
		FakeSocketClient.sendDelayMs = 40
		for (const id of ids) sendReceipt(h, id, pn(1))
		await waitFor(() => h.aggregates.length >= ids.length, 'aggregates')
		expectLegacyFirst(h.order, ids)
	}, 30_000)

	it('stays durable when another connection holds the write lock while the socket opens', async () => {
		const msgstore = store.handle('msgstore.db')
		msgstore.pragma('busy_timeout = 0')
		const other = (await openSqliteDatabase(join(dir, 'msgstore.db'))) as SqliteDbLike
		other.exec('BEGIN IMMEDIATE')
		let h: Harness
		try {
			h = makeSocket(store)
			// Let the queue's first retention unit meet the lock as well (it backs off and retries).
			await new Promise(resolve => setTimeout(resolve, 50))
		} finally {
			other.exec('ROLLBACK')
			other.close()
			msgstore.pragma('busy_timeout = 5000')
		}

		// The constructor could not persist the self identities, but the ledger stayed durable.
		expect(h.socket.observeGroupRecipientEvidence(key('LOCKED'), proof(1))).toMatchObject({ durable: true })
		// The queue's retention unit retries and persists the self identities.
		await waitFor(
			() =>
				(
					msgstore
						.prepare("SELECT COUNT(*) AS count FROM engine_group_aggregate_meta WHERE name GLOB 'self_*'")
						.get() as { count: number }
				).count === 2,
			'self identities persisted',
			15_000
		)
		expect(h.logger.error).not.toHaveBeenCalledWith(
			expect.objectContaining({ code: 'GROUP_AGGREGATE_LEDGER_NOT_DURABLE' }),
			expect.anything()
		)
	}, 30_000)

	it('reports a ledger that cannot be opened explicitly instead of degrading silently', async () => {
		// A store whose handles are unusable already fails socket creation before the ledger
		// (wireRemainingMsgstoreAdapters); a msgstore without the aggregate tables reaches it.
		store.handle('msgstore.db').exec('DROP TABLE engine_group_aggregate_meta')
		const logger = silentLogger()
		const h = makeSocket(store, logger)
		expect(logger.error).toHaveBeenCalledWith(
			expect.objectContaining({ code: 'GROUP_AGGREGATE_LEDGER_NOT_DURABLE' }),
			expect.stringContaining('non-durable')
		)
		expect(h.socket.observeGroupRecipientEvidence(key('MEMORY'), proof(1))).toMatchObject({ durable: false })
	}, 30_000)

	for (const scenario of ['resolve', 'conflict'] as const)
		it(`publishes a ${scenario} alias change on the next socket when its pass deferred a held offline publication and the connection dropped`, async () => {
			const K = key(`HELD-${scenario.toUpperCase()}`)
			const a = makeSocket(store)
			a.socket.observeGroupRecipientEvidence(K, proof(2))
			sendReceipt(a, K.id!, lid(1))
			sendReceipt(a, K.id!, pn(2))
			await waitFor(() => a.order.filter(entry => entry === `receipt:${K.id}`).length >= 2, 'legacy receipts')
			if (scenario === 'conflict') a.socket.ev.emit('lid-mapping.committed', [{ lid: lid(1), pn: pn(1) }])
			await idle()
			expect(a.aggregates.filter(aggregate => aggregate.key.id === K.id).at(-1)).toMatchObject(
				scenario === 'conflict' ? { evidenceState: 'authoritative', allRead: true } : { evidenceState: 'unknown' }
			)
			// A buffer opened outside any stanza handler, as for the offline phase: only its next flush
			// ends it (in the offline phase CB:ib,,offline, the 2 s safety flush, the buffer's own timeout
			// or a live stanza handler's flush, whichever comes first). An offline receipt is handled
			// without a per-stanza flush, so its publication is held.
			a.socket.ev.flush()
			a.socket.ev.buffer()
			sendReceipt(a, K.id!, pn(3), true)
			await waitFor(() => queues.at(-1)!.diagnostics().held === 1, 'held publication')
			// In the same window the mapping store commits a pair that changes K's LID reader.
			if (scenario === 'resolve')
				await a.socket.signalRepository.lidMapping.storeLIDPNMappings([{ lid: lid(1), pn: pn(1) }])
			else a.socket.ev.emit('lid-mapping.committed', [{ lid: lid(1), pn: pn(9) }])
			const expected = scenario === 'conflict' ? 'conflict' : 'authoritative'
			await waitFor(() => a.socket.getGroupReceiptAggregate(K).evidenceState === expected, 'alias applied')
			await new Promise(resolve => setTimeout(resolve, 100))
			const msgstore = store.handle('msgstore.db')
			// The targeted pass deferred K: it does not complete (its row stays) while K's publication is held.
			expect(
				msgstore.prepare("SELECT name FROM engine_group_aggregate_meta WHERE name GLOB 'alias_republish_lid:*'").all()
			).toEqual([{ name: `alias_republish_lid:${lid(1)}` }])
			expect(a.aggregates.filter(aggregate => aggregate.key.id === K.id).at(-1)?.evidenceState).not.toBe(expected)
			// The connection drops before the buffer is flushed: the held publication is lost with the socket.
			void a.socket.ws.close()
			await a.socket.end(undefined)

			const b = makeSocket(store)
			await waitFor(() => b.aggregates.some(aggregate => aggregate.key.id === K.id), 'republication on the next socket')
			await idle()
			const current = b.socket.getGroupReceiptAggregate(K)
			expect(current).toMatchObject({ evidenceState: expected, readCount: 3 })
			expect(b.aggregates.filter(aggregate => aggregate.key.id === K.id).at(-1)).toMatchObject({
				evidenceState: expected,
				readCount: 3,
				allRead: expected === 'conflict' ? null : true,
				recipientCount: expected === 'conflict' ? null : 2
			})
		}, 60_000)

	it('emits the server-ACK aggregate only after the buffered legacy receipt of its key', async () => {
		const h = makeSocket(store)
		const K = key('ACK-BUFFERED')
		h.socket.observeGroupRecipientEvidence(K, proof(2))
		await idle()
		h.socket.ev.flush()
		h.socket.ev.buffer()
		h.order.length = 0
		h.aggregates.length = 0
		sendReceipt(h, K.id!, pn(1), true)
		await waitFor(() => h.socket.getGroupReceiptAggregate(K).readCount === 1, 'ingest')
		h.socket.ws.emit('CB:ack,class:message', {
			tag: 'ack',
			attrs: { class: 'message', id: K.id!, from: CHAT, count: '3', t: '1789500101' }
		})
		await waitFor(
			() => h.socket.getGroupReceiptAggregate(K).evidence.some(evidence => evidence.source === 'server_ack_count'),
			'ack evidence'
		)
		await new Promise(resolve => setTimeout(resolve, 60))
		// Neither the legacy receipt nor an aggregate that already counts it has been delivered.
		expect(h.order).toEqual([])
		h.socket.ev.flush()
		await waitFor(() => h.aggregates.length >= 1, 'aggregate after the flush')
		expectLegacyFirst(h.order, [K.id!])
		expect(h.aggregates.at(-1)).toMatchObject({ key: K, readCount: 1, evidenceState: 'authoritative' })
	}, 30_000)

	it('returns the current aggregate from observeGroupRecipientEvidence but emits it after the buffered legacy receipt', async () => {
		const h = makeSocket(store)
		const K = key('API-BUFFERED')
		h.socket.observeGroupRecipientEvidence(K, proof(2))
		await idle()
		h.socket.ev.flush()
		h.socket.ev.buffer()
		h.order.length = 0
		h.aggregates.length = 0
		sendReceipt(h, K.id!, pn(1), true)
		await waitFor(() => h.socket.getGroupReceiptAggregate(K).readCount === 1, 'ingest')
		const returned = h.socket.observeGroupRecipientEvidence(K, {
			source: 'sender_snapshot',
			recipientCount: null,
			authoritative: false,
			observedAt: 2,
			reason: 'adapter'
		})
		// The return value is unchanged: the state read right after the write, buffered receipt included.
		expect(returned).toMatchObject({ key: K, readCount: 1, evidenceState: 'authoritative', allRead: false })
		expect(returned.evidence).toHaveLength(2)
		await new Promise(resolve => setTimeout(resolve, 60))
		expect(h.order).toEqual([])
		h.socket.ev.flush()
		await waitFor(() => h.aggregates.length >= 1, 'aggregate after the flush')
		expectLegacyFirst(h.order, [K.id!])
		expect(h.aggregates.at(-1)).toMatchObject({ key: K, readCount: 1, evidence: returned.evidence })
		// Outside the buffer the event is still emitted before the call returns.
		await idle()
		const seen = h.aggregates.length
		h.socket.observeGroupRecipientEvidence(K, {
			source: 'sender_snapshot',
			recipientCount: null,
			authoritative: false,
			observedAt: 3,
			reason: 'adapter-unbuffered'
		})
		expect(h.aggregates.slice(seen)).toEqual([expect.objectContaining({ key: K, readCount: 1 })])
	}, 30_000)

	const inbox = () =>
		store.handle('msgstore.db').prepare('SELECT lid,pn FROM engine_group_alias_pending ORDER BY lid').all() as {
			lid: string
			pn: string
		}[]
	const withSignalClose = (waitForClose: () => Promise<void>): Partial<UserFacingSocketConfig> => ({
		makeSignalRepository: (...args) => {
			const repository = DEFAULT_CONNECTION_CONFIG.makeSignalRepository(...args)
			repository.waitForClose = waitForClose
			return repository
		}
	})

	it('ends the committed-pair subscription within the teardown deadline when the mapping store never finishes', async () => {
		const a = makeSocket(
			store,
			silentLogger(),
			withSignalClose(() => new Promise<void>(() => {}))
		)
		const K = key('DEADLINE')
		a.socket.observeGroupRecipientEvidence(K, proof(2))
		sendReceipt(a, K.id!, lid(1))
		await waitFor(() => a.socket.getGroupReceiptAggregate(K).readCount === 1, 'ingest')
		await a.socket.end(undefined)
		// Within the deadline a pair committed during the deferred drain still reaches the durable inbox.
		a.socket.ev.emit('lid-mapping.committed', [{ lid: lid(1), pn: pn(1) }])
		expect(inbox()).toEqual([{ lid: lid(1), pn: pn(1) }])
		await new Promise(resolve => setTimeout(resolve, LID_MAPPING_DESTROY_TIMEOUT_MS + 300))
		// After it the subscription (and the stopped queue it holds) is released.
		a.socket.ev.emit('lid-mapping.committed', [{ lid: lid(3), pn: pn(3) }])
		expect(inbox()).toEqual([{ lid: lid(1), pn: pn(1) }])
	}, 30_000)

	it('ends the committed-pair subscription when the mapping store drain rejects', async () => {
		const a = makeSocket(
			store,
			silentLogger(),
			withSignalClose(() => Promise.reject(new Error('drain failed')))
		)
		await a.socket.end(undefined)
		await new Promise(resolve => setTimeout(resolve, 20))
		a.socket.ev.emit('lid-mapping.committed', [{ lid: lid(3), pn: pn(3) }])
		expect(inbox()).toEqual([])
	}, 30_000)
})
