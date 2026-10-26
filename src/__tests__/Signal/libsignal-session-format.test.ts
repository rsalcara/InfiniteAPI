import { describe, expect, it } from '@jest/globals'
import { readFileSync } from 'fs'
import * as libsignal from 'libsignal'
import { join } from 'path'
import P from 'pino'
import { makeLibSignalRepository } from '../../Signal/libsignal'
import { forkedKey } from '../../Signal/session-reconcile'
import type { SignalKeyStore } from '../../Types'
import { addTransactionCapability, initAuthCreds } from '../../Utils/auth-utils'
import { Curve, generateSignalPubKey } from '../../Utils/crypto'

/**
 * Alarm for the libsignal-node internals `session-reconcile.ts` reads: `SessionRecord.sessions` by
 * key, each entry's `currentRatchet`, `indexInfo`, `pendingPreKey` and `_chains` with `chainKey`,
 * `chainType` and `messageKeys`, which libsignal's typings do not describe, and the record contract
 * the forked branch relies on (a closed entry under another key is tried to decrypt). A libsignal
 * upgrade that changes them fails here before it can break the PN→LID reconciliation.
 */

const logger = P({ level: 'silent' })
const options = { maxCommitRetries: 1, delayBetweenTriesMs: 0 }
const ME = '5511000000002@s.whatsapp.net'
const PEER = '5511000000001@s.whatsapp.net'
const MY_SESSION = '5511000000001.0'
const PEER_SESSION = '5511000000002.0'

const memoryKeys = (): SignalKeyStore => {
	const stored = new Map<string, unknown>()
	return {
		get: async (type, ids) =>
			Object.fromEntries(
				ids.filter(id => stored.has(`${type}:${id}`)).map(id => [id, stored.get(`${type}:${id}`)])
			) as never,
		set: async data => {
			for (const [type, bucket] of Object.entries(data))
				for (const [id, value] of Object.entries(bucket ?? {}))
					if (value === null || value === undefined) stored.delete(`${type}:${id}`)
					else stored.set(`${type}:${id}`, value)
		}
	}
}

const sessionOf = async (store: SignalKeyStore, id: string) => (await store.get('session', [id]))[id]

/**
 * Our session with a peer that sent us two messages and read our reply, and the peer's session as it
 * was before our reply (the initiator's, still waiting with its prekey message).
 */
const establishedSession = async () => {
	const myStore = memoryKeys()
	const peerStore = memoryKeys()
	const myCreds = initAuthCreds()
	const me = makeLibSignalRepository(
		{ creds: myCreds, keys: addTransactionCapability(myStore, logger, options) },
		logger,
		async () => undefined
	)
	const peer = makeLibSignalRepository(
		{ creds: initAuthCreds(), keys: addTransactionCapability(peerStore, logger, options) },
		logger,
		async () => undefined
	)
	const prekey = Curve.generateKeyPair()
	await myStore.set({ 'pre-key': { '1': prekey } })
	await peer.injectE2ESession({
		jid: ME,
		session: {
			registrationId: myCreds.registrationId,
			identityKey: generateSignalPubKey(myCreds.signedIdentityKey.public),
			signedPreKey: {
				keyId: myCreds.signedPreKey.keyId,
				publicKey: generateSignalPubKey(myCreds.signedPreKey.keyPair.public),
				signature: myCreds.signedPreKey.signature
			},
			preKey: { keyId: 1, publicKey: generateSignalPubKey(prekey.public) }
		}
	})
	// Two messages: the second one is decrypted first, so the first one's key stays stored as skipped.
	const first = await peer.encryptMessage({ jid: ME, data: Buffer.from('first') })
	const second = await peer.encryptMessage({ jid: ME, data: Buffer.from('second') })
	const initiatorBeforeReply = await sessionOf(peerStore, PEER_SESSION)
	await me.decryptMessage({ jid: PEER, ...second })
	const reply = await me.encryptMessage({ jid: PEER, data: Buffer.from('reply') })
	await peer.decryptMessage({ jid: ME, ...reply })
	return {
		stored: await sessionOf(myStore, MY_SESSION),
		initiatorBeforeReply,
		initiatorAfterReply: await sessionOf(peerStore, PEER_SESSION),
		myStore,
		me,
		peer,
		first,
		close: async () => {
			for (const repository of [me, peer]) {
				await repository.close?.()
				await repository.waitForClose()
			}
		}
	}
}

/** The shape session-reconcile reads (its own `SessionEntry`/`MessageChain` types). */
type Chain = { chainKey: { counter: number; key?: Buffer }; chainType: number; messageKeys: Record<string, Buffer> }
type Entry = {
	currentRatchet: { ephemeralKeyPair: { pubKey: Buffer } }
	indexInfo: { baseKey: Buffer; closed: number; used?: number; created?: number }
	pendingPreKey?: { baseKey?: Buffer; preKeyId?: number; signedKeyId?: number }
	_chains: Record<string, Chain>
}
type RecordState = {
	sessions: Record<string, Entry>
	removeOldSessions: () => void
	serialize: () => unknown
	getSessions: () => unknown[]
	getSession: (key: Buffer) => unknown
}

const deserialize = (stored: unknown) => libsignal.SessionRecord.deserialize(stored as never) as unknown as RecordState

/** The only entry of a record holding one session, and its key. */
const onlyEntry = (record: RecordState) => {
	const keys = Object.keys(record.sessions)
	expect(keys).toHaveLength(1)
	return { baseKey: keys[0]!, entry: record.sessions[keys[0]!]! }
}

describe('libsignal session format read by session-reconcile', () => {
	it('is libsignal-node 6, the version the reconciliation was written for', () => {
		const pkg = JSON.parse(readFileSync(join(process.cwd(), 'node_modules/libsignal/package.json'), 'utf8')) as {
			version: string
		}
		expect(pkg.version.split('.')[0]).toBe('6')
	})

	it('keeps sessions by key, with the ratchet, index and chain fields the reconciliation reads', async () => {
		const { stored, close } = await establishedSession()
		try {
			const record = deserialize(stored)
			expect(typeof record.removeOldSessions).toBe('function')
			const { baseKey, entry } = onlyEntry(record)
			expect(entry.indexInfo.baseKey.toString('base64')).toBe(baseKey)
			expect(Buffer.isBuffer(entry.currentRatchet.ephemeralKeyPair.pubKey)).toBe(true)
			expect(entry.indexInfo).toMatchObject({ closed: -1 })
			expect(typeof entry.indexInfo.used).toBe('number')
			expect(typeof entry.indexInfo.created).toBe('number')

			const chains = Object.entries(entry._chains)
			const sending = chains.filter(([, chain]) => chain.chainType === 1)
			const receiving = chains.filter(([, chain]) => chain.chainType === 2)
			expect(sending).toHaveLength(1)
			expect(receiving).toHaveLength(1)
			// The sending chain is named by our current ephemeral key, as `sendingId` assumes.
			const [sendingId, sendingChain] = sending[0]!
			expect(sendingId).toBe(entry.currentRatchet.ephemeralKeyPair.pubKey.toString('base64'))
			expect(sendingChain.chainKey.counter).toBe(0)
			expect(Buffer.isBuffer(sendingChain.chainKey.key)).toBe(true)
			const [, chain] = receiving[0]!
			expect(chain.chainKey.counter).toBe(1)
			expect(Buffer.isBuffer(chain.chainKey.key)).toBe(true)
			// The first message's key stays stored, by its counter, until it is used.
			expect(Object.keys(chain.messageKeys)).toEqual(['0'])
			expect(Buffer.isBuffer(chain.messageKeys['0'])).toBe(true)
		} finally {
			await close()
		}
	})

	it('keeps `pendingPreKey` on the initiator until the peer answers, the field the reconciliation reads', async () => {
		const { initiatorBeforeReply, initiatorAfterReply, close } = await establishedSession()
		try {
			const before = onlyEntry(deserialize(initiatorBeforeReply)).entry
			expect(before.pendingPreKey).toBeDefined()
			expect(Buffer.isBuffer(before.pendingPreKey!.baseKey)).toBe(true)
			expect(before.pendingPreKey).toMatchObject({ preKeyId: 1, signedKeyId: expect.any(Number) })
			expect(deserialize(deserialize(initiatorBeforeReply).serialize()).sessions).toMatchObject({
				[onlyEntry(deserialize(initiatorBeforeReply)).baseKey]: { pendingPreKey: { preKeyId: 1 } }
			})
			// Once the peer answers, the initiator drops it.
			expect(onlyEntry(deserialize(initiatorAfterReply)).entry.pendingPreKey).toBeUndefined()
		} finally {
			await close()
		}
	})

	it('keeps an entry stored under another key, closed, and decrypts a message with it, as the forked branch needs', async () => {
		const { stored, myStore, me, peer, first, close } = await establishedSession()
		try {
			const record = deserialize(stored)
			const { baseKey } = onlyEntry(record)
			record.sessions[forkedKey(baseKey)] = deserialize(stored).sessions[baseKey]!
			const roundTrip = deserialize(record.serialize())
			expect(Object.keys(roundTrip.sessions).sort()).toEqual([baseKey, forkedKey(baseKey)].sort())
			expect(roundTrip.getSessions()).toHaveLength(2)
			// `getSession` finds the session only by its real base key, so a prekey message for it
			// starts no new session. libsignal also decrypts a prekey message with that session only:
			// the forked branch never needs it, since prekey messages come from the chain both share.
			expect(roundTrip.getSession(Buffer.from(baseKey, 'base64'))).toBe(roundTrip.sessions[baseKey])
			expect(first.type).toBe('pkmsg')

			// After our reply the peer sends ordinary messages, which libsignal tries on every entry. The
			// third is skipped: decrypting the fourth stores its key.
			const third = await peer.encryptMessage({ jid: ME, data: Buffer.from('third') })
			const fourth = await peer.encryptMessage({ jid: ME, data: Buffer.from('fourth') })
			expect(third.type).toBe('msg')
			expect(Buffer.from(await me.decryptMessage({ jid: PEER, ...fourth })).toString()).toBe('fourth')
			const holdingThird = await sessionOf(myStore, MY_SESSION)

			// The base entry consumes the third's key; a copy that still holds it goes under the
			// synthetic key, closed. Only that closed entry can then decrypt the third, once.
			expect(Buffer.from(await me.decryptMessage({ jid: PEER, ...third })).toString()).toBe('third')
			const consumed = deserialize(await sessionOf(myStore, MY_SESSION))
			const forked = deserialize(holdingThird).sessions[baseKey]!
			forked.indexInfo.closed = Date.now()
			const keyCount = (entry: Entry) =>
				Object.values(entry._chains).reduce((count, chain) => count + Object.keys(chain.messageKeys).length, 0)
			const forkedKeys = keyCount(forked)
			const baseKeys = keyCount(consumed.sessions[baseKey]!)
			consumed.sessions[forkedKey(baseKey)] = forked
			await myStore.set({ session: { [MY_SESSION]: consumed.serialize() as never } })

			expect(Buffer.from(await me.decryptMessage({ jid: PEER, ...third })).toString()).toBe('third')
			const after = deserialize(await sessionOf(myStore, MY_SESSION))
			// The closed synthetic entry used the third's key; the open base entry did not change.
			expect(keyCount(after.sessions[forkedKey(baseKey)]!)).toBe(forkedKeys - 1)
			expect(keyCount(after.sessions[baseKey]!)).toBe(baseKeys)
			expect(after.sessions[forkedKey(baseKey)]!.indexInfo.closed).not.toBe(-1)
			await expect(me.decryptMessage({ jid: PEER, ...third })).rejects.toThrow()
		} finally {
			await close()
		}
	})
})
