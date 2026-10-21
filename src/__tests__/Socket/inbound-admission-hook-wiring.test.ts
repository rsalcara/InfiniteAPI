import { jest } from '@jest/globals'
import { randomBytes } from 'crypto'
import { proto } from '../../../WAProto/index.js'
import { DEFAULT_CONNECTION_CONFIG, NOISE_WA_HEADER } from '../../Defaults'
import type { MessageAdmissionInfo, SignalKeyStore, WAMessage } from '../../Types'
import { initAuthCreds, makeCacheableSignalKeyStore } from '../../Utils/auth-utils'
import type { InboundDecryptJournal } from '../../Utils/inbound-decrypt-journal'
import { deriveMessageSecretKey, encryptWithMessageSecretKey } from '../../Utils/message-secret-envelope'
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
	__infiniteApiAdmissionWiringClients?: FakeSocketClient[]
}
integrityTestClients.__infiniteApiAdmissionWiringClients ??= []
const clients = integrityTestClients.__infiniteApiAdmissionWiringClients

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

const makeNewsletterStanza = (): BinaryNode => ({
	tag: 'message',
	attrs: {
		id: 'NEWSLETTER-ADMISSION-1',
		from: '120363000000000001@newsletter',
		type: 'text',
		t: '1789500002',
		server_id: '101'
	},
	content: [
		{
			tag: 'plaintext',
			attrs: {},
			content: proto.Message.encode(proto.Message.create({ conversation: 'newsletter admission' })).finish()
		}
	]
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

const makeSocket = async (overrides: Record<string, unknown> = {}) => {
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
		logger,
		...overrides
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

// Presence and other nodes may leave at any time; only receipts and ACKs confirm.
const confirmations = (client: FakeSocketClient) =>
	client.sentNodes.filter((node: BinaryNode) => node.tag === 'receipt' || node.tag === 'ack')

const successAcks = (client: FakeSocketClient) =>
	client.sentNodes.filter(
		(node: BinaryNode) => node.tag === 'ack' && node.attrs.class === 'message' && !node.attrs.error
	)

const endSocket = async (socket: { end(error?: Error): Promise<void> | void; ev: { destroy(): void } }) => {
	await socket.end(new Error('test complete'))
	// Explicitly release event-buffer timers; waiting a fixed duration is racy.
	socket.ev.destroy()
}

describe('admitMessage: durable admission before receipt/ACK', () => {
	it('awaits admission before the delivery receipt and the transport ACK leave', async () => {
		let release!: () => void
		const sentAtAdmission: number[] = []
		const admitted: Array<{ id?: string | null; info: unknown }> = []
		const admitMessage = jest.fn(async (msg: { key: { id?: string | null } }, info: unknown) => {
			sentAtAdmission.push(confirmations(latestClient()).length)
			admitted.push({ id: msg.key.id, info })
			await new Promise<void>(resolve => (release = resolve))
		})
		const { socket } = await makeSocket({ admitMessage })
		const client = latestClient()
		const upserts: unknown[] = []
		socket.ev.on('messages.upsert', update => upserts.push(update))

		client.emit('CB:message', makeInboundDmLidStanza())
		await waitFor(() => admitMessage.mock.calls.length > 0)
		// Give the handler every chance to send something while admission is pending.
		for (let index = 0; index < 50; index++) await new Promise(resolve => setImmediate(resolve))

		expect(sentAtAdmission).toEqual([0])
		expect(confirmations(client)).toHaveLength(0)
		expect(admitted).toEqual([
			{
				id: 'PDO-IDENTITY-WIRING-1',
				info: {
					phase: 'ready',
					type: 'notify',
					stanzaId: 'PDO-IDENTITY-WIRING-1',
					offline: false,
					category: undefined,
					// sendActiveReceipts is off until the socket marks itself online.
					receiptType: 'inactive'
				}
			}
		])

		release()
		await waitFor(() => successAcks(client).length > 0)

		expect(
			confirmations(client)
				.map((node: BinaryNode) => node.tag)
				.slice(0, 2)
		).toEqual(['receipt', 'ack'])
		expect(successAcks(client)).toHaveLength(1)
		await waitFor(() => upserts.length > 0)
		expect(upserts).toHaveLength(1)

		await endSocket(socket)
	})

	it('confirms nothing and emits no upsert when admission rejects', async () => {
		const admitMessage = jest.fn(async () => {
			throw new Error('spool write failed')
		})
		const { socket, logger } = await makeSocket({ admitMessage })
		const client = latestClient()
		const upserts: unknown[] = []
		socket.ev.on('messages.upsert', update => upserts.push(update))

		client.emit('CB:message', makeInboundDmLidStanza())
		await waitFor(() => client.sentNodes.some((node: BinaryNode) => node.tag === 'ack'))
		await new Promise(resolve => setTimeout(resolve, 50))

		expect(admitMessage).toHaveBeenCalledTimes(1)
		expect(client.sentNodes.filter((node: BinaryNode) => node.tag === 'receipt')).toHaveLength(0)
		expect(successAcks(client)).toHaveLength(0)
		expect(
			client.sentNodes.filter((node: BinaryNode) => node.tag === 'ack').map((node: BinaryNode) => node.attrs.error)
		).toEqual(['500'])
		expect(upserts).toHaveLength(0)
		expect(logger.error.mock.calls.some((call: unknown[]) => call[1] === 'error in handling message')).toBe(true)

		await endSocket(socket)
	})

	it('keeps the receipt behind admission even with receiptAfterPersist=false', async () => {
		const sentAtAdmission: number[] = []
		const admitMessage = jest.fn(async () => {
			sentAtAdmission.push(confirmations(latestClient()).length)
		})
		const { socket } = await makeSocket({ admitMessage, receiptAfterPersist: false })
		const client = latestClient()

		client.emit('CB:message', makeInboundDmLidStanza())
		await waitFor(() => successAcks(client).length > 0)

		expect(sentAtAdmission).toEqual([0])
		expect(
			confirmations(client)
				.map((node: BinaryNode) => node.tag)
				.slice(0, 2)
		).toEqual(['receipt', 'ack'])

		await endSocket(socket)
	})

	it('admits a self-sync copy before its type="sender" receipt', async () => {
		const sentAtAdmission: number[] = []
		const infos: unknown[] = []
		const admitMessage = jest.fn(async (_msg: unknown, info: unknown) => {
			sentAtAdmission.push(confirmations(latestClient()).length)
			infos.push(info)
		})
		const { socket } = await makeSocket({ admitMessage })
		const client = latestClient()

		client.emit('CB:message', makeSelfSyncStanza())
		await waitFor(() => successAcks(client).length > 0)

		expect(sentAtAdmission).toEqual([0])
		expect(infos).toEqual([expect.objectContaining({ receiptType: 'sender', stanzaId: 'SELF-SYNC-WIRING-1' })])
		expect(confirmations(client)[0]).toMatchObject({ tag: 'receipt', attrs: { type: 'sender' } })

		await endSocket(socket)
	})

	it('admits a newsletter message before its transport ACK', async () => {
		const sentAtAdmission: number[] = []
		const infos: unknown[] = []
		const admitMessage = jest.fn(async (_msg: unknown, info: unknown) => {
			sentAtAdmission.push(confirmations(latestClient()).length)
			infos.push(info)
		})
		const { socket } = await makeSocket({ admitMessage })
		const client = latestClient()

		client.emit('CB:message', makeNewsletterStanza())
		await waitFor(() => successAcks(client).length > 0)

		expect(sentAtAdmission).toEqual([0])
		expect(infos).toEqual([
			expect.objectContaining({ stanzaId: 'NEWSLETTER-ADMISSION-1', receiptType: undefined, type: 'notify' })
		])
		expect(client.sentNodes.filter((node: BinaryNode) => node.tag === 'receipt')).toHaveLength(0)

		await endSocket(socket)
	})

	it('does not call admission for a stanza acknowledged without content (CTWA placeholder)', async () => {
		const admitMessage = jest.fn(async () => {})
		const { socket } = await makeSocket({ admitMessage, enableCTWARecovery: false })
		const client = latestClient()

		client.emit('CB:message', makeAbsentContentDmStanza('ABSENT-ADMISSION-1', 'lid'))
		await waitFor(() => successAcks(client).length > 0)

		expect(admitMessage).not.toHaveBeenCalled()

		await endSocket(socket)
	})

	it('keeps the previous order when admitMessage is not configured', async () => {
		const { socket } = await makeSocket()
		const client = latestClient()

		client.emit('CB:message', makeInboundDmLidStanza())
		await waitFor(() => successAcks(client).length > 0)

		expect(
			confirmations(client)
				.map((node: BinaryNode) => node.tag)
				.slice(0, 2)
		).toEqual(['receipt', 'ack'])

		await endSocket(socket)
	})
})

describe('server ack recipient count', () => {
	// W4B 2.26.27.83 reads the message ack's `count` (C1VU.java:178) and stores it as
	// recipient_count (C16500j6.java:2598-2600); the group receipt aggregate is
	// measured against that value.
	const ackNode = (attrs: Record<string, string>): BinaryNode => ({
		tag: 'ack',
		attrs: { class: 'message', id: 'GROUP-SEND-1', from: '120363000000000003@g.us', ...attrs }
	})

	it('passes the ack count through on server_ack', async () => {
		const { socket } = await makeSocket()
		const client = latestClient()
		const states: unknown[] = []
		socket.ev.on('message.delivery-state', update => states.push(update))

		client.emit('CB:ack,class:message', ackNode({ count: '3' }))
		await waitFor(() => states.length > 0)

		expect(states).toEqual([expect.objectContaining({ state: 'server_ack', serverRecipientCount: 3 })])

		await endSocket(socket)
	})

	it('leaves serverRecipientCount out when the ack has no count', async () => {
		const { socket } = await makeSocket()
		const client = latestClient()
		const states: Array<Record<string, unknown>> = []
		socket.ev.on('message.delivery-state', update => states.push(update as unknown as Record<string, unknown>))

		client.emit('CB:ack,class:message', ackNode({}))
		await waitFor(() => states.length > 0)

		expect(states).toHaveLength(1)
		expect('serverRecipientCount' in states[0]!).toBe(false)

		await endSocket(socket)
	})
})

describe('admitMessage: peer decrypt failure', () => {
	it('does not admit a CIPHERTEXT peer stub and keeps its legacy confirmation', async () => {
		const admitMessage = jest.fn(async () => {})
		const { socket } = await makeSocket({ admitMessage })
		const client = latestClient()
		socket.signalRepository.decryptMessage = async () => {
			throw new Error('peer decrypt failure')
		}

		const stanza = makeInboundDmLidStanza()
		stanza.attrs.id = 'PEER-CIPHERTEXT-1'
		stanza.attrs.category = 'peer'
		client.emit('CB:message', stanza)
		// The decrypt-failure path is slower than the success path; wait on a deadline.
		const deadline = Date.now() + 10_000
		while (!successAcks(client).some(node => node.attrs.id === 'PEER-CIPHERTEXT-1') && Date.now() < deadline) {
			await new Promise(resolve => setTimeout(resolve, 20))
		}

		expect(admitMessage).not.toHaveBeenCalled()
		expect(confirmations(client).map(node => node.tag)).toEqual(['receipt', 'ack'])
		expect(confirmations(client)[0]).toMatchObject({ tag: 'receipt', attrs: { type: 'peer_msg' } })

		await endSocket(socket)
	})
})

describe('admitMessage: raw REVOKE keys are normalized before durable snapshots', () => {
	const GROUP = '120363000000000005@g.us'
	const THIRD = '5511333333333@s.whatsapp.net'
	const cases = [
		{
			name: 'DM peer own',
			chat: PEER_PN,
			wire: { remoteJid: ME_PN, fromMe: true },
			expected: { remoteJid: PEER_PN, fromMe: false }
		},
		{
			name: 'DM peer false sparse',
			chat: PEER_PN,
			wire: { remoteJid: ME_PN, fromMe: false },
			expected: { remoteJid: PEER_PN, fromMe: true }
		},
		{
			name: 'group peer own',
			chat: GROUP,
			wire: { remoteJid: GROUP, fromMe: true },
			expected: { remoteJid: GROUP, fromMe: false, participant: PEER_PN }
		},
		{
			name: 'admin on own PN',
			chat: GROUP,
			wire: { remoteJid: GROUP, fromMe: false, participant: ME_PN },
			expected: { remoteJid: GROUP, fromMe: true }
		},
		{
			name: 'admin on own LID',
			chat: GROUP,
			wire: { remoteJid: GROUP, fromMe: false, participant: ME_LID },
			expected: { remoteJid: GROUP, fromMe: true }
		},
		{
			name: 'admin on third',
			chat: GROUP,
			wire: { remoteJid: GROUP, fromMe: false, participant: THIRD },
			expected: { remoteJid: GROUP, fromMe: false, participant: THIRD }
		},
		{
			name: 'companion DM',
			chat: PEER_PN,
			own: true,
			wire: { remoteJid: ME_PN, fromMe: true },
			expected: { remoteJid: PEER_PN, fromMe: true }
		},
		{
			name: 'status special',
			chat: PEER_PN,
			wire: { remoteJid: 'status@broadcast', fromMe: true, participant: PEER_PN },
			expected: { remoteJid: 'status@broadcast', fromMe: false, participant: PEER_PN }
		}
	]

	it.each(cases)('$name: hook sees local target and untouched raw wire key', async ({ chat, wire, expected, own }) => {
		const snapshots: WAMessage[] = []
		const lookups: unknown[] = []
		const { socket } = await makeSocket({
			admitMessage: async (message: WAMessage) => {
				snapshots.push(JSON.parse(JSON.stringify(message)))
			},
			getMessage: async (key: unknown) => {
				lookups.push(key)
				return { conversation: 'target' }
			}
		})
		const client = latestClient()
		const rawKey = { ...wire, id: 'WIRE-REVOKE-TARGET' }
		const payload = Buffer.concat([
			proto.Message.encode({
				protocolMessage: { type: proto.Message.ProtocolMessage.Type.REVOKE, key: rawKey }
			}).finish(),
			Buffer.from([1])
		])
		socket.signalRepository.decryptMessage = async () => payload
		socket.signalRepository.decryptGroupMessage = async () => payload
		const updates: unknown[] = []
		socket.ev.on('messages.update', batch => updates.push(...batch))
		client.emit('CB:message', {
			tag: 'message',
			attrs: {
				id: 'WIRE-REVOKE',
				from: own ? ME_PN : chat,
				...(own ? { recipient: chat } : {}),
				...(chat === GROUP ? { participant: PEER_PN } : {}),
				type: 'text',
				t: '1789500001'
			},
			content: [{ tag: 'enc', attrs: { type: chat === GROUP ? 'skmsg' : 'msg' }, content: Buffer.from([1]) }]
		})
		await waitFor(() => successAcks(client).some(node => node.attrs.id === 'WIRE-REVOKE'))
		expect(snapshots).toHaveLength(1)
		expect(snapshots[0]!.normalizedRevokeTargetKey).toEqual({ ...expected, id: rawKey.id })
		expect(snapshots[0]!.message?.protocolMessage?.key).toEqual(rawKey)
		expect(lookups).toContainEqual({ ...expected, id: rawKey.id })
		expect(updates).toContainEqual(expect.objectContaining({ key: { ...expected, id: rawKey.id } }))
		await endSocket(socket)
	})
})

describe('admitMessage: message-secret envelopes (encrypted comments/reactions)', () => {
	const GROUP = '120363000000000004@g.us'
	const PARENT_ID = 'ENVELOPE-PARENT-1'
	const REACTION_TEXT = '\u{1F44D}'

	const makeEncryptedReaction = () => {
		const secret = randomBytes(32)
		const target = { remoteJid: GROUP, id: PARENT_ID, fromMe: false, participant: PEER_PN }
		const peerRaw = PEER_PN.split('@')[0]!
		const key = deriveMessageSecretKey(secret, 'Enc Reaction', {
			targetAuthorRaw: peerRaw,
			senderRaw: peerRaw,
			targetMessageId: PARENT_ID
		})
		const encrypted = encryptWithMessageSecretKey(
			proto.Message.ReactionMessage.encode({ text: REACTION_TEXT, senderTimestampMs: 1789500000000 }).finish(),
			key
		)
		return {
			secret,
			content: proto.Message.create({
				encReactionMessage: { targetMessageKey: target, encPayload: encrypted.payload, encIv: encrypted.iv }
			})
		}
	}

	const groupStanza = (id: string): BinaryNode => ({
		tag: 'message',
		attrs: { id, from: GROUP, participant: PEER_PN, type: 'text', t: '1789500001' },
		content: [{ tag: 'enc', attrs: { type: 'skmsg' }, content: Buffer.from([1]) }]
	})

	const padded = (message: proto.IMessage) => Buffer.concat([proto.Message.encode(message).finish(), Buffer.from([1])])

	type Admission = { id?: string | null; info: MessageAdmissionInfo; message: proto.IMessage | null | undefined }

	const recordAdmissions = (
		admissions: Admission[],
		reject?: (msg: WAMessage, info: MessageAdmissionInfo) => boolean
	) =>
		jest.fn(async (msg: WAMessage, info: MessageAdmissionInfo) => {
			admissions.push({ id: msg.key.id, info, message: proto.Message.fromObject(msg.message ?? {}) })
			if (reject?.(msg, info)) throw new Error('spool write failed')
		})

	it('admits the decrypted reaction when its parent is known', async () => {
		const { secret, content } = makeEncryptedReaction()
		const admissions: Admission[] = []
		const { socket } = await makeSocket({
			admitMessage: recordAdmissions(admissions),
			getMessage: async () => ({ conversation: 'parent', messageContextInfo: { messageSecret: secret } })
		})
		const client = latestClient()
		socket.signalRepository.decryptGroupMessage = async () => padded(content)

		client.emit('CB:message', groupStanza('ENVELOPE-REACTION-1'))
		await waitFor(() => successAcks(client).some(node => node.attrs.id === 'ENVELOPE-REACTION-1'))

		expect(admissions).toHaveLength(1)
		expect(admissions[0]!.info.phase).toBe('ready')
		expect(admissions[0]!.message?.reactionMessage?.text).toBe(REACTION_TEXT)
		expect(admissions[0]!.message?.encReactionMessage).toBeFalsy()

		await endSocket(socket)
	})

	it('admits a child before its parent as pending-envelope, then its plaintext as ready before emitting it', async () => {
		const { secret, content } = makeEncryptedReaction()
		const admissions: Admission[] = []
		const order: string[] = []
		const record = recordAdmissions(admissions)
		const { socket } = await makeSocket({
			admitMessage: jest.fn(async (msg: WAMessage, info: MessageAdmissionInfo) => {
				order.push(`admit:${msg.key.id}:${info.phase}`)
				await record(msg, info)
			}),
			getMessage: async () => undefined
		})
		const client = latestClient()
		socket.ev.on('messages.upsert', ({ messages }) => {
			for (const message of messages) order.push(`upsert:${message.key.id}`)
		})

		socket.signalRepository.decryptGroupMessage = async () => padded(content)
		client.emit('CB:message', groupStanza('ENVELOPE-ORPHAN-1'))
		await waitFor(() => successAcks(client).some(node => node.attrs.id === 'ENVELOPE-ORPHAN-1'))

		expect(admissions).toEqual([
			expect.objectContaining({ id: 'ENVELOPE-ORPHAN-1', info: expect.objectContaining({ phase: 'pending-envelope' }) })
		])
		expect(admissions[0]!.message?.encReactionMessage).toBeTruthy()

		socket.signalRepository.decryptGroupMessage = async () =>
			padded({ conversation: 'parent', messageContextInfo: { messageSecret: secret } })
		client.emit('CB:message', groupStanza(PARENT_ID))
		await waitFor(() => order.includes('upsert:ENVELOPE-ORPHAN-1'))

		const ready = admissions.find(entry => entry.id === 'ENVELOPE-ORPHAN-1' && entry.info.phase === 'ready')
		expect(ready?.message?.reactionMessage?.text).toBe(REACTION_TEXT)
		expect(ready?.info).toMatchObject({ stanzaId: 'ENVELOPE-ORPHAN-1', type: 'notify' })
		expect(order.indexOf('admit:ENVELOPE-ORPHAN-1:ready')).toBeLessThan(order.indexOf('upsert:ENVELOPE-ORPHAN-1'))

		await endSocket(socket)
	})

	it('does not emit a replayed child whose ready admission rejects', async () => {
		const { secret, content } = makeEncryptedReaction()
		const admissions: Admission[] = []
		const upserted: string[] = []
		const { socket } = await makeSocket({
			admitMessage: recordAdmissions(
				admissions,
				(msg, info) => msg.key.id === 'ENVELOPE-ORPHAN-2' && info.phase === 'ready'
			),
			getMessage: async () => undefined
		})
		const client = latestClient()
		socket.ev.on('messages.upsert', ({ messages }) => {
			for (const message of messages) upserted.push(message.key.id!)
		})

		socket.signalRepository.decryptGroupMessage = async () => padded(content)
		client.emit('CB:message', groupStanza('ENVELOPE-ORPHAN-2'))
		await waitFor(() => successAcks(client).some(node => node.attrs.id === 'ENVELOPE-ORPHAN-2'))

		socket.signalRepository.decryptGroupMessage = async () =>
			padded({ conversation: 'parent', messageContextInfo: { messageSecret: secret } })
		client.emit('CB:message', groupStanza(PARENT_ID))
		await waitFor(() => upserted.includes(PARENT_ID))
		await new Promise(resolve => setTimeout(resolve, 50))

		expect(admissions.map(entry => `${entry.id}:${entry.info.phase}`)).toEqual([
			'ENVELOPE-ORPHAN-2:pending-envelope',
			`${PARENT_ID}:ready`,
			'ENVELOPE-ORPHAN-2:ready'
		])
		expect(upserted).not.toContain('ENVELOPE-ORPHAN-2')

		await endSocket(socket)
	})
})

describe('server ack recipient count: strict parsing', () => {
	it.each(['-1', '', ' 3', '3.0', '1e3', '9007199254740993', '2147483648'])(
		'omits serverRecipientCount for count=%j',
		async count => {
			const { socket } = await makeSocket()
			const client = latestClient()
			const states: Array<Record<string, unknown>> = []
			socket.ev.on('message.delivery-state', update => states.push(update as unknown as Record<string, unknown>))

			client.emit('CB:ack,class:message', {
				tag: 'ack',
				attrs: { class: 'message', id: 'COUNT-STRICT', from: '120363000000000003@g.us', count }
			})
			await waitFor(() => states.length > 0)

			expect(states).toHaveLength(1)
			expect('serverRecipientCount' in states[0]!).toBe(false)

			await endSocket(socket)
		}
	)

	it('keeps 0 and the int maximum', async () => {
		const { socket } = await makeSocket()
		const client = latestClient()
		const counts: unknown[] = []
		socket.ev.on('message.delivery-state', update => counts.push(update.serverRecipientCount))

		for (const count of ['0', '2147483647', '00000000001']) {
			client.emit('CB:ack,class:message', {
				tag: 'ack',
				attrs: { class: 'message', id: `COUNT-${count}`, from: '120363000000000003@g.us', count }
			})
		}

		await waitFor(() => counts.length === 3)
		expect(counts).toEqual([0, 2147483647, 1])

		await endSocket(socket)
	})
})

describe('inbound decrypt journal wiring (A51-01)', () => {
	const makeMapJournal = () => {
		const entries = new Map<string, Uint8Array>()
		const deleted: string[][] = []
		const journal: InboundDecryptJournal = {
			put: entry => {
				entries.set(entry.key, entry.plaintext)
			},
			get: key => entries.get(key),
			delete: keys => {
				deleted.push(keys)
				for (const key of keys) entries.delete(key)
			}
		}
		return { journal, entries, deleted }
	}

	// Stands in for libsignal: the plaintext goes through onDecrypted inside the
	// "transaction", like the real repository does before its key commit.
	const journalingDecrypt =
		() =>
		async ({ onDecrypted }: { onDecrypted?: (plaintext: Uint8Array) => void | Promise<void> }) => {
			const plaintext = makeEncryptedPayload()
			await onDecrypted?.(plaintext)
			return plaintext
		}

	const consumedKeyDecrypt = () => async () => {
		throw new Error('Key used already or never filled')
	}

	it('keeps the entry when admission rejects, answers the redelivery from it, then deletes it after the ACK', async () => {
		const { journal, entries, deleted } = makeMapJournal()
		let reject = true
		const admitted: MessageAdmissionInfo[] = []
		const admitMessage = jest.fn(async (_msg: WAMessage, info: MessageAdmissionInfo) => {
			if (reject) throw new Error('spool write failed')
			admitted.push(info)
		})
		const { socket } = await makeSocket({ admitMessage, inboundDecryptJournal: journal })
		const client = latestClient()
		const upserts: WAMessage[] = []
		socket.ev.on('messages.upsert', ({ messages }) => upserts.push(...messages))

		socket.signalRepository.decryptMessage = journalingDecrypt() as never
		client.emit('CB:message', makeInboundDmLidStanza())
		await waitFor(() => client.sentNodes.some((node: BinaryNode) => node.tag === 'ack'))

		expect(confirmations(client).map(node => node.attrs.error)).toEqual(['500'])
		expect(entries.size).toBe(1)
		expect(deleted).toEqual([])

		// Redelivery: the chain already advanced, so the cipher no longer opens it.
		reject = false
		socket.signalRepository.decryptMessage = consumedKeyDecrypt() as never
		client.emit('CB:message', makeInboundDmLidStanza())
		await waitFor(() => successAcks(client).length > 0)

		expect(admitted).toEqual([expect.objectContaining({ phase: 'ready', stanzaId: 'PDO-IDENTITY-WIRING-1' })])
		await waitFor(() => upserts.length > 0)
		expect(upserts[0]!.message?.conversation).toBe('self-sync ack wiring')
		expect(upserts[0]!.messageStubType).toBeFalsy()
		expect(deleted).toHaveLength(1)
		expect(entries.size).toBe(0)

		await endSocket(socket)
	})

	it('normalizes a raw REVOKE again from journal plaintext after rejected admission, without changing the journal contract', async () => {
		const { journal, entries, deleted } = makeMapJournal()
		const rawKey = { remoteJid: ME_PN, fromMe: true, id: 'JOURNAL-REVOKE-TARGET' }
		const plaintext = Buffer.concat([
			proto.Message.encode({
				protocolMessage: { type: proto.Message.ProtocolMessage.Type.REVOKE, key: rawKey }
			}).finish(),
			Buffer.from([1])
		])
		const snapshots: WAMessage[] = []
		let reject = true
		const { socket } = await makeSocket({
			inboundDecryptJournal: journal,
			getMessage: async () => ({ conversation: 'original' }),
			admitMessage: async (message: WAMessage) => {
				snapshots.push(JSON.parse(JSON.stringify(message)))
				if (reject) throw new Error('spool write failed')
			}
		})
		const client = latestClient()
		socket.signalRepository.decryptMessage = (async ({
			onDecrypted
		}: {
			onDecrypted?: (value: Uint8Array) => void | Promise<void>
		}) => {
			await onDecrypted?.(plaintext)
			return plaintext
		}) as never
		client.emit('CB:message', makeInboundDmLidStanza())
		await waitFor(() => client.sentNodes.some(node => node.tag === 'ack'))
		expect(entries.size).toBe(1)
		expect(deleted).toEqual([])
		reject = false
		socket.signalRepository.decryptMessage = consumedKeyDecrypt() as never
		client.emit('CB:message', makeInboundDmLidStanza())
		await waitFor(() => successAcks(client).length > 0)
		expect(snapshots).toHaveLength(2)
		for (const snapshot of snapshots) {
			expect(snapshot.normalizedRevokeTargetKey).toEqual({ remoteJid: PEER_PN, fromMe: false, id: rawKey.id })
			expect(snapshot.message?.protocolMessage?.key).toEqual(rawKey)
		}

		expect(entries.size).toBe(0)
		expect(deleted).toHaveLength(1)
		await endSocket(socket)
	})

	it('deletes the entry once a normally decrypted message is confirmed', async () => {
		const { journal, entries, deleted } = makeMapJournal()
		const { socket } = await makeSocket({ inboundDecryptJournal: journal })
		const client = latestClient()
		socket.signalRepository.decryptMessage = journalingDecrypt() as never

		client.emit('CB:message', makeInboundDmLidStanza())
		await waitFor(() => successAcks(client).length > 0)
		await waitFor(() => deleted.length > 0)

		expect(deleted).toHaveLength(1)
		expect(deleted[0]).toHaveLength(1)
		expect(entries.size).toBe(0)

		await endSocket(socket)
	})

	it('keeps successful child plaintext when another child fails and the stanza is NACKed', async () => {
		const { journal, entries, deleted } = makeMapJournal()
		const admitMessage = jest.fn(async () => {})
		const { socket } = await makeSocket({ inboundDecryptJournal: journal, admitMessage })
		const client = latestClient()
		const stanza = makeInboundDmLidStanza()
		const good = makeEncryptedPayload()
		const bad = Buffer.from([0xff])
		stanza.content = [
			{ tag: 'enc', attrs: { type: 'msg' }, content: good },
			{ tag: 'enc', attrs: { type: 'msg' }, content: bad }
		]
		socket.signalRepository.decryptMessage = (async ({
			ciphertext,
			onDecrypted
		}: {
			ciphertext: Uint8Array
			onDecrypted?: (value: Uint8Array) => void | Promise<void>
		}) => {
			if (ciphertext[0] === 0xff) throw new Error('Bad MAC')
			await onDecrypted?.(good)
			return good
		}) as never
		client.emit('CB:message', stanza)
		const deadline = Date.now() + 10_000
		while (!client.sentNodes.some(node => node.tag === 'ack') && Date.now() < deadline) {
			await new Promise(resolve => setTimeout(resolve, 20))
		}

		await new Promise(resolve => setTimeout(resolve, 50))
		expect(successAcks(client)).toHaveLength(0)
		expect(client.sentNodes.filter(node => node.tag === 'ack').map(node => node.attrs.error)).toEqual(['500'])
		expect(admitMessage).not.toHaveBeenCalled()
		expect(entries.size).toBe(1)
		expect(deleted).toEqual([])
		await endSocket(socket)
	})

	it('NACKs infrastructure read failures without a Signal retry receipt or journal deletion', async () => {
		const { journal, entries, deleted } = makeMapJournal()
		const admitMessage = jest.fn(async () => {})
		const { socket } = await makeSocket({
			inboundDecryptJournal: {
				...journal,
				get: () => {
					throw new Error('SQLITE_IOERR read failure')
				}
			},
			admitMessage
		})
		const client = latestClient()
		socket.signalRepository.decryptMessage = consumedKeyDecrypt() as never
		client.emit('CB:message', makeInboundDmLidStanza())
		await waitFor(() => client.sentNodes.some(node => node.tag === 'ack'))
		expect(confirmations(client).map(node => [node.tag, node.attrs.error])).toEqual([['ack', '500']])
		expect(admitMessage).not.toHaveBeenCalled()
		expect(deleted).toEqual([])
		expect(entries.size).toBe(0)
		await endSocket(socket)
	})

	it('NACKs without confirming when the journal cannot store the plaintext', async () => {
		const journal: InboundDecryptJournal = {
			put: () => {
				throw new Error('disk full')
			},
			get: () => undefined,
			delete: () => {}
		}
		const admitMessage = jest.fn(async () => {})
		const { socket } = await makeSocket({ admitMessage, inboundDecryptJournal: journal })
		const client = latestClient()
		socket.signalRepository.decryptMessage = journalingDecrypt() as never

		client.emit('CB:message', makeInboundDmLidStanza())
		// The decrypt retries before giving up; wait on a deadline.
		const deadline = Date.now() + 10_000
		while (!client.sentNodes.some((node: BinaryNode) => node.tag === 'ack') && Date.now() < deadline) {
			await new Promise(resolve => setTimeout(resolve, 20))
		}

		expect(confirmations(client).map(node => [node.tag, node.attrs.error])).toEqual([['ack', '500']])
		expect(admitMessage).not.toHaveBeenCalled()

		await endSocket(socket)
	})
})
