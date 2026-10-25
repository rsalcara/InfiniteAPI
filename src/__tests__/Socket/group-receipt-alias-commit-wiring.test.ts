import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import { setImmediate as nextTurn } from 'timers'
import { DEFAULT_CONNECTION_CONFIG } from '../../Defaults'
import type { GroupReceiptAggregate, SignalDataTypeMap, SignalKeyStore, WAMessageKey } from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'

// Only replace the transport: the socket, mapping store, commit bridge and receipt ledger stay real.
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
const pn = '5511888880001@s.whatsapp.net'
const lid = '188888000000001@lid'
const mappings = [{ pn, lid }]
const key: WAMessageKey = { remoteJid: '120363400000000001@g.us', fromMe: true, id: 'ALIAS-COMMIT' }
const unresolved = { deliveredCount: 2, readCount: 2, playedCount: 1, allRead: null, evidenceState: 'unknown' } as const
const reconciled = {
	deliveredCount: 1,
	readCount: 1,
	playedCount: 1,
	recipientCount: 2,
	allDelivered: false,
	allRead: false,
	allPlayed: false,
	evidenceState: 'authoritative'
} as const

const waitFor = async (predicate: () => boolean) => {
	const deadline = Date.now() + 5_000
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error('socket receipt did not arrive within 5 seconds')
		await new Promise<void>(resolve => nextTurn(resolve))
	}
}

const waitForAggregate = async (harness: Harness, expected: Partial<GroupReceiptAggregate>) => {
	await waitFor(() => {
		const latest = harness.aggregates.at(-1)
		return (
			!!latest &&
			Object.entries({ key, ...expected }).every(
				([field, value]) => JSON.stringify(latest[field as keyof GroupReceiptAggregate]) === JSON.stringify(value)
			) &&
			JSON.stringify(latest) === JSON.stringify(harness.socket.getGroupReceiptAggregate(key))
		)
	})
}

const sockets: ReturnType<typeof makeWASocket>[] = []
const makeSocket = async () => {
	const records = new Map<string, unknown>()
	const keys: SignalKeyStore = {
		get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) =>
			Object.fromEntries(ids.map(id => [id, records.get(`${type}.${id}`)])) as { [id: string]: SignalDataTypeMap[T] },
		set: async data => {
			for (const [type, values] of Object.entries(data)) {
				for (const [id, value] of Object.entries(values)) records.set(`${type}.${id}`, value)
			}
		}
	}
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
	const socket = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth: {
			creds: {
				...initAuthCreds(),
				me: { id: '5511999999999@s.whatsapp.net', lid: '1029384756@lid', name: 'alias wiring' },
				accountSyncCounter: 1
			},
			keys
		},
		logger,
		fireInitQueries: false,
		enableRecentMessageCache: false
	})
	sockets.push(socket)
	const aggregates: GroupReceiptAggregate[] = []
	const committed = jest.fn()
	const legacy = jest.fn()
	const receipt = jest.fn()
	socket.ev.on('message.group-receipt.aggregate', aggregate => aggregates.push(aggregate))
	socket.ev.on('lid-mapping.committed', committed)
	socket.ev.on('lid-mapping.update', legacy)
	socket.ev.on('message-receipt.update', receipt)
	// Observe the real method without replacing persistence or event dispatch.
	const store = jest.spyOn(socket.signalRepository.lidMapping, 'storeLIDPNMappings')
	socket.observeGroupRecipientEvidence(key, {
		source: 'message_recipient_count',
		recipientCount: 2,
		authoritative: true,
		observedAt: 1
	})
	return { socket, aggregates, committed, legacy, receipt, store, records }
}

type Harness = Awaited<ReturnType<typeof makeSocket>>
const sendReceipt = (harness: Harness, participant: string, type: string) => {
	harness.socket.ws.emit('CB:receipt', {
		tag: 'receipt',
		attrs: { from: key.remoteJid!, id: key.id!, participant, type, t: '1789500100' }
	})
}

afterEach(async () => {
	for (const socket of sockets.splice(0)) await socket.end(undefined)
	jest.restoreAllMocks()
})

const setup = async () => {
	const harness = await makeSocket()
	for (const [participant, type] of [
		[pn, 'read'],
		[lid, 'played']
	] as const) {
		sendReceipt(harness, participant, type)
		await waitFor(() => harness.receipt.mock.calls.length === (participant === pn ? 1 : 2))
		expect(harness.committed).not.toHaveBeenCalled()
	}

	await waitForAggregate(harness, unresolved)
	// Publication schedules a follow-up queue turn; drain it before the rollback baseline.
	await new Promise<void>(resolve => nextTurn(resolve))
	expect(harness.socket.getGroupReceiptAggregate(key)).toMatchObject(unresolved)
	expect(harness.aggregates.at(-1)).toMatchObject(unresolved)
	expect(harness.committed).not.toHaveBeenCalled()
	harness.aggregates.length = 0
	return harness
}

describe('group receipt alias commit wiring', () => {
	it('publishes the current aggregate after the second legacy receipt even when its queue turn is delayed', async () => {
		const harness = await makeSocket()
		const { socket, aggregates, receipt, committed, legacy, store } = harness
		const firstReceipt = { deliveredCount: 1, readCount: 1, playedCount: 0 }
		sendReceipt(harness, pn, 'read')
		await waitForAggregate(harness, firstReceipt)
		await new Promise<void>(resolve => nextTurn(resolve))
		expect(receipt).toHaveBeenCalledTimes(1)
		expect(committed).not.toHaveBeenCalled()
		const beforeSecondReceipt = aggregates.at(-1)
		const order: string[] = []
		socket.ev.on('message-receipt.update', () => order.push('legacy'))
		socket.ev.on('message.group-receipt.aggregate', () => order.push('aggregate'))

		// Hold only immediate callbacks, not receipt ingest or the real socket/store.
		// This deterministically reproduces a busy loop delaying the publication turn.
		const held: (() => void)[] = []
		const immediate = jest.spyOn(globalThis, 'setImmediate').mockImplementation((callback, ...args) => {
			held.push(() => callback(...args))
			return nextTurn(() => {})
		})
		try {
			sendReceipt(harness, lid, 'played')
			await waitFor(() => receipt.mock.calls.length === 2 && socket.getGroupReceiptAggregate(key).playedCount === 1)
			expect(held.length).toBeGreaterThan(0)
			expect(order).toEqual(['legacy'])
			expect(aggregates.at(-1)).toBe(beforeSecondReceipt)
			expect(aggregates.at(-1)).toMatchObject(firstReceipt)
			expect(socket.getGroupReceiptAggregate(key)).toMatchObject(unresolved)
			expect(committed).not.toHaveBeenCalled()
			expect(legacy).not.toHaveBeenCalled()
			expect(store).not.toHaveBeenCalled()
		} finally {
			immediate.mockRestore()
			for (const callback of held) callback()
		}

		await waitForAggregate(harness, unresolved)
		expect(order).toEqual(['legacy', 'aggregate'])
		expect(aggregates.at(-1)).toEqual(socket.getGroupReceiptAggregate(key))
		expect(receipt).toHaveBeenCalledTimes(2)
		expect(committed).not.toHaveBeenCalled()
	})

	it('corrects the getter and publishes after a real mapping commit without another receipt or legacy re-entry', async () => {
		const harness = await setup()
		const { socket, aggregates, committed, legacy, receipt, store, records } = harness
		const durableAtPublication: unknown[] = []
		socket.ev.on('lid-mapping.committed', () => {
			durableAtPublication.push(records.get('lid-mapping.5511888880001'))
		})

		await socket.authState.keys.transaction(async () => {
			expect(await socket.signalRepository.lidMapping.storeLIDPNMappings(mappings)).toMatchObject({ stored: 1 })
			expect(committed).not.toHaveBeenCalled()
			expect(aggregates).toHaveLength(0)
			expect(socket.getGroupReceiptAggregate(key)).toMatchObject(unresolved)
		}, 'alias-outer-commit')

		expect(committed).toHaveBeenCalledTimes(1)
		expect(committed).toHaveBeenCalledWith(mappings)
		expect(durableAtPublication).toEqual(['188888000000001'])
		// Aggregate reconciliation/publication is deliberately deferred; the getter is DB-fresh.
		await waitForAggregate(harness, reconciled)
		expect(socket.getGroupReceiptAggregate(key)).toMatchObject(reconciled)
		expect(aggregates.at(-1)).toMatchObject({ key, ...reconciled })
		expect(receipt).toHaveBeenCalledTimes(2)
		expect(legacy).not.toHaveBeenCalled()
		expect(store).toHaveBeenCalledTimes(1)
	})

	it('retains legacy updates and keeps duplicate committed/update deliveries idempotent', async () => {
		const harness = await setup()
		const { socket, aggregates, committed, legacy, receipt, store } = harness
		socket.ev.emit('lid-mapping.update', mappings)
		// Legacy events stay synchronous; aggregate reconciliation converges after its queue turn.
		await waitForAggregate(harness, reconciled)
		expect(socket.getGroupReceiptAggregate(key)).toMatchObject(reconciled)
		expect(aggregates.at(-1)).toMatchObject(reconciled)
		await waitFor(() => committed.mock.calls.length === 1)
		await socket.signalRepository.lidMapping.storeLIDPNMappings(mappings)
		const snapshot = socket.getGroupReceiptAggregate(key)
		expect(await socket.signalRepository.lidMapping.storeLIDPNMappings(mappings)).toMatchObject({
			stored: 0,
			skipped: 1
		})
		socket.ev.emit('lid-mapping.committed', mappings)
		socket.ev.emit('lid-mapping.update', mappings)
		await socket.signalRepository.lidMapping.storeLIDPNMappings(mappings)

		await waitForAggregate(harness, reconciled)
		expect(socket.getGroupReceiptAggregate(key)).toEqual(snapshot)
		// Duplicate alias deliveries coalesce into the same durable pending mapping.
		for (const aggregate of aggregates) expect(aggregate).toEqual(snapshot)
		expect(receipt).toHaveBeenCalledTimes(2)
		expect(committed).toHaveBeenCalledTimes(2)
		expect(legacy).toHaveBeenCalledTimes(2)
		// Two legacy commands and three explicit stores; committed notifications never persist again.
		expect(store).toHaveBeenCalledTimes(5)
	})

	it('does not publish a rolled-back mapping or correct unresolved receipts until a later real commit', async () => {
		const harness = await setup()
		const { socket, aggregates, committed, legacy, receipt, records, store } = harness
		await expect(
			socket.authState.keys.transaction(async () => {
				expect(await socket.signalRepository.lidMapping.storeLIDPNMappings(mappings)).toMatchObject({ stored: 1 })
				expect(committed).not.toHaveBeenCalled()
				expect(socket.getGroupReceiptAggregate(key)).toMatchObject(unresolved)
				throw new Error('rollback alias')
			}, 'alias-outer-rollback')
		).rejects.toThrow('rollback alias')

		// Give any erroneous deferred rollback publication a turn before checking absence.
		await new Promise<void>(resolve => nextTurn(resolve))
		expect(records.get('lid-mapping.5511888880001')).toBeUndefined()
		expect(committed).not.toHaveBeenCalled()
		expect(aggregates).toHaveLength(0)
		expect(socket.getGroupReceiptAggregate(key)).toMatchObject(unresolved)
		expect(await socket.signalRepository.lidMapping.getKnownLIDForPN(pn)).toBeNull()
		expect(await socket.signalRepository.lidMapping.storeLIDPNMappings(mappings)).toMatchObject({ stored: 1 })
		expect(committed).toHaveBeenCalledTimes(1)
		await waitForAggregate(harness, reconciled)
		expect(aggregates.at(-1)).toMatchObject(reconciled)
		expect(socket.getGroupReceiptAggregate(key)).toMatchObject(reconciled)
		expect(receipt).toHaveBeenCalledTimes(2)
		expect(legacy).not.toHaveBeenCalled()
		expect(store).toHaveBeenCalledTimes(2)
	})
})
