import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { setImmediate as nextTurn } from 'timers'
import { DEFAULT_CONNECTION_CONFIG } from '../../Defaults'
import type { SignalDataTypeMap, SignalKeyStore, WAMessageKey } from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import { GroupReceiptAggregateStore } from '../../Utils/group-receipt-aggregate'
import { MultiDbSqliteStore } from '../../Utils/multi-db-sqlite'

// Only replace the transport: the socket, durable msgstore ledger and aggregate queue stay real.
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
const key = (id: string): WAMessageKey => ({ remoteJid: '120363400000000001@g.us', fromMe: true, id })
const turns = async (count: number) => {
	for (let i = 0; i < count; i++) await new Promise<void>(resolve => nextTurn(resolve))
}

const waitFor = async (predicate: () => boolean) => {
	const deadline = Date.now() + 5_000
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error('condition did not arrive within 5 seconds')
		await new Promise<void>(resolve => nextTurn(resolve))
	}
}

describe('group aggregate send-only retention wiring', () => {
	let dir: string
	let store: MultiDbSqliteStore
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'group-retention-wiring-'))
		store = new MultiDbSqliteStore({ sessionDir: dir })
		await store.open()
	})
	afterEach(async () => {
		jest.restoreAllMocks()
		store.close()
		await rm(dir, { recursive: true, force: true })
	})

	it('wakes bounded retention from a group send snapshot alone and stops with the socket', async () => {
		const records = new Map<string, unknown>()
		const keys: SignalKeyStore = {
			get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) =>
				Object.fromEntries(ids.map(id => [id, records.get(`${type}.${id}`)])) as {
					[id: string]: SignalDataTypeMap[T]
				},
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
		const maintain = jest.spyOn(GroupReceiptAggregateStore.prototype, 'maintain')
		const socket = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			auth: {
				creds: {
					...initAuthCreds(),
					me: { id: '5511999999999@s.whatsapp.net', lid: '1029384756@lid', name: 'retention wiring' },
					accountSyncCounter: 1
				},
				keys
			},
			logger,
			fireInitQueries: false,
			enableRecentMessageCache: false,
			multiDbStore: store
		})
		try {
			await turns(20)
			const before = maintain.mock.calls.length
			// The same trusted path group sends use: a non-authoritative snapshot, no receipt, no publication.
			expect(
				socket.observeGroupRecipientEvidence(key('SEND-ONLY'), {
					source: 'sender_snapshot',
					recipientCount: null,
					authoritative: false,
					observedAt: Date.now(),
					reason: 'group_metadata_not_message_audience_proof'
				})
			).toMatchObject({ durable: true, evidenceState: 'unknown' })
			await waitFor(() => maintain.mock.calls.length > before)
		} finally {
			await socket.end(undefined)
		}

		// After close the socket's queue is unsubscribed from the ledger: writes no longer schedule work.
		const afterEnd = maintain.mock.calls.length
		socket.observeGroupRecipientEvidence(key('AFTER-END'), {
			source: 'sender_snapshot',
			recipientCount: null,
			authoritative: false,
			observedAt: Date.now(),
			reason: 'group_metadata_not_message_audience_proof'
		})
		await turns(20)
		expect(maintain.mock.calls.length).toBe(afterEnd)
	}, 30_000)
})
