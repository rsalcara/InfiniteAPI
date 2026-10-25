import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import { DEFAULT_CONNECTION_CONFIG } from '../../Defaults'
import type { GroupReceiptAggregate, SignalDataTypeMap, SignalKeyStore, WAMessageKey } from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'

// Only replace the transport: the socket, mapping store and receipt ledger stay real.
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
const key: WAMessageKey = { remoteJid: '120363400000000001@g.us', fromMe: true, id: 'AGG-ORDER' }

const waitFor = async (predicate: () => boolean) => {
	const deadline = Date.now() + 5_000
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error('condition did not arrive within 5 seconds')
		await new Promise(resolve => setTimeout(resolve, 5))
	}
}

const sockets: { end: (error?: unknown) => Promise<void> }[] = []
afterEach(async () => {
	for (const socket of sockets.splice(0)) await socket.end(undefined)
	jest.restoreAllMocks()
})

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
				me: { id: '5511999999999@s.whatsapp.net', lid: '1029384756@lid', name: 'aggregate ordering' },
				accountSyncCounter: 1
			},
			keys
		},
		logger,
		fireInitQueries: false,
		enableRecentMessageCache: false
	})
	const aggregates: GroupReceiptAggregate[] = []
	const sequence: { kind: 'legacy' | 'aggregate'; id: string }[] = []
	socket.ev.on('message-receipt.update', (updates: { key: WAMessageKey }[]) => {
		for (const update of updates) sequence.push({ kind: 'legacy', id: update.key.id! })
	})
	socket.ev.on('message.group-receipt.aggregate', (aggregate: GroupReceiptAggregate) => {
		sequence.push({ kind: 'aggregate', id: aggregate.key.id! })
		aggregates.push(aggregate)
	})
	sockets.push(socket as unknown as { end: (error?: unknown) => Promise<void> })
	return { socket, aggregates, sequence }
}

describe('group receipt aggregate socket ordering', () => {
	it('publishes legacy receipt events before any aggregate work and never fans out synchronously', async () => {
		const { socket, aggregates, sequence } = await makeSocket()
		const ids = ['ORDER-1', 'ORDER-2', 'ORDER-3']
		for (const id of ids) {
			socket.observeGroupRecipientEvidence(
				{ ...key, id },
				{
					source: 'message_recipient_count',
					recipientCount: 2,
					authoritative: true,
					observedAt: 1
				}
			)
		}

		sequence.length = 0
		for (const [index, id] of ids.entries()) {
			socket.ws.emit('CB:receipt', {
				tag: 'receipt',
				attrs: { from: key.remoteJid!, id, participant: '5511888880001@s.whatsapp.net', type: 'read', t: '1789500100' }
			})
			// One stanza at a time, like the legacy socket contract.
			await waitFor(() => sequence.filter(entry => entry.kind === 'legacy').length >= index + 1)
		}

		await waitFor(() => aggregates.length >= ids.length)
		// Each aggregate publication is preceded by that receipt's legacy event.
		for (const entry of sequence.filter(entry => entry.kind === 'aggregate')) {
			const legacyIndex = sequence.findIndex(candidate => candidate.kind === 'legacy' && candidate.id === entry.id)
			expect(legacyIndex).toBeGreaterThanOrEqual(0)
			expect(legacyIndex).toBeLessThan(sequence.indexOf(entry))
		}

		for (const id of ids) {
			expect(socket.getGroupReceiptAggregate({ ...key, id })).toMatchObject({ readCount: 1, allRead: false })
		}
	})

	it('queues 5000 alias mappings in bounded turns without synchronous aggregate fanout', async () => {
		const { socket, aggregates, sequence } = await makeSocket()
		socket.observeGroupRecipientEvidence(key, {
			source: 'message_recipient_count',
			recipientCount: 1,
			authoritative: true,
			observedAt: 1
		})
		socket.ws.emit('CB:receipt', {
			tag: 'receipt',
			attrs: { from: key.remoteJid!, id: key.id!, participant: '188888000000001@lid', type: 'read', t: '1789500100' }
		})
		// Let the buffered legacy receipt flush before measuring mapping-only traffic.
		await waitFor(() => sequence.some(entry => entry.kind === 'legacy'))
		sequence.length = 0
		aggregates.length = 0
		const mappings = Array.from({ length: 5000 }, (_, i) => ({
			lid: `${400000 + i}@lid`,
			pn: `554${i}@s.whatsapp.net`
		}))
		socket.ev.emit('lid-mapping.update', mappings)
		// Mapping capture is durable and bounded; reconciliation/publication is queued.
		expect(aggregates).toHaveLength(0)
		expect(sequence).toHaveLength(0)
		socket.ev.emit('lid-mapping.committed', [{ lid: '188888000000001@lid', pn: '5511888880001@s.whatsapp.net' }])

		await waitFor(() => aggregates.length >= 1)
		expect(socket.getGroupReceiptAggregate(key)).toMatchObject({
			readCount: 1,
			recipientCount: 1,
			allRead: true,
			evidenceState: 'authoritative'
		})
		expect(sequence.every(entry => entry.kind === 'aggregate')).toBe(true)
	}, 15_000)

	it('stops publishing after close without dropping durable receipt ingest', async () => {
		const { socket, aggregates } = await makeSocket()
		socket.observeGroupRecipientEvidence(key, {
			source: 'message_recipient_count',
			recipientCount: 1,
			authoritative: true,
			observedAt: 1
		})
		socket.ws.emit('CB:receipt', {
			tag: 'receipt',
			attrs: {
				from: key.remoteJid!,
				id: key.id!,
				participant: '5511888880001@s.whatsapp.net',
				type: 'read',
				t: '1789500100'
			}
		})
		socket.ws.emit('close', false)
		await new Promise(resolve => setTimeout(resolve, 50))
		const count = aggregates.length
		socket.ev.emit('lid-mapping.committed', [{ lid: '188888000000001@lid', pn: '5511888880001@s.whatsapp.net' }])
		await new Promise(resolve => setTimeout(resolve, 50))
		expect(aggregates.length).toBe(count)
		// Durable ingest happened before the queue stopped: the fresh getter still sees it.
		expect(socket.getGroupReceiptAggregate(key)).toMatchObject({ readCount: 1 })
	}, 15_000)
})
