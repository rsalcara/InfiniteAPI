import { afterEach, describe, expect, it, jest } from '@jest/globals'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import { makeLibSignalRepository } from '../../Signal/libsignal'
import type { SignalKeyStore } from '../../Types'
import { addTransactionCapability, initAuthCreds, makeCacheableSignalKeyStore } from '../../Utils/auth-utils'
import { Curve, generateSignalPubKey } from '../../Utils/crypto'
import { decryptMessageNode } from '../../Utils/decode-wa-message'
import { BufferJSON } from '../../Utils/generics'
import { type InboundDecryptJournalEntry, inboundDecryptJournalKey } from '../../Utils/inbound-decrypt-journal'
import { MultiDbSqliteStore } from '../../Utils/multi-db-sqlite/store'
import { useMultiDbSqliteAuthState } from '../../Utils/multi-db-sqlite/use-multi-db-sqlite-auth-state'
import { openSqliteDatabase, type SqliteDriverName } from '../../Utils/sqlite-driver'
import { useSqliteAuthState } from '../../Utils/use-sqlite-auth-state'
import type { BinaryNode } from '../../WABinary'

/**
 * Lifetime of a Signal transaction against concurrent work on the same key store, with real
 * Signal sessions over both SQLite adapters and both drivers:
 *
 * - F02: a nested record scope (the send's encrypt inside its outer transaction) releases the
 *   record lock before the outer transaction commits. A receive that commits the same session in
 *   that window must not be overwritten by the send's older copy.
 * - F13: a transaction that staged Signal mutations and journal rows before `keys.clear()` must
 *   not write them after the clear.
 */

const logger = P({ level: 'silent' })
const drivers: SqliteDriverName[] =
	Number(process.versions.node.split('.')[0]) >= 22 ? ['better-sqlite3', 'node:sqlite'] : ['better-sqlite3']
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const ME = '5511000000002@s.whatsapp.net'
const PEER_USER = '5511000000001'
const PEER = `${PEER_USER}@s.whatsapp.net`
const PEER_SESSION = '5511000000001.0'
const PEER_LID_USER = '9911000000001'
const PEER_LID = `${PEER_LID_USER}@lid`
const options = { maxCommitRetries: 1, delayBetweenTriesMs: 0 }

const fixture = async (driver: SqliteDriverName, multi: boolean) => {
	const dir = await mkdtemp(join(tmpdir(), 'signal-tx-lifetime-'))
	const previous = process.env.INFINITEAPI_SQLITE_DRIVER
	process.env.INFINITEAPI_SQLITE_DRIVER = driver
	let store: MultiDbSqliteStore | undefined
	let db: Awaited<ReturnType<typeof openSqliteDatabase>> | undefined
	let state
	try {
		if (multi) {
			store = new MultiDbSqliteStore({ sessionDir: dir })
			await store.open()
			state = (await useMultiDbSqliteAuthState({ sessionDir: dir, store, logger })).state
		} else {
			db = await openSqliteDatabase(join(dir, 'auth.db'), logger, { driver })
			state = (await useSqliteAuthState({ dbPath: join(dir, 'auth.db'), database: db, logger })).state
		}
	} finally {
		if (previous === undefined) delete process.env.INFINITEAPI_SQLITE_DRIVER
		else process.env.INFINITEAPI_SQLITE_DRIVER = previous
	}

	cleanups.push(async () => {
		if (store) store.close()
		else db!.close()
		await rm(dir, { recursive: true, force: true })
	})
	return state
}

/** Peer key store kept in memory: only our side runs over SQLite. */
const memoryKeys = (): SignalKeyStore => {
	const memory = new Map<string, unknown>()
	return {
		get: async (type, ids) =>
			Object.fromEntries(
				ids.filter(id => memory.has(`${type}:${id}`)).map(id => [id, memory.get(`${type}:${id}`)])
			) as never,
		set: async data => {
			for (const [type, bucket] of Object.entries(data))
				for (const [id, value] of Object.entries(bucket ?? {}))
					if (value === null || value === undefined) memory.delete(`${type}:${id}`)
					else memory.set(`${type}:${id}`, value)
		}
	}
}

/**
 * Our account over a real SQLite adapter (cache wrapper and transaction capability as a socket
 * builds them) and a peer whose first message established the session.
 */
const pair = async (driver: SqliteDriverName, multi: boolean) => {
	const state = await fixture(driver, multi)
	const cacheable = makeCacheableSignalKeyStore(state.keys, logger)
	const keys = addTransactionCapability(cacheable, logger, options)
	const me = makeLibSignalRepository({ creds: state.creds, keys }, logger, async () => undefined)
	const peerKeys = addTransactionCapability(memoryKeys(), logger, options)
	const peerCreds = initAuthCreds()
	const peer = makeLibSignalRepository({ creds: peerCreds, keys: peerKeys }, logger, async () => undefined)
	cleanups.push(async () => {
		for (const repository of [me, peer]) {
			await repository.close?.()
			await repository.waitForClose()
		}

		await keys.destroy?.()
		await peerKeys.destroy?.()
	})
	const prekey = Curve.generateKeyPair()
	await state.keys.set({ 'pre-key': { '1': prekey } })
	await peer.injectE2ESession({
		jid: ME,
		session: {
			registrationId: state.creds.registrationId,
			identityKey: generateSignalPubKey(state.creds.signedIdentityKey.public),
			signedPreKey: {
				keyId: state.creds.signedPreKey.keyId,
				publicKey: generateSignalPubKey(state.creds.signedPreKey.keyPair.public),
				signature: state.creds.signedPreKey.signature
			},
			preKey: { keyId: 1, publicKey: generateSignalPubKey(prekey.public) }
		}
	})
	const first = await peer.encryptMessage({ jid: ME, data: Buffer.from('establish') })
	await me.decryptMessage({ jid: PEER, type: first.type, ciphertext: first.ciphertext })

	const fromPeer = async (text: string) => peer.encryptMessage({ jid: ME, data: Buffer.from(text) })
	const receive = async (message: { type: 'pkmsg' | 'msg'; ciphertext: Uint8Array }) =>
		Buffer.from(await me.decryptMessage({ jid: PEER, type: message.type, ciphertext: message.ciphertext })).toString()
	/** What a repeated inbound ciphertext does: its plaintext when accepted again, the error otherwise. */
	const replay = async (message: { type: 'pkmsg' | 'msg'; ciphertext: Uint8Array }) =>
		receive(message).then(
			text => ({ accepted: true, text }),
			(err: Error) => ({ accepted: false, text: err.message })
		)
	const peerReads = async (message: { type: 'pkmsg' | 'msg'; ciphertext: Uint8Array }) =>
		Buffer.from(await peer.decryptMessage({ jid: ME, type: message.type, ciphertext: message.ciphertext })).toString()
	const storedSession = async () => {
		const value = (await state.keys.get('session', [PEER_SESSION]))[PEER_SESSION]
		return value === undefined ? undefined : JSON.stringify(value, BufferJSON.replacer)
	}

	return { state, cacheable, keys, me, peer, peerCreds, peerKeys, fromPeer, receive, replay, peerReads, storedSession }
}

type Pair = Awaited<ReturnType<typeof pair>>
type Ciphertext = { type: 'pkmsg' | 'msg'; ciphertext: Uint8Array }

/** A second device of the peer (`PEER_USER:1`), whose first message established its own session with us. */
const secondPeerDevice = async (p: Pair) => {
	const jid = `${PEER_USER}:1@s.whatsapp.net`
	const peerKeys = addTransactionCapability(memoryKeys(), logger, options)
	const device = makeLibSignalRepository({ creds: initAuthCreds(), keys: peerKeys }, logger, async () => undefined)
	cleanups.push(async () => {
		await device.close?.()
		await device.waitForClose()
		await peerKeys.destroy?.()
	})
	const prekey = Curve.generateKeyPair()
	await p.state.keys.set({ 'pre-key': { '2': prekey } })
	await device.injectE2ESession({
		jid: ME,
		session: {
			registrationId: p.state.creds.registrationId,
			identityKey: generateSignalPubKey(p.state.creds.signedIdentityKey.public),
			signedPreKey: {
				keyId: p.state.creds.signedPreKey.keyId,
				publicKey: generateSignalPubKey(p.state.creds.signedPreKey.keyPair.public),
				signature: p.state.creds.signedPreKey.signature
			},
			preKey: { keyId: 2, publicKey: generateSignalPubKey(prekey.public) }
		}
	})
	const first = await device.encryptMessage({ jid: ME, data: Buffer.from('establish 1') })
	await p.me.decryptMessage({ jid, type: first.type, ciphertext: first.ciphertext })
	return {
		jid,
		reads: async (message: Ciphertext) =>
			Buffer.from(
				await device.decryptMessage({ jid: ME, type: message.type, ciphertext: message.ciphertext })
			).toString()
	}
}

/** What the receive path does when a stanza reveals the peer's PN/LID pair: store it, then migrate. */
const learnPeerLid = async (p: Pair, repository = p.me) => {
	await p.me.lidMapping.storeLIDPNMappings([{ lid: PEER_LID, pn: PEER }])
	return repository.migrateSession(PEER, PEER_LID)
}

const encrypt = (repository: Pair['me'], jid: string, text: string) =>
	repository.encryptMessage({ jid, data: Buffer.from(text) })

/** A peer message as the receive path decodes it: a protobuf Message with one byte of padding. */
const peerConversation = (p: Pair, text: string) =>
	p.peer.encryptMessage({
		jid: ME,
		data: Buffer.concat([Buffer.from(proto.Message.encode({ conversation: text }).finish()), Buffer.from([1])])
	})

let stanzaCount = 0
/**
 * The receive path's decrypt of a peer stanza (`decryptMessageNode`): from `from`, announcing
 * `senderLid` when given (the stanza that reveals the pair, which stores it and migrates the
 * session before the decrypt). The conversation text, or undefined when it was not decrypted.
 */
const receiveStanza = async (p: Pair, message: Ciphertext, from: string, senderLid?: string) => {
	const stanza: BinaryNode = {
		tag: 'message',
		attrs: {
			id: `STANZA-${++stanzaCount}`,
			from,
			t: '1770000000',
			type: 'text',
			...(senderLid ? { sender_lid: senderLid } : {})
		},
		content: [{ tag: 'enc', attrs: { v: '2', type: message.type }, content: message.ciphertext }]
	}
	const decoded = decryptMessageNode(stanza, ME, '', p.me, logger)
	await decoded.decrypt()
	return decoded.fullMessage.message?.conversation ?? undefined
}

/** The peer starts a new session with us (a reinstall, or a lost session): a new pkmsg base key. */
const peerNewSession = async (p: Pair, preKeyId: number) => {
	const prekey = Curve.generateKeyPair()
	await p.state.keys.set({ 'pre-key': { [String(preKeyId)]: prekey } })
	await p.peer.injectE2ESession({
		jid: ME,
		session: {
			registrationId: p.state.creds.registrationId,
			identityKey: generateSignalPubKey(p.state.creds.signedIdentityKey.public),
			signedPreKey: {
				keyId: p.state.creds.signedPreKey.keyId,
				publicKey: generateSignalPubKey(p.state.creds.signedPreKey.keyPair.public),
				signature: p.state.creds.signedPreKey.signature
			},
			preKey: { keyId: preKeyId, publicKey: generateSignalPubKey(prekey.public) }
		}
	})
}

/** A key bundle of `creds` with a new one-time prekey `preKeyId`, stored in `keys` as a fetch would find it. */
const bundleOf = async (creds: ReturnType<typeof initAuthCreds>, keys: SignalKeyStore, preKeyId: number) => {
	const prekey = Curve.generateKeyPair()
	await keys.set({ 'pre-key': { [String(preKeyId)]: prekey } })
	return {
		registrationId: creds.registrationId,
		identityKey: generateSignalPubKey(creds.signedIdentityKey.public),
		signedPreKey: {
			keyId: creds.signedPreKey.keyId,
			publicKey: generateSignalPubKey(creds.signedPreKey.keyPair.public),
			signature: creds.signedPreKey.signature
		},
		preKey: { keyId: preKeyId, publicKey: generateSignalPubKey(prekey.public) }
	}
}

/** The AI bots of the app: Meta AI (Consumer), Business assistant (Business) and the group bot. */
const AI_BOTS = {
	consumer: '867051314767696@bot',
	business: '718584497008509@bot',
	group: '1273596044787272@bot'
} as const
const BUSINESS_ASSISTANT_PHONE = '13135550202@s.whatsapp.net'

/**
 * An AI bot. The send path fetches its key bundle for its `@bot` JID and injects it under that JID
 * (`resolveSessionFetchJids` keeps it), as the app does; `injectAs` overrides the JID.
 */
const aiBot = async (p: Pair, botJid: string, injectAs = botJid) => {
	const keys = addTransactionCapability(memoryKeys(), logger, options)
	const creds = initAuthCreds()
	const bot = makeLibSignalRepository({ creds, keys }, logger, async () => undefined)
	cleanups.push(async () => {
		await bot.close?.()
		await bot.waitForClose()
		await keys.destroy?.()
	})
	await p.me.injectE2ESession({ jid: injectAs, session: await bundleOf(creds, keys, 7) })
	return {
		reads: async (message: Ciphertext) =>
			Buffer.from(await bot.decryptMessage({ jid: ME, type: message.type, ciphertext: message.ciphertext })).toString()
	}
}

/** A promise the test resolves, plus one the suspended work resolves when it reaches the gate. */
const gate = () => {
	let release!: () => void
	let reached!: () => void
	const released = new Promise<void>(resolve => (release = resolve))
	const entered = new Promise<void>(resolve => (reached = resolve))
	return { release, reached, released, entered }
}

const journalEntry = (key: string): InboundDecryptJournalEntry => ({
	key,
	stanzaId: key,
	e2eType: 'msg',
	plaintext: Buffer.from('staged plaintext'),
	stanza: { tag: 'message', attrs: { id: key, from: PEER }, content: [] }
})

const committedJournal = async (keys: Pick<SignalKeyStore, 'inboundDecryptPersistence'>, key: string) =>
	keys.inboundDecryptPersistence!.journal.getCommitted?.(key)

for (const multi of [false, true])
	describe(`Signal transaction lifetime, ${multi ? 'multi' : 'single'} database`, () => {
		describe('F02: a send transaction never overwrites a concurrent receive', () => {
			it.each(drivers)(
				'%s: a receive committed while the send transaction is open survives the send commit',
				async driver => {
					const p = await pair(driver, multi)
					const send = gate()
					let outbound: { type: 'pkmsg' | 'msg'; ciphertext: Uint8Array } | undefined
					const sending = p.keys.transaction(async () => {
						outbound = await p.me.encryptMessage({ jid: PEER, data: Buffer.from('outbound') })
						send.reached()
						await send.released
					}, ME)
					await send.entered

					const inbound = await p.fromPeer('inbound')
					expect(await p.receive(inbound)).toBe('inbound')
					const afterReceive = await p.storedSession()
					send.release()
					await sending

					expect(await p.storedSession()).toBe(afterReceive)
					expect(await p.replay(inbound)).toMatchObject({ accepted: false })
					// The send's own ratchet advance is kept as well: the peer reads it and both directions go on.
					expect(await p.peerReads(outbound!)).toBe('outbound')
					expect(await p.receive(await p.fromPeer('after'))).toBe('after')
					expect(await p.peerReads(await p.me.encryptMessage({ jid: PEER, data: Buffer.from('next') }))).toBe('next')
				}
			)

			it.each(drivers)('%s: a receive that commits after the send commit keeps both advances', async driver => {
				const p = await pair(driver, multi)
				const send = gate()
				const recv = gate()
				let outbound: { type: 'pkmsg' | 'msg'; ciphertext: Uint8Array } | undefined
				const sending = p.keys.transaction(async () => {
					outbound = await p.me.encryptMessage({ jid: PEER, data: Buffer.from('outbound') })
					send.reached()
					await send.released
				}, ME)
				await send.entered

				const inbound = await p.fromPeer('inbound')
				const receiving = p.me.decryptMessage({
					jid: PEER,
					type: inbound.type,
					ciphertext: inbound.ciphertext,
					onDecrypted: async () => {
						recv.reached()
						await recv.released
					}
				})
				await recv.entered
				send.release()
				await sending
				recv.release()
				expect(Buffer.from(await receiving).toString()).toBe('inbound')

				expect(await p.replay(inbound)).toMatchObject({ accepted: false })
				expect(await p.peerReads(outbound!)).toBe('outbound')
				expect(await p.peerReads(await p.me.encryptMessage({ jid: PEER, data: Buffer.from('next') }))).toBe('next')
			})

			it.each(drivers)(
				'%s: a session the send read before taking its lock is read again under the lock',
				async driver => {
					const p = await pair(driver, multi)
					const send = gate()
					let outbound: { type: 'pkmsg' | 'msg'; ciphertext: Uint8Array } | undefined
					const sending = p.keys.transaction(async () => {
						// assertSessions reads the session inside the send transaction before any encrypt.
						expect(await p.me.validateSession(PEER)).toEqual({ exists: true })
						send.reached()
						await send.released
						outbound = await p.me.encryptMessage({ jid: PEER, data: Buffer.from('outbound') })
					}, ME)
					await send.entered

					const inbound = await p.fromPeer('inbound')
					expect(await p.receive(inbound)).toBe('inbound')
					send.release()
					await sending

					expect(await p.replay(inbound)).toMatchObject({ accepted: false })
					expect(await p.peerReads(outbound!)).toBe('outbound')
					expect(await p.receive(await p.fromPeer('after'))).toBe('after')
				}
			)

			it.each(drivers)(
				'%s: a send that encrypts again after a receive commits keeps all three advances',
				async driver => {
					const p = await pair(driver, multi)
					const send = gate()
					const outbound: Array<{ type: 'pkmsg' | 'msg'; ciphertext: Uint8Array }> = []
					const sending = p.keys.transaction(async () => {
						outbound.push(await p.me.encryptMessage({ jid: PEER, data: Buffer.from('first') }))
						send.reached()
						await send.released
						// The receive superseded the first version: this encrypt reads the committed one.
						outbound.push(await p.me.encryptMessage({ jid: PEER, data: Buffer.from('second') }))
					}, ME)
					await send.entered

					const inbound = await p.fromPeer('inbound')
					expect(await p.receive(inbound)).toBe('inbound')
					send.release()
					await sending

					expect(await p.replay(inbound)).toMatchObject({ accepted: false })
					expect(await p.peerReads(outbound[0]!)).toBe('first')
					expect(await p.peerReads(outbound[1]!)).toBe('second')
					expect(await p.receive(await p.fromPeer('after'))).toBe('after')
				}
			)

			// Two open transactions that encrypt to one session: the newer reads the older's version.
			for (const end of ['older commits first', 'newer commits first', 'newer rolls back'] as const)
				it.each(drivers)(`%s: two open sends to one session, ${end}`, async driver => {
					const p = await pair(driver, multi)
					const older = gate()
					const newer = gate()
					const out: { [send: string]: { type: 'pkmsg' | 'msg'; ciphertext: Uint8Array } } = {}
					const olderSend = p.keys.transaction(async () => {
						out.older = await p.me.encryptMessage({ jid: PEER, data: Buffer.from('older') })
						older.reached()
						await older.released
					}, 'send-older')
					await older.entered
					const newerSend = p.keys.transaction(async () => {
						out.newer = await p.me.encryptMessage({ jid: PEER, data: Buffer.from('newer') })
						newer.reached()
						await newer.released
						if (end === 'newer rolls back') throw new Error('newer send failed')
					}, 'send-newer')
					await newer.entered

					if (end === 'older commits first') {
						older.release()
						await olderSend
						newer.release()
						await newerSend
					} else {
						newer.release()
						if (end === 'newer rolls back') await expect(newerSend).rejects.toThrow('newer send failed')
						else await newerSend
						older.release()
						await olderSend
					}

					expect(await p.peerReads(out.older!)).toBe('older')
					if (end !== 'newer rolls back') expect(await p.peerReads(out.newer!)).toBe('newer')
					expect(await p.peerReads(await p.me.encryptMessage({ jid: PEER, data: Buffer.from('next') }))).toBe('next')
					expect(await p.receive(await p.fromPeer('after'))).toBe('after')
				})

			it.each(drivers)('%s: a session deleted while the send is open stays deleted', async driver => {
				const p = await pair(driver, multi)
				const send = gate()
				const sending = p.keys.transaction(async () => {
					await p.me.encryptMessage({ jid: PEER, data: Buffer.from('outbound') })
					send.reached()
					await send.released
				}, ME)
				await send.entered

				await p.me.deleteSession([PEER])
				expect(await p.storedSession()).toBeUndefined()
				send.release()
				await sending

				expect(await p.storedSession()).toBeUndefined()
				expect(await p.me.validateSession(PEER)).toMatchObject({ exists: false })
			})

			it.each(drivers)(
				'%s: a send that rolls back after a receive read its advance leaves a usable session',
				async driver => {
					const p = await pair(driver, multi)
					const send = gate()
					const sending = p.keys.transaction(async () => {
						await p.me.encryptMessage({ jid: PEER, data: Buffer.from('never sent') })
						send.reached()
						await send.released
						throw new Error('send failed before the stanza left')
					}, ME)
					await send.entered

					const inbound = await p.fromPeer('inbound')
					expect(await p.receive(inbound)).toBe('inbound')
					const afterReceive = await p.storedSession()
					send.release()
					await expect(sending).rejects.toThrow('send failed before the stanza left')

					expect(await p.storedSession()).toBe(afterReceive)
					expect(await p.replay(inbound)).toMatchObject({ accepted: false })
					expect(await p.peerReads(await p.me.encryptMessage({ jid: PEER, data: Buffer.from('retry') }))).toBe('retry')
					expect(await p.receive(await p.fromPeer('after'))).toBe('after')
				}
			)
		})

		describe('F55-01: a PN→LID session migration copies the sessions it reads under its locks', () => {
			it.each(drivers)("%s: a migration while a send is open copies the send's advance", async driver => {
				const p = await pair(driver, multi)
				await p.keys.set({ 'device-list': { [PEER_USER]: ['0'] } })
				const send = gate()
				let before: Ciphertext | undefined
				const sending = p.keys.transaction(async () => {
					before = await encrypt(p.me, PEER, 'before-mapping')
					send.reached()
					await send.released
				}, ME)
				await send.entered

				expect(await learnPeerLid(p)).toMatchObject({ migrated: 1 })
				send.release()
				await sending

				expect(await p.peerReads(before!)).toBe('before-mapping')
				// The LID copy carries the send's advance: its next message key is a new one.
				expect(await p.peerReads(await encrypt(p.me, PEER_LID, 'after-mapping'))).toBe('after-mapping')
				expect(await p.peerReads(await encrypt(p.me, PEER, 'through the pair'))).toBe('through the pair')
				expect(await p.receive(await p.fromPeer('reply'))).toBe('reply')
			})

			it.each(drivers)("%s: a migration while a receive is open copies the receive's advance", async driver => {
				const p = await pair(driver, multi)
				await p.keys.set({ 'device-list': { [PEER_USER]: ['0'] } })
				const inbound = await p.fromPeer('inbound')
				const recv = gate()
				const receiving = p.keys.transaction(async () => {
					expect(await p.receive(inbound)).toBe('inbound')
					recv.reached()
					await recv.released
				}, 'receive')
				await recv.entered

				expect(await learnPeerLid(p)).toMatchObject({ migrated: 1 })
				recv.release()
				await receiving

				// The repeated ciphertext meets the LID session, which already consumed it.
				expect(await p.replay(inbound)).toMatchObject({ accepted: false })
				expect(await p.receive(await p.fromPeer('next'))).toBe('next')
				expect(await p.peerReads(await encrypt(p.me, PEER_LID, 'out'))).toBe('out')
			})

			it.each(drivers)('%s: control: a send committed before the migration', async driver => {
				const p = await pair(driver, multi)
				await p.keys.set({ 'device-list': { [PEER_USER]: ['0'] } })
				const before = await p.keys.transaction(async () => encrypt(p.me, PEER, 'before-mapping'), ME)

				expect(await learnPeerLid(p)).toMatchObject({ migrated: 1 })

				expect(await p.peerReads(before)).toBe('before-mapping')
				expect(await p.peerReads(await encrypt(p.me, PEER_LID, 'after-mapping'))).toBe('after-mapping')
			})

			it.each(drivers)('%s: a migration after a restart keeps the live LID session', async driver => {
				const p = await pair(driver, multi)
				await p.keys.set({ 'device-list': { [PEER_USER]: ['0'] } })
				expect(await learnPeerLid(p)).toMatchObject({ migrated: 1 })
				// The conversation goes on under the LID session; the PN session stays where it was.
				for (const text of ['one', 'two']) expect(await p.peerReads(await encrypt(p.me, PEER_LID, text))).toBe(text)
				const inbound = await p.fromPeer('three')
				expect(await p.receive(inbound)).toBe('three')

				// A new repository (a restart) has no migration cache and migrates again.
				const restarted = makeLibSignalRepository({ creds: p.state.creds, keys: p.keys }, logger, async () => undefined)
				cleanups.push(async () => {
					await restarted.close?.()
					await restarted.waitForClose()
				})
				const again = await learnPeerLid(p, restarted)

				// The stale PN session must not replace it: the next message key is a new one, and the
				// consumed inbound ciphertext stays consumed.
				expect(await p.replay(inbound)).toMatchObject({ accepted: false })
				expect(await p.peerReads(await encrypt(restarted, PEER_LID, 'four'))).toBe('four')
				expect(await p.receive(await p.fromPeer('five'))).toBe('five')
				expect(again).toMatchObject({ migrated: 0, skipped: 1 })
			})

			it.each(drivers)(
				'%s: a migration during a fan-out send to two devices copies both advances, with no deadlock',
				async driver => {
					const p = await pair(driver, multi)
					const second = await secondPeerDevice(p)
					await p.keys.set({ 'device-list': { [PEER_USER]: ['0', '1'] } })
					const send = gate()
					let fanOut: Ciphertext[] = []
					const sending = p.keys.transaction(async () => {
						fanOut = await Promise.all([encrypt(p.me, PEER, 'fan-out 0'), encrypt(p.me, second.jid, 'fan-out 1')])
						send.reached()
						await send.released
					}, ME)
					await send.entered

					expect(await learnPeerLid(p)).toMatchObject({ migrated: 2 })
					send.release()
					await sending

					expect(await p.peerReads(fanOut[0]!)).toBe('fan-out 0')
					expect(await second.reads(fanOut[1]!)).toBe('fan-out 1')
					const [toFirst, toSecond] = await Promise.all([
						encrypt(p.me, PEER_LID, 'after 0'),
						encrypt(p.me, `${PEER_LID_USER}:1@lid`, 'after 1')
					])
					expect(await p.peerReads(toFirst)).toBe('after 0')
					expect(await second.reads(toSecond)).toBe('after 1')
				}
			)
		})

		describe('F55-R2: the migration keeps what both copies consumed, and an encrypt stays on its locked row', () => {
			it.each(drivers)(
				'%s: a LID session that predates the pair keeps the messages its PN copy consumed (R2-01)',
				async driver => {
					const p = await pair(driver, multi)
					await p.keys.set({ 'device-list': { [PEER_USER]: ['0'] } })
					// Before the pair is known the same session is used under both forms: a stanza from the
					// LID (no PN announced) and one from the PN (no LID announced) each consume a message.
					const oldLid = await peerConversation(p, 'old-lid')
					expect(await receiveStanza(p, oldLid, PEER_LID)).toBe('old-lid')
					const newPn = await peerConversation(p, 'new-pn')
					expect(await receiveStanza(p, newPn, PEER)).toBe('new-pn')
					expect(await receiveStanza(p, newPn, PEER)).toBeUndefined()

					// The stanza that reveals the pair: the receive path stores it and migrates.
					expect(await receiveStanza(p, await peerConversation(p, 'pair-arrives'), PEER, PEER_LID)).toBe('pair-arrives')

					// Every message either copy consumed stays consumed under the LID.
					expect(await receiveStanza(p, newPn, PEER)).toBeUndefined()
					expect(await receiveStanza(p, oldLid, PEER_LID)).toBeUndefined()
					expect(await receiveStanza(p, await peerConversation(p, 'after'), PEER)).toBe('after')
					expect(await p.peerReads(await encrypt(p.me, PEER_LID, 'reply'))).toBe('reply')
				}
			)

			it.each(drivers)(
				'%s: distinct sessions under the two forms are both kept, each with what it consumed',
				async driver => {
					const p = await pair(driver, multi)
					await p.keys.set({ 'device-list': { [PEER_USER]: ['0'] } })
					const onLid = await peerConversation(p, 'on-lid')
					expect(await receiveStanza(p, onLid, PEER_LID)).toBe('on-lid')
					// The peer starts a new session, reaching us through the PN.
					await peerNewSession(p, 2)
					const onPn = await peerConversation(p, 'on-pn')
					expect(await receiveStanza(p, onPn, PEER)).toBe('on-pn')

					expect(await receiveStanza(p, await peerConversation(p, 'pair-arrives'), PEER, PEER_LID)).toBe('pair-arrives')

					expect(await receiveStanza(p, onPn, PEER)).toBeUndefined()
					expect(await receiveStanza(p, onLid, PEER_LID)).toBeUndefined()
					expect(await receiveStanza(p, await peerConversation(p, 'after'), PEER)).toBe('after')
					expect(await p.peerReads(await encrypt(p.me, PEER_LID, 'reply'))).toBe('reply')
				}
			)

			it.each(drivers)(
				'%s: a pair stored while an encrypt holds its session writes the advance to the locked row (R2-02)',
				async driver => {
					const p = await pair(driver, multi)
					await p.keys.set({ 'device-list': { [PEER_USER]: ['0'] } })
					// Hold the encrypt after it loaded the PN session under its lock, and let the pair be
					// stored and the migration ask for its locks in that window.
					const loaded = gate()
					const migrationAsks = gate()
					const get = p.keys.get.bind(p.keys)
					let hold = true
					jest.spyOn(p.keys, 'get').mockImplementation(async (type, ids) => {
						const result = await get(type, ids)
						if (hold && type === 'session' && ids.includes(PEER_SESSION) && p.keys.isInTransaction()) {
							hold = false
							loaded.reached()
							await loaded.released
						}

						return result
					})
					const transactWith = p.keys.transactWith.bind(p.keys)
					jest.spyOn(p.keys, 'transactWith').mockImplementation((scope, work) => {
						if (scope.records.some(record => record.type === 'device-list')) migrationAsks.reached()
						return transactWith(scope, work)
					})

					const sending = p.keys.transaction(async () => encrypt(p.me, PEER, 'during-the-pair'), ME)
					await loaded.entered
					const migrating = learnPeerLid(p)
					await migrationAsks.entered
					loaded.release()
					const [outbound] = await Promise.all([sending, migrating])
					jest.restoreAllMocks()

					expect(await p.peerReads(outbound)).toBe('during-the-pair')
					expect(await p.peerReads(await encrypt(p.me, PEER_LID, 'next'))).toBe('next')
					expect(await p.peerReads(await encrypt(p.me, PEER, 'through the pair'))).toBe('through the pair')
				}
			)
		})

		describe('F55-R3: the encrypt follows its locked address, and forked or distant copies stay consistent', () => {
			it.each(
				drivers.flatMap(driver => Object.keys(AI_BOTS).map(bot => [driver, bot as keyof typeof AI_BOTS] as const))
			)(
				'%s: the %s AI bot has its own session at its @bot address, with no PN lookup (R3-01)',
				async (driver, which) => {
					const p = await pair(driver, multi)
					const botJid = AI_BOTS[which]
					const fbid = botJid.split('@')[0]!
					// A LID known for the Business assistant's phone must not pull the bot to it.
					await p.me.lidMapping.storeLIDPNMappings([{ lid: '100000000000001@lid', pn: BUSINESS_ASSISTANT_PHONE }])
					const asked: string[] = []
					for (const method of ['getLIDForPN', 'getKnownLIDForPN'] as const) {
						const original = p.me.lidMapping[method].bind(p.me.lidMapping)
						jest.spyOn(p.me.lidMapping, method).mockImplementation(async (pn: string) => {
							asked.push(pn)
							return original(pn)
						})
					}

					const bot = await aiBot(p, botJid)
					// The send path finds the session (so it fetches no bundle) and encrypts to the @bot JID.
					expect(await p.me.validateSession(botJid)).toMatchObject({ exists: true })
					expect(await bot.reads(await encrypt(p.me, botJid, 'first'))).toBe('first')
					expect(await bot.reads(await encrypt(p.me, botJid, 'second'))).toBe('second')
					jest.restoreAllMocks()

					expect(Object.keys(await p.state.keys.get('session', [`${fbid}.0`]))).toEqual([`${fbid}.0`])
					expect(asked.filter(pn => pn.startsWith(fbid))).toEqual([])
				}
			)

			it.each(drivers)(
				'%s: a bot session stored under its phone before the @bot addressing is not used (R3-01)',
				async driver => {
					const p = await pair(driver, multi)
					// What the motor stored for the Business assistant before it addressed bots by @bot.
					await aiBot(p, AI_BOTS.business, BUSINESS_ASSISTANT_PHONE)

					// The @bot address has no session, so the send path fetches the bot's bundle for it.
					expect(await p.me.validateSession(AI_BOTS.business)).toMatchObject({ exists: false })
					const bot = await aiBot(p, AI_BOTS.business)
					expect(await bot.reads(await encrypt(p.me, AI_BOTS.business, 'after the fetch'))).toBe('after the fetch')
				}
			)

			it.each(drivers)('%s: deleting the session of a @bot JID removes the bot session (R3-01)', async driver => {
				const p = await pair(driver, multi)
				const bot = await aiBot(p, AI_BOTS.business)
				expect(await bot.reads(await encrypt(p.me, AI_BOTS.business, 'before'))).toBe('before')

				await p.me.deleteSession([AI_BOTS.business])
				expect(await p.me.validateSession(AI_BOTS.business)).toMatchObject({ exists: false })
			})

			// The legacy reply-button encrypt (`useLegacyLock`) skips the record lock, and must keep a bot on
			// its @bot address too: a bot outside the app's list, with a phone pair stored for its digits,
			// used to be looked up as a phone there and find no session (PR #56 review).
			it.each(drivers.flatMap(driver => [[driver, 'no phone pair'] as const, [driver, 'a phone pair'] as const]))(
				'%s: the legacy encrypt keeps a bot outside the known list on its @bot address, with %s for its digits',
				async (driver, digits) => {
					const p = await pair(driver, multi)
					const botJid = '555000000000005@bot'
					if (digits === 'a phone pair') {
						await p.me.lidMapping.storeLIDPNMappings([
							{ lid: '100000000000005@lid', pn: '555000000000005@s.whatsapp.net' }
						])
					}

					const asked: string[] = []
					for (const method of ['getLIDForPN', 'getKnownLIDForPN'] as const) {
						const original = p.me.lidMapping[method].bind(p.me.lidMapping)
						jest.spyOn(p.me.lidMapping, method).mockImplementation(async (pn: string) => {
							asked.push(pn)
							return original(pn)
						})
					}

					const bot = await aiBot(p, botJid)
					const legacy = await p.me.encryptMessage({ jid: botJid, data: Buffer.from('legacy'), useLegacyLock: true })
					expect(await bot.reads(legacy)).toBe('legacy')
					expect(await bot.reads(await encrypt(p.me, botJid, 'ordinary'))).toBe('ordinary')
					jest.restoreAllMocks()
					expect(asked.filter(pn => pn.startsWith('555000000000005'))).toEqual([])
				}
			)

			it.each(drivers)(
				'%s: a pair stored before an encrypt takes its lock moves the encrypt to the LID row (R3-02)',
				async driver => {
					const p = await pair(driver, multi)
					await p.keys.set({ 'device-list': { [PEER_USER]: ['0'] } })
					// Hold the encrypt after it resolved the PN address and before it takes the lock on it,
					// and let the pair be stored and the session migrated in that window.
					const waiting = gate()
					const transactWith = p.keys.transactWith.bind(p.keys)
					let hold = true
					jest.spyOn(p.keys, 'transactWith').mockImplementation((async (scope, work) => {
						const [record] = scope.records
						if (hold && scope.records.length === 1 && record?.type === 'session' && record.id === PEER_SESSION) {
							hold = false
							waiting.reached()
							await waiting.released
						}

						return transactWith(scope, work)
					}) as typeof transactWith)

					const sending = p.keys.transaction(async () => encrypt(p.me, PEER, 'resolved-before-the-pair'), ME)
					await waiting.entered
					expect(await learnPeerLid(p)).toMatchObject({ migrated: 1 })
					waiting.release()
					const outbound = await sending
					jest.restoreAllMocks()

					expect(await p.peerReads(outbound)).toBe('resolved-before-the-pair')
					// The LID session carries that send: its next message key is a new one.
					expect(await p.peerReads(await encrypt(p.me, PEER_LID, 'next'))).toBe('next')
					expect(await p.peerReads(await encrypt(p.me, PEER, 'through the pair'))).toBe('through the pair')
					expect(await p.receive(await p.fromPeer('reply'))).toBe('reply')
				}
			)

			it.each(drivers.flatMap(driver => [[driver, 'LID'] as const, [driver, 'PN'] as const]))(
				'%s: copies that sent on separate ratchet steps are both kept closed, the peer taking the %s one (R3-03)',
				async (driver, taken) => {
					const p = await pair(driver, multi)
					await p.keys.set({ 'device-list': { [PEER_USER]: ['0'] } })
					// Before the pair each form receives a message and answers it on a ratchet step of its own.
					const onLid = await peerConversation(p, 'on-lid')
					expect(await receiveStanza(p, onLid, PEER_LID)).toBe('on-lid')
					const onPn = await peerConversation(p, 'on-pn')
					expect(await receiveStanza(p, onPn, PEER)).toBe('on-pn')
					const fromPn = await encrypt(p.me, PEER, 'pn-out')
					const fromLid = await encrypt(p.me, PEER_LID, 'lid-out')
					// The peer takes the step whose message reaches it first.
					expect(await p.peerReads(taken === 'LID' ? fromLid : fromPn)).toBe(taken === 'LID' ? 'lid-out' : 'pn-out')

					// Its answer reveals the pair. Nothing says which step the peer took: its answer
					// decrypts on that one, and neither is used to send.
					const answer = await peerConversation(p, 'answer')
					expect(await receiveStanza(p, answer, PEER, PEER_LID)).toBe('answer')
					expect(await p.me.validateSession(PEER)).toMatchObject({ exists: false })
					expect(await p.me.validateSession(PEER_LID)).toMatchObject({ exists: false })
					for (const consumed of [onLid, onPn, answer]) expect(await receiveStanza(p, consumed, PEER)).toBeUndefined()

					// A restart migrates again, and leaves the forked session as it is.
					const restarted = makeLibSignalRepository(
						{ creds: p.state.creds, keys: p.keys },
						logger,
						async () => undefined
					)
					cleanups.push(async () => {
						await restarted.close?.()
						await restarted.waitForClose()
					})
					expect(await learnPeerLid(p, restarted)).toMatchObject({ migrated: 0, skipped: 1 })
					expect(await restarted.validateSession(PEER)).toMatchObject({ exists: false })
					expect(await receiveStanza(p, answer, PEER_LID)).toBeUndefined()
					expect(await receiveStanza(p, await peerConversation(p, 'still on its step'), PEER)).toBe('still on its step')

					// The send path fetches the peer's bundle (`assertSessions`) and starts a new session.
					await p.me.injectE2ESession({ jid: PEER_LID, session: await bundleOf(p.peerCreds, p.peerKeys, 3) })
					expect(await p.peerReads(await encrypt(p.me, PEER, 'new session'))).toBe('new session')
					expect(await receiveStanza(p, await peerConversation(p, 'on the new session'), PEER)).toBe(
						'on the new session'
					)
					expect(await p.peerReads(await encrypt(p.me, PEER_LID, 'goes on'))).toBe('goes on')
				}
			)

			it.each(drivers)(
				'%s: copies more than 2000 messages apart keep only what neither consumed (R3-04)',
				async driver => {
					const p = await pair(driver, multi)
					await p.keys.set({ 'device-list': { [PEER_USER]: ['0'] } })
					const onLid = await peerConversation(p, 'on-lid')
					expect(await receiveStanza(p, onLid, PEER_LID)).toBe('on-lid')
					// The PN copy goes past 2000 messages ahead of the LID one (libsignal derives at most 2000
					// keys ahead of a chain, so it takes two messages to get there).
					const later: Ciphertext[] = []
					for (let index = 0; index <= 2002; index++) later.push(await peerConversation(p, `pn-${index}`))
					expect(await receiveStanza(p, later[1998]!, PEER)).toBe('pn-1998')
					expect(await receiveStanza(p, later[2002]!, PEER)).toBe('pn-2002')

					expect(await receiveStanza(p, await peerConversation(p, 'pair-arrives'), PEER, PEER_LID)).toBe('pair-arrives')

					// What either copy consumed stays consumed; what neither did still decrypts.
					expect(await receiveStanza(p, onLid, PEER_LID)).toBeUndefined()
					expect(await receiveStanza(p, later[1998]!, PEER)).toBeUndefined()
					expect(await receiveStanza(p, later[5]!, PEER)).toBe('pn-5')
					expect(await receiveStanza(p, later[5]!, PEER)).toBeUndefined()
					expect(await p.peerReads(await encrypt(p.me, PEER_LID, 'reply'))).toBe('reply')
				},
				120_000
			)
		})

		describe('F13: keys.clear() fences transactions that began before it', () => {
			it.each(drivers)(
				'%s: a decrypt suspended before its commit writes neither the session nor the journal after clear',
				async driver => {
					const p = await pair(driver, multi)
					const inbound = await p.fromPeer('inbound')
					const recv = gate()
					const receiving = p.me.decryptMessage({
						jid: PEER,
						type: inbound.type,
						ciphertext: inbound.ciphertext,
						onDecrypted: async () => {
							p.keys.stageInboundDecrypt!(journalEntry('staged-before-clear'))
							recv.reached()
							await recv.released
						}
					})
					await recv.entered
					await p.state.keys.clear!()
					recv.release()

					await expect(receiving).rejects.toMatchObject({ code: 'ERR_AUTH_KEYS_CLEARED' })
					expect(await p.storedSession()).toBeUndefined()
					expect(await committedJournal(p.state.keys, 'staged-before-clear')).toBeUndefined()
					expect(await p.state.keys.inboundDecryptPersistence!.journal.get('staged-before-clear')).toBeUndefined()
				}
			)

			it.each(drivers)(
				'%s: a received stanza refused by the clear is not decrypted again under the new generation',
				async driver => {
					const p = await pair(driver, multi)
					const inbound = await p.fromPeer('inbound')
					const stanza: BinaryNode = {
						tag: 'message',
						attrs: { id: 'CLEARED', from: PEER, t: '1770000000', type: 'text' },
						content: [{ tag: 'enc', attrs: { type: inbound.type }, content: inbound.ciphertext }]
					}
					// The receive path's own decrypt, held after its plaintext is staged and before its commit.
					const recv = gate()
					const decryptMessage = p.me.decryptMessage.bind(p.me)
					const decrypts = jest.spyOn(p.me, 'decryptMessage').mockImplementation(async args =>
						decryptMessage({
							...args,
							onDecrypted: async plaintext => {
								await args.onDecrypted?.(plaintext)
								if (decrypts.mock.calls.length > 1) return
								recv.reached()
								await recv.released
							}
						})
					)
					const receiving = decryptMessageNode(
						stanza,
						ME,
						'',
						p.me,
						logger,
						undefined,
						undefined,
						p.state.keys.inboundDecryptPersistence!.journal,
						p.keys.stageInboundDecrypt
					).decrypt()
					await recv.entered
					await p.state.keys.clear!()
					recv.release()

					const error = (await receiving.then(
						() => undefined,
						(err: unknown) => err
					)) as { name?: string; operation?: string; cause?: { code?: string } } | undefined
					expect({
						name: error?.name,
						operation: error?.operation,
						cause: error?.cause?.code,
						decrypts: decrypts.mock.calls.length
					}).toEqual({
						name: 'InboundDecryptJournalError',
						operation: 'key-commit',
						cause: 'ERR_AUTH_KEYS_CLEARED',
						decrypts: 1
					})
					expect(await p.storedSession()).toBeUndefined()
					const journalKey = inboundDecryptJournalKey('CLEARED', inbound.ciphertext)
					expect(await p.state.keys.inboundDecryptPersistence!.journal.get(journalKey)).toBeUndefined()
				}
			)

			it.each(drivers)(
				'%s: a plain transaction staged before a clear through the cache wrapper is refused too',
				async driver => {
					const p = await pair(driver, multi)
					const tx = gate()
					const writing = p.keys.transactWith({ records: [{ type: 'session', id: 'late.0' }] }, async () => {
						await p.keys.set({ session: { 'late.0': Buffer.from('staged before clear') } })
						tx.reached()
						await tx.released
					})
					await tx.entered
					await p.cacheable.clear!()
					tx.release()

					await expect(writing).rejects.toMatchObject({ code: 'ERR_AUTH_KEYS_CLEARED' })
					expect(await p.state.keys.get('session', ['late.0'])).toEqual({})
					expect(await p.keys.get('session', ['late.0'])).toEqual({})
				}
			)

			it.each(drivers)('%s: a send staged before the clear is not handed to a later transaction', async driver => {
				const p = await pair(driver, multi)
				const send = gate()
				const sending = p.keys.transaction(async () => {
					await p.me.encryptMessage({ jid: PEER, data: Buffer.from('outbound') })
					send.reached()
					await send.released
				}, ME)
				await send.entered
				await p.state.keys.clear!()

				// A transaction that begins after the clear sees the cleared store, not the send's
				// pre-clear session.
				const after = await p.keys.transactWith(
					{ records: [{ type: 'session', id: PEER_SESSION }] },
					async () => (await p.keys.get('session', [PEER_SESSION]))[PEER_SESSION]
				)
				expect(after).toBeUndefined()
				send.release()
				await expect(sending).rejects.toMatchObject({ code: 'ERR_AUTH_KEYS_CLEARED' })
				expect(await p.storedSession()).toBeUndefined()
			})

			it.each(drivers)('%s: the cache wrapper serves nothing cached before a clear that bypassed it', async driver => {
				const p = await pair(driver, multi)
				expect(await p.cacheable.get('session', [PEER_SESSION])).toHaveProperty([PEER_SESSION])
				await p.state.keys.clear!()
				expect(await p.cacheable.get('session', [PEER_SESSION])).toEqual({})
				expect(await p.me.validateSession(PEER)).toMatchObject({ exists: false })
			})

			it.each(drivers)('%s: transactions that begin after the clear commit normally', async driver => {
				const p = await pair(driver, multi)
				await p.state.keys.clear!()
				await p.keys.transactWith({ records: [{ type: 'session', id: 'fresh.0' }] }, async () => {
					await p.keys.set({ session: { 'fresh.0': Buffer.from('after clear') } })
					p.keys.stageInboundDecrypt!(journalEntry('after-clear'))
				})
				expect(await p.state.keys.get('session', ['fresh.0'])).toEqual({ 'fresh.0': Buffer.from('after clear') })
				expect(await committedJournal(p.state.keys, 'after-clear')).toEqual(Buffer.from('staged plaintext'))
			})
		})
	})
