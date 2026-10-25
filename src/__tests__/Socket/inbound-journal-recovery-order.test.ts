import { jest } from '@jest/globals'
import { createHash } from 'crypto'
import { proto } from '../../../WAProto/index.js'
import { DEFAULT_CONNECTION_CONFIG, NOISE_WA_HEADER, WABA_CLIENT_APP_ID } from '../../Defaults'
import type { KeyPair, NativeAndroidTransportConfig, SignalKeyStore, WAMessage } from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import { Curve } from '../../Utils/crypto'
import {
	type InboundDecryptJournalEntry,
	inboundDecryptJournalKey,
	inboundJournalSourceChat
} from '../../Utils/inbound-decrypt-journal'
import type { BinaryNode } from '../../WABinary'
import { decodeBinaryNode } from '../../WABinary'

/**
 * Receive-path ordering of the atomic inbound journal, over the real SQLite
 * backend in every driver. Rows are written in the production shape (envelope,
 * persisted source chat, the account binding of the socket that decrypted them).
 */

type FakeSocketClient = { sentNodes: BinaryNode[]; emit(event: string, payload?: unknown): boolean }

const ME_PN = '5511999999999@s.whatsapp.net'
const ME_LID = '1029384756@lid'
const X_LID = '207421150646274@lid'
const X_PN = '5515991426667@s.whatsapp.net'
const Y_LID = '207421150646275@lid'
const Y_PN = '5515991426668@s.whatsapp.net'
const Z_LID = '207421150646276@lid'
const Z_PN = '5515991426669@s.whatsapp.net'
const W_LID = '207421150646277@lid'
const W_PN = '5515991426670@s.whatsapp.net'

const globalClients = globalThis as typeof globalThis & { __journalOrderClients?: FakeSocketClient[] }
globalClients.__journalOrderClients ??= []
const clients = globalClients.__journalOrderClients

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
const backendModule = (await import('../../Utils/multi-db-sqlite/inbound-decrypt-journal-backend')) as Record<
	string,
	unknown
>
const { InboundDecryptJournalBackend } = await import('../../Utils/multi-db-sqlite/inbound-decrypt-journal-backend')
const upgradeJournal = (backendModule.upgradeInboundJournalSchema ?? backendModule.upgradeInboundJournalChatGuard) as (
	db: unknown
) => void

const drivers: Array<'better-sqlite3' | 'node:sqlite'> =
	Number(process.versions.node.split('.')[0]) >= 22 ? ['better-sqlite3', 'node:sqlite'] : ['better-sqlite3']

// One account identity, reused by every socket of that account (as reconnects do).
const ACCOUNT: KeyPair = Curve.generateKeyPair()
const OTHER_ACCOUNT: KeyPair = Curve.generateKeyPair()
const accountKeyOf = (identity: KeyPair) => createHash('sha256').update(identity.public).digest('hex')
const credsFor = (identity: KeyPair = ACCOUNT) => ({
	...initAuthCreds(),
	signedIdentityKey: identity,
	me: { id: ME_PN, name: 'journal order', lid: ME_LID }
})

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

const ticks = async (n = 200) => {
	for (let i = 0; i < n; i++) await new Promise(resolve => setImmediate(resolve))
}

const ackFor = (client: FakeSocketClient, id: string) =>
	client.sentNodes.filter(node => node.tag === 'ack' && node.attrs.id === id)

/** lid-mapping rows exactly as LIDMappingStore persists them. */
const lidPairs = (...pairs: Array<[string, string]>): Record<string, string> =>
	Object.fromEntries(
		pairs.flatMap(([lid, pn]) => {
			const lidUser = lid.split('@')[0]!
			const pnUser = pn.split('@')[0]!
			return [
				[pnUser, lidUser],
				[`${lidUser}_reverse`, pnUser]
			]
		})
	)

type Db = Awaited<ReturnType<typeof openSqliteDatabase>>
type Journal = InstanceType<typeof InboundDecryptJournalBackend>

const V10_TABLE = `CREATE TABLE inbound_decrypt_journal (
	journal_key TEXT PRIMARY KEY, stanza_id TEXT NOT NULL, chat_jid TEXT, sender_jid TEXT,
	e2e_type TEXT NOT NULL, plaintext BLOB NOT NULL, create_time_ms INTEGER NOT NULL,
	stanza_json TEXT, atomic_commit INTEGER NOT NULL DEFAULT 0,
	retry_attempts INTEGER NOT NULL DEFAULT 0, last_attempt_ms INTEGER NOT NULL DEFAULT 0
)`

const openJournal = async (driver: 'better-sqlite3' | 'node:sqlite', shape: 'current' | 'v6' = 'current') => {
	const db = await openSqliteDatabase(':memory:', undefined, { driver })
	if (shape === 'v6') {
		db.exec(`CREATE TABLE inbound_decrypt_journal (
			journal_key TEXT PRIMARY KEY, stanza_id TEXT NOT NULL, chat_jid TEXT, sender_jid TEXT,
			e2e_type TEXT NOT NULL, plaintext BLOB NOT NULL, create_time_ms INTEGER NOT NULL,
			stanza_json TEXT, atomic_commit INTEGER NOT NULL DEFAULT 0
		)`)
	} else {
		db.exec(V10_TABLE)
		db.exec('CREATE INDEX inbound_decrypt_journal_time_idx ON inbound_decrypt_journal (create_time_ms)')
		upgradeJournal(db)
	}

	return { db, journal: new InboundDecryptJournalBackend(db as never) }
}

const dm = (id: string, from: string, alt: string, extra: Record<string, string> = {}): BinaryNode => ({
	tag: 'message',
	attrs: {
		id,
		from,
		...(from.endsWith('@lid')
			? { sender_pn: alt, addressing_mode: 'lid' }
			: { sender_lid: alt, addressing_mode: 'pn' }),
		type: 'text',
		t: '1789500001',
		...extra
	},
	content: [{ tag: 'enc', attrs: { type: 'msg' }, content: payload(id) }]
})

/** The write-time statement, prepared once per connection (a prepare costs about 1.2 ms, the row 0.1 ms). */
const setTimeStatements = new WeakMap<Db, ReturnType<Db['prepare']>>()

/**
 * A committed row as decode-wa-message stages it, bound to `account`: chat_jid is
 * the envelope's source chat (the sender of a DM, the recipient of a self-sync
 * copy, the group of a member's stanza), sender_jid its Signal author.
 */
const putRow = (
	db: Db,
	journal: Journal,
	stanza: BinaryNode,
	{ timeMs, account = ACCOUNT }: { timeMs?: number; account?: KeyPair | null } = {}
) => {
	const enc = (stanza.content as BinaryNode[]).find(node => node.tag === 'enc')!
	const key = inboundDecryptJournalKey(stanza.attrs.id!, enc.content as Uint8Array)
	const entry = {
		key,
		stanzaId: stanza.attrs.id!,
		chatJid: inboundJournalSourceChat(stanza.attrs, stanza.attrs.from),
		senderJid: stanza.attrs.participant ?? stanza.attrs.from,
		e2eType: enc.attrs.type ?? 'msg',
		plaintext: payload(stanza.attrs.id!),
		stanza,
		...(account ? { accountKey: accountKeyOf(account) } : {})
	} as InboundDecryptJournalEntry
	journal.putCommitted(entry)
	if (timeMs !== undefined) {
		let setTime = setTimeStatements.get(db)
		if (!setTime) {
			setTime = db.prepare('UPDATE inbound_decrypt_journal SET create_time_ms = ? WHERE journal_key = ?')
			setTimeStatements.set(db, setTime)
		}

		setTime.run(timeMs, key)
	}

	return key
}

const pendingIds = (db: Db) =>
	(
		db
			.prepare(
				'SELECT stanza_id FROM inbound_decrypt_journal WHERE stanza_json IS NOT NULL AND atomic_commit = 1 ORDER BY stanza_id'
			)
			.all() as Array<{ stanza_id: string }>
	).map(row => row.stanza_id)

type SocketOptions = {
	lidMappings?: Record<string, string>
	keysGet?: (type: string, ids: string[]) => Promise<Record<string, unknown>>
	identity?: KeyPair
	creds?: ReturnType<typeof credsFor>
	config?: Record<string, unknown>
}

const journalSocket = async (
	journal: Journal,
	admitMessage: (msg: WAMessage) => Promise<void>,
	{ lidMappings = {}, keysGet, identity, creds, config = {} }: SocketOptions = {}
) => {
	const logger = silentLogger()
	const keys = {
		get:
			keysGet ??
			(async (type: string, ids: string[]) =>
				type === 'lid-mapping'
					? Object.fromEntries(ids.filter(id => id in lidMappings).map(id => [id, lidMappings[id]]))
					: {}),
		set: async () => {},
		inboundDecryptPersistence: {
			journal,
			commit: async (_data: unknown, entries: readonly InboundDecryptJournalEntry[]) => {
				for (const entry of entries) journal.putCommitted(entry)
			}
		}
	} as unknown as SignalKeyStore
	const socket = makeWASocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth: { creds: creds ?? credsFor(identity), keys },
		fireInitQueries: false,
		logger,
		inboundDecryptJournalMode: 'atomic',
		admitMessage,
		...config
	} as never)
	socket.signalRepository.migrateSession = (async () => ({ migrated: 0, skipped: 0, total: 0 })) as never
	socket.signalRepository.lidMapping.storeLIDPNMappings = (async () => ({ stored: 0, skipped: 0, errors: 0 })) as never
	const decrypt = async ({
		ciphertext,
		msg,
		onDecrypted
	}: {
		ciphertext?: Uint8Array
		msg?: Uint8Array
		onDecrypted?: (value: Uint8Array) => Promise<void>
	}) =>
		socket.authState.keys.transaction(async () => {
			const plaintext = (ciphertext ?? msg)!
			await onDecrypted?.(plaintext)
			return plaintext
		}, 'journal-order-decrypt')
	socket.signalRepository.decryptMessage = decrypt as never
	socket.signalRepository.decryptGroupMessage = decrypt as never
	return { socket, client: clients.at(-1)! }
}

const endSocket = async (socket: { end(error?: Error): unknown; ev: { destroy(): void } }) => {
	await socket.end(new Error('test complete'))
	socket.ev.destroy()
}

const nativeDevice = {
	profileId: 'journal-order-fixture',
	manufacturer: 'fixture-manufacturer',
	device: 'fixture-device',
	osVersion: '15',
	osBuildNumber: 'fixture-build',
	phoneId: 'fixture-phone-id',
	deviceExpId: 'fixture-device-exp-id',
	mcc: '724',
	mnc: '05',
	localeLanguageIso6391: 'pt',
	localeCountryIso31661Alpha2: 'BR',
	deviceBoard: 'fixture-board',
	deviceModelType: 'fixture-model',
	yearClass: 2024,
	memClass: 8192,
	oc: false
}
const nativeAndroid: NativeAndroidTransportConfig = {
	enabled: true,
	appVariant: 'business',
	appVersion: [2, 26, 27, 83],
	historySync: {
		fullSyncDaysLimit: 365,
		fullSyncSizeMbLimit: 4096,
		thumbnailSyncDaysLimit: 30,
		supportGroupHistory: false,
		onDemandReady: true,
		supportHatchHistory: false,
		supportedBotChannelFbids: ['1807055946647696']
	},
	attestationProvider: async () => ({
		keyAttestation: Buffer.from([1]),
		gpia: Buffer.alloc(0),
		clientAppId: WABA_CLIENT_APP_ID
	}),
	device: nativeDevice
}

/** A registration-seeded primary: `connection: open` waits for its active-mode IQ answer. */
const seededPrimarySocket = (journal: Journal, admitMessage: (msg: WAMessage) => Promise<void>) =>
	journalSocket(journal, admitMessage, {
		creds: {
			...credsFor(),
			registered: true,
			nativeAndroidIdentity: {
				schemaVersion: 1,
				profile: 'native_android',
				device: nativeDevice,
				registrationSeeded: true
			}
		} as ReturnType<typeof credsFor>,
		config: { transportProfile: 'native_android', nativeAndroid }
	})

const activeModeIq = (client: FakeSocketClient) =>
	client.sentNodes.find(
		node =>
			node.tag === 'iq' &&
			node.attrs.xmlns === 'passive' &&
			Array.isArray(node.content) &&
			node.content.some(child => child.tag === 'active')
	)

describe('atomic inbound journal receive order', () => {
	afterAll(() => {
		clients.length = 0
	})

	it.each(drivers)(
		'%s: a stuck recovered chat never blocks the offline drain of another chat (R1-02)',
		async driver => {
			const { db, journal } = await openJournal(driver)
			putRow(db, journal, dm('A:Y-recovered', Y_LID, Y_PN))
			let releaseY: (() => void) | undefined
			const admitted: string[] = []
			const { socket, client } = await journalSocket(journal, async msg => {
				admitted.push(msg.key.id!)
				if (msg.key.id === 'A:Y-recovered') await new Promise<void>(resolve => (releaseY = resolve))
			})
			try {
				socket.ev.emit('connection.update', { connection: 'open' })
				await waitForTrue(() => admitted.includes('A:Y-recovered'))
				client.emit('CB:message', dm('B:Y-offline', Y_LID, Y_PN, { offline: '1' }))
				client.emit('CB:message', dm('C:Z-offline', Z_LID, Z_PN, { offline: '1' }))
				// Z is another conversation: the sequential offline drain must reach it.
				await waitForTrue(() => admitted.includes('C:Z-offline'), 3000)
				await waitForTrue(() => ackFor(client, 'C:Z-offline').length > 0)
				expect(ackFor(client, 'C:Z-offline')[0]!.attrs.error).toBeUndefined()
				// Y still waits for its older recovered row.
				expect(admitted).not.toContain('B:Y-offline')
				releaseY!()
				await waitForTrue(() => admitted.includes('B:Y-offline'))
				expect(admitted.indexOf('A:Y-recovered')).toBeLessThan(admitted.indexOf('B:Y-offline'))
			} finally {
				releaseY?.()
				await endSocket(socket)
				db.close()
			}
		},
		60000
	)

	it.each(drivers)(
		'%s: teardown is bounded while a recovered admission hangs behind an offline node (R1-02)',
		async driver => {
			const { db, journal } = await openJournal(driver)
			putRow(db, journal, dm('A:Y-recovered', Y_LID, Y_PN))
			const admitted: string[] = []
			const { socket, client } = await journalSocket(journal, async msg => {
				admitted.push(msg.key.id!)
				if (msg.key.id === 'A:Y-recovered') await new Promise<void>(() => {})
			})
			socket.ev.emit('connection.update', { connection: 'open' })
			await waitForTrue(() => admitted.includes('A:Y-recovered'))
			client.emit('CB:message', dm('B:Y-offline', Y_LID, Y_PN, { offline: '1' }))
			await ticks(100)
			const startedAt = Date.now()
			let ended = false
			void Promise.resolve(socket.end(new Error('teardown under a hung admission'))).then(() => (ended = true))
			await waitForTrue(() => ended, 25000).catch(() => {})
			const elapsed = Date.now() - startedAt
			socket.ev.destroy()
			db.close()
			expect(ended).toBe(true)
			// The inbound drain bound (15 s) plus scheduling slack.
			expect(elapsed).toBeLessThan(20000)
			expect(admitted).not.toContain('B:Y-offline')
		},
		60000
	)

	it.each(drivers)(
		'%s: a newer row never overtakes an older pending row of its chat across passes (R1-03)',
		async driver => {
			const { db, journal } = await openJournal(driver)
			putRow(db, journal, dm('A:X-older', X_LID, X_PN), { timeMs: 1_000 })
			putRow(db, journal, dm('B:X-newer', X_LID, X_PN), { timeMs: 2_000 })
			const order: string[] = []
			let rejectOlder = true
			const admit = async (msg: WAMessage) => {
				if (msg.key.id === 'A:X-older' && rejectOlder) throw new Error('consumer rejects older X')
				order.push(msg.key.id!)
			}

			try {
				for (let pass = 1; pass <= 4; pass++) {
					if (pass === 3) rejectOlder = false
					const { socket } = await journalSocket(journal, admit, { config: { inboundDecryptJournalRecoveryLimit: 1 } })
					socket.ev.emit('connection.update', { connection: 'open' })
					await ticks(300)
					await new Promise(resolve => setTimeout(resolve, 200))
					await endSocket(socket)
					// Invariant after every pass: the newer row is admitted only after the older one.
					if (order.includes('B:X-newer')) expect(order.indexOf('A:X-older')).toBeGreaterThanOrEqual(0)
					if (pendingIds(db).includes('A:X-older')) expect(order).not.toContain('B:X-newer')
				}

				expect(order).toEqual(['A:X-older', 'B:X-newer'])
				expect(pendingIds(db)).toEqual([])
			} finally {
				db.close()
			}
		},
		60000
	)

	it.each(drivers)(
		'%s: the 256-row quota never admits a newer row of a chat whose older row is pending (R1-03)',
		async driver => {
			const { db, journal } = await openJournal(driver)
			putRow(db, journal, dm('A:X-older', X_LID, X_PN), { timeMs: 1_000 })
			for (let i = 0; i < 255; i++)
				putRow(db, journal, dm(`B${String(i).padStart(3, '0')}`, Y_LID, Y_PN), { timeMs: 1_500 })
			putRow(db, journal, dm('C:X-newer', X_LID, X_PN), { timeMs: 2_000 })
			const order: string[] = []
			const admit = async (msg: WAMessage) => {
				if (msg.key.id === 'A:X-older') throw new Error('consumer rejects older X')
				order.push(msg.key.id!)
			}

			const pass = async () => {
				const { socket } = await journalSocket(journal, admit)
				socket.ev.emit('connection.update', { connection: 'open' })
				await ticks(400)
				await new Promise(resolve => setTimeout(resolve, 300))
				await endSocket(socket)
			}

			try {
				await pass()
				for (let i = 0; i < 300; i++)
					putRow(db, journal, dm(`D${String(i).padStart(3, '0')}`, W_LID, W_PN), { timeMs: 3_000 })
				await pass()
				expect(order).not.toContain('C:X-newer')
				expect(pendingIds(db)).toEqual(expect.arrayContaining(['A:X-older', 'C:X-newer']))
				// Other chats kept making progress around the held one.
				expect(order.filter(id => id.startsWith('B'))).toHaveLength(255)
				expect(order.some(id => id.startsWith('D'))).toBe(true)
			} finally {
				db.close()
			}
		},
		120000
	)

	it.each(drivers)(
		'%s: a newer PN-addressed row waits for an older LID-addressed row of the same chat (R1-03)',
		async driver => {
			const { db, journal } = await openJournal(driver)
			putRow(db, journal, dm('A:X-older-lid', X_LID, X_PN), { timeMs: 1_000 })
			putRow(db, journal, dm('B:X-newer-pn', X_PN, X_LID), { timeMs: 2_000 })
			const order: string[] = []
			let rejectOlder = true
			const admit = async (msg: WAMessage) => {
				if (msg.key.id === 'A:X-older-lid' && rejectOlder) throw new Error('consumer rejects older X')
				order.push(msg.key.id!)
			}

			try {
				for (let pass = 1; pass <= 3; pass++) {
					if (pass === 3) rejectOlder = false
					const { socket } = await journalSocket(journal, admit, {
						lidMappings: lidPairs([X_LID, X_PN]),
						config: { inboundDecryptJournalRecoveryLimit: 1 }
					})
					socket.ev.emit('connection.update', { connection: 'open' })
					await ticks(300)
					await new Promise(resolve => setTimeout(resolve, 200))
					await endSocket(socket)
					if (pendingIds(db).includes('A:X-older-lid')) expect(order).not.toContain('B:X-newer-pn')
				}

				expect(order[0]).toBe('A:X-older-lid')
			} finally {
				db.close()
			}
		},
		60000
	)

	it.each(drivers)(
		'%s: live arrival order survives a slow first alias lookup (R1-04)',
		async driver => {
			const { db, journal } = await openJournal(driver)
			let lidReads = 0
			const mappings = lidPairs([X_LID, X_PN])
			const keysGet = async (type: string, ids: string[]) => {
				if (type !== 'lid-mapping') return {}
				lidReads++
				if (lidReads === 1) await new Promise(resolve => setTimeout(resolve, 30))
				return Object.fromEntries(ids.filter(id => id in mappings).map(id => [id, mappings[id]]))
			}

			const order: string[] = []
			const { socket, client } = await journalSocket(journal, async msg => void order.push(msg.key.id!), { keysGet })
			try {
				client.emit('CB:message', dm('M1-first', X_LID, X_PN))
				client.emit('CB:message', dm('M2-second', X_LID, X_PN))
				await waitForTrue(() => order.length === 2)
				expect(order).toEqual(['M1-first', 'M2-second'])
			} finally {
				await endSocket(socket)
				db.close()
			}
		},
		60000
	)

	it.each(drivers)(
		'%s: a failed journal delete after confirmation does not defer the chat (R1-05)',
		async driver => {
			const { db, journal } = await openJournal(driver)
			const realDelete = journal.delete.bind(journal)
			let failDeletes = 1
			journal.delete = (keys: string[]) => {
				if (failDeletes-- > 0) throw new Error('SQLITE_BUSY: database is locked')
				return realDelete(keys)
			}

			const admitted: string[] = []
			const { socket, client } = await journalSocket(journal, async msg => void admitted.push(msg.key.id!))
			try {
				for (const id of ['M1', 'M2', 'M3']) {
					client.emit('CB:message', dm(id, X_LID, X_PN))
					await waitForTrue(() => ackFor(client, id).length > 0)
				}

				expect(['M1', 'M2', 'M3'].map(id => ackFor(client, id)[0]!.attrs.error ?? 'ok')).toEqual(['ok', 'ok', 'ok'])
				expect(admitted).toEqual(['M1', 'M2', 'M3'])
			} finally {
				await endSocket(socket)
				db.close()
			}
		},
		60000
	)

	it.each(drivers)(
		'%s: live work between login success and connection open waits for recovery (R1-07a)',
		async driver => {
			const { db, journal } = await openJournal(driver)
			// Older than the live guard window: only the recovery task keeps its order.
			putRow(db, journal, dm('A:X-old', X_LID, X_PN), { timeMs: Date.now() - 10 * 60_000 })
			const admitted: string[] = []
			const { socket, client } = await seededPrimarySocket(journal, async msg => void admitted.push(msg.key.id!))
			const opened: string[] = []
			socket.ev.on('connection.update', ({ connection }) => connection && opened.push(connection))
			try {
				client.emit('CB:success', { tag: 'success', attrs: { lid: ME_LID } })
				await waitForTrue(() => !!activeModeIq(client))
				expect(opened).not.toContain('open')
				client.emit('CB:message', dm('B:X-live', X_LID, X_PN))
				await ticks(200)
				await new Promise(resolve => setTimeout(resolve, 100))
				expect(admitted).toEqual([])
				const iq = activeModeIq(client)!
				client.emit(`TAG:${iq.attrs.id}`, {
					tag: 'iq',
					attrs: { id: iq.attrs.id!, type: 'result', from: 's.whatsapp.net' }
				})
				await waitForTrue(() => admitted.length === 2)
				expect(opened).toContain('open')
				expect(admitted).toEqual(['A:X-old', 'B:X-live'])
			} finally {
				await endSocket(socket)
				db.close()
			}
		},
		60000
	)

	it.each(drivers)(
		'%s: teardown before connection open releases live work waiting for recovery (R1-07a)',
		async driver => {
			const { db, journal } = await openJournal(driver)
			putRow(db, journal, dm('A:X-old', X_LID, X_PN), { timeMs: Date.now() - 10 * 60_000 })
			const admitted: string[] = []
			const { socket, client } = await seededPrimarySocket(journal, async msg => void admitted.push(msg.key.id!))
			client.emit('CB:success', { tag: 'success', attrs: { lid: ME_LID } })
			await waitForTrue(() => !!activeModeIq(client))
			client.emit('CB:message', dm('B:X-live', X_LID, X_PN))
			await ticks(100)
			const startedAt = Date.now()
			await endSocket(socket)
			expect(Date.now() - startedAt).toBeLessThan(5000)
			await ticks(100)
			// Nothing was confirmed: the server redelivers it to the next socket.
			expect(admitted).toEqual([])
			expect(ackFor(client, 'B:X-live')).toEqual([])
			expect(pendingIds(db)).toEqual(['A:X-old'])
			db.close()
		},
		60000
	)

	it.each(drivers)(
		'%s: one corrupt legacy row never aborts the legacy recovery pass (R1-07c)',
		async driver => {
			const { db, journal } = await openJournal(driver, 'v6')
			putRow(db, journal, dm('A:X-corrupt', X_LID, X_PN), { timeMs: 1_000 })
			putRow(db, journal, dm('B:Z-good', Z_LID, Z_PN), { timeMs: 2_000 })
			db.exec("UPDATE inbound_decrypt_journal SET stanza_json = '{broken' WHERE stanza_id = 'A:X-corrupt'")
			const admitted: string[] = []
			const { socket } = await journalSocket(journal, async msg => void admitted.push(msg.key.id!))
			try {
				socket.ev.emit('connection.update', { connection: 'open' })
				await waitForTrue(() => admitted.includes('B:Z-good'), 3000)
				expect(admitted).toEqual(['B:Z-good'])
				// The unreadable row is retained as evidence.
				expect(pendingIds(db)).toEqual(['A:X-corrupt'])
			} finally {
				await endSocket(socket)
				db.close()
			}
		},
		60000
	)

	it.each(drivers)(
		'%s: a new socket never replays rows an earlier socket is still processing (R1-07d)',
		async driver => {
			const { db, journal } = await openJournal(driver)
			putRow(db, journal, dm('A:X-first', X_LID, X_PN), { timeMs: 1_000 })
			putRow(db, journal, dm('B:X-second', X_LID, X_PN), { timeMs: 2_000 })
			let releaseFirst: (() => void) | undefined
			const firstSocketAdmitted: string[] = []
			const secondSocketAdmitted: string[] = []
			const first = await journalSocket(journal, async msg => {
				firstSocketAdmitted.push(msg.key.id!)
				if (msg.key.id === 'A:X-first') await new Promise<void>(resolve => (releaseFirst = resolve))
			})
			let second: Awaited<ReturnType<typeof journalSocket>> | undefined
			try {
				first.socket.ev.emit('connection.update', { connection: 'open' })
				await waitForTrue(() => firstSocketAdmitted.includes('A:X-first'))
				// What a reconnect sees when the previous socket's drain expired with this admission in flight.
				putRow(db, journal, dm('C:Z-later', Z_LID, Z_PN), { timeMs: 3_000 })
				second = await journalSocket(journal, async msg => void secondSocketAdmitted.push(msg.key.id!))
				second.socket.ev.emit('connection.update', { connection: 'open' })
				await waitForTrue(() => secondSocketAdmitted.includes('C:Z-later'), 3000)
				await ticks(200)
				expect(secondSocketAdmitted).toEqual(['C:Z-later'])
				releaseFirst!()
				await waitForTrue(() => firstSocketAdmitted.includes('B:X-second'))
				expect(firstSocketAdmitted).toEqual(['A:X-first', 'B:X-second'])
			} finally {
				releaseFirst?.()
				await endSocket(first.socket)
				if (second) await endSocket(second.socket)
				db.close()
			}
		},
		60000
	)

	it.each(drivers)(
		'%s: rows of another account are never replayed nor block live work (R4-05)',
		async driver => {
			const { db, journal } = await openJournal(driver)
			putRow(db, journal, dm('A:X-other-account', X_LID, X_PN), { account: OTHER_ACCOUNT })
			putRow(db, journal, dm('B:Y-unbound', Y_LID, Y_PN), { account: null })
			putRow(db, journal, dm('C:Z-own', Z_LID, Z_PN))
			const admitted: string[] = []
			const { socket, client } = await journalSocket(journal, async msg => void admitted.push(msg.key.id!))
			try {
				socket.ev.emit('connection.update', { connection: 'open' })
				await waitForTrue(() => admitted.includes('C:Z-own'))
				client.emit('CB:message', dm('D:X-live', X_LID, X_PN))
				await waitForTrue(() => ackFor(client, 'D:X-live').length > 0)
				await ticks(200)
				expect(ackFor(client, 'D:X-live')[0]!.attrs.error).toBeUndefined()
				expect(admitted).toEqual(['C:Z-own', 'D:X-live'])
				// Retained, not deleted.
				expect(
					(
						db.prepare('SELECT stanza_id FROM inbound_decrypt_journal ORDER BY stanza_id').all() as Array<{
							stanza_id: string
						}>
					).map(row => row.stanza_id)
				).toEqual(['A:X-other-account', 'B:Y-unbound'])
			} finally {
				await endSocket(socket)
				db.close()
			}
		},
		60000
	)

	it.each(drivers)(
		'%s: atomic sockets age-prune rows that can never be recovered locally (R4-03, R1-06)',
		async driver => {
			const { db, journal } = await openJournal(driver)
			const old = Date.now() - 40 * 24 * 60 * 60_000
			const setTime = (key: string) =>
				db.prepare('UPDATE inbound_decrypt_journal SET create_time_ms = ? WHERE journal_key = ?').run(old, key)
			// Develop-era row: plaintext without an envelope (server-redelivery fallback only).
			journal.put({ key: 'L:legacy', stanzaId: 'L', chatJid: X_LID, e2eType: 'msg', plaintext: payload('legacy') })
			setTime('L:legacy')
			const pending = putRow(db, journal, dm('P:pending', Y_LID, Y_PN), { timeMs: old })
			const released = putRow(db, journal, dm('R:released', Z_LID, Z_PN), { timeMs: old })
			journal.releasePendingGuard(['' + released])
			const recentReleased = putRow(db, journal, dm('S:released-recent', W_LID, W_PN))
			journal.releasePendingGuard([recentReleased])
			const { socket } = await journalSocket(journal, async () => {}, {
				config: { inboundDecryptJournalRecoveryLimit: 0 }
			})
			try {
				await waitForTrue(() => !journal.get('L:legacy'), 3000)
				await waitForTrue(() => !journal.get(released), 3000)
				expect(journal.get(pending)).toBeDefined()
				expect(journal.get(recentReleased)).toBeDefined()
			} finally {
				await endSocket(socket)
				db.close()
			}
		},
		60000
	)
})

/** A copy of our own message sent from the phone (device 2) to `recipient`. */
const selfSync = (id: string, recipient: string, hints: Record<string, string> = {}): BinaryNode => ({
	tag: 'message',
	attrs: {
		id,
		from: '5511999999999:2@s.whatsapp.net',
		recipient,
		addressing_mode: recipient.endsWith('@lid') ? 'lid' : 'pn',
		type: 'text',
		t: '1789500001',
		...hints
	},
	content: [{ tag: 'enc', attrs: { type: 'msg' }, content: payload(id) }]
})

/** A DM whose envelope declares no alias of its sender. */
const bareDm = (id: string, from: string): BinaryNode => ({
	tag: 'message',
	attrs: { id, from, type: 'text', t: '1789500001' },
	content: [{ tag: 'enc', attrs: { type: 'msg' }, content: payload(id) }]
})

const retryOf = (db: Db, id: string) =>
	db.prepare('SELECT retry_attempts, guard_released FROM inbound_decrypt_journal WHERE stanza_id = ?').get(id) as
		| { retry_attempts: number; guard_released: number }
		| undefined

/**
 * A logger counting the claimed rows a recovery pass leaves unattempted: held for
 * the pass, or skipped behind a held or failed row of their chat.
 */
const unattemptedRows = () => {
	let count = 0
	const logger = silentLogger()
	const counting = (_details: unknown, message?: string) => {
		if (
			message?.startsWith('inbound journal row held for this pass') ||
			message === 'inbound journal row skipped behind a held or failed row of its chat'
		) {
			count++
		}
	}

	logger.info = counting
	logger.debug = counting
	return { logger, unattempted: () => count }
}

/** Runs recovery passes, one socket each, until nothing is pending or `maxPasses` ran. */
const drainPasses = async (
	db: Db,
	journal: Journal,
	order: string[],
	{ maxPasses, limit, lidMappings }: { maxPasses: number; limit: number; lidMappings?: Record<string, string> },
	afterPass?: (pass: number) => void
) => {
	let passes = 0
	while (pendingIds(db).length && passes < maxPasses) {
		passes++
		const before = order.length
		const expected = Math.min(pendingIds(db).length, limit)
		// Every claimed row of these passes is admitted, or left unattempted for the pass.
		const { logger, unattempted } = unattemptedRows()
		const { socket } = await journalSocket(journal, async msg => void order.push(msg.key.id!), {
			lidMappings,
			config: { inboundDecryptJournalRecoveryLimit: limit, logger }
		})
		socket.ev.emit('connection.update', { connection: 'open' })
		// Until the pass handled its whole budget, or stopped making progress.
		let seen = -1
		let quietSince = Date.now()
		while (order.length - before + unattempted() < expected && Date.now() - quietSince < 1500) {
			if (order.length + unattempted() !== seen) {
				seen = order.length + unattempted()
				quietSince = Date.now()
			}

			await new Promise(resolve => setTimeout(resolve, 20))
		}

		await ticks(200)
		await endSocket(socket)
		afterPass?.(passes)
	}

	return passes
}

describe('atomic inbound journal receive order, round 9', () => {
	afterAll(() => {
		clients.length = 0
	})

	it.each(drivers)(
		'%s: a mixed PN/LID backlog of one conversation drains past the quota in bounded passes (R9-R1-01)',
		async driver => {
			const { db, journal } = await openJournal(driver)
			const inserted: string[] = []
			for (let i = 0; i < 300; i++) {
				const lid = `L${String(i).padStart(4, '0')}`
				const pn = `P${String(i).padStart(4, '0')}`
				putRow(db, journal, dm(lid, X_LID, X_PN), { timeMs: 10_000 + 2 * i })
				putRow(db, journal, selfSync(pn, X_PN, { peer_recipient_lid: X_LID }), { timeMs: 10_001 + 2 * i })
				inserted.push(lid, pn)
			}

			const order: string[] = []
			try {
				const passes = await drainPasses(db, journal, order, { maxPasses: 4, limit: 256 })
				expect(pendingIds(db)).toEqual([])
				// 600 rows, 256 per pass: every pass takes a full insertion-order prefix.
				expect(passes).toBe(3)
				expect(order).toEqual(inserted)
			} finally {
				db.close()
			}
		},
		240000
	)

	it.each(drivers)(
		'%s: rows linked only by a local mapping are held without a charge, then drain together (R9-R1-01)',
		async driver => {
			const { db, journal } = await openJournal(driver)
			const inserted: string[] = []
			for (let i = 0; i < 150; i++) {
				const lid = `L${String(i).padStart(4, '0')}`
				const pn = `P${String(i).padStart(4, '0')}`
				putRow(db, journal, bareDm(lid, X_LID), { timeMs: 10_000 + 2 * i })
				putRow(db, journal, bareDm(pn, X_PN), { timeMs: 10_001 + 2 * i })
				inserted.push(lid, pn)
			}

			const order: string[] = []
			const afterFirst: Record<string, unknown> = {}
			try {
				const passes = await drainPasses(
					db,
					journal,
					order,
					{ maxPasses: 6, limit: 128, lidMappings: lidPairs([X_LID, X_PN]) },
					pass => {
						if (pass !== 1) return
						afterFirst.order = [...order]
						afterFirst.held = retryOf(db, 'L0001')
						afterFirst.lastHeld = retryOf(db, 'L0127')
						afterFirst.unclaimed = retryOf(db, 'P0000')
					}
				)
				// Pass 1 claimed only the LID rows; every row after L0000 waited for the
				// older PN rows outside the claim and kept its retry state.
				expect(afterFirst).toEqual({
					order: ['L0000'],
					held: { retry_attempts: 0, guard_released: 0 },
					lastHeld: { retry_attempts: 0, guard_released: 0 },
					unclaimed: { retry_attempts: 0, guard_released: 0 }
				})
				expect(pendingIds(db)).toEqual([])
				// One pass to learn the link, then full 128-row prefixes of the joined conversation.
				expect(passes).toBe(4)
				expect(order).toEqual(inserted)
			} finally {
				db.close()
			}
		},
		240000
	)

	it.each(drivers)(
		'%s: a PN row that declares its LID never overtakes an older PN row of its chat that declares none (R9-R1-01)',
		async driver => {
			const { db, journal } = await openJournal(driver)
			// The older row is claimed under its PN chat, the newer ones under the LID.
			putRow(db, journal, bareDm('A:X-pn-no-hint', X_PN), { timeMs: 1_000 })
			putRow(db, journal, dm('B:X-pn-declares-lid', X_PN, X_LID), { timeMs: 2_000 })
			putRow(db, journal, bareDm('C:X-lid', X_LID), { timeMs: 3_000 })
			const order: string[] = []
			let rejectOldest = true
			const admit = async (msg: WAMessage) => {
				if (msg.key.id === 'A:X-pn-no-hint' && rejectOldest) throw new Error('consumer rejects the oldest X row')
				order.push(msg.key.id!)
			}

			const retries: Array<number | undefined> = []
			try {
				for (let pass = 1; pass <= 5; pass++) {
					if (pass === 3) rejectOldest = false
					const { socket } = await journalSocket(journal, admit, { config: { inboundDecryptJournalRecoveryLimit: 1 } })
					socket.ev.emit('connection.update', { connection: 'open' })
					await ticks(300)
					await new Promise(resolve => setTimeout(resolve, 200))
					await endSocket(socket)
					if (pendingIds(db).includes('A:X-pn-no-hint')) expect(order).toEqual([])
					if (pass === 2) retries.push(retryOf(db, 'B:X-pn-declares-lid')?.retry_attempts)
				}

				// Pass 2 claimed only the LID conversation: its head waited without a charge.
				expect(retries).toEqual([0])
				expect(order).toEqual(['A:X-pn-no-hint', 'B:X-pn-declares-lid', 'C:X-lid'])
				expect(pendingIds(db)).toEqual([])
			} finally {
				db.close()
			}
		},
		60000
	)

	it.each(drivers)(
		'%s: recovery admits one chat in insertion order when the wall clock moved back (R9-R1-02)',
		async driver => {
			const { db, journal } = await openJournal(driver)
			putRow(db, journal, dm('A:X-written-first', X_LID, X_PN), { timeMs: Date.now() - 1000 })
			putRow(db, journal, dm('B:X-written-second', X_LID, X_PN), { timeMs: Date.now() - 3000 })
			const order: string[] = []
			const { socket } = await journalSocket(journal, async msg => void order.push(msg.key.id!))
			try {
				socket.ev.emit('connection.update', { connection: 'open' })
				await waitForTrue(() => order.length === 2)
				expect(order).toEqual(['A:X-written-first', 'B:X-written-second'])
			} finally {
				await endSocket(socket)
				db.close()
			}
		},
		60000
	)

	it.each(drivers)(
		'%s: a pending row of a chat the consumer now ignores is acknowledged and released (R9-R1-04)',
		async driver => {
			const { db, journal } = await openJournal(driver)
			putRow(db, journal, dm('A:X-ignored-now', X_LID, X_PN))
			const admitted: string[] = []
			const acks: string[][] = []
			try {
				for (let pass = 1; pass <= 2; pass++) {
					const { socket, client } = await journalSocket(journal, async msg => void admitted.push(msg.key.id!), {
						config: { shouldIgnoreJid: (jid: string) => jid === X_LID }
					})
					socket.ev.emit('connection.update', { connection: 'open' })
					await ticks(300)
					await new Promise(resolve => setTimeout(resolve, 200))
					acks.push(ackFor(client, 'A:X-ignored-now').map(node => node.attrs.error ?? 'ok'))
					await endSocket(socket)
				}

				expect(admitted).toEqual([])
				// Confirmed once to the server, then kept only as released evidence: never claimed again.
				expect(acks).toEqual([['ok'], []])
				expect(retryOf(db, 'A:X-ignored-now')).toEqual({ retry_attempts: 1, guard_released: 1 })
				expect(pendingIds(db)).toEqual(['A:X-ignored-now'])
				expect(journal.hasPendingForChat([X_LID, X_PN], [])).toBe(false)
			} finally {
				db.close()
			}
		},
		60000
	)

	it.each(drivers)(
		'%s: a new auth state over the same database never replays a row the previous socket still admits (R9-R1-05)',
		async driver => {
			const { mkdtemp, rm } = await import('node:fs/promises')
			const { tmpdir } = await import('node:os')
			const { join } = await import('node:path')
			const dir = await mkdtemp(join(tmpdir(), 'journal-reconnect-'))
			const path = join(dir, 'auth.db')
			const firstDb = await openSqliteDatabase(path, undefined, { driver })
			firstDb.exec(V10_TABLE)
			upgradeJournal(firstDb)
			const firstJournal = new InboundDecryptJournalBackend(firstDb as never)
			putRow(firstDb, firstJournal, dm('A:Y-in-flight', Y_LID, Y_PN), { timeMs: 1_000 })
			let releaseFirst: (() => void) | undefined
			const firstAdmitted: string[] = []
			const secondAdmitted: string[] = []
			const first = await journalSocket(firstJournal, async msg => {
				firstAdmitted.push(msg.key.id!)
				if (msg.key.id === 'A:Y-in-flight') await new Promise<void>(resolve => (releaseFirst = resolve))
			})
			// The platform builds a new auth state on every start: a new connection and journal object.
			const secondDb = await openSqliteDatabase(path, undefined, { driver })
			const secondJournal = new InboundDecryptJournalBackend(secondDb as never)
			let second: Awaited<ReturnType<typeof journalSocket>> | undefined
			try {
				first.socket.ev.emit('connection.update', { connection: 'open' })
				await waitForTrue(() => firstAdmitted.includes('A:Y-in-flight'))
				putRow(secondDb, secondJournal, dm('B:Z-later', Z_LID, Z_PN), { timeMs: 2_000 })
				second = await journalSocket(secondJournal, async msg => void secondAdmitted.push(msg.key.id!))
				second.socket.ev.emit('connection.update', { connection: 'open' })
				await waitForTrue(() => secondAdmitted.includes('B:Z-later'), 5000)
				await ticks(200)
				await new Promise(resolve => setTimeout(resolve, 200))
				expect(secondAdmitted).toEqual(['B:Z-later'])
				releaseFirst!()
				await waitForTrue(() => !secondJournal.get(inboundDecryptJournalKey('A:Y-in-flight', payload('A:Y-in-flight'))))
				expect(firstAdmitted).toEqual(['A:Y-in-flight'])
			} finally {
				releaseFirst?.()
				await endSocket(first.socket)
				if (second) await endSocket(second.socket)
				firstDb.close()
				secondDb.close()
				await rm(dir, { recursive: true, force: true })
			}
		},
		60000
	)

	it.each(drivers)(
		'%s: an offline group notification waits behind the parked offline messages of its group (R9-R1-06)',
		async driver => {
			const { db, journal } = await openJournal(driver)
			const GROUP = '120363000000000077@g.us'
			const groupMessage = (id: string, participant: string, extra: Record<string, string> = {}): BinaryNode => ({
				tag: 'message',
				attrs: { id, from: GROUP, participant, addressing_mode: 'lid', type: 'text', t: '1789500001', ...extra },
				content: [{ tag: 'enc', attrs: { type: 'skmsg' }, content: payload(id) }]
			})
			putRow(db, journal, groupMessage('A:G-recovered', X_LID))
			let releaseRecovered: (() => void) | undefined
			const admitted: string[] = []
			let notificationAckedBeforeParked: boolean | undefined
			const { socket, client } = await journalSocket(journal, async msg => {
				admitted.push(msg.key.id!)
				if (msg.key.id === 'A:G-recovered') await new Promise<void>(resolve => (releaseRecovered = resolve))
				if (msg.key.id === 'B:G-offline') notificationAckedBeforeParked = ackFor(client, 'N:G-subject').length > 0
			})
			try {
				socket.ev.emit('connection.update', { connection: 'open' })
				await waitForTrue(() => admitted.includes('A:G-recovered'))
				client.emit('CB:message', groupMessage('B:G-offline', Y_LID, { offline: '1' }))
				client.emit('CB:notification', {
					tag: 'notification',
					attrs: { id: 'N:G-subject', from: GROUP, type: 'w:gp2', participant: X_LID, t: '1789500002', offline: '1' },
					content: [{ tag: 'subject', attrs: { subject: 'renamed', s_t: '1789500002' } }]
				})
				client.emit('CB:message', dm('C:Z-offline', Z_LID, Z_PN, { offline: '1' }))
				// The offline drain still reaches an unrelated chat.
				await waitForTrue(() => admitted.includes('C:Z-offline'), 5000)
				await ticks(200)
				expect(ackFor(client, 'N:G-subject')).toEqual([])
				releaseRecovered!()
				await waitForTrue(() => ackFor(client, 'N:G-subject').length > 0)
				expect(admitted).toEqual(['A:G-recovered', 'C:Z-offline', 'B:G-offline'])
				expect(notificationAckedBeforeParked).toBe(false)
				expect(ackFor(client, 'N:G-subject')[0]!.attrs.error).toBeUndefined()
			} finally {
				releaseRecovered?.()
				await endSocket(socket)
				db.close()
			}
		},
		60000
	)

	it.each(drivers)(
		'%s: ordered sockets age-prune ordered rows that no local replay can use (R9-R1-03)',
		async driver => {
			const { db, journal } = await openJournal(driver)
			const old = Date.now() - 40 * 24 * 60 * 60_000
			const stanza = dm('O:ordered', X_LID, X_PN)
			const orderedKey = inboundDecryptJournalKey('O:ordered', payload('O:ordered'))
			// What decode-wa-message's ordered branch passes to put(): the envelope, no atomic marker.
			journal.put({
				key: orderedKey,
				stanzaId: 'O:ordered',
				chatJid: X_LID,
				senderJid: X_LID,
				e2eType: 'msg',
				plaintext: payload('O:ordered'),
				stanza
			})
			db.prepare('UPDATE inbound_decrypt_journal SET create_time_ms = ? WHERE journal_key = ?').run(old, orderedKey)
			const recentOrdered = inboundDecryptJournalKey('R:ordered-recent', payload('R:ordered-recent'))
			journal.put({
				key: recentOrdered,
				stanzaId: 'R:ordered-recent',
				chatJid: Y_LID,
				senderJid: Y_LID,
				e2eType: 'msg',
				plaintext: payload('R:ordered-recent'),
				stanza: dm('R:ordered-recent', Y_LID, Y_PN)
			})
			const pending = putRow(db, journal, dm('P:pending', Z_LID, Z_PN), { timeMs: old })
			const { socket } = await journalSocket(journal, async () => {}, {
				config: { inboundDecryptJournalMode: 'ordered' }
			})
			try {
				await waitForTrue(() => !journal.get(orderedKey), 3000)
				expect(journal.get(recentOrdered)).toBeDefined()
				expect(journal.get(pending)).toBeDefined()
			} finally {
				await endSocket(socket)
				db.close()
			}
		},
		60000
	)
})

/** A DM with explicit attributes (hosted forms do not fit `dm`'s alias rule). */
const rawDm = (id: string, attrs: Record<string, string>): BinaryNode => ({
	tag: 'message',
	attrs: { id, type: 'text', t: '1789500001', ...attrs },
	content: [{ tag: 'enc', attrs: { type: 'msg' }, content: payload(id) }]
})

const conversationOf = (db: Db, id: string) =>
	(
		db.prepare('SELECT conversation_jid FROM inbound_decrypt_journal WHERE stanza_id = ?').get(id) as
			| { conversation_jid: string | null }
			| undefined
	)?.conversation_jid

const H_PN = '5511777000001:99@hosted'
const H_LID = '207421150640001:99@hosted.lid'

/**
 * One peer's older rows in one conversation (charged once by an earlier pass),
 * its newer rows (more than the quota) in another conversation of the same
 * source chat, and an unrelated chat Z.
 */
const stageSplitBacklog = (
	db: Db,
	journal: Journal,
	mode: 'no-mapping' | 'mapped' | 'hosted-wire' | 'hosted-mapped'
) => {
	const hosted = mode.startsWith('hosted')
	const inserted: string[] = []
	for (let i = 0; i < 10; i++) {
		const id = `D${String(i).padStart(3, '0')}`
		// The older rows declare their LID; the newer ones do not (or are addressed to it).
		putRow(
			db,
			journal,
			hosted
				? rawDm(id, { from: H_PN, sender_lid: H_LID, addressing_mode: 'pn' })
				: rawDm(id, { from: X_PN, sender_lid: X_LID, addressing_mode: 'pn' })
		)
		inserted.push(id)
	}

	for (let i = 0; i < 300; i++) {
		const id = `U${String(i).padStart(3, '0')}`
		putRow(
			db,
			journal,
			hosted
				? rawDm(id, { from: H_LID, sender_pn: H_PN, addressing_mode: 'lid' })
				: rawDm(id, { from: X_PN, addressing_mode: 'pn' })
		)
		inserted.push(id)
	}

	for (let i = 0; i < 5; i++) putRow(db, journal, dm(`Z${i}`, Z_LID, Z_PN))
	db.exec("UPDATE inbound_decrypt_journal SET retry_attempts = 1, last_attempt_ms = 1 WHERE stanza_id LIKE 'D%'")
	const lidMappings =
		mode === 'mapped'
			? lidPairs([X_LID, X_PN])
			: mode === 'hosted-mapped'
				? lidPairs(['207421150640001@hosted.lid', '5511777000001@hosted'])
				: {}
	return { inserted, lidMappings }
}

describe('atomic inbound journal receive order, round 11', () => {
	afterAll(() => {
		clients.length = 0
	})

	for (const mode of ['no-mapping', 'mapped', 'hosted-wire', 'hosted-mapped'] as const) {
		it.each(drivers)(
			`%s: an unrelated chat is recovered beside a split conversation beyond the quota (${mode}, R11-R1-01)`,
			async driver => {
				const { db, journal } = await openJournal(driver)
				const { inserted, lidMappings } = stageSplitBacklog(db, journal, mode)
				const order: string[] = []
				const passOf = new Map<string, number>()
				try {
					const passes = await drainPasses(db, journal, order, { maxPasses: 4, limit: 256, lidMappings }, pass => {
						for (const id of order) if (!passOf.has(id)) passOf.set(id, pass)
					})
					expect(pendingIds(db)).toEqual([])
					expect(passes).toBeLessThanOrEqual(3)
					// Z is never starved: it is recovered no later than the second pass.
					expect(['Z0', 'Z1', 'Z2', 'Z3', 'Z4'].map(id => passOf.get(id)! <= 2)).toEqual([true, true, true, true, true])
					// The peer's rows keep their insertion order across both conversations.
					expect(order.filter(id => !id.startsWith('Z'))).toEqual(inserted)
				} finally {
					db.close()
				}
			},
			240000
		)
	}

	it.each(drivers)(
		'%s: a held conversation that cannot be joined keeps its charge and stops occupying the quota (R11-R1-01)',
		async driver => {
			const { db, journal } = await openJournal(driver)
			const { inserted } = stageSplitBacklog(db, journal, 'no-mapping')
			// A journal of the same storage that cannot join conversations.
			const unjoinable = new Proxy(journal, {
				get: (target, property) => {
					if (property === 'mergePendingConversation') return undefined
					const value = Reflect.get(target, property, target)
					return typeof value === 'function' ? value.bind(target) : value
				}
			})
			const order: string[] = []
			const afterFirst: Array<number | undefined> = []
			try {
				const passes = await drainPasses(db, unjoinable, order, { maxPasses: 4, limit: 256 }, pass => {
					if (pass === 1) afterFirst.push(retryOf(db, 'U000')?.retry_attempts, retryOf(db, 'U255')?.retry_attempts)
				})
				// Held without a join: charged like an attempt, so the next claim takes Z and D first.
				expect(afterFirst).toEqual([1, 1])
				expect(pendingIds(db)).toEqual([])
				expect(passes).toBeLessThanOrEqual(3)
				expect(order.filter(id => id.startsWith('Z'))).toEqual(['Z0', 'Z1', 'Z2', 'Z3', 'Z4'])
				expect(order.filter(id => !id.startsWith('Z'))).toEqual(inserted)
			} finally {
				db.close()
			}
		},
		240000
	)

	const GROUP = '120363000000000099@g.us'
	const groupMessage = (id: string, participant: string): BinaryNode => ({
		tag: 'message',
		attrs: { id, from: GROUP, participant, addressing_mode: 'lid', type: 'text', t: '1789500001' },
		content: [{ tag: 'enc', attrs: { type: 'skmsg' }, content: payload(id) }]
	})
	const subject = (id: string, name: string, extra: Record<string, string> = {}): BinaryNode => ({
		tag: 'notification',
		attrs: { id, from: GROUP, type: 'w:gp2', participant: X_LID, t: '1789500002', ...extra },
		content: [{ tag: 'subject', attrs: { subject: name, s_t: '1789500002' } }]
	})
	const notificationAcks = (client: FakeSocketClient) =>
		client.sentNodes
			.filter(node => node.tag === 'ack' && node.attrs.class === 'notification')
			.map(node => node.attrs.id)

	for (const withOffline of [true, false]) {
		it.each(drivers)(
			`%s: a live group notification waits for its group's recovery task (offline notification parked first: ${withOffline}, R11-R1-02)`,
			async driver => {
				const { db, journal } = await openJournal(driver)
				putRow(db, journal, groupMessage('A:G-recovered', X_LID))
				let release: (() => void) | undefined
				const admitted: string[] = []
				const { socket, client } = await journalSocket(journal, async msg => {
					admitted.push(msg.key.id!)
					if (msg.key.id === 'A:G-recovered') await new Promise<void>(resolve => (release = resolve))
				})
				try {
					socket.ev.emit('connection.update', { connection: 'open' })
					await waitForTrue(() => admitted.includes('A:G-recovered'))
					if (withOffline) client.emit('CB:notification', subject('N1:offline', 'offline-first', { offline: '1' }))
					await ticks(100)
					client.emit('CB:notification', subject('N2:live', 'live-second'))
					await ticks(300)
					await new Promise(resolve => setTimeout(resolve, 200))
					// Nothing of the group is confirmed while its recovered message is still admitting.
					expect(notificationAcks(client)).toEqual([])
					release!()
					await waitForTrue(() => notificationAcks(client).includes('N2:live'))
					expect(notificationAcks(client)).toEqual(withOffline ? ['N1:offline', 'N2:live'] : ['N2:live'])
				} finally {
					release?.()
					await endSocket(socket)
					db.close()
				}
			},
			60000
		)
	}

	for (const known of ['declaring peer', 'named peer'] as const) {
		it.each(drivers)(
			`%s: a declared LID that the local mapping of the ${known} contradicts couples no other peer (R11-R1-04)`,
			async driver => {
				const { db, journal } = await openJournal(driver)
				// X's PN envelope names Y's LID; the local mapping knows one side of the truth.
				putRow(db, journal, rawDm('P1:false-lid', { from: X_PN, sender_lid: Y_LID, addressing_mode: 'pn' }))
				putRow(db, journal, dm('V1:victim', Y_LID, Y_PN))
				putRow(db, journal, dm('V2:victim', Y_LID, Y_PN))
				const lidMappings = known === 'declaring peer' ? lidPairs([X_LID, X_PN]) : lidPairs([Y_LID, Y_PN])
				const admitted: string[] = []
				const { socket, client } = await journalSocket(
					journal,
					async msg => {
						if (msg.key.id === 'P1:false-lid') throw new Error('consumer rejects P1')
						admitted.push(msg.key.id!)
					},
					{ lidMappings }
				)
				try {
					socket.ev.emit('connection.update', { connection: 'open' })
					await waitForTrue(() => admitted.length === 2, 5000)
					client.emit('CB:message', dm('V3:victim-live', Y_LID, Y_PN))
					await waitForTrue(() => ackFor(client, 'V3:victim-live').length > 0, 5000)
					expect(admitted).toEqual(['V1:victim', 'V2:victim', 'V3:victim-live'])
					expect(ackFor(client, 'V3:victim-live')[0]!.attrs.error).toBeUndefined()
					// The failing row stays pending, detached from the conversation it falsely named.
					expect(pendingIds(db)).toEqual(['P1:false-lid'])
					expect(conversationOf(db, 'P1:false-lid')).toBeNull()
				} finally {
					await endSocket(socket)
					db.close()
				}
			},
			60000
		)
	}

	it.each(drivers)(
		"%s: the account's own LID never becomes another peer's claim conversation (R11-R1-04)",
		async driver => {
			const { db, journal } = await openJournal(driver)
			// Written by an earlier build: X's envelope names our own LID (outside the guard window).
			putRow(db, journal, rawDm('O1:own-lid-old', { from: X_PN, sender_lid: ME_LID, addressing_mode: 'pn' }), {
				timeMs: Date.now() - 10 * 60_000
			})
			expect(conversationOf(db, 'O1:own-lid-old')).toBe(ME_LID)
			const { socket, client } = await journalSocket(journal, async () => {
				throw new Error('consumer rejects every row')
			})
			try {
				socket.ev.emit('connection.update', { connection: 'open' })
				await waitForTrue(() => conversationOf(db, 'O1:own-lid-old') === null, 5000)
				// Staged by this build through the receive path.
				client.emit('CB:message', rawDm('O2:own-lid-live', { from: X_PN, sender_lid: ME_LID, addressing_mode: 'pn' }))
				await waitForTrue(() => ackFor(client, 'O2:own-lid-live').length > 0, 5000)
				expect(pendingIds(db)).toEqual(['O1:own-lid-old', 'O2:own-lid-live'])
				expect(conversationOf(db, 'O2:own-lid-live')).toBeNull()
			} finally {
				await endSocket(socket)
				db.close()
			}
		},
		60000
	)

	it.each(drivers)(
		'%s: a late settle of an earlier socket never refunds the charge of a newer claim (R11-R1-05)',
		async driver => {
			const { db, journal } = await openJournal(driver)
			// P0 was attempted before; L1 is newer and waits for it through the local mapping.
			putRow(db, journal, bareDm('P0:x-pn', X_PN))
			putRow(db, journal, bareDm('L1:x-lid', X_LID))
			db.exec("UPDATE inbound_decrypt_journal SET retry_attempts = 1, last_attempt_ms = 1 WHERE stanza_id = 'P0:x-pn'")
			const mappings = lidPairs([X_LID, X_PN])
			let releaseFirst: (() => void) | undefined
			const firstLookups = new Promise<void>(resolve => (releaseFirst = resolve))
			const mappingGet = (slow: boolean) => async (type: string, ids: string[]) => {
				if (slow) await firstLookups

				return type === 'lid-mapping'
					? Object.fromEntries(ids.filter(id => id in mappings).map(id => [id, mappings[id]]))
					: {}
			}

			// One auth state reused by two sockets: the same journal object.
			const first = await journalSocket(journal, async () => {}, {
				keysGet: mappingGet(true),
				config: { inboundDecryptJournalRecoveryLimit: 1 }
			})
			let second: Awaited<ReturnType<typeof journalSocket>> | undefined
			try {
				first.socket.ev.emit('connection.update', { connection: 'open' })
				// The first socket claimed L1 and is still resolving its aliases.
				await waitForTrue(() => retryOf(db, 'L1:x-lid')?.retry_attempts === 1)
				const secondAdmitted: string[] = []
				second = await journalSocket(
					journal,
					async msg => {
						secondAdmitted.push(msg.key.id!)
						throw new Error('consumer rejects every row on the newer socket')
					},
					{ keysGet: mappingGet(false) }
				)
				second.socket.ev.emit('connection.update', { connection: 'open' })
				await waitForTrue(() => secondAdmitted.includes('P0:x-pn'))
				await ticks(300)
				await new Promise(resolve => setTimeout(resolve, 200))
				// The newer socket claimed both rows; L1 stayed behind the failed P0 with its charge.
				expect(secondAdmitted).toEqual(['P0:x-pn'])
				expect(retryOf(db, 'L1:x-lid')?.retry_attempts).toBe(2)
				releaseFirst!()
				await ticks(300)
				await new Promise(resolve => setTimeout(resolve, 200))
				expect(retryOf(db, 'L1:x-lid')?.retry_attempts).toBe(2)
			} finally {
				releaseFirst?.()
				await endSocket(first.socket)
				if (second) await endSocket(second.socket)
				db.close()
			}
		},
		60000
	)
})

/** Joins of claim conversations in the table this build reads (the checked one when it exists). */
const conversationJoins = (db: Db) => {
	const checked = db
		.prepare(
			"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'inbound_decrypt_journal_conversation_join_v2'"
		)
		.get()
	const table = checked ? 'inbound_decrypt_journal_conversation_join_v2' : 'inbound_decrypt_journal_conversation_join'
	return db.prepare(`SELECT member, conversation FROM ${table} ORDER BY member`).all() as Array<{
		member: string
		conversation: string
	}>
}

const joinsTouching = (db: Db, key: string) =>
	conversationJoins(db).filter(row => row.member === key || row.conversation === key)

/**
 * P1: X's PN envelope falsely names Y's LID, so it is stored under Y_LID; it was
 * attempted before and fails on every pass. Then X's backlog (addressed to X's
 * LID, or to X's PN without a hint) and Y's own rows.
 */
const stageFalseBlocker = (db: Db, journal: Journal, known: 'declaring peer' | 'named peer', backlog: number) => {
	putRow(db, journal, rawDm('P1:false-lid', { from: X_PN, sender_lid: Y_LID, addressing_mode: 'pn' }))
	const insert = db.transaction(() => {
		for (let i = 0; i < backlog; i++) {
			const id = `H${String(i).padStart(3, '0')}`
			putRow(db, journal, known === 'declaring peer' ? dm(id, X_LID, X_PN) : bareDm(id, X_PN))
		}
	})
	insert()
	for (let i = 0; i < 3; i++) putRow(db, journal, dm(`V${i}`, Y_LID, Y_PN))
	db.exec("UPDATE inbound_decrypt_journal SET retry_attempts = 3, last_attempt_ms = 1 WHERE stanza_id = 'P1:false-lid'")
	return known === 'declaring peer' ? lidPairs([X_LID, X_PN]) : lidPairs([Y_LID, Y_PN])
}

describe('atomic inbound journal receive order, round 13', () => {
	afterAll(() => {
		clients.length = 0
	})

	const VICTIM = ['V0', 'V1', 'V2']
	/** Admission that always rejects P1; `attempts` records every admission, `admitted` the accepted ones. */
	const rejectingP1 = () => {
		const attempts: string[] = []
		const admitted: string[] = []
		const admit = async (msg: WAMessage) => {
			attempts.push(msg.key.id!)
			if (msg.key.id === 'P1:false-lid') throw new Error('consumer rejects P1')
			admitted.push(msg.key.id!)
		}

		return { attempts, admitted, admit }
	}

	/** One recovery pass, ended once `done` holds for the rows it left unattempted (then a few more ticks). */
	const pass = async (
		journal: Journal,
		admit: (msg: WAMessage) => Promise<void>,
		options: SocketOptions,
		done: (unattempted: number) => boolean
	) => {
		const { logger, unattempted } = unattemptedRows()
		const { socket } = await journalSocket(journal, admit, { ...options, config: { ...options.config, logger } })
		try {
			socket.ev.emit('connection.update', { connection: 'open' })
			await waitForTrue(() => done(unattempted()), 10000)
			await ticks(100)
		} finally {
			await endSocket(socket)
		}
	}

	for (const known of ['declaring peer', 'named peer'] as const) {
		for (const [backlog, limit] of [
			[3, 3],
			[300, 256]
		] as const) {
			it.each(drivers)(
				`%s: an older row that names another peer's LID never joins that peer's rows with its chat (mapping of the ${known}, backlog ${backlog}, quota ${limit}, R13-R1-01)`,
				async driver => {
					const { db, journal } = await openJournal(driver)
					const lidMappings = stageFalseBlocker(db, journal, known, backlog)
					const { attempts, admitted, admit } = rejectingP1()
					const options = { lidMappings, config: { inboundDecryptJournalRecoveryLimit: limit } }
					try {
						// Pass 1: X's backlog fills the quota and waits for P1, outside the claim.
						await pass(journal, admit, options, unattempted => unattempted > 0)
						expect(attempts).toEqual([])
						// Y's rows were outside the claim.
						expect(VICTIM.map(id => retryOf(db, id)?.retry_attempts)).toEqual([0, 0, 0])
						// Nothing joins Y's LID with X, and P1 left Y's LID.
						expect(joinsTouching(db, Y_LID)).toEqual([])
						expect(conversationOf(db, 'P1:false-lid')).toBeNull()
						// Pass 2: Y's rows are claimed and admitted although P1 still fails.
						await pass(journal, admit, options, () => VICTIM.every(id => admitted.includes(id)))
						expect(admitted).toEqual(VICTIM)
						expect(joinsTouching(db, Y_LID)).toEqual([])
						// X's rows still wait for P1.
						expect(pendingIds(db)).toEqual([
							...Array.from({ length: backlog }, (_, i) => `H${String(i).padStart(3, '0')}`),
							'P1:false-lid'
						])
					} finally {
						db.close()
					}
				},
				120000
			)
		}

		it.each(drivers)(
			`%s: a join made through a declared LID is dropped once the mapping of the ${known} contradicts it (R13-R1-01)`,
			async driver => {
				const { db, journal } = await openJournal(driver)
				const lidMappings = stageFalseBlocker(db, journal, known, 3)
				const { attempts, admitted, admit } = rejectingP1()
				const config = { inboundDecryptJournalRecoveryLimit: 3 }
				try {
					// Without a mapping the declared LID is taken as declared: X's held rows join it.
					await pass(journal, admit, { config }, unattempted => unattempted > 0)
					expect(joinsTouching(db, Y_LID)).toHaveLength(1)
					// The mapping is known now: P1 heads the joined conversation, and its LID is rejected.
					await pass(journal, admit, { lidMappings, config }, () => attempts.includes('P1:false-lid'))
					expect(conversationOf(db, 'P1:false-lid')).toBeNull()
					expect(joinsTouching(db, Y_LID)).toEqual([])
					await pass(journal, admit, { lidMappings, config }, () => VICTIM.every(id => admitted.includes(id)))
					expect(admitted).toEqual(VICTIM)
				} finally {
					db.close()
				}
			},
			60000
		)
	}

	it.each(drivers)(
		'%s: a join an earlier build made through such a row is not read after the upgrade (R13-R1-01)',
		async driver => {
			const { db } = await openJournal(driver)
			const lidMappings = stageFalseBlocker(db, new InboundDecryptJournalBackend(db as never), 'declaring peer', 3)
			// What a v13 build leaves after a few passes: P1 detached from Y's LID, X's rows
			// charged behind it, and its join of X's LID with Y's LID (and X's PN) kept.
			db.exec(
				"UPDATE inbound_decrypt_journal SET conversation_jid = NULL, retry_attempts = 6 WHERE stanza_id = 'P1:false-lid'"
			)
			db.exec("UPDATE inbound_decrypt_journal SET retry_attempts = 2, last_attempt_ms = 2 WHERE stanza_id LIKE 'H%'")
			const join = db.prepare(
				'INSERT INTO inbound_decrypt_journal_conversation_join (member, conversation) VALUES (?, ?)'
			)
			join.run(Y_LID, X_LID)
			join.run(X_PN, X_LID)
			// The next start opens the database through the current upgrade.
			upgradeJournal(db)
			const journal = new InboundDecryptJournalBackend(db as never)
			const { admitted, admit } = rejectingP1()
			try {
				await pass(journal, admit, { lidMappings, config: { inboundDecryptJournalRecoveryLimit: 3 } }, () =>
					VICTIM.every(id => admitted.includes(id))
				)
				expect(admitted).toEqual(VICTIM)
				expect(joinsTouching(db, Y_LID)).toEqual([])
			} finally {
				db.close()
			}
		},
		60000
	)
})

describe('atomic inbound journal receive order, round 15', () => {
	afterAll(() => {
		clients.length = 0
	})

	/** Admission that rejects P1 always and `held` while `holding` says so; records attempts and admissions. */
	const admission = (held: string) => {
		const state = { holding: true, attempts: [] as string[], admitted: [] as string[] }
		const admit = async (msg: WAMessage) => {
			state.attempts.push(msg.key.id!)
			if (msg.key.id === 'P1:false-lid') throw new Error('consumer rejects P1')
			if (msg.key.id === held && state.holding) throw new Error(`consumer rejects ${held}`)
			state.admitted.push(msg.key.id!)
		}

		return { state, admit }
	}

	/** One recovery pass, ended once `done` holds for the rows it left unattempted (then a few more ticks). */
	const pass = async (
		journal: Journal,
		admit: (msg: WAMessage) => Promise<void>,
		options: SocketOptions,
		done: (unattempted: number) => boolean
	) => {
		const { logger, unattempted } = unattemptedRows()
		const { socket } = await journalSocket(journal, admit, { ...options, config: { ...options.config, logger } })
		try {
			socket.ev.emit('connection.update', { connection: 'open' })
			await waitForTrue(() => done(unattempted()), 10000)
			await ticks(100)
		} finally {
			await endSocket(socket)
		}
	}

	for (const root of ['pn', 'lid'] as const) {
		it.each(drivers)(
			`%s: a claimed row that names another peer's LID leaves that peer's own join whole (${root} root, R15-R1-01)`,
			async driver => {
				const { db, journal } = await openJournal(driver)
				// Y's split conversation: one older row that keeps failing, three newer rows of
				// its other key without a hint. The newer rows are held behind the older one and
				// joined under their own key, so the join's root is the newer rows' key.
				const [older, newer] = root === 'pn' ? ['YL', 'YP'] : ['YP', 'YL']
				const yRow = (id: string) =>
					id.startsWith('YL')
						? rawDm(id, { from: Y_LID, addressing_mode: 'lid' })
						: rawDm(id, { from: Y_PN, addressing_mode: 'pn' })
				putRow(db, journal, yRow(`${older}0`))
				for (let i = 0; i < 3; i++) putRow(db, journal, yRow(`${newer}${i}`))
				db.exec(
					`UPDATE inbound_decrypt_journal SET retry_attempts = 3, last_attempt_ms = 1 WHERE stanza_id = '${older}0'`
				)
				const ownJoin =
					root === 'pn' ? [{ member: Y_LID, conversation: Y_PN }] : [{ member: Y_PN, conversation: Y_LID }]
				const lidMappings = lidPairs([X_LID, X_PN], [Y_LID, Y_PN])
				const { state, admit } = admission(`${older}0`)
				const yAdmitted = () => state.admitted.filter(id => id.startsWith('Y'))
				const options = (limit: number) => ({ lidMappings, config: { inboundDecryptJournalRecoveryLimit: limit } })
				try {
					await pass(journal, admit, options(3), unattempted => unattempted >= 3)
					expect(state.attempts).toEqual([])
					expect(joinsTouching(db, Y_LID)).toEqual(ownJoin)
					// X's PN envelope falsely names Y's LID: it is stored under it, so the next claim
					// takes it with Y's joined conversation, under that join's root.
					putRow(db, journal, rawDm('P1:false-lid', { from: X_PN, sender_lid: Y_LID, addressing_mode: 'pn' }))
					expect(conversationOf(db, 'P1:false-lid')).toBe(Y_LID)
					await pass(
						journal,
						admit,
						options(10),
						unattempted => state.attempts.includes('P1:false-lid') && state.attempts.length + unattempted >= 5
					)
					// P1 left Y's LID; Y's own join is still there.
					expect(conversationOf(db, 'P1:false-lid')).toBeNull()
					expect(joinsTouching(db, Y_LID)).toEqual(ownJoin)
					// Y's older row is accepted now: the very next pass recovers it and the newer row
					// behind it, without first joining Y's keys again.
					state.holding = false
					const before = state.attempts.length
					await pass(journal, admit, options(3), unattempted => state.attempts.length - before + unattempted >= 3)
					expect(yAdmitted()).toEqual([`${older}0`, `${newer}0`])
					await pass(journal, admit, options(3), () => yAdmitted().length === 4)
					expect(yAdmitted()).toEqual([`${older}0`, `${newer}0`, `${newer}1`, `${newer}2`])
					expect(pendingIds(db)).toEqual(['P1:false-lid'])
				} finally {
					db.close()
				}
			},
			60000
		)
	}

	it.each(drivers)(
		"%s: a key of the declaring chat that no mapping links to it leaves the named peer's conversation (R15-R1-01)",
		async driver => {
			const { db, journal } = await openJournal(driver)
			// X's backlog is addressed to X's LID with X's PN as hint; only Y's mapping becomes known.
			stageFalseBlocker(db, journal, 'declaring peer', 3)
			const lidMappings = lidPairs([Y_LID, Y_PN])
			const { state, admit } = admission('P1:false-lid')
			const config = { inboundDecryptJournalRecoveryLimit: 3 }
			try {
				// Without a mapping, X's held rows join X's LID with the LID P1 declared.
				await pass(journal, admit, { config }, unattempted => unattempted > 0)
				expect(joinsTouching(db, Y_LID)).toEqual([{ member: Y_LID, conversation: X_LID }])
				// With Y's mapping, P1's chat is only X's PN: X's LID is linked to it by no mapping,
				// and it still leaves Y's LID, so Y's rows rotate on their own.
				await pass(journal, admit, { lidMappings, config }, () => state.attempts.includes('P1:false-lid'))
				expect(conversationOf(db, 'P1:false-lid')).toBeNull()
				expect(joinsTouching(db, Y_LID)).toEqual([])
				await pass(journal, admit, { lidMappings, config }, () =>
					['V0', 'V1', 'V2'].every(id => state.admitted.includes(id))
				)
				expect(state.admitted).toEqual(['V0', 'V1', 'V2'])
			} finally {
				db.close()
			}
		},
		60000
	)
})
