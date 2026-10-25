import { afterEach, describe, expect, it, jest } from '@jest/globals'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { proto } from '../../../WAProto/index.js'
import { DEFAULT_CONNECTION_CONFIG, NOISE_WA_HEADER } from '../../Defaults'
import { makeLibSignalRepository } from '../../Signal/libsignal'
import { addTransactionCapability, initAuthCreds, makeCacheableSignalKeyStore } from '../../Utils/auth-utils'
import { Curve, generateSignalPubKey } from '../../Utils/crypto'
import { decryptMessageNode } from '../../Utils/decode-wa-message'
import { writeRandomPadMax16 } from '../../Utils/generics'
import { type InboundDecryptJournalEntry, inboundDecryptJournalKey } from '../../Utils/inbound-decrypt-journal'
import { MultiDbSqliteStore } from '../../Utils/multi-db-sqlite/store'
import { useMultiDbSqliteAuthState } from '../../Utils/multi-db-sqlite/use-multi-db-sqlite-auth-state'
import { openSqliteDatabase, type SqliteDriverName } from '../../Utils/sqlite-driver'
import { InboundDecryptOuterTransactionError, useSqliteAuthState } from '../../Utils/use-sqlite-auth-state'
import { type BinaryNode, decodeBinaryNode } from '../../WABinary'

/*
 * R15-R4-02: a connection whose journal_mode has no crash recovery (MEMORY, or OFF, on a database file)
 * refuses every atomic inbound commit, the same way on every attempt. The refusal is a typed error that no
 * retry layer waits on (the transaction capability's 10 x 1 s commit retry, the decrypt retry), the receive
 * path NACKs the stanza at once, unconfirmed, and makeSocket refuses the configuration before connecting
 * when the atomic journal would be used.
 *
 * Every test runs with the socket defaults (DEFAULT_CONNECTION_CONFIG.transactionOpts, 10 x 1000 ms), so a
 * retried refusal shows in the attempt counts and in a wait of at least one retry delay.
 */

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

const makeTestLogger = (): TestLogger => {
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

const messages = (mock: jest.Mock) => mock.mock.calls.map(call => call.find(arg => typeof arg === 'string'))
const commitRetryWarnings = (logger: TestLogger) =>
	messages(logger.warn).filter(message => /failed to commit mutations/.test(String(message)))

const drivers: SqliteDriverName[] =
	Number(process.versions.node.split('.')[0]) >= 22 ? ['better-sqlite3', 'node:sqlite'] : ['better-sqlite3']
const TRANSACTION_OPTS = DEFAULT_CONNECTION_CONFIG.transactionOpts
const ME_PN = '5511999999999@s.whatsapp.net'
const ME_LID = '1029384756@lid'
const PEER_PN = '5515991426667@s.whatsapp.net'
const PEER_LID = '207421150646274@lid'

/** The error class, resolved by name so a build without it reports the outcome instead of failing to compile. */
const authUtilsExports: Record<string, unknown> = await import('../../Utils/auth-utils')
const durabilityErrorClass = () =>
	authUtilsExports.InboundDecryptDurabilityError as (new (...args: never[]) => Error) | undefined

/** The fields a durability refusal must carry, comparable across builds. */
const refusalFields = (error: unknown) => {
	const Refusal = durabilityErrorClass()
	const fields = (error ?? {}) as { code?: unknown; requirement?: unknown; journalMode?: unknown; message?: unknown }
	return {
		typed: typeof Refusal === 'function' && error instanceof Refusal,
		code: fields.code,
		requirement: fields.requirement,
		journalMode: fields.journalMode,
		namesTheExit: String(fields.message).includes("inboundDecryptJournalMode: 'ordered'")
	}
}

const EXPECTED_REFUSAL = {
	typed: true,
	code: 'ERR_INBOUND_DECRYPT_DURABILITY',
	requirement: 'journal_mode',
	journalMode: 'memory',
	namesTheExit: true
}

const settle = (work: () => unknown) =>
	Promise.resolve()
		.then(work)
		.then(
			() => undefined,
			(err: unknown) => err
		)

/*
 * Fake transport: makeSocket must not reach the network, and the receive tests read the ACKs it sends.
 */
type FakeSocketClient = {
	sentNodes: BinaryNode[]
	emit(event: string, payload?: unknown): boolean
}
const clientRegistry = globalThis as typeof globalThis & { __infiniteApiDurabilityClients?: FakeSocketClient[] }
clientRegistry.__infiniteApiDurabilityClients ??= []
const clients = clientRegistry.__infiniteApiDurabilityClients

const decodeFrame = async (frame: Uint8Array | string): Promise<BinaryNode> => {
	if (typeof frame === 'string') throw new Error('expected a binary frame')
	const offset =
		frame.length >= NOISE_WA_HEADER.length && NOISE_WA_HEADER.equals(frame.slice(0, NOISE_WA_HEADER.length))
			? NOISE_WA_HEADER.length
			: 0
	return await decodeBinaryNode(Buffer.from(frame.subarray(offset + 3)))
}

const mockMakeFakeSocketClient = () =>
	class FakeSocketClient {
		listeners = new Map<string, Set<(payload?: unknown) => void>>()
		sentNodes: BinaryNode[] = []

		constructor(public config: unknown) {
			clients.push(this)
		}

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
			void decodeFrame(data).then(node => {
				this.sentNodes.push(node)
				callback?.()
			})
			return true
		}
	}

jest.unstable_mockModule('../../Socket/Client/websocket', () => ({ WebSocketClient: mockMakeFakeSocketClient() }))
jest.unstable_mockModule('../../Socket/Client/tcp', () => ({ TcpSocketClient: mockMakeFakeSocketClient() }))

const makeWASocket = (await import('../../Socket')).default
type Socket = ReturnType<typeof makeWASocket>

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

type Handle = {
	pragma(source: string, options?: { simple?: boolean }): unknown
	prepare(sql: string): { get(): unknown }
	exec(sql: string): void
	readonly inTransaction: boolean
	close(): void
}

/** An auth state on a database file; `extraPragmas` go to the auth connection (axolotl.db for multi). */
const openAuth = async (driver: SqliteDriverName, multi: boolean, extraPragmas: string[] = []) => {
	const dir = await mkdtemp(join(tmpdir(), 'durability-refusal-'))
	const previous = process.env.INFINITEAPI_SQLITE_DRIVER
	process.env.INFINITEAPI_SQLITE_DRIVER = driver
	try {
		if (multi) {
			const store = new MultiDbSqliteStore({ sessionDir: dir, extraPragmas })
			await store.open()
			const { state } = await useMultiDbSqliteAuthState({ sessionDir: dir, store, logger: makeTestLogger() as never })
			cleanups.push(async () => {
				store.close()
				await rm(dir, { recursive: true, force: true })
			})
			return { state, db: store.handle('axolotl.db') as unknown as Handle }
		}

		const file = join(dir, 'auth.db')
		const db = (await openSqliteDatabase(file, undefined, { driver })) as unknown as Handle
		const { state } = await useSqliteAuthState({
			dbPath: file,
			database: db,
			logger: makeTestLogger() as never,
			extraPragmas
		})
		cleanups.push(async () => {
			db.close()
			await rm(dir, { recursive: true, force: true })
		})
		return { state, db }
	} finally {
		if (previous === undefined) delete process.env.INFINITEAPI_SQLITE_DRIVER
		else process.env.INFINITEAPI_SQLITE_DRIVER = previous
	}
}

type Auth = Awaited<ReturnType<typeof openAuth>>

/** Counts the adapter's own commits (what every retry layer above it calls again). */
const countCommits = ({ state }: Auth) => {
	const persistence = state.keys.inboundDecryptPersistence! as { commit: (...args: never[]) => unknown }
	const commit = persistence.commit.bind(persistence)
	const counter = { commits: 0 }
	persistence.commit = (...args: never[]) => {
		counter.commits++
		return commit(...args)
	}

	return counter
}

/** Leaves WAL for `mode` on a connection a caller shares with the adapter. */
const setJournalMode = (db: Handle, mode: string) => {
	db.pragma('journal_mode = DELETE')
	expect(db.pragma(`journal_mode = ${mode}`, { simple: true })).toBe(mode)
}

const journalRows = (db: Handle) =>
	(db.prepare('SELECT COUNT(*) AS rows FROM inbound_decrypt_journal').get() as { rows: number }).rows

const entry = (key: string): InboundDecryptJournalEntry => ({
	key,
	stanzaId: key,
	e2eType: 'msg',
	plaintext: Buffer.from('plaintext'),
	stanza: { tag: 'message', attrs: { id: key, from: PEER_PN }, content: [] }
})

for (const multi of [false, true])
	describe(`durability refusal (${multi ? 'multi' : 'single'} database)`, () => {
		it.each(drivers)(
			'%s: the transaction capability passes the refusal on at the first commit attempt',
			async driver => {
				const auth = await openAuth(driver, multi, ['journal_mode = MEMORY'])
				const counter = countCommits(auth)
				const logger = makeTestLogger()
				const keys = addTransactionCapability(
					makeCacheableSignalKeyStore(auth.state.keys, logger as never),
					logger as never,
					TRANSACTION_OPTS
				)
				const startedAt = Date.now()
				const error = await settle(() =>
					keys.transactWith({ records: [{ type: 'session', id: 'peer.0' }] }, async () => {
						await keys.set({ session: { 'peer.0': Buffer.from('advanced') } })
						keys.stageInboundDecrypt!(entry('refused'))
					})
				)
				const elapsedMs = Date.now() - startedAt
				expect({
					...refusalFields(error),
					commits: counter.commits,
					retryWarnings: commitRetryWarnings(logger).length,
					waitedForARetry: elapsedMs >= TRANSACTION_OPTS.delayBetweenTriesMs
				}).toEqual({ ...EXPECTED_REFUSAL, commits: 1, retryWarnings: 0, waitedForARetry: false })
				expect(journalRows(auth.db)).toBe(0)
				expect(await auth.state.keys.get('session', ['peer.0'])).toEqual({})
				// The locks of the refused transaction are free: the next transaction on the record runs.
				auth.db.pragma('journal_mode = WAL')
				await keys.transactWith({ records: [{ type: 'session', id: 'peer.0' }] }, async () => {
					await keys.set({ session: { 'peer.0': Buffer.from('advanced') } })
					keys.stageInboundDecrypt!(entry('accepted'))
				})
				expect(await auth.state.keys.inboundDecryptPersistence!.journal.getCommitted!('accepted')).toEqual(
					Buffer.from('plaintext')
				)
			},
			60_000
		)

		// F12 is not a durability refusal: the caller can end its transaction, so the retry still applies.
		it.each(drivers)('%s: an outer-transaction refusal is still retried', async driver => {
			const auth = await openAuth(driver, multi)
			const counter = countCommits(auth)
			const logger = makeTestLogger()
			const keys = addTransactionCapability(auth.state.keys, logger as never, {
				maxCommitRetries: 3,
				delayBetweenTriesMs: 0
			})
			auth.db.exec('BEGIN')
			const error = await settle(() =>
				keys.transactWith({ records: [{ type: 'session', id: 'peer.0' }] }, async () => {
					keys.stageInboundDecrypt!(entry('outer'))
				})
			)
			auth.db.exec('ROLLBACK')
			expect(error).toBeInstanceOf(InboundDecryptOuterTransactionError)
			expect([counter.commits, commitRetryWarnings(logger).length]).toEqual([3, 3])
		})

		it.each(drivers)(
			'%s: a real Signal decrypt is refused once, without a decrypt retry, and decrypts after the fix',
			async driver => {
				const auth = await openAuth(driver, multi, ['journal_mode = MEMORY'])
				const counter = countCommits(auth)
				const me = '5511000000002@s.whatsapp.net'
				const peer = '5511000000001@s.whatsapp.net'
				const prekey = Curve.generateKeyPair()
				await auth.state.keys.set({ 'pre-key': { '1': prekey } })
				const logger = makeTestLogger()
				const receiverKeys = addTransactionCapability(
					makeCacheableSignalKeyStore(auth.state.keys, logger as never),
					logger as never,
					TRANSACTION_OPTS
				)
				const receiver = makeLibSignalRepository(
					{ creds: auth.state.creds, keys: receiverKeys },
					logger as never,
					async () => undefined
				)
				const memory = new Map<string, unknown>()
				const senderKeys = addTransactionCapability(
					{
						get: async (type, ids) =>
							Object.fromEntries(
								ids.filter(id => memory.has(`${type}:${id}`)).map(id => [id, memory.get(`${type}:${id}`)])
							) as never,
						set: async data => {
							for (const [type, bucket] of Object.entries(data))
								for (const [id, value] of Object.entries(bucket ?? {})) memory.set(`${type}:${id}`, value)
						}
					},
					logger as never,
					{ maxCommitRetries: 1, delayBetweenTriesMs: 0 }
				)
				const sender = makeLibSignalRepository(
					{ creds: initAuthCreds(), keys: senderKeys },
					logger as never,
					async () => undefined
				)
				cleanups.push(async () => {
					await sender.close?.()
					await sender.waitForClose()
					await receiver.close?.()
					await receiver.waitForClose()
				})
				await sender.injectE2ESession({
					jid: me,
					session: {
						registrationId: auth.state.creds.registrationId,
						identityKey: generateSignalPubKey(auth.state.creds.signedIdentityKey.public),
						signedPreKey: {
							keyId: auth.state.creds.signedPreKey.keyId,
							publicKey: generateSignalPubKey(auth.state.creds.signedPreKey.keyPair.public),
							signature: auth.state.creds.signedPreKey.signature
						},
						preKey: { keyId: 1, publicKey: generateSignalPubKey(prekey.public) }
					}
				})
				const encrypted = await sender.encryptMessage({
					jid: me,
					data: writeRandomPadMax16(proto.Message.encode({ conversation: 'durable' }).finish())
				})
				const stanza: BinaryNode = {
					tag: 'message',
					attrs: { id: 'DURABILITY', from: peer, t: '1770000000', type: 'text' },
					content: [{ tag: 'enc', attrs: { type: encrypted.type }, content: encrypted.ciphertext }]
				}
				const journal = auth.state.keys.inboundDecryptPersistence!.journal
				const decrypts = jest.spyOn(receiver, 'decryptMessage')
				const decode = () =>
					decryptMessageNode(
						stanza,
						me,
						'',
						receiver,
						logger as never,
						undefined,
						undefined,
						journal,
						receiverKeys.stageInboundDecrypt
					)

				const startedAt = Date.now()
				const error = (await settle(() => decode().decrypt())) as
					| { name?: unknown; operation?: unknown; cause?: unknown }
					| undefined
				const elapsedMs = Date.now() - startedAt
				expect({
					name: error?.name,
					operation: error?.operation,
					cause: refusalFields(error?.cause),
					decrypts: decrypts.mock.calls.length,
					commits: counter.commits,
					retryWarnings: commitRetryWarnings(logger).length,
					waitedForARetry: elapsedMs >= TRANSACTION_OPTS.delayBetweenTriesMs
				}).toEqual({
					name: 'InboundDecryptJournalError',
					operation: 'key-commit',
					cause: EXPECTED_REFUSAL,
					decrypts: 1,
					commits: 1,
					retryWarnings: 0,
					waitedForARetry: false
				})
				// Nothing was written: the ciphertext still decrypts with the same pre-key once the mode is fixed.
				expect(journalRows(auth.db)).toBe(0)
				expect(Object.keys(await auth.state.keys.get('pre-key', ['1']))).toEqual(['1'])
				auth.db.pragma('journal_mode = WAL')
				const redelivered = decode()
				await redelivered.decrypt()
				expect(redelivered.fullMessage.message?.conversation).toBe('durable')
				expect(await journal.getCommitted!(inboundDecryptJournalKey('DURABILITY', encrypted.ciphertext))).toBeDefined()
			},
			60_000
		)

		it.each(drivers)(
			'%s: makeSocket refuses the atomic journal on a MEMORY file connection before allocating a transport',
			async driver => {
				const auth = await openAuth(driver, multi, ['journal_mode = MEMORY'])
				const keys = makeCacheableSignalKeyStore(auth.state.keys, makeTestLogger() as never)
				const build = (overrides: Record<string, unknown> = {}) =>
					makeWASocket({
						...DEFAULT_CONNECTION_CONFIG,
						auth: { creds: auth.state.creds, keys },
						fireInitQueries: false,
						logger: makeTestLogger(),
						...overrides
					} as never)
				const refusedConfigs = [
					{},
					{ inboundDecryptJournalMode: 'atomic' },
					{ inboundDecryptJournal: auth.state.keys.inboundDecryptPersistence!.journal }
				]
				// A build that constructs the socket instead of refusing must not leave it running.
				const attempt = async (overrides: Record<string, unknown>) => {
					let socket: Socket | undefined
					const error = await settle(() => {
						socket = build(overrides)
					})
					if (socket) {
						await socket.end(new Error('test complete'))
						socket.ev.destroy()
					}

					return error
				}

				for (const overrides of refusedConfigs) {
					const before = clients.length
					const error = await attempt(overrides)
					expect([Object.keys(overrides), refusalFields(error), clients.length - before]).toEqual([
						Object.keys(overrides),
						EXPECTED_REFUSAL,
						0
					])
				}

				// Configurations that do not use the atomic journal construct; the ordered journal is the exit.
				for (const overrides of [{ inboundDecryptJournalMode: 'ordered' }, { inboundDecryptJournal: false }]) {
					const before = clients.length
					expect([Object.keys(overrides), await attempt(overrides), clients.length - before]).toEqual([
						Object.keys(overrides),
						undefined,
						1
					])
				}
			},
			60_000
		)
	})

describe('durability refusal while receiving', () => {
	const stanza = (): BinaryNode => ({
		tag: 'message',
		attrs: {
			id: 'DURABILITY-RECV-1',
			from: PEER_LID,
			type: 'chat',
			t: '1789500001',
			addressing_mode: 'lid',
			sender_pn: PEER_PN
		},
		content: [{ tag: 'enc', attrs: { type: 'msg' }, content: payload() }]
	})

	function payload(): Uint8Array {
		const body = proto.Message.encode(proto.Message.create({ conversation: 'durability' })).finish()
		const padded = new Uint8Array(body.length + 1)
		padded.set(body)
		padded[body.length] = 1
		return padded
	}

	const acks = (client: FakeSocketClient) =>
		client.sentNodes.filter(node => node.tag === 'ack' && node.attrs.class === 'message').map(node => node.attrs.error)

	const until = async (predicate: () => boolean, timeoutMs: number) => {
		const deadline = Date.now() + timeoutMs
		while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
	}

	/** A socket over a WAL auth file; the repository's decrypt runs a real key transaction with the journal. */
	const start = async (driver: SqliteDriverName, multi: boolean) => {
		const auth = await openAuth(driver, multi)
		auth.state.creds.me = { id: ME_PN, name: 'durability', lid: ME_LID }
		const logger = makeTestLogger()
		const socket: Socket = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			auth: { creds: auth.state.creds, keys: makeCacheableSignalKeyStore(auth.state.keys, logger as never) },
			fireInitQueries: false,
			logger
		} as never)
		cleanups.push(async () => {
			await socket.end(new Error('test complete'))
			socket.ev.destroy()
		})
		const client = clients.at(-1)!
		const keys = socket.authState.keys as unknown as ReturnType<typeof addTransactionCapability>
		let decrypts = 0
		socket.signalRepository.decryptMessage = (async ({
			onDecrypted
		}: {
			onDecrypted?: (plaintext: Uint8Array) => Promise<void>
		}) => {
			decrypts++
			return keys.transactWith({ records: [{ type: 'session', id: 'peer.0' }] }, async () => {
				await keys.set({ session: { 'peer.0': Buffer.from('advanced') } })
				const plaintext = payload()
				await onDecrypted?.(plaintext)
				return plaintext
			})
		}) as never
		socket.signalRepository.migrateSession = async () => ({ migrated: 0, skipped: 0, total: 0 })
		socket.signalRepository.lidMapping.getLIDForPN = async () => null
		socket.signalRepository.lidMapping.getPNForLID = async () => null
		socket.signalRepository.lidMapping.storeLIDPNMappings = async () => ({ stored: 0, skipped: 0, errors: 0 })
		return { auth, socket, client, logger, decrypts: () => decrypts }
	}

	it.each(drivers.flatMap(driver => [false, true].map(multi => [driver, multi] as const)))(
		'%s (multi %s): a journal mode changed after start NACKs the stanza at once, unconfirmed, and the redelivery is processed',
		async (driver, multi) => {
			const { auth, client, logger, decrypts } = await start(driver, multi)
			const counter = countCommits(auth)
			setJournalMode(auth.db, 'memory')
			const startedAt = Date.now()
			client.emit('CB:message', stanza())
			await until(() => acks(client).length > 0, 40_000)
			const elapsedMs = Date.now() - startedAt
			const handlingError = logger.error.mock.calls.find(call => call[1] === 'error in handling message')?.[0] as
				| { error?: { name?: unknown; cause?: unknown } }
				| undefined
			expect({
				acks: acks(client),
				receipts: client.sentNodes.filter(node => node.tag === 'receipt').length,
				error: handlingError?.error?.name,
				cause: refusalFields(handlingError?.error?.cause),
				decrypts: decrypts(),
				commits: counter.commits,
				retryWarnings: commitRetryWarnings(logger).length,
				waitedForARetry: elapsedMs >= TRANSACTION_OPTS.delayBetweenTriesMs
			}).toEqual({
				acks: ['500'],
				receipts: 0,
				error: 'InboundDecryptJournalError',
				cause: EXPECTED_REFUSAL,
				decrypts: 1,
				commits: 1,
				retryWarnings: 0,
				waitedForARetry: false
			})
			expect(journalRows(auth.db)).toBe(0)
			expect(await auth.state.keys.get('session', ['peer.0'])).toEqual({})

			// The server redelivers the NACKed stanza: with a recoverable mode it is decrypted and confirmed.
			auth.db.pragma('journal_mode = WAL')
			client.emit('CB:message', stanza())
			await until(() => acks(client).length > 1, 10_000)
			expect(acks(client)).toEqual(['500', undefined])
			expect(await auth.state.keys.get('session', ['peer.0'])).toEqual({ 'peer.0': Buffer.from('advanced') })
		},
		60_000
	)
})
