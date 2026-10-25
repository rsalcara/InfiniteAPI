import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import { SenderKeyRecord } from '../../Signal/Group/sender-key-record'
import { makeLibSignalRepository } from '../../Signal/libsignal'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import type { SignalRepositoryWithLIDStore } from '../../Types/Signal'
import { addTransactionCapability, initAuthCreds } from '../../Utils/auth-utils'
import { Curve, generateSignalPubKey } from '../../Utils/crypto'
import { decryptMessageNode } from '../../Utils/decode-wa-message'
import { unpadRandomMax16, writeRandomPadMax16 } from '../../Utils/generics'
import {
	type InboundDecryptJournal,
	type InboundDecryptJournalEntry,
	InboundDecryptJournalError,
	InboundDecryptJournalWriteError
} from '../../Utils/inbound-decrypt-journal'
import { InboundDecryptJournalBackend } from '../../Utils/multi-db-sqlite/inbound-decrypt-journal-backend'
import { MultiDbSqliteStore } from '../../Utils/multi-db-sqlite/store'
import { openSqliteDatabase } from '../../Utils/sqlite-driver'
import type { BinaryNode } from '../../WABinary'

/**
 * A51-01: the Signal advance commits before the consumer has the message. These
 * tests run real Signal sessions (1:1 pkmsg/msg and group skmsg): once the chain
 * advanced, the same ciphertext cannot be decrypted again, so a stanza that was
 * not confirmed is only recoverable from the plaintext journal.
 */

const logger = P({ level: 'silent' })

const SENDER_PN = '5511900000001@s.whatsapp.net'
const ME_PN = '5511900000002@s.whatsapp.net'
const ME_LID = '100000000000002@lid'
const GROUP = '120363000000000009@g.us'
const PRE_KEY_ID = 1

const makeMemoryKeys = () => {
	const data = new Map<string, Map<string, unknown>>()
	let failCommit = false
	const store: SignalKeyStore = {
		get: async (type, ids) => {
			const bucket = data.get(type)
			const result: Record<string, unknown> = {}
			for (const id of ids) {
				const value = bucket?.get(id)
				if (value !== undefined) result[id] = value
			}

			return result as never
		},
		set: async (set: SignalDataSet) => {
			if (failCommit && (set.session || set['sender-key'])) throw new Error('injected key commit failure')
			for (const [type, records] of Object.entries(set)) {
				const bucket = data.get(type) ?? new Map<string, unknown>()
				data.set(type, bucket)
				for (const [id, value] of Object.entries(records ?? {})) {
					if (value === null) bucket.delete(id)
					else bucket.set(id, value)
				}
			}
		}
	}
	const keys = addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
	const ids = (type: string) => [...(data.get(type)?.keys() ?? [])]
	return { keys, ids, failCommits: (fail: boolean) => (failCommit = fail) }
}

const repositories: SignalRepositoryWithLIDStore[] = []

const makeParty = async () => {
	const creds = initAuthCreds()
	const { keys, ids, failCommits } = makeMemoryKeys()
	const openRepository = () => {
		const repository = makeLibSignalRepository({ creds, keys }, logger, async () => undefined)
		repositories.push(repository)
		return repository
	}

	const repository = openRepository()
	const preKey = Curve.generateKeyPair()
	await keys.set({ 'pre-key': { [PRE_KEY_ID]: preKey } })
	return {
		keys,
		repository,
		ids,
		failCommits,
		openRepository,
		bundle: {
			registrationId: creds.registrationId,
			identityKey: generateSignalPubKey(creds.signedIdentityKey.public),
			signedPreKey: {
				keyId: creds.signedPreKey.keyId,
				publicKey: generateSignalPubKey(creds.signedPreKey.keyPair.public),
				signature: creds.signedPreKey.signature
			},
			preKey: { keyId: PRE_KEY_ID, publicKey: generateSignalPubKey(preKey.public) }
		}
	}
}

const padded = (text: string) => writeRandomPadMax16(proto.Message.encode({ conversation: text }).finish())

const directStanza = (id: string, type: string, ciphertext: Uint8Array): BinaryNode => ({
	tag: 'message',
	attrs: { id, from: SENDER_PN, t: '1770000000', type: 'text' },
	content: [{ tag: 'enc', attrs: { type, v: '2' }, content: ciphertext }]
})

const groupStanza = (id: string, ciphertext: Uint8Array): BinaryNode => ({
	tag: 'message',
	attrs: { id, from: GROUP, participant: SENDER_PN, t: '1770000000', type: 'text' },
	content: [{ tag: 'enc', attrs: { type: 'skmsg', v: '2' }, content: ciphertext }]
})

const makeJournal = (onPut?: (entry: InboundDecryptJournalEntry) => void) => {
	const entries = new Map<string, InboundDecryptJournalEntry>()
	const journal: InboundDecryptJournal = {
		put: entry => {
			onPut?.(entry)
			entries.set(entry.key, entry)
		},
		get: key => entries.get(key)?.plaintext,
		delete: keys => {
			for (const key of keys) entries.delete(key)
		}
	}
	return { journal, entries }
}

const decode = async (
	stanza: BinaryNode,
	repository: SignalRepositoryWithLIDStore,
	journal?: InboundDecryptJournal
) => {
	const decoded = decryptMessageNode(stanza, ME_PN, ME_LID, repository, logger, undefined, undefined, journal)
	await decoded.decrypt()
	return decoded
}

describe('inbound decrypt journal (A51-01)', () => {
	afterEach(async () => {
		for (const repository of repositories.splice(0)) {
			await repository.close?.()
			await repository.waitForClose()
		}
	})

	it('without a journal, a stanza redelivered after the advance committed is lost', async () => {
		const me = await makeParty()
		const sender = await makeParty()
		await sender.repository.injectE2ESession({ jid: ME_PN, session: me.bundle })
		const { type, ciphertext } = await sender.repository.encryptMessage({ jid: ME_PN, data: padded('lost') })

		const first = await decode(directStanza('J-LOST', type, ciphertext), me.repository)
		expect(first.fullMessage.message?.conversation).toBe('lost')

		const redelivered = await decode(directStanza('J-LOST', type, ciphertext), me.repository)
		expect(redelivered.fullMessage.messageStubType).toBe(proto.WebMessageInfo.StubType.CIPHERTEXT)
	})

	it('answers the redelivered pkmsg and the following msg from the journal', async () => {
		const me = await makeParty()
		const sender = await makeParty()
		await sender.repository.injectE2ESession({ jid: ME_PN, session: me.bundle })
		const first = await sender.repository.encryptMessage({ jid: ME_PN, data: padded('first') })
		const { journal, entries } = makeJournal()

		// Delivered and decrypted, but never confirmed (crash / rejected admission).
		const delivered = await decode(directStanza('J-1', first.type, first.ciphertext), me.repository, journal)
		expect(delivered.fullMessage.message?.conversation).toBe('first')
		expect(entries.size).toBe(1)

		const redelivered = await decode(directStanza('J-1', first.type, first.ciphertext), me.repository, journal)
		expect(redelivered.fullMessage.messageStubType).toBeUndefined()
		expect(redelivered.fullMessage.message?.conversation).toBe('first')
		expect(redelivered.decryptJournalKeys).toEqual(delivered.decryptJournalKeys)

		// The session itself is intact: the next message decrypts normally.
		const second = await sender.repository.encryptMessage({ jid: ME_PN, data: padded('second') })
		const next = await decode(directStanza('J-2', second.type, second.ciphertext), me.repository, journal)
		expect(next.fullMessage.message?.conversation).toBe('second')
	})

	it('stores the plaintext before the session advance is committed', async () => {
		const me = await makeParty()
		const sender = await makeParty()
		await sender.repository.injectE2ESession({ jid: ME_PN, session: me.bundle })
		const { type, ciphertext } = await sender.repository.encryptMessage({ jid: ME_PN, data: padded('order') })
		const sessionsAtPut: string[][] = []
		const { journal } = makeJournal(() => sessionsAtPut.push(me.ids('session')))

		await decode(directStanza('J-ORDER', type, ciphertext), me.repository, journal)

		expect(sessionsAtPut).toEqual([[]])
		expect(me.ids('session')).toHaveLength(1)
	})

	it('aborts the key commit and fails the stanza when the journal cannot store the plaintext', async () => {
		const me = await makeParty()
		const sender = await makeParty()
		await sender.repository.injectE2ESession({ jid: ME_PN, session: me.bundle })
		const { type, ciphertext } = await sender.repository.encryptMessage({ jid: ME_PN, data: padded('retry me') })
		const failing: InboundDecryptJournal = {
			put: () => {
				throw new Error('disk full')
			},
			get: () => undefined,
			delete: () => {}
		}

		const stanza = directStanza('J-FAIL', type, ciphertext)
		const decoded = decryptMessageNode(stanza, ME_PN, ME_LID, me.repository, logger, undefined, undefined, failing)
		await expect(decoded.decrypt()).rejects.toBeInstanceOf(InboundDecryptJournalWriteError)
		expect(me.ids('session')).toEqual([])
		expect(me.ids('pre-key')).toEqual([String(PRE_KEY_ID)])

		// Abort must also survive close, which flushes committed prekey deletions.
		await me.repository.close?.()
		await me.repository.waitForClose()
		expect(me.ids('pre-key')).toEqual([String(PRE_KEY_ID)])
		const reopened = me.openRepository()
		const { journal } = makeJournal()
		const redelivered = await decode(stanza, reopened, journal)
		expect(redelivered.fullMessage.message?.conversation).toBe('retry me')
	})

	it('does not admit journaled plaintext when the fresh pkmsg key commit fails', async () => {
		const me = await makeParty()
		const sender = await makeParty()
		await sender.repository.injectE2ESession({ jid: ME_PN, session: me.bundle })
		const encrypted = await sender.repository.encryptMessage({ jid: ME_PN, data: padded('commit retry') })
		const stanza = directStanza('J-COMMIT', encrypted.type, encrypted.ciphertext)
		const { journal, entries } = makeJournal()
		me.failCommits(true)
		await expect(decode(stanza, me.repository, journal)).rejects.toMatchObject({
			operation: 'key-commit'
		})
		expect(entries.size).toBe(1)
		expect(me.ids('session')).toEqual([])
		me.failCommits(false)
		await me.repository.close?.()
		await me.repository.waitForClose()
		expect(me.ids('pre-key')).toEqual([String(PRE_KEY_ID)])
		const redelivered = await decode(stanza, me.openRepository(), journal)
		expect(redelivered.fullMessage.message?.conversation).toBe('commit retry')
	})

	it('propagates journal read failures without a ciphertext stub or quarantine', async () => {
		const me = await makeParty()
		const sender = await makeParty()
		await sender.repository.injectE2ESession({ jid: ME_PN, session: me.bundle })
		const encrypted = await sender.repository.encryptMessage({ jid: ME_PN, data: padded('read retry') })
		const stanza = directStanza('J-READ', encrypted.type, encrypted.ciphertext)
		const { journal } = makeJournal()
		await decode(stanza, me.repository, journal)
		const decoded = decryptMessageNode(stanza, ME_PN, ME_LID, me.repository, logger, undefined, undefined, {
			...journal,
			get: () => {
				throw new Error('SQLITE_IOERR read failure')
			}
		})
		await expect(decoded.decrypt()).rejects.toBeInstanceOf(InboundDecryptJournalError)
		expect(decoded.fullMessage.messageStubType).toBeUndefined()
		const redelivered = await decode(stanza, me.repository, journal)
		expect(redelivered.fullMessage.message?.conversation).toBe('read retry')
	})

	it('journals and replays an actual msg after the bidirectional handshake', async () => {
		const me = await makeParty()
		const sender = await makeParty()
		await sender.repository.injectE2ESession({ jid: ME_PN, session: me.bundle })
		const initial = await sender.repository.encryptMessage({ jid: ME_PN, data: padded('initial') })
		await me.repository.decryptMessage({ jid: SENDER_PN, type: initial.type, ciphertext: initial.ciphertext })
		const reply = await me.repository.encryptMessage({ jid: SENDER_PN, data: padded('reply') })
		await sender.repository.decryptMessage({ jid: ME_PN, type: reply.type, ciphertext: reply.ciphertext })
		const encrypted = await sender.repository.encryptMessage({ jid: ME_PN, data: padded('actual msg') })
		expect(encrypted.type).toBe('msg')
		const stanza = directStanza('J-MSG', encrypted.type, encrypted.ciphertext)
		const { journal } = makeJournal()
		await decode(stanza, me.repository, journal)
		const redelivered = await decode(stanza, me.repository, journal)
		expect(redelivered.fullMessage.message?.conversation).toBe('actual msg')
		expect(redelivered.fullMessage.messageStubType).toBeUndefined()
	})

	it('answers a redelivered group skmsg from the journal', async () => {
		const me = await makeParty()
		const sender = await makeParty()
		const { ciphertext, senderKeyDistributionMessage } = await sender.repository.encryptGroupMessage({
			group: GROUP,
			meId: SENDER_PN,
			data: padded('group')
		})
		await me.repository.processSenderKeyDistributionMessage({
			authorJid: SENDER_PN,
			item: { groupId: GROUP, axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage }
		})
		const { journal, entries } = makeJournal()

		const delivered = await decode(groupStanza('J-GROUP', ciphertext), me.repository, journal)
		expect(delivered.fullMessage.message?.conversation).toBe('group')
		expect([...entries.values()].map(entry => entry.e2eType)).toEqual(['skmsg'])

		const withoutJournal = await decode(groupStanza('J-GROUP', ciphertext), me.repository)
		expect(withoutJournal.fullMessage.messageStubType).toBe(proto.WebMessageInfo.StubType.CIPHERTEXT)

		const redelivered = await decode(groupStanza('J-GROUP', ciphertext), me.repository, journal)
		expect(redelivered.fullMessage.messageStubType).toBeUndefined()
		expect(redelivered.fullMessage.message?.conversation).toBe('group')
		// The staged row names its conversation (the group), the member only as author.
		expect([...entries.values()].map(entry => [entry.chatJid, entry.senderJid])).toEqual([[GROUP, SENDER_PN]])
	})

	it('stages the peer of a self-sync copy as the row chat, never our own sender identity', async () => {
		const plaintext = padded('self-sync')
		const repository = {
			decryptMessage: async ({ onDecrypted }: { onDecrypted?: (value: Uint8Array) => Promise<void> }) => {
				await onDecrypted?.(plaintext)
				return plaintext
			},
			lidMapping: { getKnownLIDForPN: async () => null }
		} as unknown as SignalRepositoryWithLIDStore
		const { journal, entries } = makeJournal()
		const peerLid = '100000000000077@lid'
		const stanza: BinaryNode = {
			tag: 'message',
			attrs: {
				id: 'J-SELF-SYNC',
				from: `${ME_LID.split('@')[0]}:4@lid`,
				recipient: peerLid,
				peer_recipient_pn: '5511900000077@s.whatsapp.net',
				sender_pn: ME_PN,
				type: 'text',
				t: '1770000000'
			},
			content: [{ tag: 'enc', attrs: { type: 'msg', v: '2' }, content: Buffer.from('self-sync cipher') }]
		}
		const decoded = await decode(stanza, repository, journal)
		expect(decoded.fullMessage.message?.conversation).toBe('self-sync')
		expect([...entries.values()].map(entry => [entry.chatJid, entry.senderJid])).toEqual([[peerLid, stanza.attrs.from]])
	})

	it.each([false, true])('retains normal older SKDM repair with journal enabled=%s', async journalEnabled => {
		const me = await makeParty()
		const sender = await makeParty()
		const group = await sender.repository.encryptGroupMessage({
			group: GROUP,
			meId: SENDER_PN,
			data: padded('normal repair')
		})
		const item = { groupId: GROUP, axolotlSenderKeyDistributionMessage: group.senderKeyDistributionMessage }
		await me.repository.processSenderKeyDistributionMessage({ authorJid: SENDER_PN, item })
		await me.repository.decryptGroupMessage({ group: GROUP, authorJid: SENDER_PN, msg: group.ciphertext })
		await expect(
			me.repository.decryptGroupMessage({ group: GROUP, authorJid: SENDER_PN, msg: group.ciphertext })
		).rejects.toThrow('old counter')
		const senderKeyId = me.ids('sender-key')[0]!
		const readRecord = async () => {
			const records = await me.keys.get('sender-key', [senderKeyId])
			return SenderKeyRecord.deserialize(records[senderKeyId]!)
		}

		expect((await readRecord()).getSenderKeyState()!.getSenderChainKey().getIteration()).toBe(1)
		await sender.repository.injectE2ESession({ jid: ME_PN, session: me.bundle })
		const { journal } = makeJournal()
		// Fresh valid ciphertexts must retain the builder's append/repair behavior,
		// even with journaling enabled and the same older SKDM/signing key.
		for (let index = 0; index < 5; index++) {
			const distribution = await sender.repository.encryptMessage({
				jid: ME_PN,
				data: writeRandomPadMax16(proto.Message.encode({ senderKeyDistributionMessage: item }).finish())
			})
			const stanza = directStanza(`J-SKDM-REPAIR-${index}`, distribution.type, distribution.ciphertext)
			// Envelope metadata cannot grant trusted replay provenance.
			stanza.attrs.isJournalReplay = 'true'
			const decoded = await decode(stanza, me.repository, journalEnabled ? journal : undefined)
			expect(decoded.fullMessage.messageStubType).toBeUndefined()
			const record = await readRecord()
			expect(record.serialize()).toHaveLength(Math.min(index + 2, 5))
			expect(record.getSenderKeyState()!.getSenderChainKey().getIteration()).toBe(0)
		}

		// Five normal distributions evict the consumed state and repair the chain.
		const repaired = await me.repository.decryptGroupMessage({
			group: GROUP,
			authorJid: SENDER_PN,
			msg: group.ciphertext
		})
		expect(proto.Message.decode(unpadRandomMax16(repaired)).conversation).toBe('normal repair')
	})

	it('does not rewind a group chain when a journaled SKDM is replayed repeatedly', async () => {
		const me = await makeParty()
		const sender = await makeParty()
		const group = await sender.repository.encryptGroupMessage({
			group: GROUP,
			meId: SENDER_PN,
			data: padded('group once')
		})
		await sender.repository.injectE2ESession({ jid: ME_PN, session: me.bundle })
		const distribution = await sender.repository.encryptMessage({
			jid: ME_PN,
			data: writeRandomPadMax16(
				proto.Message.encode({
					senderKeyDistributionMessage: {
						groupId: GROUP,
						axolotlSenderKeyDistributionMessage: group.senderKeyDistributionMessage
					}
				}).finish()
			)
		})
		const stanza = directStanza('J-SKDM', distribution.type, distribution.ciphertext)
		const { journal } = makeJournal()
		const processDistribution = jest.spyOn(me.repository, 'processSenderKeyDistributionMessage')
		await decode(stanza, me.repository, journal)
		expect(processDistribution.mock.calls[0]![0].isJournalReplay).toBe(false)
		await me.repository.decryptGroupMessage({ group: GROUP, authorJid: SENDER_PN, msg: group.ciphertext })
		const senderKeyId = me.ids('sender-key')[0]!
		const before = (await me.keys.get('sender-key', [senderKeyId]))[senderKeyId]!
		for (let index = 0; index < 5; index++) {
			const replay = await decode(stanza, me.repository, journal)
			expect(replay.fullMessage.messageStubType).toBeUndefined()
			expect(replay.fullMessage.message?.senderKeyDistributionMessage).toBeDefined()
			expect(processDistribution.mock.calls[index + 1]![0].isJournalReplay).toBe(true)
			expect((await me.keys.get('sender-key', [senderKeyId]))[senderKeyId]).toEqual(before)
		}

		await expect(
			me.repository.decryptGroupMessage({ group: GROUP, authorJid: SENDER_PN, msg: group.ciphertext })
		).rejects.toThrow('old counter')
		const next = await sender.repository.encryptGroupMessage({
			group: GROUP,
			meId: SENDER_PN,
			data: padded('group next')
		})
		const nextDecoded = await decode(groupStanza('J-SKDM-NEXT', next.ciphertext), me.repository, journal)
		expect(nextDecoded.fullMessage.message?.conversation).toBe('group next')
	})

	it('preserves the sender key across a rejected group journal write and close', async () => {
		const me = await makeParty()
		const sender = await makeParty()
		const encrypted = await sender.repository.encryptGroupMessage({
			group: GROUP,
			meId: SENDER_PN,
			data: padded('group retry')
		})
		await me.repository.processSenderKeyDistributionMessage({
			authorJid: SENDER_PN,
			item: { groupId: GROUP, axolotlSenderKeyDistributionMessage: encrypted.senderKeyDistributionMessage }
		})
		const stanza = groupStanza('J-GROUP-FAIL', encrypted.ciphertext)
		await expect(
			decode(stanza, me.repository, {
				put: () => {
					throw new Error('disk full')
				},
				get: () => undefined,
				delete: () => {}
			})
		).rejects.toBeInstanceOf(InboundDecryptJournalWriteError)
		await me.repository.close?.()
		await me.repository.waitForClose()
		const { journal } = makeJournal()
		const redelivered = await decode(stanza, me.openRepository(), journal)
		expect(redelivered.fullMessage.message?.conversation).toBe('group retry')
	})

	it('does not answer a different ciphertext with the same stanza id', async () => {
		const me = await makeParty()
		const sender = await makeParty()
		await sender.repository.injectE2ESession({ jid: ME_PN, session: me.bundle })
		const first = await sender.repository.encryptMessage({ jid: ME_PN, data: padded('one') })
		const { journal } = makeJournal()
		await decode(directStanza('J-SAME-ID', first.type, first.ciphertext), me.repository, journal)

		const garbage = new Uint8Array(first.ciphertext)
		garbage[garbage.length - 1] = garbage[garbage.length - 1]! ^ 0xff
		const tampered = await decode(directStanza('J-SAME-ID', first.type, garbage), me.repository, journal)
		expect(tampered.fullMessage.messageStubType).toBe(proto.WebMessageInfo.StubType.CIPHERTEXT)
	})
})

describe('InboundDecryptJournalBackend (axolotl.db)', () => {
	let dir: string
	let store: MultiDbSqliteStore

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'decrypt-journal-test-'))
		store = new MultiDbSqliteStore({ sessionDir: dir })
		await store.open()
	})

	afterEach(async () => {
		store.close()
		await rm(dir, { recursive: true, force: true })
	})

	const entry = (key: string, text: string): InboundDecryptJournalEntry => ({
		key,
		stanzaId: key.split(':')[0]!,
		chatJid: SENDER_PN,
		senderJid: SENDER_PN,
		e2eType: 'msg',
		plaintext: padded(text)
	})

	it('stores, replaces, reads and deletes by key', () => {
		const backend = new InboundDecryptJournalBackend(store.handle('axolotl.db'))
		backend.put(entry('A:1', 'first'))
		backend.put(entry('A:1', 'replaced'))
		backend.put(entry('B:1', 'other'))

		expect(proto.Message.decode(unpadRandomMax16(backend.get('A:1')!)).conversation).toBe('replaced')
		expect(proto.Message.decode(unpadRandomMax16(backend.get('B:1')!)).conversation).toBe('other')

		backend.delete(['A:1'])
		expect(backend.get('A:1')).toBeUndefined()
		expect(backend.get('B:1')).toBeDefined()
	})

	it('falls back to listPending read-only when the legacy v6 schema has no retry columns', async () => {
		const legacy = await openSqliteDatabase(join(dir, 'legacy-v6.db'), logger)
		legacy.exec(`CREATE TABLE inbound_decrypt_journal (
			journal_key TEXT PRIMARY KEY, stanza_id TEXT NOT NULL, chat_jid TEXT, sender_jid TEXT,
			e2e_type TEXT NOT NULL, plaintext BLOB NOT NULL, create_time_ms INTEGER NOT NULL,
			stanza_json TEXT, atomic_commit INTEGER NOT NULL DEFAULT 0
		)`)
		const backend = new InboundDecryptJournalBackend(legacy as never)
		expect(backend.claimPending).toBeUndefined()
		const stanza = directStanza('LEGACY:1', 'msg', new Uint8Array([1, 2, 3]))
		backend.putCommitted({ ...entry('LEGACY:1', 'legacy'), stanza })
		expect(backend.listPending('', 10)).toEqual([{ key: 'LEGACY:1', stanza }])
		// Read-only compatibility: the backend never mutates a legacy schema.
		const columns = (legacy.prepare('PRAGMA table_info(inbound_decrypt_journal)').all() as Array<{ name: string }>).map(
			column => column.name
		)
		expect(columns).not.toContain('retry_attempts')
		expect(columns).not.toContain('last_attempt_ms')
		legacy.close()
	})

	it('survives a store reopen (it is not a transient table)', async () => {
		new InboundDecryptJournalBackend(store.handle('axolotl.db')).put(entry('KEEP:1', 'kept'))
		store.close()

		store = new MultiDbSqliteStore({ sessionDir: dir })
		await store.open()
		const reopened = new InboundDecryptJournalBackend(store.handle('axolotl.db'))
		expect(proto.Message.decode(unpadRandomMax16(reopened.get('KEEP:1')!)).conversation).toBe('kept')
	})

	it('prunes entries created before the cutoff', () => {
		const backend = new InboundDecryptJournalBackend(store.handle('axolotl.db'))
		backend.put(entry('OLD:1', 'old'))
		store.handle('axolotl.db').prepare('UPDATE inbound_decrypt_journal SET create_time_ms = 1').run()
		backend.put(entry('NEW:1', 'new'))

		expect(backend.prune(Date.now() - 60_000)).toBe(1)
		expect(backend.get('OLD:1')).toBeUndefined()
		expect(backend.get('NEW:1')).toBeDefined()
	})

	it('recovers a real redelivered pkmsg after a reopen', async () => {
		const me = await makeParty()
		const sender = await makeParty()
		await sender.repository.injectE2ESession({ jid: ME_PN, session: me.bundle })
		const { type, ciphertext } = await sender.repository.encryptMessage({ jid: ME_PN, data: padded('persisted') })

		await decode(
			directStanza('J-SQLITE', type, ciphertext),
			me.repository,
			new InboundDecryptJournalBackend(store.handle('axolotl.db'))
		)
		store.close()
		store = new MultiDbSqliteStore({ sessionDir: dir })
		await store.open()

		const redelivered = await decode(
			directStanza('J-SQLITE', type, ciphertext),
			me.repository,
			new InboundDecryptJournalBackend(store.handle('axolotl.db'))
		)
		expect(redelivered.fullMessage.message?.conversation).toBe('persisted')
	})
})
