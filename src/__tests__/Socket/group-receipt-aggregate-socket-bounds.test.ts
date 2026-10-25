import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { performance } from 'perf_hooks'
import { setImmediate as nextTurn } from 'timers'
import { DEFAULT_CONNECTION_CONFIG } from '../../Defaults'
import type { GroupReceiptAggregate, SignalDataTypeMap, SignalKeyStore, WAMessageKey } from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import { GroupAggregateQueue } from '../../Utils/group-aggregate-queue'
import { GroupReceiptAggregateStore } from '../../Utils/group-receipt-aggregate'
import { MultiDbSqliteStore } from '../../Utils/multi-db-sqlite'

// Only the transport is replaced: socket, mapping store, durable ledger and queue stay real.
class FakeSocketClient extends EventEmitter {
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
		callback?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/websocket', () => ({ WebSocketClient: FakeSocketClient }))
jest.unstable_mockModule('../../Socket/Client/tcp', () => ({ TcpSocketClient: FakeSocketClient }))
const makeWASocket = (await import('../../Socket')).default

const CHAT = '120363400000000001@g.us'
const SELF_PN = '5511999999999@s.whatsapp.net'
const SELF_LID = '1029384756@lid'
const lid = (i: number) => `${188_888_000_000_000 + i}@lid`
const pn = (i: number) => `55118888${String(i).padStart(5, '0')}@s.whatsapp.net`
const key = (i: number): WAMessageKey => ({ remoteJid: CHAT, fromMe: true, id: `BOUND${String(i).padStart(5, '0')}` })
const turn = () => new Promise<void>(resolve => nextTurn(resolve))
const logger = {
	level: 'silent',
	child: () => logger,
	trace() {},
	debug() {},
	info() {},
	warn() {},
	error() {},
	fatal() {}
}

// Each socket owns one queue; record them in creation order to wait for the latest one to idle.
const queues: GroupAggregateQueue[] = []
const queuePrototype = GroupAggregateQueue.prototype as unknown as { settle: (this: GroupAggregateQueue) => void }
const originalSettle = queuePrototype.settle
queuePrototype.settle = function (this: GroupAggregateQueue) {
	if (!queues.includes(this)) queues.push(this)
	return originalSettle.call(this)
}

const waitFor = async (predicate: () => boolean, what: string) => {
	const deadline = Date.now() + 60_000
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error(`${what} did not happen within 60 seconds`)
		await new Promise(resolve => setTimeout(resolve, 2))
	}
}

const idle = async () => {
	await new Promise(resolve => setTimeout(resolve, 20))
	const queue = queues.at(-1)!
	let quiet = 0
	const deadline = Date.now() + 60_000
	while (Date.now() < deadline) {
		await turn()
		const state = queue.diagnostics()
		if (state.scheduled || state.retrying) quiet = 0
		else if (++quiet > 20) return
	}

	throw new Error('aggregate queue never idled')
}

type Harness = {
	socket: ReturnType<typeof makeWASocket>
	aggregates: GroupReceiptAggregate[]
	order: string[]
	legacyReceipts: () => number
}

const sockets: ReturnType<typeof makeWASocket>[] = []
const makeSocket = (store?: MultiDbSqliteStore): Harness => {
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
				me: { id: '5511999999999:3@s.whatsapp.net', lid: '1029384756:3@lid', name: 'aggregate bounds' },
				accountSyncCounter: 1
			},
			keys
		},
		logger,
		fireInitQueries: false,
		enableRecentMessageCache: false,
		...(store ? { multiDbStore: store } : {})
	})
	sockets.push(socket)
	const aggregates: GroupReceiptAggregate[] = []
	const order: string[] = []
	let legacy = 0
	socket.ev.on('message.group-receipt.aggregate', aggregate => {
		aggregates.push(aggregate)
		order.push(`aggregate:${aggregate.key.id}`)
	})
	socket.ev.on('message-receipt.update', updates => {
		legacy += updates.length
		for (const update of updates) order.push(`receipt:${update.key.id}`)
	})
	socket.ev.on('message.delivery-state', update => order.push(`${update.state}:${update.key.id}`))
	return { socket, aggregates, order, legacyReceipts: () => legacy }
}

const sendReceipt = (harness: Harness, id: string, participant: string, type = 'read') =>
	harness.socket.ws.emit('CB:receipt', {
		tag: 'receipt',
		attrs: { from: CHAT, id, participant, type, t: '1789500100' }
	})

describe('group receipt aggregate socket bounds', () => {
	let dir: string
	let store: MultiDbSqliteStore
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'group-aggregate-socket-bounds-'))
		store = new MultiDbSqliteStore({ sessionDir: dir })
		await store.open()
	})
	afterEach(async () => {
		for (const socket of sockets.splice(0)) await socket.end(undefined).catch(() => {})
		jest.restoreAllMocks()
		store.close()
		await rm(dir, { recursive: true, force: true })
	})

	it('publishes only the receipted key with known member aliases, and nothing again after reconnect', async () => {
		const KEYS = 20
		const MEMBERS = 12
		let harness = makeSocket(store)
		await harness.socket.signalRepository.lidMapping.storeLIDPNMappings(
			Array.from({ length: MEMBERS }, (_, m) => ({ lid: lid(m), pn: pn(m) }))
		)
		for (let k = 0; k < KEYS; k++) {
			for (let m = 0; m < MEMBERS; m++) sendReceipt(harness, key(k).id!, lid(m))
			await waitFor(() => harness.legacyReceipts() >= (k + 1) * MEMBERS, 'legacy receipts')
		}

		await idle()
		harness.aggregates.length = 0
		const before = harness.legacyReceipts()
		for (let m = 0; m < MEMBERS; m++) sendReceipt(harness, key(KEYS).id!, lid(m))
		await waitFor(() => harness.legacyReceipts() >= before + MEMBERS, 'legacy receipts of the new key')
		await idle()
		expect(new Set(harness.aggregates.map(aggregate => aggregate.key.id))).toEqual(new Set([key(KEYS).id]))
		expect(harness.aggregates.length).toBeLessThanOrEqual(MEMBERS)
		expect(harness.socket.getGroupReceiptAggregate(key(KEYS))).toMatchObject({ readCount: MEMBERS, durable: true })

		// Learning the account's own LID mapping is an account-level change: one full republication.
		harness.aggregates.length = 0
		await harness.socket.signalRepository.lidMapping.storeLIDPNMappings([{ lid: SELF_LID, pn: SELF_PN }])
		await idle()
		expect(new Set(harness.aggregates.map(aggregate => aggregate.key.id)).size).toBe(KEYS + 1)
		await harness.socket.end(undefined)

		harness = makeSocket(store)
		await idle()
		expect(harness.aggregates).toEqual([])
	}, 120_000)

	it('captures a large lid-mapping.update only through bounded committed chunks', async () => {
		const harness = makeSocket(store)
		await idle()
		const capture = jest.spyOn(GroupReceiptAggregateStore.prototype, 'captureAliases')
		const PAIRS = 20_000
		const mappings = Array.from({ length: PAIRS }, (_, i) => ({ lid: lid(10_000 + i), pn: pn(10_000 + i) }))
		const start = performance.now()
		harness.socket.ev.emit('lid-mapping.update', mappings)
		const syncEmitMs = performance.now() - start
		const msgstore = store.handle('msgstore.db')
		const durableAliases = () =>
			(
				msgstore
					.prepare(
						'SELECT (SELECT COUNT(*) FROM engine_group_alias_pending) + (SELECT COUNT(*) FROM engine_group_receipt_alias) AS count'
					)
					.get() as { count: number }
			).count
		await waitFor(() => durableAliases() >= PAIRS, 'durable alias capture')
		await idle()
		const sizes = capture.mock.calls.map(([batch]) => batch.length)
		console.info(
			JSON.stringify({ syncEmitMs: +syncEmitMs.toFixed(1), captures: sizes.length, maxCapture: Math.max(...sizes) })
		)
		// The mapping store announces durable pairs in chunks of at most its 975-pair batch size.
		expect(Math.max(...sizes)).toBeLessThanOrEqual(975)
		expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(PAIRS)
		expect(durableAliases()).toBe(PAIRS)
	}, 120_000)

	it('emits the legacy server_ack before any group aggregate work', async () => {
		const harness = makeSocket()
		harness.socket.ws.emit('CB:ack,class:message', {
			tag: 'ack',
			attrs: { class: 'message', id: 'ACK-ORDER', from: CHAT, count: '3', t: '1789500100' }
		})
		await waitFor(() => harness.order.includes('server_ack:ACK-ORDER'), 'legacy server ack')
		await waitFor(() => harness.order.includes('aggregate:ACK-ORDER'), 'ack aggregate')
		expect(harness.order.filter(entry => entry.endsWith(':ACK-ORDER'))).toEqual([
			'server_ack:ACK-ORDER',
			'aggregate:ACK-ORDER'
		])
		expect(harness.socket.getGroupReceiptAggregate({ remoteJid: CHAT, fromMe: true, id: 'ACK-ORDER' })).toMatchObject({
			evidenceState: 'unknown',
			evidence: [expect.objectContaining({ source: 'server_ack_count', rawServerCount: 3 })]
		})
	}, 30_000)

	it('counts receipts from hosted devices as their PN or LID user', async () => {
		const harness = makeSocket(store)
		await harness.socket.signalRepository.lidMapping.storeLIDPNMappings([{ lid: lid(1), pn: pn(1) }])
		harness.socket.observeGroupRecipientEvidence(key(1), {
			source: 'message_recipient_count',
			recipientCount: 2,
			authoritative: true,
			observedAt: 1
		})
		const hostedLid = lid(1).replace('@lid', ':99@hosted.lid')
		const hostedPn = pn(2).replace('@s.whatsapp.net', ':99@hosted')
		sendReceipt(harness, key(1).id!, hostedLid)
		sendReceipt(harness, key(1).id!, hostedPn)
		// The same user's primary device receipt folds into the hosted one: still two users.
		sendReceipt(harness, key(1).id!, pn(2))
		await waitFor(() => harness.legacyReceipts() >= 3, 'legacy receipts')
		await idle()
		expect(harness.socket.getGroupReceiptAggregate(key(1))).toMatchObject({
			readCount: 2,
			recipientCount: 2,
			allRead: true,
			evidenceState: 'authoritative'
		})
	}, 30_000)
})
