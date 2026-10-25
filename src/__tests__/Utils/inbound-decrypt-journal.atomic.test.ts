import { afterEach, describe, expect, it, jest } from '@jest/globals'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import { makeLibSignalRepository } from '../../Signal/libsignal'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import { addTransactionCapability, initAuthCreds, makeCacheableSignalKeyStore } from '../../Utils/auth-utils'
import { Curve, generateSignalPubKey } from '../../Utils/crypto'
import { decryptMessageNode } from '../../Utils/decode-wa-message'
import { BufferJSON, writeRandomPadMax16 } from '../../Utils/generics'
import {
	type InboundDecryptJournal,
	type InboundDecryptJournalEntry,
	inboundDecryptJournalKey
} from '../../Utils/inbound-decrypt-journal'
import { MultiDbSqliteStore } from '../../Utils/multi-db-sqlite/store'
import { useMultiDbSqliteAuthState } from '../../Utils/multi-db-sqlite/use-multi-db-sqlite-auth-state'
import { openSqliteDatabase, type SqliteDriverName } from '../../Utils/sqlite-driver'
import { useSqliteAuthState } from '../../Utils/use-sqlite-auth-state'
import type { BinaryNode } from '../../WABinary'

const logger = P({ level: 'silent' })
const drivers: SqliteDriverName[] =
	Number(process.versions.node.split('.')[0]) >= 22 ? ['better-sqlite3', 'node:sqlite'] : ['better-sqlite3']
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
const entry = (key: string): InboundDecryptJournalEntry => ({
	key,
	stanzaId: key,
	e2eType: 'msg',
	plaintext: Buffer.from('plaintext'),
	stanza: { tag: 'message', attrs: { id: key, from: 'peer@s.whatsapp.net' }, content: [] }
})

/** A logger that reports every message text, for tests that act at a logged adapter boundary. */
const messageLogger = (onMessage: (message: string) => void): typeof logger => {
	const log = (_: unknown, message?: unknown) => {
		if (typeof message === 'string') onMessage(message)
	}

	const self = { level: 'silent', trace: log, debug: log, info: log, warn: log, error: log, child: () => self }
	return self as unknown as typeof logger
}

/** How an atomic commit attempt settled, comparable across builds (see the outer-transaction tests). */
const refusal = async (attempt: () => Promise<unknown>) => {
	// Resolved by name so a build that lacks the error reports the commit outcome, not a type error.
	const exported: Record<string, unknown> = await import('../../Utils/use-sqlite-auth-state')
	const Refusal = exported.InboundDecryptOuterTransactionError
	const error = await attempt().then(
		() => undefined,
		(err: unknown) => err
	)
	const fields = (error ?? {}) as { code?: unknown; adapter?: unknown; transactionState?: unknown }
	return {
		code: fields.code,
		adapter: fields.adapter,
		transactionState: fields.transactionState,
		typed: typeof Refusal === 'function' && error instanceof Refusal
	}
}

const journalRows = (db: { prepare(sql: string): { get(): unknown } }) =>
	(db.prepare('SELECT COUNT(*) AS rows FROM inbound_decrypt_journal').get() as { rows: number }).rows
const text = (value: Uint8Array | undefined) => (value ? Buffer.from(value).toString() : undefined)
const sessionText = async (store: Pick<SignalKeyStore, 'get'>, id = 'peer.0') =>
	text((await store.get('session', [id]))[id])

const fixture = async (driver: SqliteDriverName, multi: boolean, adapterLogger = logger) => {
	const dir = await mkdtemp(join(tmpdir(), 'atomic-inbound-'))
	const previous = process.env.INFINITEAPI_SQLITE_DRIVER
	process.env.INFINITEAPI_SQLITE_DRIVER = driver
	let store: MultiDbSqliteStore | undefined
	let db: Awaited<ReturnType<typeof openSqliteDatabase>>
	let auth: Awaited<ReturnType<typeof useSqliteAuthState>> | undefined
	let state
	try {
		if (multi) {
			store = new MultiDbSqliteStore({ sessionDir: dir })
			await store.open()
			const result = await useMultiDbSqliteAuthState({ sessionDir: dir, store, logger: adapterLogger })
			state = result.state
			db = store.handle('axolotl.db') as unknown as typeof db
		} else {
			db = await openSqliteDatabase(join(dir, 'auth.db'), logger, { driver })
			auth = await useSqliteAuthState({ dbPath: join(dir, 'auth.db'), database: db, logger: adapterLogger })
			state = auth.state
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
	return { state: state, db: db!, dir, store }
}

for (const multi of [false, true])
	describe(`atomic journal ${multi ? 'multi' : 'single'} database`, () => {
		it.each(drivers)('%s rolls back journal and all keys when a Signal statement fails', async driver => {
			const { state, db } = await fixture(driver, multi)
			const keys = addTransactionCapability(makeCacheableSignalKeyStore(state.keys, logger), logger, {
				maxCommitRetries: 1,
				delayBetweenTriesMs: 0
			})
			const table = multi ? 'signal_kv' : 'signal_keys'
			db.exec(
				`CREATE TRIGGER fail_signal BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'injected key failure'); END`
			)
			await expect(
				keys.transactWith({ records: [{ type: 'session', id: 'peer.0' }] }, async () => {
					await keys.set({ session: { 'peer.0': Buffer.from('new session') } })
					keys.stageInboundDecrypt!(entry('rollback'))
				})
			).rejects.toThrow('injected key failure')
			expect(await state.keys.inboundDecryptPersistence!.journal.get('rollback')).toBeUndefined()
			expect(await keys.get('session', ['peer.0'])).toEqual({})
			db.exec('DROP TRIGGER fail_signal')
			await state.keys.inboundDecryptPersistence!.commit({ session: { 'peer.0': Buffer.from('committed') } }, [
				entry('kept')
			])
			expect(await state.keys.get('session', ['peer.0'])).toEqual({ 'peer.0': Buffer.from('committed') })
			expect(await state.keys.inboundDecryptPersistence!.journal.get('kept')).toEqual(Buffer.from('plaintext'))
			expect(db.pragma('synchronous', { simple: true })).toBe(2)
		})

		// A caller sharing this connection (injected handle, store.handle) may hold its own SQL
		// transaction. A commit inside it is only a savepoint the caller's ROLLBACK discards, so the
		// capability refuses before writing, publishing the cache or running afterCommit, and leaves
		// the caller's transaction as it was.
		const refused = {
			code: 'ERR_INBOUND_DECRYPT_OUTER_TRANSACTION',
			adapter: multi ? 'multidb-sqlite' : 'sqlite',
			transactionState: 'active',
			typed: true
		}

		it.each(drivers)(
			'%s refuses an atomic commit inside a caller-held SQL transaction and keeps the top-level path',
			async driver => {
				const { state, db } = await fixture(driver, multi)
				const keys = addTransactionCapability(makeCacheableSignalKeyStore(state.keys, logger), logger, {
					maxCommitRetries: 1,
					delayBetweenTriesMs: 0
				})
				await state.keys.set({ session: { 'peer.0': Buffer.from('committed ratchet') } })
				expect(await sessionText(keys)).toBe('committed ratchet')
				const decrypt = (ratchet: string, key: string, onCommit: () => void) =>
					keys.transactWith({ records: [{ type: 'session', id: 'peer.0' }] }, async () => {
						await keys.set({ session: { 'peer.0': Buffer.from(ratchet) } })
						keys.stageInboundDecrypt!(entry(key))
						keys.afterCommit(onCommit)
					})
				let afterCommitRan = false
				db.exec('BEGIN IMMEDIATE')
				const rejection = await refusal(() =>
					decrypt('nested ratchet', 'outer', () => {
						afterCommitRan = true
					})
				)
				// Read on the same connection, still inside the caller's transaction: not even a
				// savepoint was written, and the caller's transaction is still open.
				const insideOuter = {
					callerTransactionOpen: db.inTransaction,
					journalRows: journalRows(db),
					session: await sessionText(state.keys)
				}
				db.exec('ROLLBACK')
				expect({
					rejection,
					insideOuter,
					afterCommitRan,
					durableSession: await sessionText(state.keys),
					cachedSession: await sessionText(keys),
					committedJournal: text(await state.keys.inboundDecryptPersistence!.journal.getCommitted!('outer'))
				}).toEqual({
					rejection: refused,
					insideOuter: { callerTransactionOpen: true, journalRows: 0, session: 'committed ratchet' },
					afterCommitRan: false,
					durableSession: 'committed ratchet',
					cachedSession: 'committed ratchet',
					committedJournal: undefined
				})

				// Top level, the same work commits durably, then publishes and runs afterCommit.
				await decrypt('top-level ratchet', 'top-level', () => {
					afterCommitRan = true
				})
				expect({
					callerTransactionOpen: db.inTransaction,
					afterCommitRan,
					durableSession: await sessionText(state.keys),
					cachedSession: await sessionText(keys),
					committedJournal: text(await state.keys.inboundDecryptPersistence!.journal.getCommitted!('top-level'))
				}).toEqual({
					callerTransactionOpen: false,
					afterCommitRan: true,
					durableSession: 'top-level ratchet',
					cachedSession: 'top-level ratchet',
					committedJournal: 'plaintext'
				})
			}
		)

		it.each(drivers)('%s refuses deferred BEGIN and SAVEPOINT outer transactions on the capability', async driver => {
			const { state, db } = await fixture(driver, multi)
			const persistence = state.keys.inboundDecryptPersistence!
			const observed: Record<string, unknown> = {}
			// A deferred BEGIN holds no lock yet and a bare SAVEPOINT opens the transaction itself;
			// both still turn a nested commit into a savepoint.
			for (const [open, close] of [
				['BEGIN', 'ROLLBACK'],
				['SAVEPOINT caller', 'ROLLBACK TO caller; RELEASE caller']
			] as const) {
				db.exec(open)
				observed[open] = {
					rejection: await refusal(() =>
						Promise.resolve().then(() =>
							persistence.commit({ session: { peer: Buffer.from('nested') } }, [entry(open)])
						)
					),
					callerTransactionOpen: db.inTransaction,
					journalRows: journalRows(db),
					session: await sessionText(state.keys, 'peer')
				}
				db.exec(close)
			}

			const untouched = { rejection: refused, callerTransactionOpen: true, journalRows: 0, session: undefined }
			expect(observed).toEqual({ BEGIN: untouched, 'SAVEPOINT caller': untouched })
			expect(db.inTransaction).toBe(false)
		})

		it.each(drivers)(
			'%s re-checks before every busy retry, refusing a transaction opened while it waited',
			async driver => {
				let onBusyRetry: (() => void) | undefined
				const { state, db } = await fixture(
					driver,
					multi,
					messageLogger(message => {
						if (!/busy, retrying/i.test(message)) return
						const hook = onBusyRetry
						onBusyRetry = undefined
						hook?.()
					})
				)
				const file = (db.pragma('database_list') as Array<{ name: string; file: string }>).find(
					row => row.name === 'main'
				)!.file
				const blocker = await openSqliteDatabase(file, logger, { driver })
				cleanups.push(async () => {
					if (blocker.inTransaction) blocker.exec('ROLLBACK')
					blocker.close()
				})
				// The first attempt fails fast on the peer's write lock; while the adapter backs off, the
				// peer releases it and a caller opens its own transaction on the adapter's connection.
				db.pragma('busy_timeout = 0')
				blocker.exec('BEGIN IMMEDIATE')
				onBusyRetry = () => {
					blocker.exec('ROLLBACK')
					db.exec('BEGIN IMMEDIATE')
				}

				const rejection = await refusal(() =>
					Promise.resolve().then(() =>
						state.keys.inboundDecryptPersistence!.commit({ session: { peer: Buffer.from('raced') } }, [entry('raced')])
					)
				)
				const observed = {
					rejection,
					retried: onBusyRetry === undefined,
					callerTransactionOpen: db.inTransaction,
					journalRows: journalRows(db),
					session: await sessionText(state.keys, 'peer')
				}
				db.exec('ROLLBACK')
				expect(observed).toEqual({
					rejection: refused,
					retried: true,
					callerTransactionOpen: true,
					journalRows: 0,
					session: undefined
				})
				expect(await sessionText(state.keys, 'peer')).toBeUndefined()
			}
		)

		it.each(drivers)(
			'%s rejects cross-store categories before writing and retains pending envelopes past TTL',
			async driver => {
				const { state, db } = await fixture(driver, multi)
				const persistence = state.keys.inboundDecryptPersistence!
				await expect(
					Promise.resolve().then(() =>
						persistence.commit({ 'app-state-sync-key': { x: {} } } as SignalDataSet, [entry('bad')])
					)
				).rejects.toThrow('cannot include')
				expect(await persistence.journal.get('bad')).toBeUndefined()
				await persistence.commit({}, [entry('pending')])
				db.prepare('UPDATE inbound_decrypt_journal SET create_time_ms = 1').run()
				expect(await persistence.journal.prune!(Date.now())).toBe(0)
				expect(await persistence.journal.listPending!('', 1)).toEqual([
					{ key: 'pending', stanza: entry('pending').stanza }
				])
				await state.keys.clear!()
				expect(await persistence.journal.get('pending')).toBeUndefined()
			}
		)

		it.each(drivers)(
			'%s clears the checked and the earlier conversation join tables with the auth keys',
			async driver => {
				const { state, db } = await fixture(driver, multi)
				const tables = ['inbound_decrypt_journal_conversation_join', 'inbound_decrypt_journal_conversation_join_v2']
				for (const table of tables) {
					db.prepare(`INSERT INTO ${table} (member, conversation) VALUES (?, ?)`).run('member@lid', 'conversation@lid')
				}

				await state.keys.clear!()
				for (const table of tables) {
					expect([table, (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n]).toEqual([
						table,
						0
					])
				}
			}
		)

		it.each(drivers)(
			'%s stages only in an active transaction and does not recommit after callback failure',
			async driver => {
				const { state } = await fixture(driver, multi)
				const persistence = state.keys.inboundDecryptPersistence!
				const commit = jest.spyOn(persistence, 'commit')
				const keys = addTransactionCapability(state.keys, logger, { maxCommitRetries: 3, delayBetweenTriesMs: 0 })
				expect(() => keys.stageInboundDecrypt!(entry('detached'))).toThrow('active transaction')
				await expect(
					keys.transactWith({ records: [] }, async () => {
						keys.stageInboundDecrypt!(entry('committed'))
						keys.afterCommit(() => {
							throw new Error('postcommit')
						})
					})
				).rejects.toThrow('postcommit')
				expect(commit).toHaveBeenCalledTimes(1)
				expect(await persistence.journal.get('committed')).toBeDefined()
			}
		)

		it.each(drivers)('%s bounds pending-chat lookup beyond the claim quota and uses its index', async driver => {
			const { state, db } = await fixture(driver, multi)
			const persistence = state.keys.inboundDecryptPersistence!
			const journal = persistence.journal
			await persistence.commit({}, [
				...Array.from({ length: 256 }, (_, i) => ({ ...entry(`A:${i}`), chatJid: 'other@lid' })),
				{ ...entry('Z:outside'), chatJid: '123:7@lid' },
				{ ...entry('Z:sibling'), chatJid: '123:0@lid' }
			])
			await journal.claimPending!(256)
			expect(await journal.hasPendingForChat!(['123@lid'], [])).toBe(true)
			expect(await journal.hasPendingForChat!(['123@lid'], ['Z:outside'])).toBe(true)
			expect(await journal.hasPendingForChat!(['123@lid'], ['Z:outside', 'Z:sibling'])).toBe(false)
			expect(await journal.hasPendingForChat!(['unrelated@lid'], [])).toBe(false)
			// Ordered rows and corrupt envelopes cannot evade the atomic pending guard.
			await journal.put({ ...entry('ordered'), chatJid: 'ordered@lid' })
			expect(await journal.hasPendingForChat!(['ordered@lid'], [])).toBe(false)
			db.exec("UPDATE inbound_decrypt_journal SET stanza_json = '{broken' WHERE journal_key = 'Z:outside'")
			expect(await journal.hasPendingForChat!(['123@lid'], [])).toBe(true)
			const self = entry('self-sync')
			self.chatJid = 'me:4@lid'
			self.stanza!.attrs.recipient = 'peer:0@lid'
			await persistence.commit({}, [self])
			expect(await journal.hasPendingForChat!(['peer@lid'], [])).toBe(true)
			expect(await journal.hasPendingForChat!(['me@lid'], [])).toBe(false)
			await persistence.commit({}, [{ ...entry('agent'), chatJid: '456_128:4@s.whatsapp.net' }])
			expect(await journal.hasPendingForChat!(['456@s.whatsapp.net'], [])).toBe(true)
			db.exec("UPDATE inbound_decrypt_journal SET stanza_json = '{broken' WHERE journal_key = 'agent'")
			const corrupt = (await journal.claimPending!(4096)).find(row => row.key === 'agent')
			expect(corrupt?.error).toBeDefined()
			expect(corrupt?.chatJid).toBe('456@s.whatsapp.net')
			const { INBOUND_JOURNAL_PENDING_CHAT_SQL } =
				await import('../../Utils/multi-db-sqlite/inbound-decrypt-journal-backend')
			// The exact production lookup uses the upgraded partial index and seeks the
			// guard window through its time column instead of reading older rows.
			const plan = db
				.prepare(`EXPLAIN QUERY PLAN ${INBOUND_JOURNAL_PENDING_CHAT_SQL}`)
				.all('123@lid', 0, Number.MAX_SAFE_INTEGER)
			expect(JSON.stringify(plan)).toContain('inbound_decrypt_journal_chat_v3_idx')
			expect(JSON.stringify(plan)).toContain('create_time_ms>?')
			expect(JSON.stringify(plan)).toContain('SEARCH')
			expect(JSON.stringify(plan)).not.toContain('TEMP B-TREE')
			for (const legacy of ['inbound_decrypt_journal_chat_idx', 'inbound_decrypt_journal_chat_v2_idx']) {
				expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?").get(legacy)).toBeUndefined()
			}
		})

		const groupEntry = (key: string, group: string, member: string): InboundDecryptJournalEntry => ({
			...entry(key),
			// decode-wa-message stages the group itself as chatJid (see the staging test in
			// inbound-decrypt-journal.test.ts); a member-keyed chat_jid is a legacy or
			// third-party shape, and the envelope's `from` must still win over it.
			chatJid: member,
			stanza: { tag: 'message', attrs: { id: key, from: group, participant: member }, content: [] }
		})

		it.each(drivers)('%s keys group and broadcast rows by their source chat, not by the member', async driver => {
			const { state } = await fixture(driver, multi)
			const persistence = state.keys.inboundDecryptPersistence!
			const journal = persistence.journal
			const group = '120363000000000077@g.us'
			const member = '5511988887777:3@s.whatsapp.net'
			await persistence.commit({}, [groupEntry('G:partial', group, member)])
			// The member's DM chat is not held by a pending group child.
			expect(await journal.hasPendingForChat!(['5511988887777@s.whatsapp.net'], [])).toBe(false)
			// The group itself is ordered behind its own pending row.
			expect(await journal.hasPendingForChat!([group], [])).toBe(true)
			expect(await journal.hasPendingForChat!([group], ['G:partial'])).toBe(false)
			await persistence.commit({}, [groupEntry('S:status', 'status@broadcast', member)])
			expect(await journal.hasPendingForChat!(['5511988887777@s.whatsapp.net'], [])).toBe(false)
			expect(await journal.hasPendingForChat!(['status@broadcast'], [])).toBe(true)
			// A DM row is still keyed by its sender.
			await persistence.commit({}, [{ ...entry('D:dm'), chatJid: '5511988887777:2@s.whatsapp.net' }])
			expect(await journal.hasPendingForChat!(['5511988887777@s.whatsapp.net'], [])).toBe(true)
		})

		it.each(drivers)('%s bounds the live barrier by time and releases confirmed partial rows', async driver => {
			const { state, db } = await fixture(driver, multi)
			const persistence = state.keys.inboundDecryptPersistence!
			const journal = persistence.journal as InboundDecryptJournal & {
				hasPendingForChat(chats: readonly string[], excluded: readonly string[], nowMs?: number): boolean
			}
			const { INBOUND_JOURNAL_ORDER_GUARD_WINDOW_MS } =
				await import('../../Utils/multi-db-sqlite/inbound-decrypt-journal-backend')
			await persistence.commit({}, [{ ...entry('W:old'), chatJid: 'window@lid' }])
			const now = Date.now()
			expect(journal.hasPendingForChat(['window@lid'], [], now)).toBe(true)
			// After the window the barrier expires, but the evidence and its replay stay.
			expect(journal.hasPendingForChat(['window@lid'], [], now + INBOUND_JOURNAL_ORDER_GUARD_WINDOW_MS + 1000)).toBe(
				false
			)
			expect(await journal.getCommitted!('W:old')).toBeDefined()
			expect((await journal.claimPending!(4096)).map(row => row.key)).toContain('W:old')
			await persistence.commit({}, [{ ...entry('R:partial'), chatJid: 'release@lid' }])
			expect(await journal.hasPendingForChat(['release@lid'], [])).toBe(true)
			await journal.releasePendingGuard!(['R:partial'])
			expect(await journal.hasPendingForChat(['release@lid'], [])).toBe(false)
			expect(await journal.getCommitted!('R:partial')).toBeDefined()
			// A released row already reached a confirmed CIPHERTEXT outcome: replaying it
			// locally could only repeat that placeholder and its retry request. It stays
			// for an exact-cipher redelivery and is never deleted.
			expect((await journal.claimPending!(4096)).map(row => row.key)).not.toContain('R:partial')
			expect(await journal.get('R:partial')).toBeDefined()
			expect(
				db.prepare("SELECT guard_released FROM inbound_decrypt_journal WHERE journal_key = 'R:partial'").get()
			).toEqual({
				guard_released: 1
			})
		})

		const cipherOf = (id: string) => Buffer.from(`cipher:${id}`)
		const envelopeOf = (id: string): BinaryNode => ({
			tag: 'message',
			attrs: { id, from: 'peer:3@lid', type: 'text', t: '1789500000' },
			content: [{ tag: 'enc', attrs: { type: 'msg', v: '2' }, content: cipherOf(id) }]
		})
		const boundEntry = (id: string): InboundDecryptJournalEntry => ({
			...entry(inboundDecryptJournalKey(id, cipherOf(id))),
			stanzaId: id,
			chatJid: 'peer:3@lid',
			senderJid: 'peer:3@lid',
			stanza: envelopeOf(id)
		})
		const reshape = (id: string, change: (stanza: Record<string, unknown>) => unknown) =>
			JSON.stringify(change(JSON.parse(JSON.stringify(envelopeOf(id), BufferJSON.replacer))))
		const malformed: Record<string, (id: string) => string> = {
			'empty object': () => '{}',
			'JSON null': () => 'null',
			array: () => '[]',
			string: () => '"message"',
			number: () => '42',
			'another tag': id => reshape(id, node => ({ ...node, tag: 'receipt' })),
			'no attrs': id => reshape(id, node => ({ tag: node.tag, content: node.content })),
			'no stanza id': id => reshape(id, node => ({ ...node, attrs: { ...(node.attrs as object), id: undefined } })),
			'another stanza id': id =>
				reshape(id, node => ({ ...node, attrs: { ...(node.attrs as object), id: 'X:other' } })),
			'invalid sender': id =>
				reshape(id, node => ({ ...node, attrs: { ...(node.attrs as object), from: 'no-at-sign' } })),
			'invalid recipient': id =>
				reshape(id, node => ({ ...node, attrs: { ...(node.attrs as object), recipient: 'nobody' } })),
			'non-string attr': id => reshape(id, node => ({ ...node, attrs: { ...(node.attrs as object), t: 42 } })),
			'child without attrs': id =>
				reshape(id, node => ({
					...node,
					content: [{ tag: 'enc', content: (node.content as Array<{ content: unknown }>)[0]!.content }]
				})),
			'no enc child': id => reshape(id, node => ({ ...node, content: [] })),
			'another ciphertext': id =>
				reshape(id, node => ({
					...node,
					content: [
						{
							tag: 'enc',
							attrs: { type: 'msg' },
							content: JSON.parse(JSON.stringify(cipherOf('other'), BufferJSON.replacer))
						}
					]
				}))
		}

		it.each(drivers)(
			'%s returns the persisted identity with every claimed row and rejects malformed envelopes',
			async driver => {
				const { state, db } = await fixture(driver, multi)
				const persistence = state.keys.inboundDecryptPersistence!
				const valid = boundEntry('V:valid')
				const shapes = Object.keys(malformed)
				await persistence.commit({}, [valid, ...shapes.map((_, index) => boundEntry(`M:${index}`))])
				for (const [index, shape] of shapes.entries()) {
					db.prepare('UPDATE inbound_decrypt_journal SET stanza_json = ? WHERE stanza_id = ?').run(
						malformed[shape]!(`M:${index}`),
						`M:${index}`
					)
				}

				const claimed = await persistence.journal.claimPending!(4096)
				expect(claimed).toHaveLength(shapes.length + 1)
				for (const row of claimed) {
					expect([row.key, row.chatJid, row.senderJid]).toEqual([row.key, 'peer@lid', 'peer:3@lid'])
					expect(typeof row.createTimeMs).toBe('number')
				}

				expect(claimed.find(row => row.key === valid.key)?.stanza).toEqual(valid.stanza)
				for (const [index, shape] of shapes.entries()) {
					const row = claimed.find(item => item.key === boundEntry(`M:${index}`).key)!
					expect([shape, row.stanza, row.error instanceof Error]).toEqual([shape, undefined, true])
					expect(await persistence.journal.getCommitted!(row.key)).toBeDefined()
				}

				// Every claimed row was charged before parsing; none was deleted.
				expect(
					db.prepare('SELECT COUNT(*) AS total FROM inbound_decrypt_journal WHERE retry_attempts = 1').get()
				).toEqual({ total: shapes.length + 1 })
				const { INBOUND_JOURNAL_CLAIM_HEADS_SQL, INBOUND_JOURNAL_CLAIM_CHAT_SQL } =
					await import('../../Utils/multi-db-sqlite/inbound-decrypt-journal-backend')
				// The claim rotates conversations by their oldest row (R1-03, R9-R1-01): the
				// heads come from the partial pending conversation index without a GROUP BY
				// sort, one conversation is an index seek in insertion order.
				const heads = JSON.stringify(db.prepare(`EXPLAIN QUERY PLAN ${INBOUND_JOURNAL_CLAIM_HEADS_SQL}`).all())
				expect(heads).toContain('inbound_decrypt_journal_conversation_idx')
				expect(heads).not.toContain('TEMP B-TREE FOR GROUP BY')
				const chat = JSON.stringify(db.prepare(`EXPLAIN QUERY PLAN ${INBOUND_JOURNAL_CLAIM_CHAT_SQL}`).all('peer@lid'))
				expect(chat).toContain('SEARCH inbound_decrypt_journal USING INDEX inbound_decrypt_journal_conversation_idx')
				expect(chat).not.toContain('TEMP B-TREE')
			}
		)

		it.each(drivers)('%s rotates poisoned old keys past a 256-row quota using durable latest state', async driver => {
			const { state, db } = await fixture(driver, multi)
			const persistence = state.keys.inboundDecryptPersistence!
			const { InboundDecryptJournalBackend } =
				await import('../../Utils/multi-db-sqlite/inbound-decrypt-journal-backend')
			const stale = new InboundDecryptJournalBackend(db as never)
			await persistence.commit(
				{},
				Array.from({ length: 256 }, (_, i) => entry(`A:${String(i).padStart(3, '0')}`))
			)
			db.exec("UPDATE inbound_decrypt_journal SET stanza_json = '{broken', create_time_ms = 1")
			const first = await persistence.journal.claimPending!(256)
			expect(first).toHaveLength(256)
			expect(first.every(row => row.error && !row.stanza)).toBe(true)
			await persistence.commit({}, [entry('Z:newer')])
			// An already constructed second instance must consult durable state, not its own cursor.
			const second = await stale.claimPending!(1)
			expect(second.map(row => row.key)).toEqual(['Z:newer'])
			expect(await persistence.journal.prune!(Date.now())).toBe(0)
			expect(await persistence.journal.get('A:000')).toEqual(Buffer.from('plaintext'))
			expect(
				db.prepare("SELECT retry_attempts FROM inbound_decrypt_journal WHERE journal_key = 'A:000'").get()
			).toEqual({ retry_attempts: 1 })
			// Rotation state is read through the partial pending index (conversation
			// heads), which excludes released rows, not through a row-level retry index.
			const { INBOUND_JOURNAL_CLAIM_HEADS_SQL } =
				await import('../../Utils/multi-db-sqlite/inbound-decrypt-journal-backend')
			const plan = JSON.stringify(db.prepare(`EXPLAIN QUERY PLAN ${INBOUND_JOURNAL_CLAIM_HEADS_SQL}`).all())
			expect(plan).toContain('inbound_decrypt_journal_conversation_idx')
			expect(plan).not.toContain('TEMP B-TREE FOR GROUP BY')
		})

		it.each(drivers)(
			'%s rolls back failed retry claims without losing plaintext or poisoning the next claim',
			async driver => {
				const { state, db } = await fixture(driver, multi)
				const journal = state.keys.inboundDecryptPersistence!.journal
				await state.keys.inboundDecryptPersistence!.commit({}, [entry('A:retry'), entry('B:retry')])
				db.exec(
					"CREATE TRIGGER fail_retry BEFORE UPDATE OF retry_attempts ON inbound_decrypt_journal WHEN new.journal_key = 'B:retry' BEGIN SELECT RAISE(ABORT, 'retry disk full'); END"
				)
				await expect(Promise.resolve().then(() => journal.claimPending!(2))).rejects.toThrow('retry disk full')
				expect(db.prepare('SELECT SUM(retry_attempts) AS attempts FROM inbound_decrypt_journal').get()).toEqual({
					attempts: 0
				})
				expect(await journal.get('A:retry')).toEqual(Buffer.from('plaintext'))
				db.exec('DROP TRIGGER fail_retry')
				expect((await journal.claimPending!(1)).map(row => row.key)).toEqual(['A:retry'])
				expect((await journal.claimPending!(1)).map(row => row.key)).toEqual(['B:retry'])
			}
		)

		it.each(drivers)('%s retains retry rotation after an actual adapter close/reopen', async driver => {
			const f = await fixture(driver, multi)
			await f.state.keys.inboundDecryptPersistence!.commit({}, [entry('A:poison'), entry('Z:later')])
			expect((await f.state.keys.inboundDecryptPersistence!.journal.claimPending!(1))[0]!.key).toBe('A:poison')
			if (f.store) f.store.close()
			else f.db.close()
			const previous = process.env.INFINITEAPI_SQLITE_DRIVER
			process.env.INFINITEAPI_SQLITE_DRIVER = driver
			try {
				let state
				if (f.store) {
					await f.store.open()
					state = (await useMultiDbSqliteAuthState({ sessionDir: f.dir, store: f.store, logger })).state
				} else {
					const db = await openSqliteDatabase(join(f.dir, 'auth.db'), logger, { driver })
					cleanups.push(async () => {
						db.close()
					})
					state = (await useSqliteAuthState({ dbPath: join(f.dir, 'auth.db'), database: db, logger })).state
				}

				expect((await state.keys.inboundDecryptPersistence!.journal.claimPending!(1))[0]!.key).toBe('Z:later')
				expect(await state.keys.inboundDecryptPersistence!.journal.get('A:poison')).toBeDefined()
			} finally {
				if (previous === undefined) delete process.env.INFINITEAPI_SQLITE_DRIVER
				else process.env.INFINITEAPI_SQLITE_DRIVER = previous
			}
		})

		it.each(drivers)('%s recovers real Signal plaintext and envelope after actual close/reopen', async driver => {
			const f = await fixture(driver, multi)
			const me = '5511000000002@s.whatsapp.net'
			const peer = '5511000000001@s.whatsapp.net'
			const prekey = Curve.generateKeyPair()
			await f.state.keys.set({ 'pre-key': { '1': prekey } })
			const receiverKeys = addTransactionCapability(makeCacheableSignalKeyStore(f.state.keys, logger), logger, {
				maxCommitRetries: 1,
				delayBetweenTriesMs: 0
			})
			const receiver = makeLibSignalRepository(
				{ creds: f.state.creds, keys: receiverKeys },
				logger,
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
				logger,
				{ maxCommitRetries: 1, delayBetweenTriesMs: 0 }
			)
			const sender = makeLibSignalRepository(
				{ creds: initAuthCreds(), keys: senderKeys },
				logger,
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
					registrationId: f.state.creds.registrationId,
					identityKey: generateSignalPubKey(f.state.creds.signedIdentityKey.public),
					signedPreKey: {
						keyId: f.state.creds.signedPreKey.keyId,
						publicKey: generateSignalPubKey(f.state.creds.signedPreKey.keyPair.public),
						signature: f.state.creds.signedPreKey.signature
					},
					preKey: { keyId: 1, publicKey: generateSignalPubKey(prekey.public) }
				}
			})
			const encrypted = await sender.encryptMessage({
				jid: me,
				data: writeRandomPadMax16(proto.Message.encode({ conversation: 'restart-safe' }).finish())
			})
			const stanza: BinaryNode = {
				tag: 'message',
				attrs: { id: 'REAL', from: peer, t: '1770000000', type: 'text' },
				content: [{ tag: 'enc', attrs: { type: encrypted.type }, content: encrypted.ciphertext }]
			}
			const journal = f.state.keys.inboundDecryptPersistence!.journal
			const decoded = decryptMessageNode(
				stanza,
				me,
				'',
				receiver,
				logger,
				undefined,
				undefined,
				journal,
				receiverKeys.stageInboundDecrypt
			)
			await decoded.decrypt()
			expect(decoded.fullMessage.message?.conversation).toBe('restart-safe')
			await receiver.close?.()
			await receiver.waitForClose()
			if (f.store) f.store.close()
			else f.db.close()
			const previous = process.env.INFINITEAPI_SQLITE_DRIVER
			process.env.INFINITEAPI_SQLITE_DRIVER = driver
			let reopened
			try {
				if (multi) {
					await f.store!.open()
					reopened = (await useMultiDbSqliteAuthState({ sessionDir: f.dir, store: f.store, logger })).state
				} else {
					const db = await openSqliteDatabase(join(f.dir, 'auth.db'), logger, { driver })
					cleanups.push(async () => {
						db.close()
					})
					reopened = (await useSqliteAuthState({ dbPath: join(f.dir, 'auth.db'), database: db, logger })).state
				}
			} finally {
				if (previous === undefined) delete process.env.INFINITEAPI_SQLITE_DRIVER
				else process.env.INFINITEAPI_SQLITE_DRIVER = previous
			}

			const keys = addTransactionCapability(reopened.keys, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 0 })
			const repo = makeLibSignalRepository({ creds: f.state.creds, keys }, logger, async () => undefined)
			cleanups.push(async () => {
				await repo.close?.()
				await repo.waitForClose()
			})
			const pending = await reopened.keys.inboundDecryptPersistence!.journal.listPending!('', 10)
			expect(pending).toHaveLength(1)
			const spy = jest.spyOn(repo, 'decryptMessage')
			const replay = decryptMessageNode(
				pending[0]!.stanza!,
				me,
				'',
				repo,
				logger,
				undefined,
				undefined,
				reopened.keys.inboundDecryptPersistence!.journal,
				keys.stageInboundDecrypt
			)
			await replay.decrypt()
			expect(replay.fullMessage.message?.conversation).toBe('restart-safe')
			expect(spy).not.toHaveBeenCalled()
		})
	})

// A separate process exits without closing/checkpointing: this exercises actual WAL recovery.
describe('abrupt process exit at atomic commit boundary', () => {
	for (const committed of [false, true])
		it.each(drivers)(
			`%s crash ${committed ? 'after' : 'inside'} commit recovers a consistent pair`,
			async driver => {
				const dir = await mkdtemp(join(tmpdir(), 'journal-crash-'))
				cleanups.push(async () => {
					await rm(dir, { recursive: true, force: true })
				})
				const path = join(dir, 'auth.db')
				const root = fileURLToPath(new URL('../../Utils/', import.meta.url))
				const source = `
			const { openSqliteDatabase } = await import(${JSON.stringify(pathToFileURL(join(root, 'sqlite-driver.ts')).href)});
			const { useSqliteAuthState } = await import(${JSON.stringify(pathToFileURL(join(root, 'use-sqlite-auth-state.ts')).href)});
			const db = await openSqliteDatabase(${JSON.stringify(path)}, undefined, { driver: ${JSON.stringify(driver)} });
			const original = db.prepare.bind(db);
			db.prepare = sql => {
				const stmt = original(sql);
				if (${!committed} && /^INSERT INTO signal_keys/i.test(sql)) {
					return { ...stmt, run: () => process.exit(73) };
				}
				return stmt;
			};
			const { state } = await useSqliteAuthState({ dbPath: ${JSON.stringify(path)}, database: db });
			await state.keys.inboundDecryptPersistence.commit({ session: { peer: Buffer.from('advanced') } }, [{ key: 'crash', stanzaId: 'crash', e2eType: 'msg', plaintext: Buffer.from('saved'), stanza: { tag: 'message', attrs: { id: 'crash' } } }]);
			await state.keys.inboundDecryptPersistence.journal.claimPending(1);
			process.exit(73);
		`
				const loader = createRequire(import.meta.url).resolve('tsx')
				const exit = await new Promise<number | null>((resolve, reject) => {
					const child = spawn(
						process.execPath,
						['--import', pathToFileURL(loader).href, '--input-type=module', '--eval', source],
						{ stdio: ['ignore', 'pipe', 'pipe'] }
					)
					let stderr = ''
					child.stderr.on('data', data => {
						stderr += String(data)
					})
					child.on('error', reject)
					child.on('exit', code => (code === 73 ? resolve(code) : reject(new Error(`child exit ${code}: ${stderr}`))))
				})
				expect(exit).toBe(73)
				const db = await openSqliteDatabase(path, logger, { driver })
				cleanups.push(async () => {
					db.close()
				})
				const { state } = await useSqliteAuthState({ dbPath: path, database: db, logger })
				expect(await state.keys.inboundDecryptPersistence!.journal.get('crash')).toEqual(
					committed ? Buffer.from('saved') : undefined
				)
				expect(await state.keys.get('session', ['peer'])).toEqual(committed ? { peer: Buffer.from('advanced') } : {})
				if (committed) {
					await state.keys.inboundDecryptPersistence!.commit({}, [entry('Z:next-process')])
					expect((await state.keys.inboundDecryptPersistence!.journal.claimPending!(1))[0]!.key).toBe('Z:next-process')
				}
			},
			30000
		)
})

describe('atomic wrapper failure isolation', () => {
	it.each(drivers)('%s refuses an injected handle that does not report its transaction state', async driver => {
		const dir = await mkdtemp(join(tmpdir(), 'atomic-opaque-'))
		const db = await openSqliteDatabase(join(dir, 'auth.db'), logger, { driver })
		cleanups.push(async () => {
			db.close()
			await rm(dir, { recursive: true, force: true })
		})
		// Without a boolean inTransaction a durable top-level commit cannot be proven.
		const opaque = new Proxy(db, {
			get(target, property) {
				if (property === 'inTransaction') return undefined
				const value = Reflect.get(target, property, target)
				return typeof value === 'function' ? value.bind(target) : value
			}
		})
		const { state } = await useSqliteAuthState({ dbPath: join(dir, 'auth.db'), database: opaque, logger })
		const persistence = state.keys.inboundDecryptPersistence!
		expect(
			await refusal(() =>
				Promise.resolve().then(() =>
					persistence.commit({ session: { 'peer.0': Buffer.from('unproven') } }, [entry('unproven')])
				)
			)
		).toEqual({
			code: 'ERR_INBOUND_DECRYPT_OUTER_TRANSACTION',
			adapter: 'sqlite',
			transactionState: 'unknown',
			typed: true
		})
		expect({ journalRows: journalRows(db), session: await sessionText(state.keys) }).toEqual({
			journalRows: 0,
			session: undefined
		})
	})

	it.each(drivers)('%s bypasses stale cached Signal data even when cache deletion and flush fail', async driver => {
		const { state } = await fixture(driver, false)
		const old = Buffer.from('old ratchet')
		const next = Buffer.from('new ratchet')
		await state.keys.set({ session: { peer: old } })
		const cache = {
			get: async () => old,
			set: async () => {
				throw new Error('cache full')
			},
			del: async () => {
				throw new Error('cache unavailable')
			},
			flushAll: async () => {
				throw new Error('cannot flush')
			}
		}
		const wrapped = makeCacheableSignalKeyStore(state.keys, logger, cache as never)
		expect(await wrapped.get('session', ['peer'])).toEqual({ peer: old })
		await expect(
			Promise.resolve(wrapped.inboundDecryptPersistence!.commit({ session: { peer: next } }, [entry('cache')]))
		).resolves.toBeUndefined()
		expect(await wrapped.get('session', ['peer'])).toEqual({ peer: next })
	})

	it.each(drivers)('%s snapshots staged envelope and never promotes ordered rows to committed replay', async driver => {
		const { state } = await fixture(driver, false)
		const persistence = state.keys.inboundDecryptPersistence!
		const staged = entry('snapshot')
		const keys = addTransactionCapability(state.keys, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 0 })
		await keys.transactWith({ records: [] }, async () => {
			keys.stageInboundDecrypt!(staged)
			staged.stanza!.attrs.id = 'mutated'
			staged.plaintext.fill(0)
		})
		expect((await persistence.journal.listPending!('', 10))[0]!.stanza!.attrs.id).toBe('snapshot')
		expect(await persistence.journal.getCommitted!('snapshot')).toEqual(Buffer.from('plaintext'))
		await persistence.journal.put(entry('ordered'))
		expect(await persistence.journal.getCommitted!('ordered')).toBeUndefined()
		expect((await persistence.journal.listPending!('', 10)).map(row => row.key)).toEqual(['snapshot'])
	})

	it.each(drivers)('%s rolls back keys if journal insertion fails and never commits below FULL', async driver => {
		const { state, db } = await fixture(driver, false)
		const persistence = state.keys.inboundDecryptPersistence!
		db.exec(
			"CREATE TRIGGER fail_journal BEFORE INSERT ON inbound_decrypt_journal BEGIN SELECT RAISE(ABORT, 'journal full'); END"
		)
		await expect(
			Promise.resolve().then(() => persistence.commit({ session: { peer: Buffer.from('advance') } }, [entry('full')]))
		).rejects.toThrow('journal full')
		expect(await state.keys.get('session', ['peer'])).toEqual({})
		db.exec('DROP TRIGGER fail_journal')
		// A lowered connection is raised to FULL before the commit's BEGIN (R11-R4-01); a level that
		// cannot be raised is refused without writing (sqlite-auth-synchronous-policy.test.ts).
		db.pragma('synchronous = NORMAL')
		await persistence.commit({}, [entry('weak')])
		expect(db.pragma('synchronous', { simple: true })).toBe(2)
		expect(await persistence.journal.getCommitted!('weak')).toEqual(Buffer.from('plaintext'))
	})
})

describe('inbound journal chat guard upgrade', () => {
	const legacyTable = `CREATE TABLE inbound_decrypt_journal (
		journal_key TEXT PRIMARY KEY, stanza_id TEXT NOT NULL, chat_jid TEXT, sender_jid TEXT,
		e2e_type TEXT NOT NULL, plaintext BLOB NOT NULL, create_time_ms INTEGER NOT NULL,
		stanza_json TEXT, atomic_commit INTEGER NOT NULL DEFAULT 0,
		retry_attempts INTEGER NOT NULL DEFAULT 0, last_attempt_ms INTEGER NOT NULL DEFAULT 0
	)`

	it.each(drivers)('%s replaces the sender-keyed v8 index idempotently and keeps rows', async driver => {
		const { InboundDecryptJournalBackend, upgradeInboundJournalChatGuard } =
			await import('../../Utils/multi-db-sqlite/inbound-decrypt-journal-backend')
		const db = (await openSqliteDatabase(':memory:', undefined, { driver })) as never as {
			exec(sql: string): void
			prepare(sql: string): { all(...args: unknown[]): unknown[]; get(...args: unknown[]): unknown }
			close(): void
		}
		try {
			db.exec(legacyTable)
			db.exec(
				'CREATE INDEX inbound_decrypt_journal_chat_idx ON inbound_decrypt_journal (chat_jid, journal_key) WHERE stanza_json IS NOT NULL AND atomic_commit = 1'
			)
			// v9's index, without the time column.
			db.exec(
				'CREATE INDEX inbound_decrypt_journal_chat_v2_idx ON inbound_decrypt_journal (chat_jid, journal_key) WHERE stanza_json IS NOT NULL AND atomic_commit = 1'
			)
			const before = new InboundDecryptJournalBackend(db as never)
			before.putCommitted({ ...entry('L:legacy'), chatJid: 'legacy@lid' })
			// Without the guard column the backend still answers, bounded by time.
			expect(before.hasPendingForChat(['legacy@lid'], [])).toBe(true)
			expect(() => before.releasePendingGuard(['L:legacy'])).not.toThrow()
			upgradeInboundJournalChatGuard(db as never)
			upgradeInboundJournalChatGuard(db as never)
			const indexes = (
				db
					.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='inbound_decrypt_journal'")
					.all() as {
					name: string
				}[]
			).map(row => row.name)
			expect(indexes).toContain('inbound_decrypt_journal_chat_v3_idx')
			expect(indexes).not.toContain('inbound_decrypt_journal_chat_idx')
			expect(indexes).not.toContain('inbound_decrypt_journal_chat_v2_idx')
			const after = new InboundDecryptJournalBackend(db as never)
			expect(after.getCommitted('L:legacy')).toBeDefined()
			expect(after.hasPendingForChat(['legacy@lid'], [])).toBe(true)
			after.releasePendingGuard(['L:legacy'])
			expect(after.hasPendingForChat(['legacy@lid'], [])).toBe(false)
			expect(after.getCommitted('L:legacy')).toBeDefined()
		} finally {
			db.close()
		}
	})
})
