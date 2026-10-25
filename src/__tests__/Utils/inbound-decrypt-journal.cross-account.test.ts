import { afterEach, describe, expect, it, jest } from '@jest/globals'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import { makeLibSignalRepository } from '../../Signal/libsignal'
import type { AuthenticationState } from '../../Types'
import { addTransactionCapability } from '../../Utils/auth-utils'
import { Curve } from '../../Utils/crypto'
import { decryptMessageNode } from '../../Utils/decode-wa-message'
import { writeRandomPadMax16 } from '../../Utils/generics'
import {
	type InboundDecryptJournal,
	type InboundDecryptJournalEntry,
	inboundDecryptJournalKey,
	inboundJournalAccountKey
} from '../../Utils/inbound-decrypt-journal'
import { MultiDbSqliteStore } from '../../Utils/multi-db-sqlite/store'
import { useMultiDbSqliteAuthState } from '../../Utils/multi-db-sqlite/use-multi-db-sqlite-auth-state'
import { openSqliteDatabase, type SqliteDriverName } from '../../Utils/sqlite-driver'
import { useSqliteAuthState } from '../../Utils/use-sqlite-auth-state'
import type { BinaryNode } from '../../WABinary'

/**
 * J-01 / A2: a database reused after a new pairing keeps the journal rows of the
 * previous account. A row one account wrote is never answered to another one, by
 * the committed lookup before the decrypt nor by the fallback after it fails,
 * while an exact redelivery of the same account still replays its row; rows the
 * account binding excluded follow the retention prune.
 */

const logger = P({ level: 'silent' })
const drivers: SqliteDriverName[] =
	Number(process.versions.node.split('.')[0]) >= 22 ? ['better-sqlite3', 'node:sqlite'] : ['better-sqlite3']
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const ME = '5511000000002@s.whatsapp.net'
const PEER = '5511000000001@s.whatsapp.net'
const otherAccount = () => inboundJournalAccountKey(Curve.generateKeyPair().public)!

const cipherOf = (id: string) => Buffer.from(`cipher:${id}`)
const stanzaOf = (id: string): BinaryNode => ({
	tag: 'message',
	attrs: { id, from: PEER, t: '1770000000', type: 'text' },
	content: [{ tag: 'enc', attrs: { type: 'msg', v: '2' }, content: cipherOf(id) }]
})
const entryOf = (id: string, text: string, accountKey?: string): InboundDecryptJournalEntry => ({
	key: inboundDecryptJournalKey(id, cipherOf(id)),
	stanzaId: id,
	chatJid: PEER,
	senderJid: PEER,
	e2eType: 'msg',
	plaintext: writeRandomPadMax16(proto.Message.encode({ conversation: text }).finish()),
	stanza: stanzaOf(id),
	...(accountKey ? { accountKey } : {})
})

// The reading account travels with the reads (messages-recv passes `journalAccountKey()`). Typed
// loosely so this file also runs, and fails on its assertions, against builds without the parameter.
type Read = (key: string, accountKey?: string | null) => Uint8Array | undefined | Promise<Uint8Array | undefined>
const getAs = (journal: InboundDecryptJournal, key: string, account?: string | null) =>
	(journal.get as Read).call(journal, key, account)
const getCommittedAs = (journal: InboundDecryptJournal, key: string, account?: string | null) =>
	(journal.getCommitted as Read).call(journal, key, account)
const decryptAs = decryptMessageNode as unknown as (...args: unknown[]) => ReturnType<typeof decryptMessageNode>

const fixture = async (driver: SqliteDriverName, multi: boolean) => {
	const dir = await mkdtemp(join(tmpdir(), 'journal-account-'))
	const previous = process.env.INFINITEAPI_SQLITE_DRIVER
	process.env.INFINITEAPI_SQLITE_DRIVER = driver
	let store: MultiDbSqliteStore | undefined
	let db: Awaited<ReturnType<typeof openSqliteDatabase>>
	let state: AuthenticationState
	try {
		if (multi) {
			store = new MultiDbSqliteStore({ sessionDir: dir })
			await store.open()
			state = (await useMultiDbSqliteAuthState({ sessionDir: dir, store, logger })).state
			db = store.handle('axolotl.db') as unknown as typeof db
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
		else db.close()
		await rm(dir, { recursive: true, force: true })
	})
	const persistence = state.keys.inboundDecryptPersistence!
	const guardOf = (key: string) =>
		(
			db.prepare('SELECT guard_released FROM inbound_decrypt_journal WHERE journal_key = ?').get(key) as
				| { guard_released: number | bigint }
				| undefined
		)?.guard_released
	const rows = () =>
		Number((db.prepare('SELECT COUNT(*) AS n FROM inbound_decrypt_journal').get() as { n: number | bigint }).n)
	return {
		state,
		db,
		journal: persistence.journal,
		commit: (entries: InboundDecryptJournalEntry[]) => persistence.commit({}, entries),
		// The account the socket binds and decrypts with: this auth state's identity.
		account: inboundJournalAccountKey(state.creds.signedIdentityKey.public)!,
		guardOf: (key: string) => (guardOf(key) === undefined ? undefined : Number(guardOf(key))),
		rows
	}
}

/**
 * The socket's live decrypt (messages-recv): its staging wrapper and account key,
 * over a Signal decrypt that fails as a consumed cipher does.
 */
const liveDecrypt = async (f: Awaited<ReturnType<typeof fixture>>, stanza: BinaryNode, account: string | null) => {
	const keys = addTransactionCapability(f.state.keys, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 0 })
	const repository = makeLibSignalRepository({ creds: f.state.creds, keys }, logger, async () => undefined)
	cleanups.push(async () => {
		await repository.close?.()
		await repository.waitForClose()
	})
	const signal = jest.spyOn(repository, 'decryptMessage').mockRejectedValue(new Error('Bad MAC'))
	const decoded = decryptAs(
		stanza,
		ME,
		'',
		repository,
		logger,
		undefined,
		undefined,
		f.journal,
		(entry: InboundDecryptJournalEntry) =>
			keys.stageInboundDecrypt!({ ...entry, accountKey: entry.accountKey ?? account ?? undefined }),
		account
	)
	await decoded.decrypt()
	return {
		conversation: decoded.fullMessage.message?.conversation,
		stub: decoded.fullMessage.messageStubType,
		journalKeys: [...decoded.decryptJournalKeys],
		signalCalls: signal.mock.calls.length
	}
}

const CIPHERTEXT = proto.WebMessageInfo.StubType.CIPHERTEXT

for (const multi of [false, true])
	describe(`inbound journal across accounts, ${multi ? 'multi' : 'single'} database (J-01)`, () => {
		it.each(drivers)('%s never answers a new account with the rows a previous account wrote', async driver => {
			const f = await fixture(driver, multi)
			const previous = otherAccount()
			const pending = entryOf('A-PENDING', 'pending of the previous account', previous)
			const released = entryOf('A-RELEASED', 'released of the previous account', previous)
			const ordered = entryOf('A-ORDERED', 'ordered of the previous account', previous)
			await f.commit([pending, released])
			await f.journal.releasePendingGuard!([released.key])
			await f.journal.put(ordered)
			// The database is reused after a new pairing: this socket binds its own account.
			expect(await f.journal.bindAccount!(f.account)).toBe(1)
			expect([pending, released, ordered].map(row => f.guardOf(row.key))).toEqual([2, 1, 0])

			const answered = []
			for (const row of [pending, released, ordered]) {
				answered.push({
					row: row.stanzaId,
					// Exact redelivery (same stanza id and cipher): Signal is asked, the old plaintext never comes out.
					live: await liveDecrypt(f, row.stanza!, f.account),
					reads: [
						await getCommittedAs(f.journal, row.key, f.account),
						await getAs(f.journal, row.key, f.account),
						// Without an explicit account the journal answers for the account it is bound to.
						await getCommittedAs(f.journal, row.key),
						await getAs(f.journal, row.key)
					].map(read => (read ? 'plaintext' : undefined))
				})
			}

			expect(answered).toEqual(
				[pending, released, ordered].map(row => ({
					row: row.stanzaId,
					live: { conversation: undefined, stub: CIPHERTEXT, journalKeys: [], signalCalls: 1 },
					reads: [undefined, undefined, undefined, undefined]
				}))
			)

			// Retained, never deleted by the binding or the reads.
			expect(f.rows()).toBe(3)
		})

		it.each(drivers)('%s still replays an exact redelivery of the same account', async driver => {
			const f = await fixture(driver, multi)
			const pending = entryOf('O-PENDING', 'own pending', f.account)
			const released = entryOf('O-RELEASED', 'own released', f.account)
			const ordered = entryOf('O-ORDERED', 'own ordered', f.account)
			await f.commit([pending, released])
			await f.journal.releasePendingGuard!([released.key])
			await f.journal.put(ordered)
			expect(await f.journal.bindAccount!(f.account)).toBe(0)
			expect([pending, released, ordered].map(row => f.guardOf(row.key))).toEqual([0, 1, 0])

			// The committed rows (pending or released) answer before any Signal decrypt.
			expect(await liveDecrypt(f, pending.stanza!, f.account)).toEqual({
				conversation: 'own pending',
				stub: undefined,
				journalKeys: [pending.key],
				signalCalls: 0
			})
			expect(await liveDecrypt(f, released.stanza!, f.account)).toEqual({
				conversation: 'own released',
				stub: undefined,
				journalKeys: [released.key],
				signalCalls: 0
			})
			// An ordered row answers the failed decrypt (the fallback read).
			expect(await liveDecrypt(f, ordered.stanza!, f.account)).toEqual({
				conversation: 'own ordered',
				stub: undefined,
				journalKeys: [ordered.key],
				signalCalls: 1
			})
		})

		it.each(drivers)('%s never replays a row without an account that the binding excluded', async driver => {
			const f = await fixture(driver, multi)
			// Written by an earlier build of the binding, before rows carried their account.
			const unbound = entryOf('U-PENDING', 'pending without an account')
			await f.commit([unbound])
			expect(await f.journal.bindAccount!(f.account)).toBe(1)
			expect(f.guardOf(unbound.key)).toBe(2)
			expect(await liveDecrypt(f, unbound.stanza!, f.account)).toEqual({
				conversation: undefined,
				stub: CIPHERTEXT,
				journalKeys: [],
				signalCalls: 1
			})
			const reads = [
				await getCommittedAs(f.journal, unbound.key, f.account),
				await getAs(f.journal, unbound.key, f.account)
			]
			expect(reads.map(read => (read ? 'plaintext' : undefined))).toEqual([undefined, undefined])
		})

		it.each(drivers)('%s never answers the committed lookup from a committed row without an account', async driver => {
			const f = await fixture(driver, multi)
			// Re-audit: an earlier build committed and released this row before rows
			// carried their account, so no account can be attributed to it.
			const unbound = entryOf('U-RELEASED', 'released without an account')
			await f.commit([unbound])
			await f.journal.releasePendingGuard!([unbound.key])
			expect(await f.journal.bindAccount!(f.account)).toBe(0)
			expect(f.guardOf(unbound.key)).toBe(1)
			expect(await getCommittedAs(f.journal, unbound.key, f.account)).toBeUndefined()
			// The decrypt runs first; only its failure reads the row, as develop reads one.
			expect(await liveDecrypt(f, unbound.stanza!, f.account)).toEqual({
				conversation: 'released without an account',
				stub: undefined,
				journalKeys: [unbound.key],
				signalCalls: 1
			})
		})

		it.each(drivers)('%s keeps the develop semantics of rows without an envelope or account', async driver => {
			const f = await fixture(driver, multi)
			// A develop row: no envelope, no account, never committed with the Signal state.
			const legacy = entryOf('L-DEVELOP', 'develop row')
			await f.journal.put({ ...legacy, stanza: undefined })
			expect(await f.journal.bindAccount!(f.account)).toBe(0)
			expect(await liveDecrypt(f, legacy.stanza!, f.account)).toEqual({
				conversation: 'develop row',
				stub: undefined,
				journalKeys: [legacy.key],
				signalCalls: 1
			})
			expect(await getAs(f.journal, legacy.key, otherAccount())).toBeDefined()
			expect(await getAs(f.journal, legacy.key, null)).toBeDefined()
		})

		it.each(drivers)('%s answers an unknown account only from rows without an account', async driver => {
			const f = await fixture(driver, multi)
			const own = entryOf('K-OWN', 'bound to an account', f.account)
			await f.commit([own])
			const reads = [await getCommittedAs(f.journal, own.key, null), await getAs(f.journal, own.key, null)]
			expect(reads.map(read => (read ? 'plaintext' : undefined))).toEqual([undefined, undefined])
			expect(await liveDecrypt(f, own.stanza!, null)).toEqual({
				conversation: undefined,
				stub: CIPHERTEXT,
				journalKeys: [],
				signalCalls: 1
			})
			// The row stays pending for its own account.
			expect(f.guardOf(own.key)).toBe(0)
			expect(await getCommittedAs(f.journal, own.key, f.account)).toBeDefined()
		})
	})

for (const multi of [false, true])
	describe(`inbound journal retention of excluded rows, ${multi ? 'multi' : 'single'} database (A2)`, () => {
		it.each(drivers)(
			'%s age-prunes rows excluded over three bindings and keeps the current account pending rows',
			async driver => {
				const f = await fixture(driver, multi)
				const [first, second] = [otherAccount(), otherAccount()]
				const unbound = entryOf('P-UNBOUND', 'no account')
				const ofFirst = entryOf('P-FIRST', 'first account', first)
				const ofSecond = entryOf('P-SECOND', 'second account', second)
				const ofCurrent = entryOf('P-CURRENT', 'current account', f.account)
				await f.commit([unbound, ofFirst, ofSecond, ofCurrent])
				// Three pairings over one database; the last one is this auth state's.
				expect(await f.journal.bindAccount!(first)).toBe(3)
				expect(await f.journal.bindAccount!(second)).toBe(1)
				expect(await f.journal.bindAccount!(f.account)).toBe(0)
				// The current account's row was excluded by the first binding; it is written again by
				// a later decrypt of the current account (a fresh pending row of the same account).
				const current = entryOf('P-CURRENT-2', 'current account again', f.account)
				await f.commit([current])
				f.db.prepare('UPDATE inbound_decrypt_journal SET create_time_ms = 1').run()
				const recent = entryOf('P-RECENT', 'recently excluded', first)
				await f.commit([recent])
				expect(await f.journal.bindAccount!(f.account)).toBe(1)
				expect([unbound, ofFirst, ofSecond, ofCurrent, current, recent].map(row => f.guardOf(row.key))).toEqual([
					2, 2, 2, 2, 0, 2
				])

				// Excluded rows older than the cutoff go; the recent one and the pending row stay.
				expect(await f.journal.prune!(Date.now() - 60_000)).toBe(4)
				expect([unbound, ofFirst, ofSecond, ofCurrent, current, recent].map(row => f.guardOf(row.key))).toEqual([
					undefined,
					undefined,
					undefined,
					undefined,
					0,
					2
				])
				// With the cutoff at now, every excluded row goes; the old pending row never does.
				expect(await f.journal.prune!(Date.now() + 1)).toBe(1)
				expect(f.rows()).toBe(1)
				expect((await f.journal.claimPending!(10)).map(row => row.key)).toEqual([current.key])
			}
		)
	})
