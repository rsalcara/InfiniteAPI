import { jest } from '@jest/globals'
import { proto } from '../../../WAProto/index.js'
import { DEFAULT_CONNECTION_CONFIG, NOISE_WA_HEADER } from '../../Defaults'
import type { SignalKeyStore } from '../../Types'
import { initAuthCreds, makeCacheableSignalKeyStore } from '../../Utils/auth-utils'
import { decodeMessageNode } from '../../Utils/decode-wa-message'
import { pdoRequestCacheKey } from '../../Utils/pdo-recovery'
import type { BinaryNode } from '../../WABinary'
import { decodeBinaryNode } from '../../WABinary'

type FakeSocketClient = {
	sentNodes: BinaryNode[]
	failTags: string[]
	emit(event: string, payload?: unknown): boolean
}

type TestLogger = {
	level: string
	child: () => TestLogger
	trace: jest.Mock
	debug: jest.Mock
	info: jest.Mock
	warn: jest.Mock
	error: jest.Mock
	fatal: jest.Mock
}

const ME_PN = '5511999999999@s.whatsapp.net'
const ME_LID = '1029384756@lid'
const PEER_PN = '5515991426667@s.whatsapp.net'
const PEER_LID = '207421150646274@lid'
const RECEIPT_ERROR = 'wiring: receipt transport failed'
const ACK_ERROR = 'wiring: ack transport failed'

const integrityTestClients = globalThis as typeof globalThis & {
	__infiniteApiSelfSyncWiringClients?: FakeSocketClient[]
}
integrityTestClients.__infiniteApiSelfSyncWiringClients ??= []
const clients = integrityTestClients.__infiniteApiSelfSyncWiringClients

const mockMakeFakeSocketClient = () =>
	class FakeSocketClient {
		constructor(public config: unknown) {
			this.listeners = new Map()
			this.sentNodes = []
			this.failTags = []
			clients.push(this)
		}

		listeners: Map<string, Set<(payload?: unknown) => void>>
		sentNodes: BinaryNode[]
		failTags: string[]

		on(event: string, listener: (payload?: unknown) => void) {
			if (!this.listeners.has(event)) this.listeners.set(event, new Set())
			this.listeners.get(event)!.add(listener)
		}

		off(event: string, listener: (payload?: unknown) => void) {
			this.listeners.get(event)?.delete(listener)
		}

		removeAllListeners(event?: string) {
			if (event) this.listeners.delete(event)
			else this.listeners.clear()
		}

		emit(event: string, payload?: unknown) {
			for (const listener of [...(this.listeners.get(event) ?? [])]) listener(payload)
			return true
		}

		get isOpen() {
			return true
		}

		get isClosed() {
			return false
		}

		get isClosing() {
			return false
		}

		get isConnecting() {
			return false
		}

		connect() {}

		close() {
			this.emit('close', false)
		}

		send(data: Uint8Array | string, callback?: (error?: Error) => void) {
			void decodeWiringFrame(data).then(node => {
				this.sentNodes.push(node)

				if (this.failTags.includes(node.tag)) {
					callback?.(new Error(node.tag === 'receipt' ? RECEIPT_ERROR : ACK_ERROR))
					return
				}

				callback?.()
			})
			return true
		}
	}

const decodeWiringFrame = async (frame: Uint8Array | string): Promise<BinaryNode> => {
	if (typeof frame === 'string') throw new Error('wiring test expected a binary frame')

	// Before the noise handshake, encodeFrame writes the plain binary node.
	// The very first frame can still include the fixed WA intro header.
	const offset =
		frame.length >= NOISE_WA_HEADER.length && NOISE_WA_HEADER.equals(frame.slice(0, NOISE_WA_HEADER.length))
			? NOISE_WA_HEADER.length
			: 0

	return await decodeBinaryNode(Buffer.from(frame.subarray(offset + 3)))
}

jest.unstable_mockModule('../../Socket/Client/websocket', () => ({
	WebSocketClient: mockMakeFakeSocketClient()
}))
jest.unstable_mockModule('../../Socket/Client/tcp', () => ({ TcpSocketClient: mockMakeFakeSocketClient() }))

const makeWASocket = (await import('../../Socket')).default

const makeTestLogger = () => {
	const logger: TestLogger = {
		level: 'warn',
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

const makeSelfSyncStanza = (): BinaryNode => ({
	tag: 'message',
	attrs: {
		id: 'SELF-SYNC-WIRING-1',
		from: ME_LID,
		recipient: PEER_LID,
		type: 'chat',
		t: '1789500000',
		peer_recipient_pn: PEER_PN
	},
	content: [{ tag: 'enc', attrs: { type: 'msg' }, content: makeEncryptedPayload() }]
})

const makeInboundDmLidStanza = (): BinaryNode => ({
	tag: 'message',
	attrs: {
		id: 'PDO-IDENTITY-WIRING-1',
		from: PEER_LID,
		type: 'chat',
		t: '1789500001',
		addressing_mode: 'lid',
		sender_pn: PEER_PN
	},
	content: [{ tag: 'enc', attrs: { type: 'msg' }, content: makeEncryptedPayload() }]
})

const makeAbsentContentDmStanza = (id: string, addressing: 'lid' | 'pn'): BinaryNode => ({
	// What a freshly linked device receives when the sender encrypted only for
	// the devices it already knew: the envelope without an <enc> for us. The
	// real content follows in a second stanza with the same id, which the
	// server may address in the other domain.
	tag: 'message',
	attrs: {
		id,
		type: 'text',
		t: String(Math.floor(Date.now() / 1000)),
		addressing_mode: addressing,
		...(addressing === 'lid' ? { from: PEER_LID, sender_pn: PEER_PN } : { from: PEER_PN, sender_lid: PEER_LID })
	},
	content: []
})

const makeDeliveredDmStanza = (id: string, addressing: 'lid' | 'pn'): BinaryNode => ({
	...makeAbsentContentDmStanza(id, addressing),
	content: [{ tag: 'enc', attrs: { type: 'msg' }, content: makeEncryptedPayload() }]
})

function makeEncryptedPayload(): Uint8Array {
	const body = proto.Message.encode(proto.Message.create({ conversation: 'self-sync ack wiring' })).finish()
	// decryptMessageNode calls unpadRandomMax16; a one-byte zero pad gives it
	// the original protobuf back without involving real Signal state.
	const payload = new Uint8Array(body.length + 1)
	payload.set(body)
	payload[body.length] = 1
	return payload
}

const latestClient = () => {
	const client = clients.at(-1)
	if (!client) throw new Error('socket client was not created')
	return client
}

const waitFor = async (predicate: () => boolean) => {
	for (let index = 0; index < 200 && !predicate(); index++) {
		await new Promise(resolve => setImmediate(resolve))
	}
}

const makeSocket = async () => {
	const creds = {
		...initAuthCreds(),
		me: {
			id: ME_PN,
			name: 'self-sync wiring',
			lid: ME_LID
		}
	}

	const logger = makeTestLogger()
	const signalStore = new Map<string, unknown>()
	const rawSignalStore = {
		get: async (type: string, ids: string[]) =>
			ids.reduce<Record<string, unknown>>((result: Record<string, unknown>, id: string) => {
				const value = signalStore.get(`${type}.${id}`)
				if (value !== undefined) result[id] = value
				return result
			}, {}),
		set: async (data: Record<string, Record<string, unknown>>) => {
			for (const [type, records] of Object.entries(data)) {
				for (const [id, value] of Object.entries(records)) {
					signalStore.set(`${type}.${id}`, value)
				}
			}
		},
		clear: async () => signalStore.clear()
	}
	const keys = makeCacheableSignalKeyStore(rawSignalStore as unknown as SignalKeyStore, logger as never)
	const socket = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth: { creds, keys },
		fireInitQueries: false,
		logger
	} as never)

	// The wiring under test is receipt/ACK ownership, not Signal crypto. Patch
	// the repository boundary so decrypt succeeds deterministically while the
	// real decode, receipt, fallback ACK, upsert and NACK wiring still run.
	socket.signalRepository.decryptMessage = async () => makeEncryptedPayload()
	// The inbound LID/PN envelope triggers session migration before the retry
	// branch under test. That repository side effect is outside this wiring and
	// can wait on real Signal records, so keep it deterministic as well.
	socket.signalRepository.migrateSession = async () => ({ migrated: 0, skipped: 0, total: 0 })
	socket.signalRepository.lidMapping.getLIDForPN = async () => null
	socket.signalRepository.lidMapping.getPNForLID = async () => null
	socket.signalRepository.lidMapping.storeLIDPNMappings = async () => ({ stored: 0, skipped: 0, errors: 0 })

	return { socket, logger }
}

describe('self-sync receipt fallback ACK wiring', () => {
	it('sends a transport success ACK for every successfully decrypted message', async () => {
		const { socket } = await makeSocket()
		const client = latestClient()
		const upserts: unknown[] = []
		socket.ev.on('messages.upsert', update => upserts.push(update))

		client.emit('CB:message', makeInboundDmLidStanza())
		await waitFor(() => upserts.length > 0 && client.sentNodes.some((node: BinaryNode) => node.tag === 'ack'))

		const successAcks = client.sentNodes.filter(
			(node: BinaryNode) => node.tag === 'ack' && node.attrs.class === 'message'
		)
		expect(successAcks).toHaveLength(1)
		const successAck = successAcks[0]
		expect(successAck).toMatchObject({
			tag: 'ack',
			attrs: {
				id: 'PDO-IDENTITY-WIRING-1',
				class: 'message',
				from: ME_PN,
				to: PEER_LID
			}
		})
		expect(successAck?.attrs?.error).toBeUndefined()
		expect(upserts).toHaveLength(1)

		await socket.end(new Error('test complete'))
		await new Promise(resolve => setTimeout(resolve, 2_100))
	})

	it('sends the success ACK only after the message is persisted and its receipt went out (R01)', async () => {
		const { socket } = await makeSocket()
		const client = latestClient()

		client.emit('CB:message', makeInboundDmLidStanza())
		await waitFor(() => client.sentNodes.some((node: BinaryNode) => node.tag === 'ack'))

		const tags = client.sentNodes.map((node: BinaryNode) => node.tag)
		const receiptIndex = tags.indexOf('receipt')
		const ackIndex = tags.indexOf('ack')
		expect(receiptIndex).toBeGreaterThanOrEqual(0)
		expect(ackIndex).toBeGreaterThan(receiptIndex)

		await socket.end(new Error('test complete'))
		await new Promise(resolve => setTimeout(resolve, 2_100))
	})

	it('processes a self-sync message before any receipt or ACK leaves (RA03)', async () => {
		const { socket, logger } = await makeSocket()
		const client = latestClient()
		const sentWhenProcessed: number[] = []
		logger.info.mockImplementation((...args: unknown[]) => {
			if (args.includes('message sender source classified')) sentWhenProcessed.push(client.sentNodes.length)
		})

		client.emit('CB:message', makeSelfSyncStanza())
		await waitFor(() => client.sentNodes.some((node: BinaryNode) => node.tag === 'ack'))

		// Nothing was confirmed while upsertMessage ran; receipt then ACK follow it.
		expect(sentWhenProcessed).toEqual([0])
		expect(client.sentNodes.map((node: BinaryNode) => node.tag).slice(0, 2)).toEqual(['receipt', 'ack'])
		expect(client.sentNodes[0]).toMatchObject({ tag: 'receipt', attrs: { type: 'sender' } })

		await socket.end(new Error('test complete'))
		await new Promise(resolve => setTimeout(resolve, 2_100))
	})

	it('NACKs instead of confirming when upsertMessage throws (R01)', async () => {
		const { socket, logger } = await makeSocket()
		const client = latestClient()
		// upsertMessage logs this line right before emitting messages.upsert; throwing
		// here is an exception INSIDE upsertMessage, after decrypt succeeded. It covers
		// the ACK/NACK ordering only — not a real store failure: the msgstore mirror
		// swallows recordMessage errors by design (see the note at the ACK).
		logger.info.mockImplementation((...args: unknown[]) => {
			if (args.includes('message sender source classified')) throw new Error('injected upsertMessage exception')
		})

		client.emit('CB:message', makeInboundDmLidStanza())
		await waitFor(() => client.sentNodes.some((node: BinaryNode) => node.tag === 'ack'))

		const acks = client.sentNodes.filter((node: BinaryNode) => node.tag === 'ack' && node.attrs.class === 'message')
		// Before the fix the success ACK left first and the catch skipped the NACK.
		expect(acks.filter((node: BinaryNode) => !node.attrs.error)).toHaveLength(0)
		expect(acks.map((node: BinaryNode) => node.attrs.error)).toEqual(['500'])

		await socket.end(new Error('test complete'))
		await new Promise(resolve => setTimeout(resolve, 2_100))
	})

	it('processes the message and dispatches a clean ACK when the sender receipt fails', async () => {
		const { socket } = await makeSocket()
		const client = latestClient()
		client.failTags = ['receipt']

		const upserts: unknown[] = []
		socket.ev.on('messages.upsert', update => upserts.push(update))

		client.emit('CB:message', makeSelfSyncStanza())
		await waitFor(
			() => upserts.length > 0 && client.sentNodes.filter((node: BinaryNode) => node.tag === 'ack').length > 0
		)

		const sentTags: string[] = client.sentNodes.map((node: BinaryNode) => node.tag)
		expect(sentTags.slice(0, 2)).toEqual(['receipt', 'ack'])
		expect(sentTags.filter(tag => tag === 'ack')).toHaveLength(1)
		expect(client.sentNodes[0]).toMatchObject({
			tag: 'receipt',
			attrs: {
				id: 'SELF-SYNC-WIRING-1',
				recipient: PEER_PN,
				to: ME_LID,
				type: 'sender'
			}
		})
		expect(client.sentNodes[1]).toMatchObject({
			tag: 'ack',
			attrs: {
				id: 'SELF-SYNC-WIRING-1',
				class: 'message',
				from: ME_PN,
				to: ME_LID,
				recipient: PEER_LID,
				type: 'chat'
			}
		})
		expect(upserts).toEqual([
			expect.objectContaining({
				type: 'notify',
				messages: [
					expect.objectContaining({
						key: expect.objectContaining({
							remoteJid: PEER_PN,
							remoteJidAlt: PEER_LID,
							fromMe: true,
							id: 'SELF-SYNC-WIRING-1'
						})
					})
				]
			})
		])

		await socket.end(new Error('test complete'))
		// Let the event-buffer backup timer settle inside the test so teardown
		// does not leak an open handle after the assertion succeeds.
		await new Promise(resolve => setTimeout(resolve, 2_100))
	})

	it('propagates the original receipt error and leaves the stanza NACK-eligible when the fallback ACK fails', async () => {
		const { socket, logger } = await makeSocket()
		const client = latestClient()
		client.failTags = ['receipt', 'ack']

		const upserts: unknown[] = []
		socket.ev.on('messages.upsert', update => upserts.push(update))

		client.emit('CB:message', makeSelfSyncStanza())
		await waitFor(
			() =>
				client.sentNodes.filter((node: BinaryNode) => node.tag === 'ack').length > 1 &&
				logger.error.mock.calls.some((call: unknown[]) => call[1] === 'error in handling message')
		)

		const sentTags: string[] = client.sentNodes.map((node: BinaryNode) => node.tag)
		expect(sentTags.slice(0, 3)).toEqual(['receipt', 'ack', 'ack'])
		expect(client.sentNodes[1]).toMatchObject({ tag: 'ack', attrs: { class: 'message' } })
		expect(client.sentNodes[2]).toMatchObject({
			tag: 'ack',
			attrs: { class: 'message', error: '500' }
		})
		// W4B stores first and confirms after (the sender receipt follows the msgstore
		// commit, C16500j6.A0H → A0t.A0K): the message is already processed when the
		// confirmation fails, and the NACK keeps the stanza eligible for redelivery,
		// which the app answers by re-sending the receipt for the duplicate.
		expect(upserts).toHaveLength(1)

		const handlingError = logger.error.mock.calls
			.map((call: unknown[]) => call[0])
			.find(
				(context: unknown) =>
					(context as { error?: { message?: unknown } } | undefined)?.error?.message === RECEIPT_ERROR
			)
		expect(handlingError).toBeDefined()

		await socket.end(new Error('test complete'))
		await new Promise(resolve => setTimeout(resolve, 2_100))
	})

	it('completes retry state staged before JID normalization through the real message handler', async () => {
		const { socket } = await makeSocket()
		const client = latestClient()
		const stanza = makeInboundDmLidStanza()

		// This is the same boundary used by handleMessage: the raw decoded key is
		// captured before normalizeMessageJids can rewrite the DM LID to its PN.
		const { fullMessage } = decodeMessageNode(stanza, ME_PN, ME_LID)
		const rawRetryIdentity = pdoRequestCacheKey(fullMessage.key)
		const manager = socket.messageRetryManager
		if (!manager) throw new Error('messageRetryManager was not exposed by the socket')
		const phoneRequestCallback = jest.fn()
		const upserts: unknown[] = []

		manager.tryIncrement(rawRetryIdentity)
		manager.schedulePhoneRequest(rawRetryIdentity, phoneRequestCallback, 50)
		socket.ev.on('messages.upsert', update => upserts.push(update))

		try {
			client.emit('CB:message', stanza)
			await waitFor(() => upserts.length > 0)

			expect(upserts).toEqual([
				expect.objectContaining({
					type: 'notify',
					messages: [
						expect.objectContaining({
							key: expect.objectContaining({
								remoteJid: PEER_PN,
								fromMe: false,
								id: 'PDO-IDENTITY-WIRING-1'
							})
						})
					]
				})
			])

			expect((manager as unknown as { pendingPhoneRequests: Record<string, unknown> }).pendingPhoneRequests).toEqual({})
			expect(phoneRequestCallback).not.toHaveBeenCalled()
			expect(manager.tryIncrement(rawRetryIdentity)).toEqual({ proceed: true, count: 1 })
		} finally {
			// A successful completion must have canceled the pending PDO timer.
			manager.cancelPendingPhoneRequest(rawRetryIdentity)
		}

		await socket.end(new Error('test complete'))
		// Drain the socket teardown timer on real timers before ending the test.
		await new Promise(resolve => setTimeout(resolve, 2_100))
	})
	it.each([
		['lid', 'lid'],
		['lid', 'pn'],
		['pn', 'lid']
	] as const)(
		'cancels the CTWA placeholder resend once the content arrives (envelope %s, content %s)',
		async (absentAddressing, deliveredAddressing) => {
			const { socket } = await makeSocket()
			const client = latestClient()
			const id = `PDO-ABSENT-${absentAddressing}-THEN-${deliveredAddressing}`
			const manager = socket.messageRetryManager
			if (!manager) throw new Error('messageRetryManager was not exposed by the socket')
			const pending = () =>
				(manager as unknown as { pendingPhoneRequests: Record<string, unknown> }).pendingPhoneRequests
			// The timer is keyed on the normalized (PN) identity, the one key both
			// stanzas share whatever domain each one was addressed in.
			const normalizedIdentity = pdoRequestCacheKey({ remoteJid: PEER_PN, fromMe: false, id })
			const upserts: unknown[] = []
			socket.ev.on('messages.upsert', update => upserts.push(update))

			try {
				client.emit('CB:message', makeAbsentContentDmStanza(id, absentAddressing))
				await waitFor(() => Object.keys(pending()).length > 0)
				expect(Object.keys(pending())).toEqual([normalizedIdentity])

				client.emit('CB:message', makeDeliveredDmStanza(id, deliveredAddressing))
				await waitFor(() =>
					upserts.some(
						update => (update as { messages?: Array<{ key?: { id?: string } }> }).messages?.[0]?.key?.id === id
					)
				)

				// Left armed, the PDO goes to the phone 3 s later although the
				// content already arrived (seen in the cold-lead log).
				expect(pending()).toEqual({})
			} finally {
				for (const key of Object.keys(pending())) manager.cancelPendingPhoneRequest(key)
			}

			await socket.end(new Error('test complete'))
			await new Promise(resolve => setTimeout(resolve, 2_100))
		}
	)
})
