import { jest } from '@jest/globals'
import { randomBytes } from 'crypto'
import { proto } from '../../../WAProto/index.js'
import { DEFAULT_CONNECTION_CONFIG, NOISE_WA_HEADER } from '../../Defaults'
import type { MessageAdmissionInfo, RevokeAuthorization, SignalKeyStore, WAMessage, WAMessageKey } from '../../Types'
import { initAuthCreds, makeCacheableSignalKeyStore } from '../../Utils/auth-utils'
import { BufferJSON } from '../../Utils/generics'
import {
	type InboundDecryptJournal,
	type InboundDecryptJournalEntry,
	inboundDecryptJournalKey
} from '../../Utils/inbound-decrypt-journal'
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
	// R13-R4-05: the admitted snapshot also carries the verdict processMessage reaches
	// (revokeAuthorization). R13-R3-01: an admin revoke is an edit="8" stanza.
	const cases: Array<{
		name: string
		chat: string
		wire: WAMessageKey
		expected: WAMessageKey
		own?: boolean
		edit?: string
		verdict: RevokeAuthorization
	}> = [
		{
			name: 'DM peer own',
			chat: PEER_PN,
			wire: { remoteJid: ME_PN, fromMe: true },
			expected: { remoteJid: PEER_PN, fromMe: false },
			verdict: { authorized: true, admin: false, basis: 'one-to-one' }
		},
		{
			// R11-R3-03: refused, a 1:1 revoke by the other party never reaches a
			// message of ours; the snapshot still carries the resolved key.
			name: 'DM peer false sparse',
			chat: PEER_PN,
			wire: { remoteJid: ME_PN, fromMe: false },
			expected: { remoteJid: PEER_PN, fromMe: true },
			verdict: { authorized: false, reason: 'own-target-other-author' }
		},
		{
			name: 'group peer own',
			chat: GROUP,
			wire: { remoteJid: GROUP, fromMe: true },
			expected: { remoteJid: GROUP, fromMe: false, participant: PEER_PN },
			verdict: { authorized: true, admin: false, basis: 'claimed-author' }
		},
		{
			name: 'admin on own PN',
			chat: GROUP,
			edit: '8',
			wire: { remoteJid: GROUP, fromMe: false, participant: ME_PN },
			expected: { remoteJid: GROUP, fromMe: true },
			verdict: { authorized: true, admin: true, basis: 'admin' }
		},
		{
			name: 'admin on own LID',
			chat: GROUP,
			edit: '8',
			wire: { remoteJid: GROUP, fromMe: false, participant: ME_LID },
			expected: { remoteJid: GROUP, fromMe: true },
			verdict: { authorized: true, admin: true, basis: 'admin' }
		},
		{
			name: 'admin on third',
			chat: GROUP,
			edit: '8',
			wire: { remoteJid: GROUP, fromMe: false, participant: THIRD },
			expected: { remoteJid: GROUP, fromMe: false, participant: THIRD },
			verdict: { authorized: true, admin: true, basis: 'admin' }
		},
		{
			// R13-R3-01: the admin-shaped wire key alone is no admin revoke.
			name: 'admin-shaped on own PN without edit',
			chat: GROUP,
			wire: { remoteJid: GROUP, fromMe: false, participant: ME_PN },
			expected: { remoteJid: GROUP, fromMe: true },
			verdict: { authorized: false, reason: 'own-target-other-author' }
		},
		{
			// R13-R3-01: a member's revoke of another member's message.
			name: 'member on third without edit',
			chat: GROUP,
			wire: { remoteJid: GROUP, fromMe: false, participant: THIRD },
			expected: { remoteJid: GROUP, fromMe: false, participant: THIRD },
			verdict: { authorized: false, reason: 'not-target-author' }
		},
		{
			name: 'companion DM',
			chat: PEER_PN,
			own: true,
			wire: { remoteJid: ME_PN, fromMe: true },
			expected: { remoteJid: PEER_PN, fromMe: true },
			verdict: { authorized: true, admin: false, basis: 'own-identity' }
		},
		{
			name: 'status special',
			chat: PEER_PN,
			wire: { remoteJid: 'status@broadcast', fromMe: true, participant: PEER_PN },
			expected: { remoteJid: 'status@broadcast', fromMe: false, participant: PEER_PN },
			verdict: { authorized: true, admin: false, basis: 'claimed-author' }
		}
	]

	it.each(cases)(
		'$name: hook sees local target, the verdict and untouched raw wire key',
		async ({ chat, wire, expected, own, edit, verdict }) => {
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
					...(edit ? { edit } : {}),
					type: 'text',
					t: '1789500001'
				},
				content: [{ tag: 'enc', attrs: { type: chat === GROUP ? 'skmsg' : 'msg' }, content: Buffer.from([1]) }]
			})
			await waitFor(() => successAcks(client).some(node => node.attrs.id === 'WIRE-REVOKE'))
			expect(snapshots).toHaveLength(1)
			expect(snapshots[0]!.normalizedRevokeTargetKey).toEqual({ ...expected, id: rawKey.id })
			expect(snapshots[0]!.revokeAuthorization).toEqual(verdict)
			expect(snapshots[0]!.stanzaEdit).toBe(edit)
			expect(snapshots[0]!.message?.protocolMessage?.key).toEqual(rawKey)
			if (!verdict.authorized) {
				expect(lookups).not.toContainEqual({ ...expected, id: rawKey.id })
				expect(updates).not.toContainEqual(expect.objectContaining({ key: { ...expected, id: rawKey.id } }))
			} else {
				expect(lookups).toContainEqual({ ...expected, id: rawKey.id })
				expect(updates).toContainEqual(expect.objectContaining({ key: { ...expected, id: rawKey.id } }))
			}

			await endSocket(socket)
		}
	)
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

describe('atomic inbound journal configuration and local recovery', () => {
	it('fails closed before allocating a socket when strict atomic mode has no capability', async () => {
		const before = clients.length
		await expect(makeSocket({ inboundDecryptJournalMode: 'atomic' })).rejects.toThrow('requires the journal owned')
		expect(clients.length).toBe(before)
	})

	it.each([NaN, Infinity, -1, 4097, 1.5])(
		'rejects invalid recovery budget %s before allocating a socket',
		async limit => {
			const before = clients.length
			await expect(makeSocket({ inboundDecryptJournalRecoveryLimit: limit })).rejects.toThrow('integer from 0 to 4096')
			expect(clients.length).toBe(before)
		}
	)

	it('replays a persisted envelope on connection open without server redelivery or Signal decrypt', async () => {
		const stanza = makeInboundDmLidStanza()
		const { inboundDecryptJournalKey } = await import('../../Utils/inbound-decrypt-journal')
		const child = (stanza.content as BinaryNode[]).find(node => node.tag === 'enc')!
		const key = inboundDecryptJournalKey(stanza.attrs.id!, child.content as Uint8Array)
		const entries = new Map([[key, makeEncryptedPayload()]])
		const journal: InboundDecryptJournal = {
			put: entry => {
				entries.set(entry.key, entry.plaintext)
			},
			get: key => entries.get(key),
			getCommitted: key => entries.get(key),
			delete: keys => {
				for (const key of keys) entries.delete(key)
			},
			listPending: (after, limit) =>
				[...entries.keys()]
					.filter(key => key > after)
					.slice(0, limit)
					.map(key => ({ key, stanza }))
		}
		const keys: SignalKeyStore = {
			get: async () => ({}),
			set: async () => {},
			inboundDecryptPersistence: { journal, commit: async () => {} }
		}
		const creds = { ...initAuthCreds(), me: { id: ME_PN, name: 'recovery', lid: ME_LID } }
		const admitMessage = jest.fn(async () => {})
		const { socket } = await makeSocket({ auth: { creds, keys }, inboundDecryptJournalMode: 'atomic', admitMessage })
		const decrypt = jest.fn(async () => {
			throw new Error('must not decrypt trusted committed plaintext')
		})
		socket.signalRepository.decryptMessage = decrypt as never
		socket.ev.emit('connection.update', { connection: 'open' })
		await waitFor(() => successAcks(latestClient()).length > 0)
		expect(admitMessage).toHaveBeenCalledTimes(1)
		expect(decrypt).not.toHaveBeenCalled()
		// Journal entry must be retired after ACK (delete-after-ack contract).
		await waitFor(() => entries.size === 0)
		expect(entries.size).toBe(0)
	})

	const waitForTrue = async (predicate: () => boolean, timeoutMs = 15000) => {
		const startedAt = Date.now()
		while (!predicate()) {
			if (Date.now() - startedAt > timeoutMs) throw new Error('timed out waiting for recovery state')
			await new Promise(resolve => setTimeout(resolve, 10))
		}
	}

	const recoveryStanza = (id: string, from = PEER_LID, senderPn = PEER_PN): BinaryNode => {
		const stanza = makeInboundDmLidStanza()
		stanza.attrs = { ...stanza.attrs, id, from, sender_pn: senderPn }
		return stanza
	}

	const makeRetryJournal = () => {
		const rows = new Map<
			string,
			{ plaintext: Uint8Array; stanza: BinaryNode; attempts: number; lastAttemptMs: number }
		>()
		const claimOrders: string[][] = []
		const journal: InboundDecryptJournal = {
			hasPendingForChat: (chats, excluded) =>
				[...rows].some(([key, row]) => !excluded.includes(key) && chats.includes(row.stanza.attrs.from!)),
			claimPending: limit => {
				const now = Date.now()
				const claimed = [...rows.entries()]
					.sort(
						(a, b) =>
							a[1].attempts - b[1].attempts ||
							a[1].lastAttemptMs - b[1].lastAttemptMs ||
							(a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
					)
					.slice(0, limit)
					.map(([key, row]) => {
						// Durable claim before parse/handle, exactly like the backend.
						row.attempts++
						row.lastAttemptMs = now
						return { key, stanza: row.stanza }
					})
				claimOrders.push(claimed.map(row => row.key))
				return claimed
			},
			put: entry => {
				const previous = rows.get(entry.key)
				rows.set(entry.key, {
					plaintext: entry.plaintext,
					stanza: entry.stanza!,
					attempts: previous?.attempts ?? 0,
					lastAttemptMs: previous?.lastAttemptMs ?? 0
				})
			},
			get: key => rows.get(key)?.plaintext,
			getCommitted: key => rows.get(key)?.plaintext,
			delete: keys => {
				for (const key of keys) rows.delete(key)
			}
		}
		return { journal, rows, claimOrders }
	}

	const addRow = (
		{ journal }: ReturnType<typeof makeRetryJournal>,
		stanza: BinaryNode,
		ciphertext = makeEncryptedPayload()
	) => {
		const key = inboundDecryptJournalKey(stanza.attrs.id!, ciphertext)
		journal.put({ key, stanzaId: stanza.attrs.id!, e2eType: 'msg', plaintext: makeEncryptedPayload(), stanza })
		return key
	}

	const rowFor = (rows: ReturnType<typeof makeRetryJournal>['rows'], stanzaId: string) =>
		[...rows.keys()].some(key => key.startsWith(stanzaId + ':'))

	const atomicKeys = (journal: InboundDecryptJournal): SignalKeyStore =>
		({
			get: async () => ({}),
			set: async () => {},
			inboundDecryptPersistence: { journal, commit: async () => {} }
		}) as unknown as SignalKeyStore

	const recoverySocket = async (journal: InboundDecryptJournal, admitMessage: jest.Mock) => {
		const creds = { ...initAuthCreds(), me: { id: ME_PN, name: 'recovery', lid: ME_LID } }
		const { socket } = await makeSocket({
			auth: { creds, keys: atomicKeys(journal) },
			inboundDecryptJournalMode: 'atomic',
			admitMessage
		})
		return { socket, client: latestClient() }
	}

	it('rotates a poisoned old key past the recovery quota while preserving pending evidence', async () => {
		const retry = makeRetryJournal()
		for (let index = 0; index < 256; index++) addRow(retry, recoveryStanza(`A:${String(index).padStart(3, '0')}`))
		addRow(retry, recoveryStanza('Z:newer'))
		const firstAdmitted: string[] = []
		const poison = jest.fn(async (msg: { key: { id?: string | null } }) => {
			const id = msg.key.id!
			if (id.startsWith('A:')) throw new Error('poisoned payload')
			firstAdmitted.push(id)
		})
		const { socket } = await recoverySocket(retry.journal, poison as never)
		socket.ev.emit('connection.update', { connection: 'open' })
		// The old lexicographic head fills the whole first budget and every entry fails.
		await waitForTrue(() => retry.claimOrders.length > 0 && retry.claimOrders[0]!.length === 256)
		await waitForTrue(() => retry.rows.size === 257)
		expect(retry.claimOrders[0]!.every(key => key.startsWith('A:'))).toBe(true)
		expect(firstAdmitted).toEqual([])
		expect(rowFor(retry.rows, 'A:000')).toBe(true) // no TTL/plain-text deletion on failure
		await endSocket(socket)

		// A fresh connection claims the fresh key before the retried poison backlog;
		// the poison payloads keep failing so their rows stay pending evidence.
		const secondAdmitted: string[] = []
		const accept = jest.fn(async (msg: { key: { id?: string | null } }) => {
			const id = msg.key.id!
			if (id.startsWith('A:')) throw new Error('poisoned payload')
			secondAdmitted.push(id)
		})
		const { socket: reopened } = await recoverySocket(retry.journal, accept as never)
		reopened.ev.emit('connection.update', { connection: 'open' })
		await waitForTrue(() => secondAdmitted.includes('Z:newer'))
		expect(retry.claimOrders[1]![0]!.startsWith('Z:newer:')).toBe(true)
		expect(rowFor(retry.rows, 'Z:newer')).toBe(false)
		expect(rowFor(retry.rows, 'A:000')).toBe(true)
		expect(rowFor(retry.rows, 'A:255')).toBe(true)
		await endSocket(reopened)
	}, 30000)

	it('processes one split-stanza envelope once even when sibling child rows share the claim', async () => {
		const retry = makeRetryJournal()
		const firstChild = makeEncryptedPayload()
		const secondChild = makeEncryptedPayload()
		secondChild[0] = secondChild[0]! ^ 0x01
		const split = recoveryStanza('SPLIT:1')
		split.content = [
			{ tag: 'enc', attrs: { type: 'msg' }, content: firstChild },
			{ tag: 'enc', attrs: { type: 'msg' }, content: secondChild }
		]
		addRow(retry, split, firstChild)
		addRow(retry, split, secondChild)
		addRow(retry, recoveryStanza('SINGLE:1'))
		const admitted: string[] = []
		const admitMessage = jest.fn(async (msg: { key: { id?: string | null } }) => {
			admitted.push(msg.key.id!)
		})
		const { socket, client } = await recoverySocket(retry.journal, admitMessage as never)
		socket.ev.emit('connection.update', { connection: 'open' })
		await waitForTrue(() => admitted.length >= 2)
		expect([...admitted].sort()).toEqual(['SINGLE:1', 'SPLIT:1'])
		await waitForTrue(() => retry.rows.size === 0)
		expect(admitted).toHaveLength(2)
		// Both handlers finished past ACK/journal retirement before teardown.
		await waitForTrue(() => successAcks(client).length === 2)
		await endSocket(socket)
	}, 30000)

	it('admits unrelated live messages while a journal recovery admission is stuck', async () => {
		const retry = makeRetryJournal()
		addRow(retry, recoveryStanza('STUCK:1'))
		let releaseStuck!: () => void
		const admitted: string[] = []
		const admitMessage = jest.fn(async (msg: { key: { id?: string | null } }) => {
			admitted.push(msg.key.id!)
			if (msg.key.id === 'STUCK:1') await new Promise<void>(resolve => (releaseStuck = resolve))
		})
		const { socket, client } = await recoverySocket(retry.journal, admitMessage as never)
		socket.ev.emit('connection.update', { connection: 'open' })
		await waitForTrue(() => admitted.includes('STUCK:1'))
		// Unrelated chat: it must not queue behind the stuck recovery entry.
		client.emit('CB:message', recoveryStanza('LIVE:1', '207421150646275@lid', '5515991426668@s.whatsapp.net'))
		await waitForTrue(() => admitted.includes('LIVE:1'))
		expect(successAcks(client).map(node => node.attrs.id)).toContain('LIVE:1')
		releaseStuck()
		await endSocket(socket)
	}, 30000)

	it('orders pending X before newer live X while blocked Y and unrelated live Z progress independently', async () => {
		const retry = makeRetryJournal()
		const Y = '207421150646275@lid'
		const Z = '207421150646276@lid'
		addRow(retry, recoveryStanza('A:Y', Y, '5515991426668@s.whatsapp.net'))
		addRow(retry, recoveryStanza('B:X'))
		let releaseY!: () => void
		let releaseX!: () => void
		const admitted: string[] = []
		const admit = jest.fn(async (msg: WAMessage) => {
			admitted.push(msg.key.id!)
			if (msg.key.id === 'A:Y') await new Promise<void>(resolve => (releaseY = resolve))
			if (msg.key.id === 'B:X') await new Promise<void>(resolve => (releaseX = resolve))
		})
		const { socket, client } = await recoverySocket(retry.journal, admit as never)
		socket.ev.emit('connection.update', { connection: 'open' })
		// Dispatch immediately, including the async claim/preparation window.
		client.emit('CB:message', recoveryStanza('C:X'))
		client.emit('CB:message', recoveryStanza('D:Z', Z, '5515991426669@s.whatsapp.net'))
		await waitForTrue(() => admitted.includes('A:Y') && admitted.includes('B:X') && admitted.includes('D:Z'))
		expect(admitted).not.toContain('C:X')
		releaseX()
		await waitForTrue(() => admitted.includes('C:X'))
		expect(admitted.indexOf('B:X')).toBeLessThan(admitted.indexOf('C:X'))
		expect(rowFor(retry.rows, 'A:Y')).toBe(true)
		releaseY()
		await endSocket(socket)
	}, 30000)

	it('retains later recovered X after a failed recovered head while unrelated recovered Z progresses', async () => {
		const retry = makeRetryJournal()
		addRow(retry, recoveryStanza('A:failed-head'))
		addRow(retry, recoveryStanza('B:later-recovered'))
		addRow(retry, recoveryStanza('C:unrelated-recovered', '207421150646275@lid', '5515991426668@s.whatsapp.net'))
		const admitted: string[] = []
		const admit = jest.fn(async (msg: WAMessage) => {
			admitted.push(msg.key.id!)
			if (msg.key.id === 'A:failed-head') throw new Error('head admission failed')
		})
		const { socket } = await recoverySocket(retry.journal, admit as never)
		socket.ev.emit('connection.update', { connection: 'open' })
		await waitForTrue(() => admitted.includes('C:unrelated-recovered'))
		await endSocket(socket)
		expect(admitted).toEqual(expect.arrayContaining(['A:failed-head', 'C:unrelated-recovered']))
		expect(admitted).not.toContain('B:later-recovered')
		expect(rowFor(retry.rows, 'A:failed-head')).toBe(true)
		expect(rowFor(retry.rows, 'B:later-recovered')).toBe(true)
	})

	it('retains recovered X behind a corrupt head with persisted source identity', async () => {
		const retry = makeRetryJournal()
		const bad = addRow(retry, recoveryStanza('A:corrupt-head'))
		addRow(retry, recoveryStanza('B:later-recovered'))
		addRow(retry, recoveryStanza('C:unrelated-recovered', '207421150646275@lid', '5515991426668@s.whatsapp.net'))
		const claim = retry.journal.claimPending!
		retry.journal.claimPending = async limit =>
			(await claim(limit)).map(entry =>
				entry.key === bad ? { key: bad, error: new Error('corrupt JSON'), chatJid: PEER_LID } : entry
			)
		const admitted: string[] = []
		const admit = jest.fn(async (msg: WAMessage) => {
			admitted.push(msg.key.id!)
		})
		const { socket } = await recoverySocket(retry.journal, admit as never)
		socket.ev.emit('connection.update', { connection: 'open' })
		await waitForTrue(() => admitted.includes('C:unrelated-recovered'))
		await endSocket(socket)
		expect(admitted).toEqual(['C:unrelated-recovered'])
		expect(rowFor(retry.rows, 'A:corrupt-head')).toBe(true)
		expect(rowFor(retry.rows, 'B:later-recovered')).toBe(true)
	})

	it('NACKs newer X after failed old X but admits unrelated Z and retains old evidence', async () => {
		const retry = makeRetryJournal()
		addRow(retry, recoveryStanza('B:failed'))
		const admitted: string[] = []
		const admit = jest.fn(async (msg: WAMessage) => {
			admitted.push(msg.key.id!)
			if (msg.key.id === 'B:failed') throw new Error('old admission failed')
		})
		const { socket, client } = await recoverySocket(retry.journal, admit as never)
		socket.ev.emit('connection.update', { connection: 'open' })
		client.emit('CB:message', recoveryStanza('C:blocked'))
		client.emit('CB:message', recoveryStanza('D:other', '207421150646275@lid', '5515991426668@s.whatsapp.net'))
		await waitForTrue(() => client.sentNodes.some(node => node.tag === 'ack' && node.attrs.id === 'C:blocked'))
		await waitForTrue(() => admitted.includes('D:other'))
		expect(admitted).toEqual(expect.arrayContaining(['B:failed', 'D:other']))
		expect(admitted).not.toContain('C:blocked')
		expect(client.sentNodes.find(node => node.tag === 'ack' && node.attrs.id === 'C:blocked')?.attrs.error).toBe('500')
		expect(rowFor(retry.rows, 'B:failed')).toBe(true)
		await endSocket(socket)
	}, 30000)

	it('fails closed for pending X outside the 256-row claim without blocking live Z', async () => {
		const retry = makeRetryJournal()
		for (let index = 0; index < 256; index++) {
			addRow(
				retry,
				recoveryStanza(`A:${String(index).padStart(3, '0')}`, '207421150646275@lid', '5515991426668@s.whatsapp.net')
			)
		}

		addRow(retry, recoveryStanza('B:outside'))
		const admitted: string[] = []
		const admit = jest.fn(async (msg: WAMessage) => {
			admitted.push(msg.key.id!)
		})
		const { socket, client } = await recoverySocket(retry.journal, admit as never)
		socket.ev.emit('connection.update', { connection: 'open' })
		client.emit('CB:message', recoveryStanza('C:blocked'))
		client.emit('CB:message', recoveryStanza('D:other', '207421150646276@lid', '5515991426669@s.whatsapp.net'))
		await waitForTrue(() => client.sentNodes.some(node => node.tag === 'ack' && node.attrs.id === 'C:blocked'))
		await waitForTrue(() => admitted.includes('D:other'))
		expect(retry.claimOrders[0]).toHaveLength(256)
		expect(admitted).not.toContain('C:blocked')
		expect(admitted).not.toContain('B:outside')
		expect(client.sentNodes.find(node => node.tag === 'ack' && node.attrs.id === 'C:blocked')?.attrs.error).toBe('500')
		expect(rowFor(retry.rows, 'B:outside')).toBe(true)
		await endSocket(socket)
	}, 30000)

	it('defers incoming live X when a real SQLite self-sync row for X is outside the recovery claim', async () => {
		const { openSqliteDatabase } = await import('../../Utils/sqlite-driver')
		const { InboundDecryptJournalBackend, upgradeInboundJournalChatGuard } =
			await import('../../Utils/multi-db-sqlite/inbound-decrypt-journal-backend')
		const db = await openSqliteDatabase(':memory:', undefined, { driver: 'better-sqlite3' })
		db.exec(`CREATE TABLE inbound_decrypt_journal (
			journal_key TEXT PRIMARY KEY, stanza_id TEXT NOT NULL, chat_jid TEXT, sender_jid TEXT,
			e2e_type TEXT NOT NULL, plaintext BLOB NOT NULL, create_time_ms INTEGER NOT NULL,
			stanza_json TEXT, atomic_commit INTEGER NOT NULL DEFAULT 0,
			retry_attempts INTEGER NOT NULL DEFAULT 0, last_attempt_ms INTEGER NOT NULL DEFAULT 0
		)`)
		upgradeInboundJournalChatGuard(db as never)
		const journal = new InboundDecryptJournalBackend(db as never)
		const claim = jest.spyOn(journal, 'claimPending')
		for (let index = 0; index < 256; index++) {
			const stanza = recoveryStanza(
				`A:${String(index).padStart(3, '0')}`,
				'207421150646275@lid',
				'5515991426668@s.whatsapp.net'
			)
			journal.putCommitted({
				key: inboundDecryptJournalKey(stanza.attrs.id!, makeEncryptedPayload()),
				stanzaId: stanza.attrs.id!,
				chatJid: stanza.attrs.from,
				e2eType: 'msg',
				plaintext: makeEncryptedPayload(),
				stanza
			})
		}

		const self = makeSelfSyncStanza()
		self.attrs.id = 'Z:self-sync-outside'
		const key = inboundDecryptJournalKey(self.attrs.id, makeEncryptedPayload())
		journal.putCommitted({
			key,
			stanzaId: self.attrs.id,
			chatJid: ME_LID,
			e2eType: 'msg',
			plaintext: makeEncryptedPayload(),
			stanza: self
		})
		const admitted: string[] = []
		const admit = jest.fn(async (msg: WAMessage) => {
			admitted.push(msg.key.id!)
		})
		const { socket, client } = await recoverySocket(journal, admit as never)
		try {
			socket.ev.emit('connection.update', { connection: 'open' })
			client.emit('CB:message', recoveryStanza('LIVE:X'))
			await waitForTrue(() => client.sentNodes.some(node => node.tag === 'ack' && node.attrs.id === 'LIVE:X'))
			expect(claim.mock.results[0]!.value).toHaveLength(256)
			expect(admitted).not.toContain('LIVE:X')
			expect(client.sentNodes.find(node => node.tag === 'ack' && node.attrs.id === 'LIVE:X')?.attrs.error).toBe('500')
			expect(journal.getCommitted(key)).toBeDefined()
		} finally {
			await endSocket(socket)
			db.close()
		}
	}, 30000)

	it('admits a live DM while the same member has a pending group row in real SQLite', async () => {
		const { openSqliteDatabase } = await import('../../Utils/sqlite-driver')
		const { InboundDecryptJournalBackend, upgradeInboundJournalChatGuard } =
			await import('../../Utils/multi-db-sqlite/inbound-decrypt-journal-backend')
		const db = await openSqliteDatabase(':memory:', undefined, { driver: 'better-sqlite3' })
		db.exec(`CREATE TABLE inbound_decrypt_journal (
			journal_key TEXT PRIMARY KEY, stanza_id TEXT NOT NULL, chat_jid TEXT, sender_jid TEXT,
			e2e_type TEXT NOT NULL, plaintext BLOB NOT NULL, create_time_ms INTEGER NOT NULL,
			stanza_json TEXT, atomic_commit INTEGER NOT NULL DEFAULT 0,
			retry_attempts INTEGER NOT NULL DEFAULT 0, last_attempt_ms INTEGER NOT NULL DEFAULT 0
		)`)
		upgradeInboundJournalChatGuard(db as never)
		const journal = new InboundDecryptJournalBackend(db as never)
		// A pending group row whose stored chat_jid is the member. decodeMessageNode stores the
		// group as chatJid, so the engine never writes this shape; the row only checks that the
		// guard keys a group envelope by its `from`, not by the stored column.
		const group: BinaryNode = {
			tag: 'message',
			attrs: { id: 'G:pending', from: '120363000000000088@g.us', participant: PEER_LID, type: 'text' },
			content: []
		}
		const groupKey = inboundDecryptJournalKey(group.attrs.id!, makeEncryptedPayload())
		journal.putCommitted({
			key: groupKey,
			stanzaId: group.attrs.id!,
			chatJid: PEER_LID,
			senderJid: PEER_LID,
			e2eType: 'pkmsg',
			plaintext: makeEncryptedPayload(),
			stanza: group
		})
		expect(journal.hasPendingForChat(['120363000000000088@g.us'], [])).toBe(true)
		const admitted: string[] = []
		const admit = jest.fn(async (msg: WAMessage) => {
			admitted.push(msg.key.id!)
		})
		const { socket, client } = await recoverySocket(journal, admit as never)
		try {
			client.emit('CB:message', recoveryStanza('LIVE:DM'))
			await waitForTrue(() => client.sentNodes.some(node => node.tag === 'ack' && node.attrs.id === 'LIVE:DM'))
			expect(
				client.sentNodes.find(node => node.tag === 'ack' && node.attrs.id === 'LIVE:DM')?.attrs.error
			).toBeUndefined()
			expect(admitted).toContain('LIVE:DM')
			// The group evidence is untouched.
			expect(journal.getCommitted(groupKey)).toBeDefined()
		} finally {
			await endSocket(socket)
			db.close()
		}
	}, 30000)

	it('serializes a live redelivery of the same cipher with its journal replay through one admission gate', async () => {
		const retry = makeRetryJournal()
		addRow(retry, recoveryStanza('SAME:1'))
		let active = 0
		let maxActive = 0
		const admitted: string[] = []
		let release!: () => void
		const admitMessage = jest.fn(async (msg: { key: { id?: string | null } }) => {
			active++
			maxActive = Math.max(maxActive, active)
			admitted.push(msg.key.id!)
			if (admitted.length === 1) {
				// The recovery pass fails after holding the chat gate: the row stays
				// pending and the live redelivery must answer it from the journal.
				await new Promise<void>(resolve => (release = resolve))
				active--
				throw new Error('poisoned replay')
			}

			active--
		})
		const { socket, client } = await recoverySocket(retry.journal, admitMessage as never)
		const decrypt = jest.fn(async () => {
			throw new Error('same committed cipher must never re-enter the Signal ratchet')
		})
		socket.signalRepository.decryptMessage = decrypt as never
		socket.ev.emit('connection.update', { connection: 'open' })
		await waitForTrue(() => admitted.length === 1)
		client.emit('CB:message', recoveryStanza('SAME:1'))
		for (let index = 0; index < 100; index++) await new Promise(resolve => setImmediate(resolve))
		expect(admitted).toHaveLength(1) // live waits on the same chat order gate
		expect(retry.rows.size).toBe(1) // pending evidence preserved until a confirmed run
		release()
		await waitForTrue(() => admitted.length === 2)
		expect(maxActive).toBe(1)
		expect(decrypt).not.toHaveBeenCalled()
		await waitForTrue(() => retry.rows.size === 0)
		await endSocket(socket)
	}, 30000)

	// -------------------------------------------------------------------------
	// Default SQLite journal behind the real socket pipeline, in every driver.
	// Rows written by a "writer" socket go through the real decode staging and
	// transaction capability, so they carry exactly the production row shape.
	// -------------------------------------------------------------------------
	const sqliteDrivers: Array<'better-sqlite3' | 'node:sqlite'> =
		Number(process.versions.node.split('.')[0]) >= 22 ? ['better-sqlite3', 'node:sqlite'] : ['better-sqlite3']

	const openRealJournal = async (driver: 'better-sqlite3' | 'node:sqlite') => {
		const { openSqliteDatabase } = await import('../../Utils/sqlite-driver')
		const { InboundDecryptJournalBackend, upgradeInboundJournalChatGuard } =
			await import('../../Utils/multi-db-sqlite/inbound-decrypt-journal-backend')
		const db = await openSqliteDatabase(':memory:', undefined, { driver })
		db.exec(`CREATE TABLE inbound_decrypt_journal (
			journal_key TEXT PRIMARY KEY, stanza_id TEXT NOT NULL, chat_jid TEXT, sender_jid TEXT,
			e2e_type TEXT NOT NULL, plaintext BLOB NOT NULL, create_time_ms INTEGER NOT NULL,
			stanza_json TEXT, atomic_commit INTEGER NOT NULL DEFAULT 0,
			retry_attempts INTEGER NOT NULL DEFAULT 0, last_attempt_ms INTEGER NOT NULL DEFAULT 0
		)`)
		upgradeInboundJournalChatGuard(db as never)
		return { db, journal: new InboundDecryptJournalBackend(db as never) }
	}

	type RealJournal = Awaited<ReturnType<typeof openRealJournal>>['journal']

	/** lid-mapping rows exactly as LIDMappingStore persists them. */
	const lidPair = (lid: string, pn: string): Record<string, string> => {
		const lidUser = lid.split('@')[0]!
		const pnUser = pn.split('@')[0]!
		return { [pnUser]: lidUser, [`${lidUser}_reverse`]: pnUser }
	}

	const ackFor = (client: FakeSocketClient, id: string) =>
		client.sentNodes.filter(node => node.tag === 'ack' && node.attrs.id === id)

	type DecryptArgs = { ciphertext?: Uint8Array; msg?: Uint8Array; onDecrypted?: (value: Uint8Array) => Promise<void> }

	/**
	 * Atomic socket over a real SQLite journal: adapter commits land in the
	 * backend (as both SQLite adapters do), decrypts stage through the real
	 * transaction capability, and LID mappings come from the key store.
	 */
	const journalSocket = async (
		journal: RealJournal,
		admitMessage: jest.Mock,
		lidMappings: Record<string, string> = {},
		failCipher: (ciphertext: Uint8Array) => string | undefined = () => undefined
	) => {
		const keys = {
			get: async (type: string, ids: string[]) =>
				type === 'lid-mapping'
					? Object.fromEntries(ids.filter(id => id in lidMappings).map(id => [id, lidMappings[id]]))
					: {},
			set: async () => {},
			inboundDecryptPersistence: {
				journal,
				commit: async (_data: unknown, entries: readonly InboundDecryptJournalEntry[]) => {
					for (const entry of entries) journal.putCommitted(entry)
				}
			}
		} as unknown as SignalKeyStore
		const creds = { ...initAuthCreds(), me: { id: ME_PN, name: 'journal', lid: ME_LID } }
		const { socket, logger } = await makeSocket({
			auth: { creds, keys },
			inboundDecryptJournalMode: 'atomic',
			admitMessage
		})
		const decrypt = async ({ ciphertext, msg, onDecrypted }: DecryptArgs) => {
			const failure = failCipher((ciphertext ?? msg)!)
			if (failure) throw new Error(failure)
			return socket.authState.keys.transaction(async () => {
				const plaintext = makeEncryptedPayload()
				await onDecrypted?.(plaintext)
				return plaintext
			}, 'journal-wiring-decrypt')
		}

		socket.signalRepository.decryptMessage = decrypt as never
		socket.signalRepository.decryptGroupMessage = decrypt as never
		return { socket, client: latestClient(), logger }
	}

	const putRow = (journal: RealJournal, stanza: BinaryNode, child = 0) => {
		const enc = (stanza.content as BinaryNode[]).filter(node => node.tag === 'enc')[child]!
		const key = inboundDecryptJournalKey(stanza.attrs.id!, enc.content as Uint8Array)
		// The shape decode-wa-message stages for a DM: chat = sender = envelope `from`.
		journal.putCommitted({
			key,
			stanzaId: stanza.attrs.id!,
			chatJid: stanza.attrs.from,
			senderJid: stanza.attrs.participant ?? stanza.attrs.from,
			e2eType: 'msg',
			plaintext: makeEncryptedPayload(),
			stanza
		})
		return key
	}

	const encChild = (content: Uint8Array = makeEncryptedPayload(), type = 'msg'): BinaryNode => ({
		tag: 'enc',
		attrs: { type },
		content
	})

	const B_LID = '207421150646299@lid'
	const B_PN = '5515991426699@s.whatsapp.net'
	const selfSyncTo = (id: string, recipient: string, recipientPn: string): BinaryNode => ({
		tag: 'message',
		attrs: {
			id,
			from: ME_LID,
			recipient,
			peer_recipient_pn: recipientPn,
			// The account's own number: an alias of the sender, never of the chat.
			sender_pn: ME_PN,
			addressing_mode: 'lid',
			type: 'chat',
			t: '1789500000'
		},
		content: [encChild()]
	})
	const selfSyncMappings = { ...lidPair(ME_LID, ME_PN), ...lidPair(PEER_LID, PEER_PN), ...lidPair(B_LID, B_PN) }

	/** Writer socket: a real live decrypt commits the row, then admission rejects it. */
	const commitThroughRejectedAdmission = async (
		journal: RealJournal,
		stanzas: BinaryNode[],
		lidMappings: Record<string, string> = {},
		failCipher?: (ciphertext: Uint8Array) => string | undefined
	) => {
		const reject = jest.fn(async () => {
			throw new Error('consumer spool unavailable')
		})
		const writer = await journalSocket(journal, reject as never, lidMappings, failCipher)
		for (const stanza of stanzas) {
			writer.client.emit('CB:message', stanza)
			await waitForTrue(() => ackFor(writer.client, stanza.attrs.id!).length > 0)
		}

		await endSocket(writer.socket)
		return writer.client
	}

	it.each(sqliteDrivers)(
		'%s: a stuck recovered self-sync chat never holds a different self-sync chat (F03)',
		async driver => {
			const { db, journal } = await openRealJournal(driver)
			let releaseA: (() => void) | undefined
			let socket: Awaited<ReturnType<typeof journalSocket>>['socket'] | undefined
			try {
				await commitThroughRejectedAdmission(journal, [selfSyncTo('SS:A', PEER_LID, PEER_PN)], selfSyncMappings)
				const admitted: string[] = []
				const admit = jest.fn(async (msg: WAMessage) => {
					admitted.push(msg.key.id!)
					if (msg.key.id === 'SS:A') await new Promise<void>(resolve => (releaseA = resolve))
				})
				const opened = await journalSocket(journal, admit as never, selfSyncMappings)
				socket = opened.socket
				const { client } = opened
				socket.ev.emit('connection.update', { connection: 'open' })
				await waitForTrue(() => admitted.includes('SS:A'))
				// Chat B: same sender (us) and same sender_pn, different conversation.
				client.emit('CB:message', selfSyncTo('SS:B', B_LID, B_PN))
				// Chat A again, PN-addressed and carrying our own LID as sender alias.
				client.emit('CB:message', {
					tag: 'message',
					attrs: {
						id: 'SS:A2',
						from: ME_PN,
						recipient: PEER_PN,
						sender_lid: ME_LID,
						addressing_mode: 'pn',
						type: 'chat',
						t: '1789500001'
					},
					content: [encChild()]
				})
				await waitForTrue(() => admitted.includes('SS:B'))
				await waitForTrue(() => ackFor(client, 'SS:B').length > 0)
				expect(ackFor(client, 'SS:B')[0]!.attrs.error).toBeUndefined()
				for (let index = 0; index < 100; index++) await new Promise(resolve => setImmediate(resolve))
				// The same conversation (known PN<->LID mapping) still waits for its older row.
				expect(admitted).not.toContain('SS:A2')
				releaseA!()
				await waitForTrue(() => admitted.includes('SS:A2'))
				expect(admitted.indexOf('SS:A')).toBeLessThan(admitted.indexOf('SS:A2'))
				await waitForTrue(() => journal.claimPending!(10).length === 0)
			} finally {
				releaseA?.()
				if (socket) await endSocket(socket)
				db.close()
			}
		},
		60000
	)

	it.each(sqliteDrivers)(
		'%s: a corrupt self-sync head holds only its own conversation, never other self-sync chats (F03/F04)',
		async driver => {
			const { db, journal } = await openRealJournal(driver)
			let socket: Awaited<ReturnType<typeof journalSocket>>['socket'] | undefined
			try {
				await commitThroughRejectedAdmission(journal, [selfSyncTo('SS:A', PEER_LID, PEER_PN)], selfSyncMappings)
				db.prepare("UPDATE inbound_decrypt_journal SET stanza_json = '{broken' WHERE stanza_id = 'SS:A'").run()
				const admitted: string[] = []
				const admit = jest.fn(async (msg: WAMessage) => {
					admitted.push(msg.key.id!)
				})
				const opened = await journalSocket(journal, admit as never, selfSyncMappings)
				socket = opened.socket
				const { client } = opened
				socket.ev.emit('connection.update', { connection: 'open' })
				client.emit('CB:message', selfSyncTo('SS:B', B_LID, B_PN))
				client.emit('CB:message', selfSyncTo('SS:A2', PEER_LID, PEER_PN))
				await waitForTrue(() => ackFor(client, 'SS:B').length > 0 && ackFor(client, 'SS:A2').length > 0)
				expect(ackFor(client, 'SS:B')[0]!.attrs.error).toBeUndefined()
				expect(admitted).toEqual(['SS:B'])
				// Its own conversation stays behind the retained corrupt evidence.
				expect(ackFor(client, 'SS:A2')[0]!.attrs.error).toBe('500')
				await endSocket(socket)
				socket = undefined
				const [head] = journal.claimPending!(10)
				expect(head?.error).toBeDefined()
				// The persisted identity is the conversation, not our own sender identity.
				expect(head?.chatJid).toBe(PEER_LID)
			} finally {
				if (socket) await endSocket(socket)
				db.close()
			}
		},
		60000
	)

	it.each(sqliteDrivers)(
		'%s: a stuck broadcast-list row never holds the DM chat of its member',
		async driver => {
			const { db, journal } = await openRealJournal(driver)
			let releaseList: (() => void) | undefined
			let socket: Awaited<ReturnType<typeof journalSocket>>['socket'] | undefined
			try {
				const list: BinaryNode = {
					tag: 'message',
					attrs: {
						id: 'L:broadcast-list',
						from: '1789500000@broadcast',
						participant: PEER_LID,
						participant_pn: PEER_PN,
						addressing_mode: 'lid',
						type: 'text',
						t: '1789500000'
					},
					content: [encChild(makeEncryptedPayload(), 'skmsg')]
				}
				putRow(journal, list)
				const admitted: string[] = []
				const admit = jest.fn(async (msg: WAMessage) => {
					admitted.push(msg.key.id!)
					if (msg.key.id === 'L:broadcast-list') await new Promise<void>(resolve => (releaseList = resolve))
				})
				const opened = await journalSocket(journal, admit as never, lidPair(PEER_LID, PEER_PN))
				socket = opened.socket
				const { client } = opened
				socket.ev.emit('connection.update', { connection: 'open' })
				await waitForTrue(() => admitted.includes('L:broadcast-list'))
				// A DM from the same member is another conversation.
				client.emit('CB:message', recoveryStanza('D:member-dm'))
				await waitForTrue(() => admitted.includes('D:member-dm'))
				await waitForTrue(() => ackFor(client, 'D:member-dm').length > 0)
				expect(ackFor(client, 'D:member-dm')[0]!.attrs.error).toBeUndefined()
			} finally {
				releaseList?.()
				if (socket) await endSocket(socket)
				db.close()
			}
		},
		60000
	)

	it.each(sqliteDrivers)(
		'%s: recovery replays one chat in persisted write order, not stanza-id order',
		async driver => {
			const { db, journal } = await openRealJournal(driver)
			let socket: Awaited<ReturnType<typeof journalSocket>>['socket'] | undefined
			try {
				// Fresh rows tie on retry state, so the claim falls back to journal_key order.
				const older = putRow(journal, recoveryStanza('Z:written-first'))
				const newer = putRow(journal, recoveryStanza('A:written-second'))
				db.prepare('UPDATE inbound_decrypt_journal SET create_time_ms = ? WHERE journal_key = ?').run(1_000, older)
				db.prepare('UPDATE inbound_decrypt_journal SET create_time_ms = ? WHERE journal_key = ?').run(2_000, newer)
				const admitted: string[] = []
				const admit = jest.fn(async (msg: WAMessage) => {
					admitted.push(msg.key.id!)
				})
				const opened = await journalSocket(journal, admit as never)
				socket = opened.socket
				socket.ev.emit('connection.update', { connection: 'open' })
				await waitForTrue(() => admitted.length === 2)
				expect(admitted).toEqual(['Z:written-first', 'A:written-second'])
			} finally {
				if (socket) await endSocket(socket)
				db.close()
			}
		},
		60000
	)

	const malformedEnvelopes: Array<[string, (stanza: BinaryNode) => string]> = [
		['an empty object', () => '{}'],
		['JSON null', () => 'null'],
		['an array', () => '[]'],
		['another tag', stanza => JSON.stringify({ ...stanza, tag: 'receipt' }, BufferJSON.replacer)],
		[
			'no stanza id',
			stanza => JSON.stringify({ ...stanza, attrs: { ...stanza.attrs, id: undefined } }, BufferJSON.replacer)
		],
		[
			'the id of another stanza',
			stanza => JSON.stringify({ ...stanza, attrs: { ...stanza.attrs, id: 'A:other' } }, BufferJSON.replacer)
		],
		[
			'an invalid sender',
			stanza => JSON.stringify({ ...stanza, attrs: { ...stanza.attrs, from: 'not-a-jid' } }, BufferJSON.replacer)
		],
		['no cipher child for its row', stanza => JSON.stringify({ ...stanza, content: [] }, BufferJSON.replacer)]
	]

	it.each(sqliteDrivers.flatMap(driver => malformedEnvelopes.map(([name, make]) => [driver, name, make] as const)))(
		'%s: a JSON-valid envelope with %s holds its chat exactly like corrupt JSON (F04)',
		async (driver, _name, make) => {
			const { db, journal } = await openRealJournal(driver)
			let socket: Awaited<ReturnType<typeof journalSocket>>['socket'] | undefined
			const OTHER_LID = '207421150646275@lid'
			try {
				const bad = putRow(journal, recoveryStanza('A:bad'))
				const later = putRow(journal, recoveryStanza('B:later'))
				putRow(journal, recoveryStanza('C:other', OTHER_LID, '5515991426668@s.whatsapp.net'))
				db.prepare('UPDATE inbound_decrypt_journal SET stanza_json = ? WHERE journal_key = ?').run(
					make(recoveryStanza('A:bad')),
					bad
				)
				const admitted: string[] = []
				const admit = jest.fn(async (msg: WAMessage) => {
					admitted.push(msg.key.id!)
				})
				const opened = await journalSocket(journal, admit as never)
				socket = opened.socket
				const { client } = opened
				socket.ev.emit('connection.update', { connection: 'open' })
				client.emit('CB:message', recoveryStanza('D:live-same-chat'))
				client.emit('CB:message', recoveryStanza('E:live-other', '207421150646276@lid', '5515991426669@s.whatsapp.net'))
				await waitForTrue(() => admitted.includes('C:other') && admitted.includes('E:live-other'))
				await waitForTrue(() => ackFor(client, 'D:live-same-chat').length > 0)
				// Newer live work of the held chat is deferred; nothing of it is admitted.
				expect(ackFor(client, 'D:live-same-chat')[0]!.attrs.error).toBe('500')
				expect([...admitted].sort()).toEqual(['C:other', 'E:live-other'])
				// The malformed envelope is never interpreted: no ACK/NACK under its id or a forged one.
				expect(ackFor(client, 'A:bad')).toEqual([])
				expect(ackFor(client, 'A:other')).toEqual([])
				await endSocket(socket)
				socket = undefined
				// Evidence retained; every claimed row carries its persisted chat identity.
				expect(journal.getCommitted(bad)).toBeDefined()
				expect(journal.getCommitted(later)).toBeDefined()
				const claimed = journal.claimPending!(10)
				expect(claimed.map(row => [row.key, row.chatJid]).sort()).toEqual(
					[
						[bad, PEER_LID],
						[later, PEER_LID]
					].sort()
				)
				const head = claimed.find(row => row.key === bad)!
				expect(head.error).toBeDefined()
				expect(head.stanza).toBeUndefined()
				expect(claimed.find(row => row.key === later)!.stanza?.attrs.id).toBe('B:later')
			} finally {
				if (socket) await endSocket(socket)
				db.close()
			}
		},
		60000
	)

	it.each(sqliteDrivers)(
		'%s: a corrupt status row holds only later rows of its own poster',
		async driver => {
			const { db, journal } = await openRealJournal(driver)
			let socket: Awaited<ReturnType<typeof journalSocket>>['socket'] | undefined
			const status = (id: string, poster: string, posterPn: string): BinaryNode => ({
				tag: 'message',
				attrs: {
					id,
					from: 'status@broadcast',
					participant: poster,
					participant_pn: posterPn,
					addressing_mode: 'lid',
					type: 'text',
					t: String(Math.floor(Date.now() / 1000))
				},
				content: [encChild(makeEncryptedPayload(), 'skmsg')]
			})
			try {
				const QUEUE = [
					status('S:1-corrupt', PEER_LID, PEER_PN),
					status('S:2-same-poster', PEER_LID, PEER_PN),
					status('S:3-other-poster', B_LID, B_PN)
				]
				// decode-wa-message stages status children with chat = status@broadcast, sender = poster.
				const keys = QUEUE.map(stanza => putRow(journal, stanza))
				db.prepare("UPDATE inbound_decrypt_journal SET stanza_json = '{broken' WHERE journal_key = ?").run(keys[0])
				const admitted: string[] = []
				const admit = jest.fn(async (msg: WAMessage) => {
					admitted.push(msg.key.id!)
				})
				const opened = await journalSocket(journal, admit as never)
				socket = opened.socket
				socket.ev.emit('connection.update', { connection: 'open' })
				await waitForTrue(() => admitted.includes('S:3-other-poster'))
				for (let index = 0; index < 100; index++) await new Promise(resolve => setImmediate(resolve))
				expect(admitted).toEqual(['S:3-other-poster'])
				expect(journal.getCommitted(keys[1]!)).toBeDefined()
			} finally {
				if (socket) await endSocket(socket)
				db.close()
			}
		},
		60000
	)

	it.each(sqliteDrivers)(
		'%s: a redelivery of an envelope recovery already confirmed is acknowledged, not NACKed',
		async driver => {
			const { db, journal } = await openRealJournal(driver)
			let socket: Awaited<ReturnType<typeof journalSocket>>['socket'] | undefined
			try {
				putRow(journal, recoveryStanza('R:dup'))
				const admitted: string[] = []
				const admit = jest.fn(async (msg: WAMessage) => {
					admitted.push(msg.key.id!)
				})
				// The ratchet already consumed this cipher in the previous process.
				const opened = await journalSocket(journal, admit as never, {}, () => 'Key used already or never filled')
				socket = opened.socket
				const { client } = opened
				socket.ev.emit('connection.update', { connection: 'open' })
				// The server still holds the unacknowledged stanza and redelivers it.
				client.emit('CB:message', recoveryStanza('R:dup'))
				await waitForTrue(() => ackFor(client, 'R:dup').length === 2)
				expect(ackFor(client, 'R:dup').map(node => node.attrs.error)).toEqual([undefined, undefined])
				expect(admitted).toEqual(['R:dup'])
				expect(journal.claimPending!(10)).toEqual([])
			} finally {
				if (socket) await endSocket(socket)
				db.close()
			}
		},
		60000
	)

	it.each(sqliteDrivers)(
		'%s: a partial decrypt answered with a NACK releases its chat guard and keeps the decrypted child',
		async driver => {
			const { db, journal } = await openRealJournal(driver)
			let socket: Awaited<ReturnType<typeof journalSocket>>['socket'] | undefined
			const GROUP = '120363000000000099@g.us'
			const groupStanza = (id: string, children: BinaryNode[]): BinaryNode => ({
				tag: 'message',
				attrs: { id, from: GROUP, participant: PEER_LID, addressing_mode: 'lid', type: 'text', t: '1789500003' },
				content: children
			})
			const consumedSkdm = Buffer.from([0xee, 0x01])
			try {
				const admitted: string[] = []
				const admit = jest.fn(async (msg: WAMessage) => {
					admitted.push(msg.key.id!)
				})
				const opened = await journalSocket(journal, admit as never, {}, cipher =>
					cipher[0] === 0xee ? 'Key used already or never filled' : undefined
				)
				socket = opened.socket
				const { client } = opened
				// The pkmsg was already consumed; the skmsg decrypts and is committed.
				client.emit(
					'CB:message',
					groupStanza('G:partial', [encChild(consumedSkdm, 'pkmsg'), encChild(makeEncryptedPayload(), 'skmsg')])
				)
				await waitForTrue(() => ackFor(client, 'G:partial').length > 0)
				expect(ackFor(client, 'G:partial')[0]!.attrs.error).toBe('487')
				const kept = inboundDecryptJournalKey('G:partial', makeEncryptedPayload())
				expect(journal.getCommitted(kept)).toBeDefined()
				// The group is not held hostage by evidence no redelivery will retire.
				client.emit('CB:message', groupStanza('G:next', [encChild(makeEncryptedPayload(), 'skmsg')]))
				await waitForTrue(() => ackFor(client, 'G:next').length > 0)
				expect(ackFor(client, 'G:next')[0]!.attrs.error).toBeUndefined()
				expect(admitted).toEqual(['G:next'])
				expect(journal.getCommitted(kept)).toBeDefined()
			} finally {
				if (socket) await endSocket(socket)
				db.close()
			}
		},
		60000
	)

	it.each(sqliteDrivers)(
		'%s: a released partial envelope is not replayed by recovery while later rows of its chat progress',
		async driver => {
			const { db, journal } = await openRealJournal(driver)
			let socket: Awaited<ReturnType<typeof journalSocket>>['socket'] | undefined
			try {
				const partial = recoveryStanza('P:partial')
				partial.content = [encChild(), encChild(Buffer.from([0xbd, 0x01]))]
				const writerClient = await commitThroughRejectedAdmission(
					journal,
					[partial, recoveryStanza('C:after-partial')],
					{},
					cipher => (cipher[0] === 0xbd ? 'Bad MAC' : undefined)
				)
				// The partial stanza ended as a CIPHERTEXT placeholder with a retry request.
				expect(ackFor(writerClient, 'P:partial')[0]!.attrs.error).toBe('500')
				const kept = inboundDecryptJournalKey('P:partial', makeEncryptedPayload())
				expect(journal.getCommitted(kept)).toBeDefined()
				const admitted: string[] = []
				const admit = jest.fn(async (msg: WAMessage) => {
					admitted.push(msg.key.id!)
				})
				const opened = await journalSocket(journal, admit as never, {}, cipher =>
					cipher[0] === 0xbd ? 'Bad MAC' : undefined
				)
				socket = opened.socket
				const { client } = opened
				const upserts: WAMessage[] = []
				socket.ev.on('messages.upsert', ({ messages }) => upserts.push(...messages))
				socket.ev.emit('connection.update', { connection: 'open' })
				await waitForTrue(() => admitted.includes('C:after-partial'))
				for (let index = 0; index < 100; index++) await new Promise(resolve => setImmediate(resolve))
				// No second placeholder, retry request or NACK for the already-settled envelope.
				expect(ackFor(client, 'P:partial')).toEqual([])
				expect(client.sentNodes.filter(node => node.tag === 'receipt' && node.attrs.type === 'retry')).toEqual([])
				expect(upserts.filter(message => message.key.id === 'P:partial')).toEqual([])
				// Its decrypted child stays available for an exact-cipher redelivery.
				expect(journal.getCommitted(kept)).toBeDefined()
			} finally {
				if (socket) await endSocket(socket)
				db.close()
			}
		},
		60000
	)

	it.each(sqliteDrivers)(
		'%s: a failed recovery claim keeps the per-chat guard instead of NACKing every live chat',
		async driver => {
			const { db, journal } = await openRealJournal(driver)
			let socket: Awaited<ReturnType<typeof journalSocket>>['socket'] | undefined
			try {
				const pending = putRow(journal, recoveryStanza('P:pending'))
				db.exec(
					"CREATE TRIGGER fail_claim BEFORE UPDATE OF retry_attempts ON inbound_decrypt_journal BEGIN SELECT RAISE(ABORT, 'claim busy'); END"
				)
				const admitted: string[] = []
				const admit = jest.fn(async (msg: WAMessage) => {
					admitted.push(msg.key.id!)
				})
				const opened = await journalSocket(journal, admit as never)
				socket = opened.socket
				const { client } = opened
				socket.ev.emit('connection.update', { connection: 'open' })
				client.emit('CB:message', recoveryStanza('X:same-chat'))
				client.emit('CB:message', recoveryStanza('Y:other-chat', '207421150646276@lid', '5515991426669@s.whatsapp.net'))
				await waitForTrue(() => ackFor(client, 'X:same-chat').length > 0 && ackFor(client, 'Y:other-chat').length > 0)
				expect(ackFor(client, 'X:same-chat')[0]!.attrs.error).toBe('500')
				expect(ackFor(client, 'Y:other-chat')[0]!.attrs.error).toBeUndefined()
				expect(admitted).toEqual(['Y:other-chat'])
				expect(journal.getCommitted(pending)).toBeDefined()
				expect(db.prepare('SELECT retry_attempts FROM inbound_decrypt_journal').get()).toEqual({ retry_attempts: 0 })
			} finally {
				if (socket) await endSocket(socket)
				db.close()
			}
		},
		60000
	)
})
