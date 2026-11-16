import { afterEach, describe, expect, it } from '@jest/globals'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import P from 'pino'
import { BufferJSON } from '../../Utils/generics'
import { type InboundDecryptJournalEntry, inboundDecryptJournalKey } from '../../Utils/inbound-decrypt-journal'
import * as backendModule from '../../Utils/multi-db-sqlite/inbound-decrypt-journal-backend'
import { MultiDbSqliteStore } from '../../Utils/multi-db-sqlite/store'
import { openSqliteDatabase, type SqliteDriverName } from '../../Utils/sqlite-driver'
import { useSqliteAuthState } from '../../Utils/use-sqlite-auth-state'
import type { BinaryNode } from '../../WABinary'

const logger = P({ level: 'silent' })
const drivers: SqliteDriverName[] =
	Number(process.versions.node.split('.')[0]) >= 22 ? ['better-sqlite3', 'node:sqlite'] : ['better-sqlite3']
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const { InboundDecryptJournalBackend, INBOUND_JOURNAL_ORDER_GUARD_WINDOW_MS } = backendModule
const upgradeJournal = ((backendModule as Record<string, unknown>).upgradeInboundJournalSchema ??
	backendModule.upgradeInboundJournalChatGuard) as (db: unknown) => void

type Db = Awaited<ReturnType<typeof openSqliteDatabase>>
type Journal = InstanceType<typeof InboundDecryptJournalBackend>

const V10_TABLE = `CREATE TABLE inbound_decrypt_journal (
	journal_key TEXT PRIMARY KEY, stanza_id TEXT NOT NULL, chat_jid TEXT, sender_jid TEXT,
	e2e_type TEXT NOT NULL, plaintext BLOB NOT NULL, create_time_ms INTEGER NOT NULL,
	stanza_json TEXT, atomic_commit INTEGER NOT NULL DEFAULT 0,
	retry_attempts INTEGER NOT NULL DEFAULT 0, last_attempt_ms INTEGER NOT NULL DEFAULT 0
)`

const openJournal = async (driver: SqliteDriverName) => {
	const db = await openSqliteDatabase(':memory:', undefined, { driver })
	cleanups.push(() => db.close())
	db.exec(V10_TABLE)
	db.exec('CREATE INDEX inbound_decrypt_journal_time_idx ON inbound_decrypt_journal (create_time_ms)')
	db.exec(
		'CREATE INDEX inbound_decrypt_journal_retry_idx ON inbound_decrypt_journal (retry_attempts, last_attempt_ms, journal_key) WHERE stanza_json IS NOT NULL AND atomic_commit = 1'
	)
	upgradeJournal(db)
	return { db, journal: new InboundDecryptJournalBackend(db as never) }
}

const cipherOf = (id: string) => Buffer.from(`cipher:${id}`)
const row = (id: string, from: string, accountKey?: string): InboundDecryptJournalEntry =>
	({
		key: inboundDecryptJournalKey(id, cipherOf(id)),
		stanzaId: id,
		chatJid: from,
		senderJid: from,
		e2eType: 'msg',
		plaintext: Buffer.from(`plain:${id}`),
		stanza: {
			tag: 'message',
			attrs: { id, from, type: 'text', t: '1789500000' },
			content: [{ tag: 'enc', attrs: { type: 'msg' }, content: cipherOf(id) }]
		} as BinaryNode,
		...(accountKey ? { accountKey } : {})
	}) as InboundDecryptJournalEntry

/**
 * The write-time statement, prepared once per connection: preparing it for every
 * row cost about 1.2 ms (13 s for a 10,000-row backlog), the row itself 0.1 ms.
 */
const setTimeStatements = new WeakMap<Db, ReturnType<Db['prepare']>>()
const put = (db: Db, journal: Journal, entry: InboundDecryptJournalEntry, timeMs: number) => {
	journal.putCommitted(entry)
	let setTime = setTimeStatements.get(db)
	if (!setTime) {
		setTime = db.prepare('UPDATE inbound_decrypt_journal SET create_time_ms = ? WHERE journal_key = ?')
		setTimeStatements.set(db, setTime)
	}

	setTime.run(timeMs, entry.key)
	return entry.key
}

const storedKeys = (db: Db) =>
	(
		db.prepare('SELECT journal_key FROM inbound_decrypt_journal ORDER BY journal_key').all() as Array<{
			journal_key: string
		}>
	).map(stored => stored.journal_key)

const idsOf = (rows: Array<{ key: string }>, entries: Record<string, InboundDecryptJournalEntry>) => {
	const byKey = new Map(Object.entries(entries).map(([name, entry]) => [entry.key, name]))
	return rows.map(item => byKey.get(item.key) ?? item.key)
}

describe('inbound journal claim keeps per-chat write order (R1-03)', () => {
	it.each(drivers)('%s never claims a newer row of a chat without every older pending row', async driver => {
		const { db, journal } = await openJournal(driver)
		const entries = {
			xOld: row('X:old', 'x@lid'),
			xNew: row('X:new', 'x@lid'),
			yOne: row('Y:one', 'y@lid')
		}
		put(db, journal, entries.xOld, 1_000)
		put(db, journal, entries.xNew, 3_000)
		put(db, journal, entries.yOne, 2_000)
		// A previous pass charged the older X row; the newer one was never claimed.
		db.prepare('UPDATE inbound_decrypt_journal SET retry_attempts = 5, last_attempt_ms = 99 WHERE journal_key = ?').run(
			entries.xOld.key
		)
		for (let limit = 1; limit <= 3; limit++) {
			db.exec("UPDATE inbound_decrypt_journal SET retry_attempts = 0, last_attempt_ms = 0 WHERE stanza_id <> 'X:old'")
			db.prepare(
				'UPDATE inbound_decrypt_journal SET retry_attempts = 5, last_attempt_ms = 99 WHERE journal_key = ?'
			).run(entries.xOld.key)
			const claimed = idsOf(journal.claimPending!(limit), entries)
			if (claimed.includes('xNew')) expect(claimed.indexOf('xOld')).toBeGreaterThanOrEqual(0)
			// The fresh chat comes first; the chat whose head keeps failing rotates behind it.
			expect(claimed[0]).toBe('yOne')
		}
	})

	it.each(drivers)('%s rotates chats by their head so a failing chat cannot starve the others', async driver => {
		const { db, journal } = await openJournal(driver)
		const entries: Record<string, InboundDecryptJournalEntry> = {}
		for (let i = 0; i < 5; i++) entries[`x${i}`] = row(`X:${i}`, 'x@lid')
		for (let i = 0; i < 5; i++) entries[`z${i}`] = row(`Z:${i}`, 'z@lid')
		for (let i = 0; i < 5; i++) put(db, journal, entries[`x${i}`]!, 1_000 + i)
		for (let i = 0; i < 5; i++) put(db, journal, entries[`z${i}`]!, 2_000 + i)
		const first = idsOf(journal.claimPending!(3), entries)
		// Equal retry state: the older head goes first, rows of one chat in write order.
		expect(first).toEqual(['x0', 'x1', 'x2'])
		const second = idsOf(journal.claimPending!(3), entries)
		// X was charged: Z's head is now the least recently attempted.
		expect(second).toEqual(['z0', 'z1', 'z2'])
		const third = idsOf(journal.claimPending!(10), entries)
		expect(third).toEqual(['x0', 'x1', 'x2', 'x3', 'x4', 'z0', 'z1', 'z2', 'z3', 'z4'])
	})

	it.each(drivers)('%s orders rows of one chat by insertion order, whatever their write time', async driver => {
		const { db, journal } = await openJournal(driver)
		const entries = { b: row('B:same-ms', 'x@lid'), a: row('A:same-ms', 'x@lid'), c: row('C:earlier', 'x@lid') }
		put(db, journal, entries.b, 5_000)
		put(db, journal, entries.a, 5_000)
		// Written last with an earlier wall-clock time: the app reads its queue by _id (R9-R1-02).
		put(db, journal, entries.c, 4_000)
		expect(idsOf(journal.claimPending!(3), entries)).toEqual(['b', 'a', 'c'])
	})

	it.each(drivers)('%s reports the oldest unclaimed pending row of an alias identity', async driver => {
		const { db, journal } = await openJournal(driver)
		expect(typeof journal.oldestPendingSequenceForChat).toBe('function')
		const old = put(db, journal, row('L:old', 'x@lid'), 1_000)
		const newer = put(db, journal, row('L:new', 'x@lid'), 2_000)
		expect(journal.oldestPendingSequenceForChat('x@lid', [])).toBe(sequenceOf(db, old))
		expect(journal.oldestPendingSequenceForChat('x@lid', [old])).toBe(sequenceOf(db, newer))
		expect(journal.oldestPendingSequenceForChat('x@lid', [old, newer])).toBeUndefined()
		journal.releasePendingGuard([old])
		expect(journal.oldestPendingSequenceForChat('x@lid', [])).toBe(sequenceOf(db, newer))
		expect(journal.oldestPendingSequenceForChat('other@lid', [])).toBeUndefined()
	})
})

describe('released rows are excluded from the claim and retained explicitly (R1-06)', () => {
	const planIndexes = (db: Db, sql: string, ...args: unknown[]) =>
		(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>)
			.map(step => /USING (?:COVERING )?INDEX (\S+)/.exec(step.detail)?.[1])
			.filter((name): name is string => !!name)

	it.each(drivers)('%s reads the claim only through indexes that exclude released rows', async driver => {
		const { db, journal } = await openJournal(driver)
		const statements = Object.entries(backendModule).filter(
			([name, value]) => /^INBOUND_JOURNAL_CLAIM/.test(name) && typeof value === 'string'
		) as Array<[string, string]>
		expect(statements.length).toBeGreaterThan(0)
		for (const [, sql] of statements) {
			const placeholders = (sql.match(/\?/g) ?? []).length
			const args = Array.from({ length: placeholders }, (_, i) => (i === 0 ? 'x@lid' : 0))
			const indexes = planIndexes(db, sql, ...args)
			expect(indexes.length).toBeGreaterThan(0)
			for (const index of indexes) {
				const definition = (
					db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(index) as { sql: string }
				).sql
				expect([index, /guard_released = 0/.test(definition)]).toEqual([index, true])
			}
		}

		// 2000 released rows beside one pending row: only the pending row is claimed.
		for (let i = 0; i < 2000; i++) put(db, journal, row(`R:${i}`, `g${i % 50}@g.us`), 1_000 + i)
		journal.releasePendingGuard(
			Array.from({ length: 2000 }, (_, i) => inboundDecryptJournalKey(`R:${i}`, cipherOf(`R:${i}`)))
		)
		const pending = put(db, journal, row('P:pending', 'x@lid'), 5_000)
		expect(journal.claimPending!(256).map(item => item.key)).toEqual([pending])
	})

	it.each(drivers)(
		'%s age-prunes released rows like other redelivery-only rows, never pending envelopes',
		async driver => {
			const { db, journal } = await openJournal(driver)
			const releasedOld = put(db, journal, row('R:old', 'x@lid'), 1_000)
			const releasedNew = put(db, journal, row('R:new', 'x@lid'), 9_000)
			journal.releasePendingGuard([releasedOld, releasedNew])
			const pendingOld = put(db, journal, row('P:old', 'y@lid'), 1_000)
			journal.put({
				key: 'L:legacy',
				stanzaId: 'L',
				chatJid: 'z@lid',
				e2eType: 'msg',
				plaintext: Buffer.from('legacy')
			})
			db.prepare("UPDATE inbound_decrypt_journal SET create_time_ms = 1000 WHERE journal_key = 'L:legacy'").run()
			expect(journal.prune(5_000)).toBe(2)
			expect(journal.get(releasedOld)).toBeUndefined()
			expect(journal.get('L:legacy')).toBeUndefined()
			expect(journal.get(releasedNew)).toBeDefined()
			expect(journal.get(pendingOld)).toBeDefined()
		}
	)
})

describe('journal lookups are not prepared again on every call', () => {
	/** Best average over three batches, in milliseconds per call. */
	const perCall = (calls: number, fn: (index: number) => unknown) => {
		let best = Number.POSITIVE_INFINITY
		for (let batch = 0; batch < 3; batch++) {
			const startedAt = performance.now()
			for (let index = 0; index < calls; index++) fn(batch * calls + index)
			best = Math.min(best, (performance.now() - startedAt) / calls)
		}

		return best
	}

	it.each(drivers)('%s binds no row cap and keeps a guard lookup close to a point read', async driver => {
		const { db, journal } = await openJournal(driver)
		// A bound `LIMIT ?` made SQLite re-prepare these long statements on every call.
		const selects = Object.entries(backendModule).filter(
			(entry): entry is [string, string] => typeof entry[1] === 'string' && /^SELECT/i.test(entry[1])
		)
		expect(selects.length).toBeGreaterThan(0)
		for (const [name, sql] of selects) expect([name, /LIMIT\s+\?/i.test(sql)]).toEqual([name, false])
		put(db, journal, row('P:one', 'x@lid'), Date.now())
		const point = db.prepare('SELECT plaintext FROM inbound_decrypt_journal WHERE journal_key = ?')
		const baseline = perCall(300, index => point.get(`missing:${index}`))
		const guard = perCall(300, index => journal.hasPendingForChat([`peer${index}@lid`], []))
		// Prepared once, a miss is an index seek: the same order as a point read. A
		// re-prepare per call cost hundreds of point reads (0.5-1 ms).
		expect(guard).toBeLessThan(Math.max(0.1, baseline * 40))
		const lookup = (journal as { oldestPendingSequenceForChat?: (chat: string, excluded: string[]) => unknown })
			.oldestPendingSequenceForChat
		expect(typeof lookup).toBe('function')
		const oldest = perCall(300, index => lookup!.call(journal, `peer${index}@lid`, []))
		// `oldestPendingSequenceForChat` reads MIN(rowid) through the chat expression
		// index. SQLite 3.54 (shipped by better-sqlite3 13 and node:sqlite on Node >= 26)
		// runs that path two to three orders of magnitude slower per call than 3.53 did,
		// for the identical query plan — correctness is unchanged, only the constant. The
		// bound stays relative to a point read so it is machine-independent, but with that
		// margin it is a loose sanity bound; the deterministic guard against the re-prepare
		// regression this suite is named for is the `LIMIT ?` check above.
		expect(oldest).toBeLessThan(Math.max(0.1, baseline * 2500))
		expect(journal.hasPendingForChat(['x@lid'], [])).toBe(true)
	})
})

describe('live guard window is bounded on both sides (R1-07b)', () => {
	it.each(drivers)('%s does not extend the barrier for a row dated in the future', async driver => {
		const { db, journal } = await openJournal(driver)
		const now = Date.now()
		const far = put(db, journal, row('F:far', 'far@lid'), now + 60 * 60_000)
		const near = put(db, journal, row('F:near', 'near@lid'), now + 60_000)
		expect(journal.hasPendingForChat(['far@lid'], [], now)).toBe(false)
		expect(journal.hasPendingForChat(['near@lid'], [], now)).toBe(true)
		// A future-dated row stops deferring live work at most one window after its own write time.
		expect(journal.hasPendingForChat(['near@lid'], [], now + 60_000 + INBOUND_JOURNAL_ORDER_GUARD_WINDOW_MS + 1)).toBe(
			false
		)
		// Both rows remain recoverable evidence.
		expect(
			journal.claimPending!(10)
				.map(item => item.key)
				.sort()
		).toEqual([far, near].sort())
	})
})

describe('inbound journal account binding (R4-05)', () => {
	it.each(drivers)(
		'%s quarantines rows of another account or without a binding, without deleting them',
		async driver => {
			const { db, journal } = await openJournal(driver)
			expect(typeof journal.bindAccount).toBe('function')
			const own = put(db, journal, row('O:own', 'x@lid', 'account-a'), 1_000)
			const foreign = put(db, journal, row('F:foreign', 'x@lid', 'account-b'), 500)
			const unbound = put(db, journal, row('U:unbound', 'y@lid'), 600)
			expect(journal.bindAccount!('account-a')).toBe(2)
			expect(journal.bindAccount!('account-a')).toBe(0)
			expect(journal.claimPending!(10).map(item => item.key)).toEqual([own])
			expect(journal.hasPendingForChat(['y@lid'], [], 600)).toBe(false)
			// Retained, but never answered to a read (J-01), for the bound account or another one.
			expect(storedKeys(db)).toEqual([foreign, own, unbound].sort())
			expect(
				[
					journal.get(foreign),
					journal.getCommitted(foreign),
					journal.get(unbound),
					journal.getCommitted(foreign, 'account-b'),
					journal.get(unbound, null)
				].map(read => (read ? 'plaintext' : undefined))
			).toEqual([undefined, undefined, undefined, undefined, undefined])
			expect(journal.getCommitted(own)).toBeDefined()
			// The age prune drops them past its cutoff (A2), never the pending row of the account.
			expect(journal.prune(Date.now())).toBe(2)
			expect(storedKeys(db)).toEqual([own])
		}
	)
})

describe('single-db journal upgrade is atomic across processes (R4-02)', () => {
	it.each(drivers)('%s checks and adds columns inside one write transaction', async driver => {
		const dir = await mkdtemp(join(tmpdir(), 'journal-upgrade-'))
		cleanups.push(() => rm(dir, { recursive: true, force: true }))
		const path = join(dir, 'auth.db')
		// A database written before the retry columns existed.
		const seed = await openSqliteDatabase(path, undefined, { driver })
		seed.exec(`CREATE TABLE inbound_decrypt_journal (
			journal_key TEXT PRIMARY KEY, stanza_id TEXT NOT NULL, chat_jid TEXT, sender_jid TEXT,
			e2e_type TEXT NOT NULL, plaintext BLOB NOT NULL, create_time_ms INTEGER NOT NULL, stanza_json TEXT, atomic_commit INTEGER NOT NULL DEFAULT 0
		)`)
		seed.close()
		const peer = await openSqliteDatabase(path, undefined, { driver })
		cleanups.push(() => peer.close())
		peer.pragma('busy_timeout = 0')
		const database = await openSqliteDatabase(path, undefined, { driver })
		let interleaved: 'blocked' | 'applied' | undefined
		// Another process finishes its upgrade right after this one inspected the columns.
		const interleave = () => {
			if (interleaved) return
			try {
				peer.exec('ALTER TABLE inbound_decrypt_journal ADD COLUMN retry_attempts INTEGER NOT NULL DEFAULT 0')
				interleaved = 'applied'
			} catch {
				interleaved = 'blocked'
			}
		}

		const wrapped = new Proxy(database, {
			get(target, property, receiver) {
				if (property === 'prepare') {
					return (sql: string) => {
						const statement = target.prepare(sql)
						if (!/PRAGMA table_info\("?inbound_decrypt_journal"?\)/.test(sql)) return statement
						return new Proxy(statement, {
							get(stmt, name) {
								const value = Reflect.get(stmt, name, stmt)
								if (name !== 'all' || typeof value !== 'function') {
									return typeof value === 'function' ? value.bind(stmt) : value
								}

								return (...args: unknown[]) => {
									const rows = value.apply(stmt, args)
									interleave()
									return rows
								}
							}
						})
					}
				}

				const value = Reflect.get(target, property, receiver)
				return typeof value === 'function' ? value.bind(target) : value
			}
		})
		const auth = await useSqliteAuthState({ dbPath: path, database: wrapped, logger })
		cleanups.push(() => {
			auth.close()
			database.close()
		})
		// The first column inspection already ran under the write lock: the peer's write
		// could not land between that check and the ALTER that depends on it.
		expect(interleaved).toBe('blocked')
		const columns = (
			database.prepare('PRAGMA table_info(inbound_decrypt_journal)').all() as Array<{ name: string }>
		).map(column => column.name)
		expect(columns).toEqual(
			expect.arrayContaining(['retry_attempts', 'last_attempt_ms', 'guard_released', 'account_key'])
		)
	})
})

describe('axolotl.db v11 journal migration', () => {
	it.each(drivers)('%s adds the account binding and drops the unused retry index, keeping rows', async driver => {
		const dir = await mkdtemp(join(tmpdir(), 'journal-v11-'))
		cleanups.push(() => rm(dir, { recursive: true, force: true }))
		const previous = process.env.INFINITEAPI_SQLITE_DRIVER
		process.env.INFINITEAPI_SQLITE_DRIVER = driver
		try {
			const store = new MultiDbSqliteStore({ sessionDir: dir, logger })
			await store.open()
			const ax = store.handle('axolotl.db')
			// Roll this database back to the v10 shape with one pending row.
			ax.exec('DELETE FROM schema_migrations WHERE version >= 11')
			ax.exec('DROP INDEX IF EXISTS inbound_decrypt_journal_account_idx')
			if (
				(ax.prepare('PRAGMA table_info(inbound_decrypt_journal)').all() as Array<{ name: string }>).some(
					c => c.name === 'account_key'
				)
			) {
				ax.exec('ALTER TABLE inbound_decrypt_journal DROP COLUMN account_key')
			}

			ax.exec(
				'CREATE INDEX IF NOT EXISTS inbound_decrypt_journal_retry_idx ON inbound_decrypt_journal (retry_attempts, last_attempt_ms, journal_key) WHERE stanza_json IS NOT NULL AND atomic_commit = 1'
			)
			const pending = row('V10:pending', 'x@lid')
			ax.prepare(
				'INSERT INTO inbound_decrypt_journal (journal_key, stanza_id, chat_jid, sender_jid, e2e_type, plaintext, create_time_ms, stanza_json, atomic_commit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)'
			).run(
				pending.key,
				pending.stanzaId,
				pending.chatJid,
				pending.senderJid,
				'msg',
				Buffer.from(pending.plaintext),
				1_000,
				JSON.stringify(pending.stanza, BufferJSON.replacer)
			)
			store.close()
			await store.open()
			const reopened = store.handle('axolotl.db')
			cleanups.push(() => store.close())
			expect(
				(reopened.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number }).v
			).toBeGreaterThanOrEqual(11)
			const indexes = (
				reopened
					.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'inbound_decrypt_journal'")
					.all() as Array<{ name: string }>
			).map(index => index.name)
			expect(indexes).toContain('inbound_decrypt_journal_account_idx')
			expect(indexes).toContain('inbound_decrypt_journal_chat_v3_idx')
			expect(indexes).not.toContain('inbound_decrypt_journal_retry_idx')
			const journal = new InboundDecryptJournalBackend(reopened as never)
			expect(journal.claimPending!(1).map(item => item.key)).toEqual([pending.key])
		} finally {
			if (previous === undefined) delete process.env.INFINITEAPI_SQLITE_DRIVER
			else process.env.INFINITEAPI_SQLITE_DRIVER = previous
		}
	})
})

/** Round 9 (R9-R1-01..05). */
const R9_X_LID = '207421150646274@lid'
const R9_X_PN = '5515991426667@s.whatsapp.net'
const R9_Z_PN = '5515991426669@s.whatsapp.net'
const R9_ME_DEVICE = '5511999999999:2@s.whatsapp.net'

/** A row as decode-wa-message stages it: chat_jid is the envelope's source chat. */
const wireRow = (id: string, attrs: Record<string, string>): InboundDecryptJournalEntry =>
	({
		key: inboundDecryptJournalKey(id, cipherOf(id)),
		stanzaId: id,
		chatJid: attrs.recipient ?? attrs.from,
		senderJid: attrs.from,
		e2eType: 'msg',
		plaintext: Buffer.from(`plain:${id}`),
		stanza: {
			tag: 'message',
			attrs: { id, type: 'text', t: '1789500000', ...attrs },
			content: [{ tag: 'enc', attrs: { type: 'msg' }, content: cipherOf(id) }]
		} as BinaryNode
	}) as InboundDecryptJournalEntry

const sequenceOf = (db: Db, key: string) =>
	Number(
		(db.prepare('SELECT rowid AS seq FROM inbound_decrypt_journal WHERE journal_key = ?').get(key) as { seq: number })
			.seq
	)
const retryOf = (db: Db, key: string) =>
	db.prepare('SELECT retry_attempts, last_attempt_ms FROM inbound_decrypt_journal WHERE journal_key = ?').get(key) as {
		retry_attempts: number
		last_attempt_ms: number
	}

describe('round 9: claim order, conversation and retention', () => {
	it.each(drivers)('%s claims in insertion order even when the wall clock moved back (R9-R1-02)', async driver => {
		const { db, journal } = await openJournal(driver)
		const entries = {
			first: row('X:1-first', 'x@lid'),
			second: row('X:2-second', 'x@lid'),
			third: row('X:3-third', 'x@lid'),
			otherChat: row('Y:4-later-insert', 'y@lid')
		}
		put(db, journal, entries.first, 10_000)
		// The clock went back between the writes; the app reads its queue by _id.
		put(db, journal, entries.second, 8_000)
		put(db, journal, entries.third, 9_000)
		put(db, journal, entries.otherChat, 1_000)
		expect(idsOf(journal.claimPending!(1), entries)).toEqual(['first'])
		db.exec('UPDATE inbound_decrypt_journal SET retry_attempts = 0, last_attempt_ms = 0')
		const claimed = journal.claimPending!(10)
		// Equal retry state: chats rotate by the insertion order of their head, not its write time.
		expect(idsOf(claimed, entries)).toEqual(['first', 'second', 'third', 'otherChat'])
		const sequences = claimed.map(item => (item as { sequence?: number }).sequence)
		expect(sequences).toEqual(Object.values(entries).map(entry => sequenceOf(db, entry.key)))
	})

	it.each(drivers)(
		'%s claims a conversation whose rows declare its LID as one insertion-order prefix (R9-R1-01)',
		async driver => {
			const { db, journal } = await openJournal(driver)
			const keys: string[] = []
			for (let i = 0; i < 300; i++) {
				keys.push(put(db, journal, wireRow(`L${i}`, { from: R9_X_LID, sender_pn: R9_X_PN }), 10_000 + 2 * i))
				// Our own copy, sent from the phone to the PN form of the same chat.
				keys.push(
					put(
						db,
						journal,
						wireRow(`P${i}`, { from: R9_ME_DEVICE, recipient: R9_X_PN, peer_recipient_lid: R9_X_LID }),
						10_001 + 2 * i
					)
				)
			}

			expect(journal.claimPending!(256).map(item => item.key)).toEqual(keys.slice(0, 256))
		}
	)

	it.each(drivers)(
		'%s groups PN rows under the LID their envelope declares, and nothing else (R9-R1-01)',
		async driver => {
			const { db, journal } = await openJournal(driver)
			const entries = {
				lid: wireRow('A:lid', { from: R9_X_LID, sender_pn: R9_X_PN }),
				otherPn: wireRow('B:other-pn-no-hint', { from: R9_Z_PN }),
				pnWithHint: wireRow('C:pn-with-device-hint', { from: R9_X_PN, sender_lid: '207421150646274:3@lid' }),
				pnNoHint: wireRow('D:pn-no-hint', { from: R9_X_PN }),
				group: wireRow('E:group', { from: '120363000000000077@g.us', participant: R9_X_LID, sender_lid: R9_X_LID }),
				lidAgain: wireRow('F:lid-again', { from: R9_X_LID })
			}
			for (const [index, entry] of Object.values(entries).entries()) put(db, journal, entry, 1_000 + index)
			expect(idsOf(journal.claimPending!(3), entries)).toEqual(['lid', 'pnWithHint', 'lidAgain'])
			db.exec('UPDATE inbound_decrypt_journal SET retry_attempts = 0, last_attempt_ms = 0')
			expect(idsOf(journal.claimPending!(10), entries)).toEqual([
				'lid',
				'pnWithHint',
				'lidAgain',
				'otherPn',
				'pnNoHint',
				'group'
			])
		}
	)

	it.each(drivers)('%s refunds the charge of claimed rows held without an attempt (R9-R1-01)', async driver => {
		const { db, journal } = await openJournal(driver)
		const a = put(db, journal, row('A:held', 'x@lid'), 1_000)
		const b = put(db, journal, row('B:held', 'x@lid'), 2_000)
		db.prepare('UPDATE inbound_decrypt_journal SET retry_attempts = 3, last_attempt_ms = 77 WHERE journal_key = ?').run(
			a
		)
		// The refund takes the claim's own rows: their charges travel with them (R11-R1-05).
		const claimed = journal.claimPending!(10)
		expect(retryOf(db, a).retry_attempts).toBe(4)
		expect(typeof journal.refundClaimAttempts).toBe('function')
		expect(journal.refundClaimAttempts!(claimed)).toBe(2)
		expect(retryOf(db, a)).toEqual({ retry_attempts: 3, last_attempt_ms: 77 })
		expect(retryOf(db, b)).toEqual({ retry_attempts: 0, last_attempt_ms: 0 })
		expect(journal.refundClaimAttempts!(claimed.filter(item => item.key === a))).toBe(0)
		// A charge made by another claim since is never reverted by a stale refund.
		const again = journal.claimPending!(10)
		const other = new InboundDecryptJournalBackend(db as never)
		other.claimPending!(10)
		expect(journal.refundClaimAttempts!(again)).toBe(0)
		expect(retryOf(db, a).retry_attempts).toBe(5)
		expect(retryOf(db, b).retry_attempts).toBe(2)
	})

	it.each(drivers)(
		'%s merges pending rows of linked identities into one claimed conversation (R9-R1-01)',
		async driver => {
			const { db, journal } = await openJournal(driver)
			const entries = {
				l0: wireRow('L0', { from: R9_X_LID }),
				p0: wireRow('P0', { from: R9_X_PN }),
				l1: wireRow('L1', { from: R9_X_LID }),
				p1: wireRow('P1', { from: R9_X_PN }),
				released: wireRow('R:released', { from: R9_X_PN })
			}
			for (const [index, entry] of Object.values(entries).entries()) put(db, journal, entry, 1_000 + index)
			journal.releasePendingGuard([entries.released.key])
			// Neither envelope names the other identity: two conversations.
			expect(idsOf(journal.claimPending!(2), entries)).toEqual(['l0', 'l1'])
			db.exec('UPDATE inbound_decrypt_journal SET retry_attempts = 0, last_attempt_ms = 0')
			expect(typeof journal.mergePendingConversation).toBe('function')
			// Join the LID conversation with P0's (R11-R1-03: recorded keys, not rewritten rows).
			const join = [{ conversation: R9_X_LID, sequences: [sequenceOf(db, entries.p0.key)] }]
			expect(journal.mergePendingConversation!(join)).toEqual([true])
			expect(journal.mergePendingConversation!(join)).toEqual([false])
			expect(idsOf(journal.claimPending!(2), entries)).toEqual(['l0', 'p0'])
			db.exec('UPDATE inbound_decrypt_journal SET retry_attempts = 0, last_attempt_ms = 0')
			expect(idsOf(journal.claimPending!(10), entries)).toEqual(['l0', 'p0', 'l1', 'p1'])
			// Evidence is regrouped, never removed.
			expect(journal.get(entries.released.key)).toBeDefined()
		}
	)

	it.each(drivers)(
		'%s reports the insertion order of the oldest unclaimed pending row of an identity (R9-R1-02)',
		async driver => {
			const { db, journal } = await openJournal(driver)
			expect(typeof journal.oldestPendingSequenceForChat).toBe('function')
			const old = put(db, journal, row('L:written-first', 'x@lid'), 5_000)
			const newer = put(db, journal, row('L:written-second', 'x@lid'), 1_000)
			expect(journal.oldestPendingSequenceForChat('x@lid', [])).toBe(sequenceOf(db, old))
			expect(journal.oldestPendingSequenceForChat('x@lid', [old])).toBe(sequenceOf(db, newer))
			expect(journal.oldestPendingSequenceForChat('x@lid', [old, newer])).toBeUndefined()
			journal.releasePendingGuard([old])
			expect(journal.oldestPendingSequenceForChat('x@lid', [])).toBe(sequenceOf(db, newer))
			expect(journal.oldestPendingSequenceForChat('other@lid', [])).toBeUndefined()
		}
	)

	it.each(drivers)(
		'%s age-prunes ordered rows with envelopes and other-account rows, never pending atomic rows (R9-R1-03, A2)',
		async driver => {
			const { db, journal } = await openJournal(driver)
			// Ordered path: put() with the envelope, atomic_commit = 0; no local replay can use it.
			const ordered = row('O:ordered', 'o@lid')
			journal.put(ordered)
			const pending = row('P:pending', 'p@lid', 'acct')
			journal.putCommitted(pending)
			const otherAccount = row('A:other-account', 'a@lid', 'old-acct')
			journal.putCommitted(otherAccount)
			expect(journal.bindAccount!('acct')).toBe(1)
			db.exec('UPDATE inbound_decrypt_journal SET create_time_ms = 1')
			const recentOrdered = row('O:recent', 'o@lid')
			journal.put(recentOrdered)
			expect(journal.prune(Date.now() - 60_000)).toBe(2)
			expect(storedKeys(db)).toEqual([recentOrdered.key, pending.key].sort())
		}
	)

	it.each(drivers)(
		'%s shares the in-flight registry between journal objects over one database (R9-R1-05)',
		async driver => {
			const { inboundJournalInFlight } = await import('../../Utils/inbound-decrypt-journal')
			const dir = await mkdtemp(join(tmpdir(), 'journal-inflight-'))
			cleanups.push(() => rm(dir, { recursive: true, force: true }))
			const path = join(dir, 'auth.db')
			const first = await openSqliteDatabase(path, undefined, { driver })
			first.exec(V10_TABLE)
			upgradeJournal(first)
			const second = await openSqliteDatabase(path, undefined, { driver })
			cleanups.push(() => second.close())
			cleanups.push(() => first.close())
			// What a platform reconnect does: a new auth state, so a new journal object and connection.
			const before = new InboundDecryptJournalBackend(first as never)
			const after = new InboundDecryptJournalBackend(second as never)
			const release = inboundJournalInFlight(before).hold(['k:in-flight'])
			expect(inboundJournalInFlight(after).has('k:in-flight')).toBe(true)
			expect(inboundJournalInFlight(new InboundDecryptJournalBackend(first as never)).has('k:in-flight')).toBe(true)
			release()
			expect(inboundJournalInFlight(after).has('k:in-flight')).toBe(false)
			// In-memory databases are separate databases; one handle is one database.
			const memory = await openJournal(driver)
			const otherMemory = await openJournal(driver)
			const releaseMemory = inboundJournalInFlight(memory.journal).hold(['k:memory'])
			expect(inboundJournalInFlight(new InboundDecryptJournalBackend(memory.db as never)).has('k:memory')).toBe(true)
			expect(inboundJournalInFlight(otherMemory.journal).has('k:memory')).toBe(false)
			releaseMemory()
		}
	)
})

/** Round 11 (R11-R1-01..05 and the storage scope). */
const joinRows = (db: Db) =>
	db
		.prepare('SELECT member, conversation FROM inbound_decrypt_journal_conversation_join_v2 ORDER BY member')
		.all() as Array<{
		member: string
		conversation: string
	}>
const changesOf = (db: Db) => Number((db.prepare('SELECT total_changes() AS n').get() as { n: number }).n)

describe('round 11: conversation joins, claim charges and storage scope', () => {
	it.each(drivers)('%s returns each claimed row with its own charge (R11-R1-05)', async driver => {
		const { db, journal } = await openJournal(driver)
		const a = put(db, journal, row('A:charged', 'x@lid'), 1_000)
		const first = journal.claimPending!(10)
		expect(first[0]!.claimCharge).toEqual({
			attempts: 0,
			lastAttemptMs: 0,
			chargedAtMs: retryOf(db, a).last_attempt_ms
		})
		// The same journal object claims again (a reconnect over a reused auth state).
		const second = journal.claimPending!(10)
		expect(second[0]!.claimCharge!.chargedAtMs).toBeGreaterThan(first[0]!.claimCharge!.chargedAtMs)
		expect(retryOf(db, a).retry_attempts).toBe(2)
		// The earlier claim's late refund leaves the newer charge alone.
		expect(journal.refundClaimAttempts!(first)).toBe(0)
		expect(retryOf(db, a).retry_attempts).toBe(2)
		expect(journal.refundClaimAttempts!(second)).toBe(1)
		expect(retryOf(db, a)).toEqual({ retry_attempts: 1, last_attempt_ms: first[0]!.claimCharge!.chargedAtMs })
		expect(journal.refundClaimAttempts!(first)).toBe(1)
		expect(retryOf(db, a)).toEqual({ retry_attempts: 0, last_attempt_ms: 0 })
	})

	it.each(drivers)(
		'%s joins two claim conversations without rewriting their rows, at a bounded cost (R11-R1-03)',
		async driver => {
			const { db, journal } = await openJournal(driver)
			const lidHead = put(db, journal, wireRow('L:head', { from: R9_X_LID }), 1_000)
			const insert = db.transaction(() => {
				for (let i = 0; i < 10_000; i++) put(db, journal, wireRow(`P${i}`, { from: R9_X_PN }), 2_000 + i)
			})
			insert()
			const [held] = journal.claimPending!(1)
			expect(held!.key).toBe(lidHead)
			expect(held!.conversation).toBe(R9_X_LID)
			const before = changesOf(db)
			const joined = journal.mergePendingConversation!([
				{ conversation: R9_X_PN, sequences: [sequenceOf(db, lidHead)] }
			])
			expect(joined).toEqual([true])
			// One join row, no journal row: the 10,000-row backlog is not touched.
			expect(changesOf(db) - before).toBe(1)
			expect(
				(
					db.prepare('SELECT COUNT(*) AS n FROM inbound_decrypt_journal WHERE conversation_jid IS NOT NULL').get() as {
						n: number
					}
				).n
			).toBe(0)
			db.exec('UPDATE inbound_decrypt_journal SET retry_attempts = 0, last_attempt_ms = 0')
			const claimed = journal.claimPending!(256)
			// One prefix in insertion order across both keys, reported under one conversation.
			expect(claimed.map(item => item.key)).toEqual([
				lidHead,
				...Array.from({ length: 255 }, (_, i) => inboundDecryptJournalKey(`P${i}`, cipherOf(`P${i}`)))
			])
			expect(new Set(claimed.map(item => item.conversation)).size).toBe(1)
			// One index range per key, merged in rowid order: no sort, no table read.
			const joinedPlan = (
				db
					.prepare(`EXPLAIN QUERY PLAN ${backendModule.INBOUND_JOURNAL_JOINED_CLAIM_SQL}`)
					.all(R9_X_PN, R9_X_LID) as Array<{
					detail: string
				}>
			).map(step => step.detail)
			expect(joinedPlan[0]).toBe('MERGE (UNION ALL)')
			expect(joinedPlan.filter(detail => /TEMP B-TREE/.test(detail))).toEqual([])
			expect(joinedPlan.filter(detail => /^(SCAN|SEARCH) inbound_decrypt_journal\b/.test(detail))).toEqual([
				'SEARCH inbound_decrypt_journal USING INDEX inbound_decrypt_journal_conversation_idx (<expr>=?)',
				'SEARCH inbound_decrypt_journal USING INDEX inbound_decrypt_journal_conversation_idx (<expr>=?)'
			])
			expect(
				journal.mergePendingConversation!([{ conversation: R9_X_PN, sequences: [sequenceOf(db, lidHead)] }])
			).toEqual([false])
		},
		60000
	)

	it.each(drivers)(
		'%s keeps joined conversations across objects and drops them once none of their keys is pending',
		async driver => {
			const { db, journal } = await openJournal(driver)
			const entries = {
				l0: wireRow('L0', { from: R9_X_LID }),
				p0: wireRow('P0', { from: R9_X_PN }),
				l1: wireRow('L1', { from: R9_X_LID }),
				other: wireRow('O0', { from: R9_Z_PN })
			}
			for (const [index, entry] of Object.values(entries).entries()) put(db, journal, entry, 1_000 + index)
			expect(
				journal.mergePendingConversation!([{ conversation: R9_X_LID, sequences: [sequenceOf(db, entries.p0.key)] }])
			).toEqual([true])
			db.exec('UPDATE inbound_decrypt_journal SET retry_attempts = 0, last_attempt_ms = 0')
			// A new object (a reconnect) reads the same durable join.
			const reopened = new InboundDecryptJournalBackend(db as never)
			expect(idsOf(reopened.claimPending!(3), entries)).toEqual(['l0', 'p0', 'l1'])
			reopened.delete([entries.l0.key, entries.p0.key])
			expect(reopened.prune(0)).toBe(0)
			// L1 is still pending under one of the joined keys: the join stays.
			expect(joinRows(db)).toHaveLength(1)
			reopened.delete([entries.l1.key])
			reopened.prune(0)
			expect(joinRows(db)).toEqual([])
			expect(reopened.get(entries.other.key)).toBeDefined()
		}
	)

	it.each(drivers)(
		'%s refuses a join beyond 16 conversation keys and claims a full join in insertion order',
		async driver => {
			const { db, journal } = await openJournal(driver)
			const lids = Array.from({ length: 17 }, (_, i) => `2074211506400${String(i).padStart(2, '0')}@lid`)
			const keys = lids.map((lid, i) =>
				put(db, journal, wireRow(`K${String(i).padStart(2, '0')}`, { from: lid }), 1_000 + i)
			)
			for (let i = 1; i < 16; i++) {
				expect(
					journal.mergePendingConversation!([{ conversation: lids[0]!, sequences: [sequenceOf(db, keys[i]!)] }])
				).toEqual([true])
			}

			expect(
				journal.mergePendingConversation!([{ conversation: lids[0]!, sequences: [sequenceOf(db, keys[16]!)] }])
			).toEqual([false])
			db.exec('UPDATE inbound_decrypt_journal SET retry_attempts = 0, last_attempt_ms = 0')
			expect(journal.claimPending!(17).map(item => item.key)).toEqual(keys)
			const conversations = journal.claimPending!(17).map(item => item.conversation)
			expect(new Set(conversations.slice(0, 16)).size).toBe(1)
			expect(conversations[16]).toBe(lids[16])
		}
	)

	it.each(drivers)('%s detaches a pending row only from the conversation it declared (R11-R1-04)', async driver => {
		const { db, journal } = await openJournal(driver)
		const declared = put(db, journal, wireRow('D:declared', { from: R9_X_PN, sender_lid: R9_X_LID }), 1_000)
		const conversation = () =>
			(
				db.prepare('SELECT conversation_jid FROM inbound_decrypt_journal WHERE journal_key = ?').get(declared) as {
					conversation_jid: string | null
				}
			).conversation_jid
		expect(conversation()).toBe(R9_X_LID)
		expect(
			journal.detachPendingConversation!([{ sequence: sequenceOf(db, declared), conversation: 'other@lid' }])
		).toBe(0)
		expect(conversation()).toBe(R9_X_LID)
		expect(journal.detachPendingConversation!([{ sequence: sequenceOf(db, declared), conversation: R9_X_LID }])).toBe(1)
		expect(conversation()).toBeNull()
		expect(journal.claimPending!(1)[0]!.conversation).toBe(R9_X_PN)
	})

	it.each(drivers)(
		"%s stores the writer's conversation, and never the account's own LID for another chat (R11-R1-04)",
		async driver => {
			const { db, journal } = await openJournal(driver)
			const { inboundJournalDeclaredLid } = await import('../../Utils/inbound-decrypt-journal')
			const own = ['5511999999999:2@s.whatsapp.net', '1029384756:2@lid']
			expect(inboundJournalDeclaredLid({ from: R9_X_PN, sender_lid: '1029384756@lid' }, R9_X_PN, own)).toBeUndefined()
			expect(inboundJournalDeclaredLid({ from: R9_X_PN, sender_lid: R9_X_LID }, R9_X_PN, own)).toBe(R9_X_LID)
			// Our own chat keeps its own LID.
			expect(
				inboundJournalDeclaredLid(
					{ from: R9_ME_DEVICE, recipient: '5511999999999@s.whatsapp.net', peer_recipient_lid: '1029384756@lid' },
					'5511999999999@s.whatsapp.net',
					own
				)
			).toBe('1029384756@lid')
			// Hosted pairs (R11-R1-01 (a)); mixed domains declare nothing.
			expect(
				inboundJournalDeclaredLid(
					{ from: '5511777000001:99@hosted', sender_lid: '207421150640001:99@hosted.lid' },
					'5511777000001:99@hosted'
				)
			).toBe('207421150640001@hosted.lid')
			expect(
				inboundJournalDeclaredLid({ from: R9_X_PN, sender_lid: '207421150640001@hosted.lid' }, R9_X_PN)
			).toBeUndefined()
			const entry = { ...wireRow('W:writer-null', { from: R9_X_PN, sender_lid: R9_X_LID }), conversationJid: null }
			put(db, journal, entry, 1_000)
			expect(
				(
					db.prepare('SELECT conversation_jid FROM inbound_decrypt_journal WHERE journal_key = ?').get(entry.key) as {
						conversation_jid: string | null
					}
				).conversation_jid
			).toBeNull()
		}
	)

	it.each(drivers)('%s keys the in-flight registry by the database file, whatever the path spelling', async driver => {
		const { inboundJournalInFlight } = await import('../../Utils/inbound-decrypt-journal')
		const dir = await mkdtemp(join(tmpdir(), 'journal-scope-'))
		cleanups.push(() => rm(dir, { recursive: true, force: true }))
		const path = join(dir, 'auth.db')
		const first = await openSqliteDatabase(path, undefined, { driver })
		cleanups.push(() => first.close())
		first.exec(V10_TABLE)
		upgradeJournal(first)
		const spellings = [join(dir, 'sub', '..', 'auth.db')]
		// NTFS is case-insensitive by default: another spelling of the same file.
		if (process.platform === 'win32') spellings.push(path.toUpperCase(), path.toLowerCase())
		const release = inboundJournalInFlight(new InboundDecryptJournalBackend(first as never)).hold(['k:scope'])
		const { mkdir } = await import('node:fs/promises')
		await mkdir(join(dir, 'sub'))
		for (const spelling of spellings) {
			const other = await openSqliteDatabase(spelling, undefined, { driver })
			cleanups.push(() => other.close())
			const journal = new InboundDecryptJournalBackend(other as never)
			expect([spelling, inboundJournalInFlight(journal).has('k:scope')]).toEqual([spelling, true])
		}

		release()
	})

	it.each(drivers)(
		'%s adds the conversation join table in the axolotl.db v13 migration, idempotently',
		async driver => {
			const dir = await mkdtemp(join(tmpdir(), 'journal-v13-'))
			cleanups.push(() => rm(dir, { recursive: true, force: true }))
			const previous = process.env.INFINITEAPI_SQLITE_DRIVER
			process.env.INFINITEAPI_SQLITE_DRIVER = driver
			try {
				const store = new MultiDbSqliteStore({ sessionDir: dir, logger })
				await store.open()
				const ax = store.handle('axolotl.db')
				// Roll this database back to the v12 shape with one pending row.
				ax.exec('DELETE FROM schema_migrations WHERE version >= 13')
				ax.exec('DROP TABLE IF EXISTS inbound_decrypt_journal_conversation_join')
				const pending = row('V12:pending', 'x@lid')
				new InboundDecryptJournalBackend(ax as never).putCommitted(pending)
				store.close()
				await store.open()
				cleanups.push(() => store.close())
				const reopened = store.handle('axolotl.db')
				expect(reopened.prepare('SELECT name FROM schema_migrations WHERE version = 13').get()).toEqual({
					name: 'inbound journal conversation joins (engine)'
				})
				expect(
					reopened
						.prepare(
							"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'inbound_decrypt_journal_conversation_join'"
						)
						.get()
				).toBeDefined()
				// Idempotent: the latest journal upgrade runs again without effect.
				backendModule.upgradeInboundJournalSchema(reopened as never)
				backendModule.upgradeInboundJournalSchema(reopened as never)
				const journal = new InboundDecryptJournalBackend(reopened as never)
				expect(journal.claimPending!(1).map(item => item.key)).toEqual([pending.key])
				expect(typeof journal.mergePendingConversation).toBe('function')
			} finally {
				if (previous === undefined) delete process.env.INFINITEAPI_SQLITE_DRIVER
				else process.env.INFINITEAPI_SQLITE_DRIVER = previous
			}
		}
	)
})

/** Round 13 (R13-R1-01): joins only through checked conversation keys. */
const R13_Y_LID = '207421150646275@lid'
const R13_Y_PN = '5515991426668@s.whatsapp.net'
const R13_Z_LID = '207421150646276@lid'
const CHECKED_JOIN_TABLE = 'inbound_decrypt_journal_conversation_join_v2'
const UNCHECKED_JOIN_TABLE = 'inbound_decrypt_journal_conversation_join'
const tableRows = (db: { prepare(sql: string): { all(): unknown[] } }, table: string) =>
	db.prepare(`SELECT member, conversation FROM ${table} ORDER BY member`).all() as Array<{
		member: string
		conversation: string
	}>
const storedConversation = (db: Db, key: string) =>
	(
		db.prepare('SELECT conversation_jid FROM inbound_decrypt_journal WHERE journal_key = ?').get(key) as {
			conversation_jid: string | null
		}
	).conversation_jid

describe('round 13: conversation joins through checked keys (R13-R1-01)', () => {
	it.each(drivers)('%s reads the conversation key each pending row is stored under', async driver => {
		const { db, journal } = await openJournal(driver)
		const declared = put(db, journal, wireRow('D:declares', { from: R9_X_PN, sender_lid: R13_Y_LID }), 1_000)
		const bare = put(db, journal, wireRow('B:bare', { from: R9_X_PN }), 2_000)
		const lid = put(db, journal, wireRow('L:lid', { from: R9_X_LID }), 3_000)
		const released = put(db, journal, wireRow('R:released', { from: R9_X_LID }), 4_000)
		journal.releasePendingGuard([released])
		const sequences = [declared, bare, lid, released].map(key => sequenceOf(db, key))
		expect(journal.pendingConversationKeys!([...sequences, 999_999])).toEqual([
			R13_Y_LID,
			R9_X_PN,
			R9_X_LID,
			undefined,
			undefined
		])
		// A joined key is reported as itself, and a detached row under its source chat.
		expect(journal.mergePendingConversation!([{ conversation: R9_X_LID, sequences: [sequences[1]!] }])).toEqual([true])
		journal.detachPendingConversation!([{ sequence: sequences[0]!, conversation: R13_Y_LID }])
		expect(journal.pendingConversationKeys!(sequences.slice(0, 3))).toEqual([R9_X_PN, R9_X_PN, R9_X_LID])
		expect(() => journal.pendingConversationKeys!(Array.from({ length: 8193 }, (_, i) => i))).toThrow('at most 8192')
	})

	it.each(drivers)('%s joins a row only under the conversation key the caller checked', async driver => {
		const { db, journal } = await openJournal(driver)
		const falseLid = put(db, journal, wireRow('P1:false-lid', { from: R9_X_PN, sender_lid: R13_Y_LID }), 1_000)
		put(db, journal, wireRow('H:x-lid', { from: R9_X_LID }), 2_000)
		const sequence = sequenceOf(db, falseLid)
		// The caller checked the row under its source chat; it is stored under the LID it declared.
		expect(
			journal.mergePendingConversation!([{ conversation: R9_X_LID, sequences: [sequence], keys: [R9_X_PN] }])
		).toEqual([false])
		expect(tableRows(db, CHECKED_JOIN_TABLE)).toEqual([])
		expect(() =>
			journal.mergePendingConversation!([{ conversation: R9_X_LID, sequences: [sequence], keys: [] }])
		).toThrow('one checked key per row')
		// Once detached, the checked key is its source chat and the join goes through it.
		journal.detachPendingConversation!([{ sequence, conversation: R13_Y_LID }])
		expect(
			journal.mergePendingConversation!([{ conversation: R9_X_LID, sequences: [sequence], keys: [R9_X_PN] }])
		).toEqual([true])
		expect(tableRows(db, CHECKED_JOIN_TABLE)).toEqual([{ member: R9_X_PN, conversation: R9_X_LID }])
		expect(tableRows(db, UNCHECKED_JOIN_TABLE)).toEqual([])
	})

	it.each(drivers)(
		"%s drops a join that groups a rejected LID with the row's chat, and no other join",
		async driver => {
			const { db, journal } = await openJournal(driver)
			const falseLid = put(db, journal, wireRow('P1:false-lid', { from: R9_X_PN, sender_lid: R13_Y_LID }), 1_000)
			const xLid = put(db, journal, wireRow('H:x-lid', { from: R9_X_LID }), 2_000)
			const victim = put(db, journal, wireRow('V:y-lid', { from: R13_Y_LID }), 3_000)
			const yPn = put(db, journal, wireRow('V:y-pn', { from: R13_Y_PN }), 4_000)
			const zLid = put(db, journal, wireRow('Z:z-lid', { from: R13_Z_LID }), 5_000)
			const zPn = put(db, journal, wireRow('Z:z-pn', { from: R9_Z_PN }), 6_000)
			const sequence = sequenceOf(db, falseLid)
			// A join made while nothing contradicted the declared LID, and an unrelated one.
			journal.mergePendingConversation!([
				{ conversation: R9_X_LID, sequences: [sequence] },
				{ conversation: R9_Z_PN, sequences: [sequenceOf(db, zLid)] }
			])
			expect(tableRows(db, CHECKED_JOIN_TABLE)).toHaveLength(2)
			const detach = (keys: string[]) =>
				journal.detachPendingConversation!([{ sequence, conversation: R13_Y_LID, keys }])
			expect(detach([R9_X_PN, R9_X_LID])).toBe(1)
			expect(storedConversation(db, falseLid)).toBeNull()
			expect(tableRows(db, CHECKED_JOIN_TABLE)).toEqual([{ member: R13_Z_LID, conversation: R9_Z_PN }])
			// The row is already detached: the join is still dropped.
			journal.mergePendingConversation!([{ conversation: R9_X_LID, sequences: [sequenceOf(db, victim)] }])
			expect(detach([R9_X_PN, R9_X_LID])).toBe(0)
			expect(tableRows(db, CHECKED_JOIN_TABLE)).toEqual([{ member: R13_Z_LID, conversation: R9_Z_PN }])
			// The named peer's own join is kept: it does not group that LID with this chat.
			journal.mergePendingConversation!([{ conversation: R13_Y_LID, sequences: [sequenceOf(db, yPn)] }])
			expect(detach([R9_X_PN, R9_X_LID])).toBe(0)
			expect(tableRows(db, CHECKED_JOIN_TABLE)).toEqual([
				{ member: R13_Z_LID, conversation: R9_Z_PN },
				{ member: R13_Y_PN, conversation: R13_Y_LID }
			])
			expect(() => detach(Array.from({ length: 17 }, (_, i) => `${i}@lid`))).toThrow('at most 16 keys')
			// Only joins changed: every row is still pending.
			expect(journal.pendingConversationKeys!([xLid, victim, yPn, zPn].map(key => sequenceOf(db, key)))).toEqual([
				R9_X_LID,
				R13_Y_LID,
				R13_Y_PN,
				R9_Z_PN
			])
		}
	)

	it.each(drivers)(
		'%s v14 stops reading the joins of earlier builds, keeping their table empty, idempotently',
		async driver => {
			const dir = await mkdtemp(join(tmpdir(), 'journal-v14-'))
			cleanups.push(() => rm(dir, { recursive: true, force: true }))
			const previous = process.env.INFINITEAPI_SQLITE_DRIVER
			process.env.INFINITEAPI_SQLITE_DRIVER = driver
			try {
				const store = new MultiDbSqliteStore({ sessionDir: dir, logger })
				await store.open()
				const ax = store.handle('axolotl.db')
				// Roll this database back to the v13 shape, with the join a v13 build made
				// through a row that falsely declared Y's LID.
				ax.exec('DELETE FROM schema_migrations WHERE version >= 14')
				ax.exec(`DROP TABLE IF EXISTS ${CHECKED_JOIN_TABLE}`)
				const legacy = new InboundDecryptJournalBackend(ax as never)
				const entries = {
					p1: wireRow('P1:false-lid', { from: R9_X_PN, sender_lid: R13_Y_LID }),
					h: wireRow('H:x-lid', { from: R9_X_LID }),
					v: wireRow('V:y-lid', { from: R13_Y_LID })
				}
				for (const entry of Object.values(entries)) legacy.putCommitted(entry)
				const addUnchecked = (handle: typeof ax) =>
					handle
						.prepare(`INSERT INTO ${UNCHECKED_JOIN_TABLE} (member, conversation) VALUES (?, ?)`)
						.run(R13_Y_LID, R9_X_LID)
				addUnchecked(ax)
				store.close()
				await store.open()
				cleanups.push(() => store.close())
				const reopened = store.handle('axolotl.db')
				expect(reopened.prepare('SELECT name FROM schema_migrations WHERE version = 14').get()).toEqual({
					name: 'inbound journal checked conversation joins (engine)'
				})
				// Kept for the auth-key clear of v13 builds, emptied, never read.
				expect(tableRows(reopened, UNCHECKED_JOIN_TABLE)).toEqual([])
				expect(tableRows(reopened, CHECKED_JOIN_TABLE)).toEqual([])
				backendModule.upgradeInboundJournalSchema(reopened as never)
				backendModule.upgradeInboundJournalSchema(reopened as never)
				// A v13 build run again over this file writes there; this build does not read it.
				addUnchecked(reopened)
				const journal = new InboundDecryptJournalBackend(reopened as never)
				const claimed = journal.claimPending!(3)
				// Y's row is in its own conversation again.
				expect(Object.fromEntries(idsOf(claimed, entries).map((id, i) => [id, claimed[i]!.conversation]))).toEqual({
					p1: R13_Y_LID,
					h: R9_X_LID,
					v: R13_Y_LID
				})
				expect(claimed.filter(item => item.conversation === R9_X_LID).map(item => item.key)).toEqual([entries.h.key])
			} finally {
				if (previous === undefined) delete process.env.INFINITEAPI_SQLITE_DRIVER
				else process.env.INFINITEAPI_SQLITE_DRIVER = previous
			}
		}
	)

	it.each(drivers)(
		'%s single-database open empties the joins of earlier builds and keeps their table',
		async driver => {
			const dir = await mkdtemp(join(tmpdir(), 'journal-v14-single-'))
			cleanups.push(() => rm(dir, { recursive: true, force: true }))
			const path = join(dir, 'auth.db')
			const first = await openSqliteDatabase(path, undefined, { driver })
			const firstAuth = await useSqliteAuthState({ dbPath: path, database: first, logger })
			// The shape a v13 build leaves: only the unchecked table, holding a join.
			first.exec(`DROP TABLE IF EXISTS ${CHECKED_JOIN_TABLE}`)
			first.prepare(`INSERT INTO ${UNCHECKED_JOIN_TABLE} (member, conversation) VALUES (?, ?)`).run(R13_Y_LID, R9_X_LID)
			firstAuth.close()
			first.close()
			const database = await openSqliteDatabase(path, undefined, { driver })
			const auth = await useSqliteAuthState({ dbPath: path, database, logger })
			cleanups.push(() => {
				auth.close()
				database.close()
			})
			expect(tableRows(database, UNCHECKED_JOIN_TABLE)).toEqual([])
			expect(tableRows(database, CHECKED_JOIN_TABLE)).toEqual([])
		}
	)
})

describe('round 15: a detach separates only the rejected chat from the LID group (R15-R1-01)', () => {
	const Z_PN_HOSTED = '5515991426669@hosted'
	const Y_PN_HOSTED = '5515991426668@hosted'
	const Y_LID_HOSTED = '207421150646275@hosted.lid'
	const pairs = (...joins: Array<[string, string]>) =>
		joins
			.map(([member, conversation]) => ({ member, conversation }))
			.sort((a, b) => (a.member < b.member ? -1 : a.member > b.member ? 1 : 0))

	it.each(drivers)(
		"%s keeps the named peer's own keys together and moves out only keys that can be the row's chat",
		async driver => {
			const { db, journal } = await openJournal(driver)
			const falseLid = put(db, journal, wireRow('P1:false-lid', { from: R9_X_PN, sender_lid: R13_Y_LID }), 1_000)
			const sequence = sequenceOf(db, falseLid)
			const unrelated: [string, string] = [R13_Z_LID, R9_Z_PN]
			/** The join table after one detach of P1 from Y's LID, starting from `joins`. */
			const detachFrom = (joins: Array<[string, string]>, keys: string[]) => {
				db.exec(`DELETE FROM ${CHECKED_JOIN_TABLE}`)
				const add = db.prepare(`INSERT INTO ${CHECKED_JOIN_TABLE} (member, conversation) VALUES (?, ?)`)
				for (const [member, conversation] of [...joins, unrelated]) add.run(member, conversation)
				journal.detachPendingConversation!([{ sequence, conversation: R13_Y_LID, keys }])
				return tableRows(db, CHECKED_JOIN_TABLE)
			}

			// The row's chat as recovery accepts it with a mapping (its PN and LID) and without one (its PN).
			const mapped = [R9_X_PN, R9_X_LID]
			const unmapped = [R9_X_PN]
			// The named peer's own join, rooted at its PN or at its LID, stays whole.
			expect(detachFrom([[R13_Y_LID, R13_Y_PN]], mapped)).toEqual(pairs([R13_Y_LID, R13_Y_PN], unrelated))
			expect(storedConversation(db, falseLid)).toBeNull()
			expect(detachFrom([[R13_Y_PN, R13_Y_LID]], mapped)).toEqual(pairs([R13_Y_PN, R13_Y_LID], unrelated))
			expect(detachFrom([[R13_Y_LID, R13_Y_PN]], unmapped)).toEqual(pairs([R13_Y_LID, R13_Y_PN], unrelated))
			// Its hosted forms too: another form of the LID's user, a PN of another user than the chat's.
			expect(
				detachFrom(
					[
						[R13_Y_LID, R13_Y_PN],
						[Y_LID_HOSTED, R13_Y_PN],
						[Y_PN_HOSTED, R13_Y_PN]
					],
					unmapped
				)
			).toEqual(pairs([R13_Y_LID, R13_Y_PN], [Y_LID_HOSTED, R13_Y_PN], [Y_PN_HOSTED, R13_Y_PN], unrelated))
			// A join of the row's chat with that group: the chat's keys leave it, together, and
			// the group keeps the named peer's keys under its root.
			expect(
				detachFrom(
					[
						[R13_Y_LID, R13_Y_PN],
						[R9_X_PN, R13_Y_PN],
						[R9_X_LID, R13_Y_PN]
					],
					mapped
				)
			).toEqual(pairs([R13_Y_LID, R13_Y_PN], [R9_X_LID, R9_X_PN], unrelated))
			// The root was the chat's: each part keeps a root, the LID heading the named peer's part.
			expect(
				detachFrom(
					[
						[R13_Y_LID, R9_X_PN],
						[R13_Y_PN, R9_X_PN],
						[R9_X_LID, R9_X_PN]
					],
					mapped
				)
			).toEqual(pairs([R13_Y_PN, R13_Y_LID], [R9_X_LID, R9_X_PN], unrelated))
			// A key that no mapping links to the chat, of a kind the chat has no key of (its LID
			// while unmapped), can be the chat's: it leaves too, whichever key is the root.
			expect(detachFrom([[R13_Y_LID, R9_X_LID]], unmapped)).toEqual(pairs(unrelated))
			expect(detachFrom([[R9_X_LID, R13_Y_LID]], unmapped)).toEqual(pairs(unrelated))
			expect(
				detachFrom(
					[
						[R13_Y_PN, R13_Y_LID],
						[R9_X_LID, R13_Y_LID]
					],
					unmapped
				)
			).toEqual(pairs([R13_Y_PN, R13_Y_LID], unrelated))
			// A group of the LID that holds no key the chat could have is left as it is.
			expect(detachFrom([[Z_PN_HOSTED, R13_Y_LID]], mapped)).toEqual(pairs([Z_PN_HOSTED, R13_Y_LID], unrelated))
			// Without a key of the chat besides the rejected LID, nothing is moved.
			expect(detachFrom([[R13_Y_LID, R9_X_LID]], [R13_Y_LID])).toEqual(pairs([R13_Y_LID, R9_X_LID], unrelated))
			// Only the grouping changed: the row is pending under its source chat.
			expect(journal.pendingConversationKeys!([sequence])).toEqual([R9_X_PN])
		}
	)
})
