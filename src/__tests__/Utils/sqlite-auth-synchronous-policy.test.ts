import { afterAll, afterEach, describe, expect, it } from '@jest/globals'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import P from 'pino'
import { addTransactionCapability, makeCacheableSignalKeyStore } from '../../Utils/auth-utils'
import type { InboundDecryptJournalEntry } from '../../Utils/inbound-decrypt-journal'
import { MultiDbSqliteStore } from '../../Utils/multi-db-sqlite/store'
import { useMultiDbSqliteAuthState } from '../../Utils/multi-db-sqlite/use-multi-db-sqlite-auth-state'
import { openSqliteDatabase, type SqliteDriverName } from '../../Utils/sqlite-driver'
import { InboundDecryptOuterTransactionError, useSqliteAuthState } from '../../Utils/use-sqlite-auth-state'

/*
 * synchronous and journal_mode policy of the two SQLite auth adapters (R11-R4-01, R13-R4-03). The
 * connection opens at the develop default (NORMAL), so plain key writes and ordered journal rows keep
 * their cost, and every atomic inbound commit runs at FULL in a journal mode with crash recovery: after
 * the outer-transaction check and synchronously before its BEGIN IMMEDIATE, on every attempt, the
 * journal mode is checked (never changed) and the level raised on the commit's own connection.
 *
 * The level a write actually ran at is read inside its own transaction: AFTER INSERT triggers copy
 * `pragma_synchronous` into a probe table, so a commit that ran below FULL cannot pass.
 */

const silent = P({ level: 'silent' })
const drivers: SqliteDriverName[] =
	Number(process.versions.node.split('.')[0]) >= 22 ? ['better-sqlite3', 'node:sqlite'] : ['better-sqlite3']
const NORMAL = 1
const FULL = 2
const JOURNAL_MODE_REFUSAL =
	'atomic inbound journal requires a journal_mode with crash recovery (wal, delete, truncate or persist)'

type Handle = {
	exec(sql: string): void
	prepare(sql: string): { all(...args: unknown[]): unknown[] }
	pragma(source: string, options?: { simple?: boolean }): unknown
	readonly inTransaction: boolean
	close(): void
}

const entry = (key: string): InboundDecryptJournalEntry => ({
	key,
	stanzaId: key,
	e2eType: 'msg',
	plaintext: Buffer.from('plaintext'),
	stanza: { tag: 'message', attrs: { id: key, from: 'peer@s.whatsapp.net' }, content: [] }
})

/** A logger that hands every message text to the test's current hook (busy-retry observation). */
const hookedLogger = () => {
	const hook: { onMessage?: (message: string) => void } = {}
	const log = (_: unknown, message?: unknown) => {
		if (typeof message === 'string') hook.onMessage?.(message)
	}

	const self = { level: 'silent', trace: log, debug: log, info: log, warn: log, error: log, child: () => self }
	return { logger: self as unknown as typeof silent, hook }
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const level = (db: Handle) => Number(db.pragma('synchronous', { simple: true }))
const journalMode = (db: Handle) => String(db.pragma('journal_mode', { simple: true }))

/** A logger that keeps the messages about the journal mode (the adapters' open-time warning). */
const journalModeWarnings = () => {
	const { logger, hook } = hookedLogger()
	const messages: string[] = []
	hook.onMessage = message => {
		if (message.includes('journal_mode')) messages.push(message)
	}

	return { logger, messages }
}

const openWarning = (multi: boolean) =>
	multi
		? 'multi-db-sqlite: axolotl.db journal_mode has no crash recovery, atomic inbound journal commits will be refused'
		: 'sqlite auth state: journal_mode has no crash recovery, atomic inbound journal commits will be refused'

type OpenOptions = { logger?: typeof silent; extraPragmas?: string[] }

const open = async (driver: SqliteDriverName, multi: boolean, dir: string, opts: OpenOptions = {}) => {
	const { logger = silent, extraPragmas } = opts
	const previous = process.env.INFINITEAPI_SQLITE_DRIVER
	process.env.INFINITEAPI_SQLITE_DRIVER = driver
	try {
		if (multi) {
			const store = new MultiDbSqliteStore({ sessionDir: dir, extraPragmas })
			await store.open()
			const { state, saveCreds } = await useMultiDbSqliteAuthState({ sessionDir: dir, store, logger })
			const db = store.handle('axolotl.db') as unknown as Handle
			return { state, saveCreds, db, file: join(dir, 'axolotl.db'), table: 'signal_kv', close: () => store.close() }
		}

		const file = join(dir, 'auth.db')
		const db = (await openSqliteDatabase(file, silent, { driver })) as unknown as Handle
		const { state, saveCreds } = await useSqliteAuthState({ dbPath: file, database: db, logger, extraPragmas })
		return { state, saveCreds, db, file, table: 'signal_keys', close: () => db.close() }
	} finally {
		if (previous === undefined) delete process.env.INFINITEAPI_SQLITE_DRIVER
		else process.env.INFINITEAPI_SQLITE_DRIVER = previous
	}
}

type Opened = Awaited<ReturnType<typeof open>>

/** Probe triggers live in the file, so they survive a reopen and a copy. */
const installProbes = ({ db, table }: Opened) =>
	db.exec(`CREATE TABLE sync_probe (source TEXT NOT NULL, level INTEGER NOT NULL);
		CREATE TRIGGER sync_probe_journal AFTER INSERT ON inbound_decrypt_journal
			BEGIN INSERT INTO sync_probe SELECT 'journal', synchronous FROM pragma_synchronous; END;
		CREATE TRIGGER sync_probe_keys AFTER INSERT ON ${table}
			BEGIN INSERT INTO sync_probe SELECT 'keys', synchronous FROM pragma_synchronous; END;`)

/*
 * One closed session per driver and adapter, with saved credentials and the probe triggers, that a
 * fixture copies instead of creating its own: creating every schema and new credentials (their key
 * generation) was most of this suite's time. A `fresh` fixture creates its database instead.
 */
const templates = new Map<string, Promise<string>>()
afterAll(async () => {
	for (const ready of templates.values()) await rm(await ready, { recursive: true, force: true })
})

const template = (driver: SqliteDriverName, multi: boolean) => {
	const name = `${driver}:${multi}`
	let ready = templates.get(name)
	if (!ready) {
		ready = (async () => {
			const dir = await mkdtemp(join(tmpdir(), 'auth-synchronous-template-'))
			const opened = await open(driver, multi, dir)
			try {
				await opened.saveCreds()
				installProbes(opened)
			} finally {
				opened.close()
			}

			return dir
		})()
		templates.set(name, ready)
	}

	return ready
}

const fixture = async (driver: SqliteDriverName, multi: boolean, opts: OpenOptions & { fresh?: boolean } = {}) => {
	const dir = await mkdtemp(join(tmpdir(), 'auth-synchronous-'))
	const ref: { current?: Opened } = {}
	cleanups.push(async () => {
		ref.current?.close()
		await rm(dir, { recursive: true, force: true })
	})
	if (!opts.fresh) await cp(await template(driver, multi), dir, { recursive: true })
	const reopen = async () => {
		ref.current?.close()
		ref.current = undefined
		ref.current = await open(driver, multi, dir, opts)
		return ref.current
	}

	const opened = await reopen()
	if (opts.fresh) installProbes(opened)
	return { ...opened, reopen }
}

/** Levels recorded by the probe triggers since the last call, grouped by written table. */
const probed = (db: Handle) => {
	const rows = db.prepare('SELECT source, level FROM sync_probe ORDER BY rowid').all() as {
		source: string
		level: number
	}[]
	db.exec('DELETE FROM sync_probe')
	const out: Record<string, number[]> = {}
	for (const row of rows) (out[row.source] ??= []).push(Number(row.level))
	return out
}

/**
 * Both drivers open in SQLite's defensive mode, which keeps `journal_mode = OFF` from taking effect; a
 * caller sharing the handle can turn it off (better-sqlite3 `unsafeMode`, node:sqlite `enableDefensive`).
 * Returns false when the runtime has no such switch: `DatabaseSync.enableDefensive` is missing from the
 * node:sqlite of older Node releases (the 22.x CI runner).
 */
const allowJournalModeOff = (db: Handle, driver: SqliteDriverName): boolean => {
	if (driver === 'better-sqlite3') {
		;(db as unknown as { unsafeMode(on: boolean): void }).unsafeMode(true)
		return true
	}

	const database = (db as unknown as { database: { enableDefensive?: (on: boolean) => void } }).database
	if (typeof database.enableDefensive !== 'function') return false
	database.enableDefensive(false)
	return true
}

/** Asserts that an atomic commit is refused for the journal mode and leaves no trace: no row, no level change. */
const expectJournalModeRefusal = async (opened: { state: Opened['state']; db: Handle }, mode: string, key: string) => {
	const persistence = opened.state.keys.inboundDecryptPersistence!
	await expect(
		Promise.resolve().then(() => persistence.commit({ session: { [`${key}.0`]: Buffer.from(key) } }, [entry(key)]))
	).rejects.toThrow(`${JOURNAL_MODE_REFUSAL}; the connection uses '${mode}'`)
	expect(level(opened.db)).toBe(NORMAL)
	expect(opened.db.inTransaction).toBe(false)
	expect(await persistence.journal.get(key)).toBeUndefined()
	expect(await opened.state.keys.get('session', [`${key}.0`])).toEqual({})
	expect(probed(opened.db)).toEqual({})
}

const distinct = (levels: number[] | undefined) => [...new Set(levels ?? [])]

for (const multi of [false, true])
	describe(`auth synchronous and journal mode policy (${multi ? 'multi' : 'single'} database)`, () => {
		it.each(drivers)('%s opens at NORMAL and keeps plain key writes and ordered rows at NORMAL', async driver => {
			// A newly created database; the other cases copy a closed one (see template).
			const { state, db } = await fixture(driver, multi, { fresh: true })
			expect(level(db)).toBe(NORMAL)
			await state.keys.set({ session: { 'plain.0': Buffer.from('plain') } })
			await state.keys.inboundDecryptPersistence!.journal.put(entry('ordered'))
			const levels = probed(db)
			expect({ keys: distinct(levels.keys), journal: levels.journal }).toEqual({ keys: [NORMAL], journal: [NORMAL] })
			expect(level(db)).toBe(NORMAL)
		})

		it.each(drivers)('%s runs the first atomic commit at FULL and keeps the connection at FULL', async driver => {
			const { state, db } = await fixture(driver, multi)
			const persistence = state.keys.inboundDecryptPersistence!
			await persistence.commit({ session: { 'peer.0': Buffer.from('advance') } }, [entry('first')])
			let levels = probed(db)
			expect({ keys: distinct(levels.keys), journal: levels.journal }).toEqual({ keys: [FULL], journal: [FULL] })
			expect(await persistence.journal.getCommitted!('first')).toEqual(Buffer.from('plaintext'))
			expect(level(db)).toBe(FULL)
			await state.keys.set({ session: { 'plain.1': Buffer.from('plain') } })
			levels = probed(db)
			expect(distinct(levels.keys)).toEqual([FULL])
		})

		it.each(drivers)('%s raises the level again on a SQLITE_BUSY retry before its BEGIN', async driver => {
			const { logger, hook } = hookedLogger()
			const { state, db, file } = await fixture(driver, multi, { logger })
			const persistence = state.keys.inboundDecryptPersistence!
			await persistence.commit({}, [entry('warm')])
			expect(level(db)).toBe(FULL)
			probed(db)
			const other = (await openSqliteDatabase(file, silent, { driver })) as unknown as Handle
			cleanups.push(async () => other.close())
			db.pragma('busy_timeout = 0')
			other.exec('BEGIN IMMEDIATE')
			let retries = 0
			// Between the busy attempt and the retry a caller sharing the connection lowers the level.
			hook.onMessage = message => {
				if (!/busy, retrying|SQLITE_BUSY, retrying/.test(message) || retries++) return
				db.pragma('synchronous = NORMAL')
				other.exec('COMMIT')
			}

			await persistence.commit({ session: { 'peer.1': Buffer.from('retried') } }, [entry('retried')])
			hook.onMessage = undefined
			expect(retries).toBe(1)
			expect(probed(db).journal).toEqual([FULL])
			expect(await persistence.journal.getCommitted!('retried')).toEqual(Buffer.from('plaintext'))
		})

		it.each(drivers)('%s refuses inside a caller transaction before touching the level', async driver => {
			const { state, db } = await fixture(driver, multi)
			const persistence = state.keys.inboundDecryptPersistence!
			db.pragma('synchronous = NORMAL')
			db.exec('BEGIN')
			const error = await Promise.resolve()
				.then(() => persistence.commit({ session: { 'peer.2': Buffer.from('outer') } }, [entry('outer')]))
				.then(
					() => undefined,
					(err: unknown) => err
				)
			expect(error).toBeInstanceOf(InboundDecryptOuterTransactionError)
			expect(db.inTransaction).toBe(true)
			db.exec('ROLLBACK')
			expect(level(db)).toBe(NORMAL)
			expect(await persistence.journal.get('outer')).toBeUndefined()
			expect(probed(db)).toEqual({})
		})

		it.each(drivers)('%s refuses without writing when the level cannot be raised', async driver => {
			const { state, db } = await fixture(driver, multi)
			const persistence = state.keys.inboundDecryptPersistence!
			const pragma = db.pragma.bind(db)
			const own = Object.getOwnPropertyDescriptor(db, 'pragma')
			pragma('synchronous = NORMAL')
			// A connection whose level change does not take effect.
			Object.defineProperty(db, 'pragma', {
				configurable: true,
				value: (source: string, options?: { simple?: boolean }) =>
					/^\s*synchronous\s*=/i.test(source) ? undefined : pragma(source, options)
			})
			try {
				await expect(
					Promise.resolve().then(() => persistence.commit({ session: { peer: Buffer.from('weak') } }, [entry('weak')]))
				).rejects.toThrow('synchronous=FULL')
			} finally {
				if (own) Object.defineProperty(db, 'pragma', own)
				else delete (db as { pragma?: unknown }).pragma
			}

			expect(await persistence.journal.get('weak')).toBeUndefined()
			expect(await state.keys.get('session', ['peer'])).toEqual({})
			expect(probed(db)).toEqual({})
		})

		it.each(drivers)('%s reopens at NORMAL and runs the first commit of the new connection at FULL', async driver => {
			const opened = await fixture(driver, multi)
			await opened.state.keys.inboundDecryptPersistence!.commit({}, [entry('before-reopen')])
			expect(level(opened.db)).toBe(FULL)
			const { state, db } = await opened.reopen()
			expect(level(db)).toBe(NORMAL)
			probed(db)
			await state.keys.inboundDecryptPersistence!.commit({ session: { 'peer.3': Buffer.from('reopened') } }, [
				entry('after-reopen')
			])
			expect(probed(db).journal).toEqual([FULL])
			expect(await state.keys.inboundDecryptPersistence!.journal.getCommitted!('before-reopen')).toBeDefined()
		})

		it.each(drivers)('%s commits both sockets sharing one auth state at FULL', async driver => {
			const { state, db } = await fixture(driver, multi)
			// Each socket wraps the shared auth keys with its own transaction capability (socket.ts).
			const sockets = ['a', 'b'].map(name => ({
				name,
				keys: addTransactionCapability(makeCacheableSignalKeyStore(state.keys, silent), silent, {
					maxCommitRetries: 1,
					delayBetweenTriesMs: 0
				})
			}))
			await Promise.all(
				sockets.map(({ name, keys }) =>
					keys.transactWith({ records: [{ type: 'session', id: `${name}.0` }] }, async () => {
						await keys.set({ session: { [`${name}.0`]: Buffer.from(name) } })
						keys.stageInboundDecrypt!(entry(`socket-${name}`))
					})
				)
			)
			expect(probed(db).journal).toEqual([FULL, FULL])
			for (const { name } of sockets) {
				expect(await state.keys.inboundDecryptPersistence!.journal.getCommitted!(`socket-${name}`)).toEqual(
					Buffer.from('plaintext')
				)
			}
		})

		// R13-R4-03: the commit is crash-atomic only in a journal mode SQLite recovers from the file. The
		// multi-database store puts all of its files in the mode, so it checks the app's (TRUNCATE) only.
		it.each(drivers)(
			'%s commits at FULL in the rollback-journal modes with crash recovery',
			async driver => {
				for (const mode of multi ? ['truncate'] : ['delete', 'truncate', 'persist']) {
					const { logger, messages } = journalModeWarnings()
					const extraPragmas = [`journal_mode = ${mode.toUpperCase()}`]
					const { state, db } = await fixture(driver, multi, { logger, extraPragmas })
					expect([mode, journalMode(db), level(db), messages]).toEqual([mode, mode, NORMAL, []])
					await state.keys.inboundDecryptPersistence!.commit({ session: { [`${mode}.0`]: Buffer.from(mode) } }, [
						entry(mode)
					])
					expect([mode, probed(db).journal, level(db)]).toEqual([mode, [FULL], FULL])
					expect(await state.keys.inboundDecryptPersistence!.journal.getCommitted!(mode)).toEqual(
						Buffer.from('plaintext')
					)
				}
			},
			30_000
		)

		it.each(drivers)(
			'%s refuses journal_mode MEMORY on a file before writing or raising the level',
			async driver => {
				const { logger, messages } = journalModeWarnings()
				const opened = await fixture(driver, multi, { logger, extraPragmas: ['journal_mode = MEMORY'] })
				expect([journalMode(opened.db), level(opened.db), messages]).toEqual(['memory', NORMAL, [openWarning(multi)]])
				await expectJournalModeRefusal(opened, 'memory', 'in-memory-journal')
				expect(journalMode(opened.db)).toBe('memory')
			},
			30_000
		)

		if (!multi) {
			// The multi-database adapter runs the same check on its handle (the MEMORY case above).
			it.each(drivers)(
				'%s refuses journal_mode OFF set on the shared handle',
				async driver => {
					const opened = await fixture(driver, multi)
					const switchable = allowJournalModeOff(opened.db, driver)
					const mode = opened.db.pragma('journal_mode = OFF', { simple: true })
					if (!switchable && mode !== 'off') {
						// No way to leave defensive mode on this runtime, so OFF cannot take effect on the handle
						// and no commit can run in it; the refusal itself is covered where the switch exists.
						expect([driver, mode]).toEqual(['node:sqlite', journalMode(opened.db)])
						return
					}

					expect(mode).toBe('off')
					await expectJournalModeRefusal(opened, 'off', 'no-journal')
					expect(journalMode(opened.db)).toBe('off')
				},
				30_000
			)

			// A database without a file only has MEMORY (in-memory) or does not outlive the process
			// (temporary): no crash state to recover, and its journal still rolls a failed transaction back.
			it.each(drivers)(
				'%s accepts journal_mode MEMORY for an in-memory or temporary database',
				async driver => {
					for (const [dbPath, extraPragmas] of [
						[':memory:', []],
						['', ['journal_mode = MEMORY']]
					] as const) {
						const db = (await openSqliteDatabase(dbPath, silent, { driver })) as unknown as Handle
						cleanups.push(async () => db.close())
						const { logger, messages } = journalModeWarnings()
						const { state } = await useSqliteAuthState({ dbPath, database: db, logger, extraPragmas })
						expect([dbPath, journalMode(db), level(db), messages]).toEqual([dbPath, 'memory', NORMAL, []])
						await state.keys.inboundDecryptPersistence!.commit({ session: { 'mem.0': Buffer.from('m') } }, [
							entry(`fileless${dbPath}`)
						])
						expect(await state.keys.inboundDecryptPersistence!.journal.getCommitted!(`fileless${dbPath}`)).toEqual(
							Buffer.from('plaintext')
						)
						expect(level(db)).toBe(FULL)
					}
				},
				30_000
			)
		}
	})

// R13-R4-02: the helpers the two adapters share stay internal.
describe('auth adapter exports', () => {
	it('exports the single-database adapter API from the package index, without its internal helpers', async () => {
		const index: Record<string, unknown> = await import('../../Utils/index')
		const adapter: Record<string, unknown> = await import('../../Utils/use-sqlite-auth-state')
		expect(Object.keys(adapter).sort()).toEqual(
			expect.arrayContaining(['assertTopLevelSqliteCommit', 'useSqliteAuthState'])
		)
		expect(
			Object.keys(index)
				.filter(name => name in adapter)
				.sort()
		).toEqual(['InboundDecryptOuterTransactionError', 'sqliteDatabaseFile', 'useSqliteAuthState'])
	})
})
