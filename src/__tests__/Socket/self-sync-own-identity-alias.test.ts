import { jest } from '@jest/globals'
import { proto } from '../../../WAProto/index.js'
import { DEFAULT_CONNECTION_CONFIG, NOISE_WA_HEADER } from '../../Defaults'
import type { WAMessage, WAMessageKey } from '../../Types'
import { initAuthCreds, makeCacheableSignalKeyStore } from '../../Utils/auth-utils'
import type { BinaryNode } from '../../WABinary'
import { decodeBinaryNode } from '../../WABinary'

/**
 * A self-sync copy names the account itself as sender (`from`, `sender_pn`,
 * `sender_lid`); only `peer_recipient_*`/`recipient_*` describe the chat. The
 * app parses them as separate fields (LidMessageStanzaParser, `X/DI6.java:38-47`
 * in 2.26.36.72) and logs an error when a self-sync carries neither
 * `peer_recipient_pn` nor `peer_recipient_username` (`:54-56`). These tests run
 * the receive path over the real LIDMappingStore persisted in a real SQLite
 * auth state: no pair mixing our identity with a peer may be stored or handed
 * to session migration.
 */

type FakeSocketClient = { sentNodes: BinaryNode[]; emit(event: string, payload?: unknown): boolean }

const ME_PN = '5511999999999@s.whatsapp.net'
const ME_LID = '1029384756@lid'
const ME_PN_DEVICE = '5511999999999:3@s.whatsapp.net'
const ME_LID_DEVICE = '1029384756:3@lid'
const PEER_PN = '5515991426667@s.whatsapp.net'
const PEER_LID = '207421150646274@lid'

const store = globalThis as typeof globalThis & { __ownIdentityAliasClients?: FakeSocketClient[] }
store.__ownIdentityAliasClients ??= []
const clients = store.__ownIdentityAliasClients

const mockMakeFakeSocketClient = () =>
	class FakeSocketClient {
		constructor(public config: unknown) {
			clients.push(this)
		}

		listeners = new Map<string, Set<(payload?: unknown) => void>>()
		sentNodes: BinaryNode[] = []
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
			if (typeof data === 'string') throw new Error('expected a binary frame')
			const offset =
				data.length >= NOISE_WA_HEADER.length && NOISE_WA_HEADER.equals(data.slice(0, NOISE_WA_HEADER.length))
					? NOISE_WA_HEADER.length
					: 0
			void decodeBinaryNode(Buffer.from(data.subarray(offset + 3))).then(node => {
				this.sentNodes.push(node)
				callback?.()
			})
			return true
		}
	}

jest.unstable_mockModule('../../Socket/Client/websocket', () => ({ WebSocketClient: mockMakeFakeSocketClient() }))
jest.unstable_mockModule('../../Socket/Client/tcp', () => ({ TcpSocketClient: mockMakeFakeSocketClient() }))
const makeWASocket = (await import('../../Socket')).default
const { openSqliteDatabase } = await import('../../Utils/sqlite-driver')
const { useSqliteAuthState } = await import('../../Utils/use-sqlite-auth-state')

const drivers: Array<'better-sqlite3' | 'node:sqlite'> =
	Number(process.versions.node.split('.')[0]) >= 22 ? ['better-sqlite3', 'node:sqlite'] : ['better-sqlite3']

const payload = (text: string): Uint8Array => {
	const body = proto.Message.encode(proto.Message.create({ conversation: text })).finish()
	const padded = new Uint8Array(body.length + 1)
	padded.set(body)
	padded[body.length] = 1
	return padded
}

const silentLogger = () => {
	const logger: Record<string, unknown> = { level: 'silent' }
	for (const level of ['trace', 'debug', 'info', 'warn', 'error', 'fatal']) logger[level] = () => {}

	logger.child = () => logger
	return logger
}

const waitForTrue = async (predicate: () => boolean, timeoutMs = 10000) => {
	const startedAt = Date.now()
	while (!predicate()) {
		if (Date.now() - startedAt > timeoutMs) throw new Error('timed out waiting')
		await new Promise(resolve => setTimeout(resolve, 5))
	}
}

const isOwn = (jid: string) => [ME_PN, ME_LID].some(own => jid.split('@')[0]!.split(':')[0] === own.split('@')[0])
const mixesOwnIdentity = (a: string, b: string) => isOwn(a) !== isOwn(b)

const run = async (driver: 'better-sqlite3' | 'node:sqlite', stanzas: BinaryNode[], ownMappingKnown = true) => {
	const database = await openSqliteDatabase(':memory:', undefined, { driver })
	const auth = await useSqliteAuthState({ dbPath: ':memory:', database })
	const logger = silentLogger()
	const socket = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth: {
			creds: { ...initAuthCreds(), me: { id: ME_PN, name: 'own identity', lid: ME_LID } },
			keys: makeCacheableSignalKeyStore(auth.state.keys, logger as never)
		},
		fireInitQueries: false,
		logger
	} as never)
	const client = clients.at(-1)!
	socket.signalRepository.decryptMessage = (async () => payload('self-sync')) as never
	socket.signalRepository.decryptGroupMessage = (async () => payload('group')) as never
	const lidMapping = socket.signalRepository.lidMapping
	// The peer is known locally; our own pair is known on any account that already stored it.
	await lidMapping.storeLIDPNMappings([
		...(ownMappingKnown ? [{ lid: ME_LID, pn: ME_PN }] : []),
		{ lid: PEER_LID, pn: PEER_PN }
	])
	const stored: Array<{ lid: string; pn: string }> = []
	const store = lidMapping.storeLIDPNMappings.bind(lidMapping)
	lidMapping.storeLIDPNMappings = (async (pairs: Array<{ lid: string; pn: string }>) => {
		stored.push(...pairs)
		return store(pairs)
	}) as never
	const migrations: Array<[string, string]> = []
	const migrate = socket.signalRepository.migrateSession.bind(socket.signalRepository)
	socket.signalRepository.migrateSession = (async (from: string, to: string) => {
		migrations.push([from, to])
		return migrate(from, to)
	}) as never
	const keys = new Map<string, WAMessageKey>()
	socket.ev.on('messages.upsert', ({ messages }: { messages: WAMessage[] }) => {
		for (const message of messages) keys.set(message.key.id!, message.key)
	})
	try {
		for (const stanza of stanzas) {
			client.emit('CB:message', stanza)
			await waitForTrue(() => client.sentNodes.some(node => node.tag === 'ack' && node.attrs.id === stanza.attrs.id))
			await waitForTrue(() => keys.has(stanza.attrs.id!))
		}

		return {
			stored,
			migrations,
			keys,
			after: {
				pnForMeLid: await lidMapping.getKnownPNForLID(ME_LID),
				pnForPeerLid: await lidMapping.getKnownPNForLID(PEER_LID),
				lidForMePn: await lidMapping.getKnownLIDForPN(ME_PN),
				lidForPeerPn: await lidMapping.getKnownLIDForPN(PEER_PN)
			}
		}
	} finally {
		await socket.end(new Error('test complete'))
		socket.ev.destroy()
		auth.close()
		database.close()
	}
}

// LID-addressed copy to a username-only contact: no peer_recipient_pn, our own sender_pn.
const lidSelfSyncWithoutPeerPn = (): BinaryNode => ({
	tag: 'message',
	attrs: {
		id: 'OWN-ALIAS-LID',
		from: ME_LID_DEVICE,
		recipient: PEER_LID,
		peer_recipient_username: 'peeruser',
		sender_pn: ME_PN,
		addressing_mode: 'lid',
		type: 'text',
		t: '1789500000'
	},
	content: [{ tag: 'enc', attrs: { type: 'msg' }, content: payload('a') }]
})

// PN-addressed copy carrying our own LID as the sender alias.
const pnSelfSyncWithOwnSenderLid = (): BinaryNode => ({
	tag: 'message',
	attrs: {
		id: 'OWN-ALIAS-PN',
		from: ME_PN_DEVICE,
		recipient: PEER_PN,
		sender_lid: ME_LID,
		addressing_mode: 'pn',
		type: 'text',
		t: '1789500001'
	},
	content: [{ tag: 'enc', attrs: { type: 'msg' }, content: payload('b') }]
})

// PN-addressed copy whose only LID hint is the peer's: the Signal author is still us.
const pnSelfSyncWithPeerLidOnly = (): BinaryNode => ({
	tag: 'message',
	attrs: {
		id: 'OWN-ALIAS-PN-PEERLID',
		from: ME_PN_DEVICE,
		recipient: PEER_PN,
		peer_recipient_lid: PEER_LID,
		addressing_mode: 'pn',
		type: 'text',
		t: '1789500002'
	},
	content: [{ tag: 'enc', attrs: { type: 'msg' }, content: payload('c') }]
})

const groupFromPeerWithoutHint = (): BinaryNode => ({
	tag: 'message',
	attrs: {
		id: 'OWN-ALIAS-GROUP',
		from: '120363000000000077@g.us',
		participant: PEER_LID,
		addressing_mode: 'lid',
		type: 'text',
		t: '1789500003'
	},
	content: [{ tag: 'enc', attrs: { type: 'skmsg' }, content: payload('g') }]
})

const expectNoMixedPair = (result: Awaited<ReturnType<typeof run>>, ownMappingKnown = true) => {
	expect(result.stored.filter(pair => mixesOwnIdentity(pair.lid, pair.pn))).toEqual([])
	expect(result.migrations.filter(([from, to]) => mixesOwnIdentity(from, to))).toEqual([])
	expect(result.after).toEqual({
		pnForMeLid: ownMappingKnown ? ME_PN : null,
		pnForPeerLid: PEER_PN,
		lidForMePn: ownMappingKnown ? ME_LID : null,
		lidForPeerPn: PEER_LID
	})
}

describe('self-sync aliases never mix our own identity with the peer (R1-01)', () => {
	afterAll(() => {
		clients.length = 0
	})

	it.each(drivers)(
		'%s: LID self-sync without peer_recipient_pn stays in the peer chat',
		async driver => {
			const result = await run(driver, [lidSelfSyncWithoutPeerPn(), groupFromPeerWithoutHint()])
			expectNoMixedPair(result)
			const key = result.keys.get('OWN-ALIAS-LID')!
			expect(key.fromMe).toBe(true)
			expect(key.remoteJid).toBe(PEER_PN)
			expect([undefined, PEER_LID, PEER_PN]).toContain(key.remoteJidAlt)
			// A later group message from the peer is still attributed to the peer.
			expect(result.keys.get('OWN-ALIAS-GROUP')!.participant).toBe(PEER_PN)
		},
		30000
	)

	it.each(drivers)(
		'%s: PN self-sync with our own sender_lid stays in the peer chat',
		async driver => {
			const result = await run(driver, [pnSelfSyncWithOwnSenderLid(), groupFromPeerWithoutHint()])
			expectNoMixedPair(result)
			const key = result.keys.get('OWN-ALIAS-PN')!
			expect(key.remoteJid).toBe(PEER_PN)
			expect([undefined, PEER_LID]).toContain(key.remoteJidAlt)
			expect(result.keys.get('OWN-ALIAS-GROUP')!.participant).toBe(PEER_PN)
		},
		30000
	)

	it.each(drivers.flatMap(driver => [true, false].map(own => [driver, own] as const)))(
		'%s: the peer LID of a PN self-sync is the chat alias, never our sender alias (own mapping known: %s)',
		async (driver, ownMappingKnown) => {
			const result = await run(driver, [pnSelfSyncWithPeerLidOnly()], ownMappingKnown)
			expectNoMixedPair(result, ownMappingKnown)
			const key = result.keys.get('OWN-ALIAS-PN-PEERLID')!
			expect(key.remoteJid).toBe(PEER_PN)
			expect(key.remoteJidAlt).toBe(PEER_LID)
		},
		30000
	)
})
