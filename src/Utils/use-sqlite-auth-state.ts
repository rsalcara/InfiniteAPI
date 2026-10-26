import { existsSync } from 'fs'
import { dirname } from 'path'
import { proto } from '../../WAProto/index.js'
import type { AuthenticationCreds, AuthenticationState, SignalDataSet, SignalDataTypeMap } from '../Types'
import { prepareInClause } from './multi-db-sqlite/in-statement-cache'
import {
	InboundDecryptJournalBackend,
	upgradeInboundJournalSchema
} from './multi-db-sqlite/inbound-decrypt-journal-backend'
import { boundPlannerStatistics, optimizePlannerStatistics } from './multi-db-sqlite/planner-statistics'
import { addColumnIfMissing } from './multi-db-sqlite/schema-migrations'
import { StartChatTrustSignalsBackend } from './multi-db-sqlite/start-chat-trust-signals-backend'
import type { SqliteDbLike } from './multi-db-sqlite/types'
import { SqliteAppStateSyncKeyStore } from './app-state-sync-key-store'
import { assertClearGeneration, InboundDecryptDurabilityError, initAuthCreds } from './auth-utils'
import { BufferJSON } from './generics'
import { SqliteHistorySyncStore } from './history-sync-store'
import { assertInboundSignalMutations, type InboundDecryptJournalEntry } from './inbound-decrypt-journal'
import type { ILogger } from './logger'
import { ensurePrivateFileSync, restrictFileSync } from './private-fs'
import type { SqliteDatabase, SqliteDriverName } from './sqlite-driver'
import { loadSqliteDriver } from './sqlite-driver'

const SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal']

/**
 * The file `driver` opens for `dbPath`, or undefined for an in-memory
 * database. better-sqlite3 takes a `file:` path as a literal name; node:sqlite
 * reads it as an SQLite URI (`file:[//localhost]path[?query]`). `create` is
 * false when the URI asks SQLite not to create the file (mode=ro/rw).
 *
 * @internal exported for tests
 */
export const sqliteDatabaseFile = (
	driver: SqliteDriverName,
	dbPath: string
): { file: string; create: boolean } | undefined => {
	const trimmed = dbPath.trim()
	if (trimmed === '' || trimmed === ':memory:') return undefined
	if (driver !== 'node:sqlite' || !trimmed.startsWith('file:')) return { file: dbPath, create: true }

	const uri = trimmed.slice('file:'.length).split('#')[0]!
	const queryStart = uri.indexOf('?')
	let file = queryStart === -1 ? uri : uri.slice(0, queryStart)
	// immutable=1 is NOT a no-create flag: SQLite still creates a missing file
	// (empty, umask mode) and only rejects writes, so it is pre-created 0600.
	const mode = new URLSearchParams(queryStart === -1 ? '' : uri.slice(queryStart + 1)).get('mode')
	if (mode === 'memory') return undefined
	if (file.startsWith('//')) {
		// SQLite accepts only an empty or `localhost` authority and rejects any
		// other host, so there is nothing to create for it.
		const pathStart = file.indexOf('/', 2)
		const authority = pathStart === -1 ? file.slice(2) : file.slice(2, pathStart)
		if (authority !== '' && authority.toLowerCase() !== 'localhost') return undefined
		file = pathStart === -1 ? '' : file.slice(pathStart)
	}

	try {
		file = decodeURIComponent(file)
	} catch {
		return undefined
	}

	if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(file)) file = file.slice(1)
	if (file === '' || file === ':memory:') return undefined
	return { file, create: mode !== 'ro' && mode !== 'rw' }
}

/**
 * Before SQLite opens it: creates the database 0600 (SQLite would use the
 * umask default; -wal/-shm inherit its mode) and restricts sidecars left by a
 * previous version or crash (audit S-01). A missing directory is left to the
 * driver, which reports it with its own error.
 */
const securePrivateDatabase = (file: string, create: boolean) => {
	if (!existsSync(dirname(file))) return
	if (create) ensurePrivateFileSync(file)
	else restrictFileSync(file)
	for (const suffix of SIDECAR_SUFFIXES) restrictFileSync(`${file}${suffix}`)
}

/**
 * Restricts the file SQLite really opened (and its sidecars) to 0600, in case
 * the path resolved differently from {@link sqliteDatabaseFile}. In-memory
 * databases report an empty file.
 */
const restrictOpenedDatabase = (db: SqliteDatabase) => {
	const rows = db.pragma('database_list') as Array<{ name?: string; file?: string }>
	const file = rows.find(row => row.name === 'main')?.file
	if (!file) return
	restrictFileSync(file)
	for (const suffix of SIDECAR_SUFFIXES) restrictFileSync(`${file}${suffix}`)
}

const CREDS_ROW_KEY = '__creds__'

/**
 * Thrown by `keys.inboundDecryptPersistence.commit` of the SQLite adapters when
 * the connection is already inside a transaction the adapter did not open (for
 * example a caller sharing an injected handle holds `BEGIN` or `SAVEPOINT`).
 * There the commit would only be a savepoint that the outer ROLLBACK can still
 * discard, so it is refused before anything is written: no row changes, the
 * key cache is not published and `afterCommit` callbacks do not run. Commit or
 * roll back the outer transaction, then retry.
 */
export class InboundDecryptOuterTransactionError extends Error {
	readonly code = 'ERR_INBOUND_DECRYPT_OUTER_TRANSACTION'

	constructor(
		readonly adapter: 'sqlite' | 'multidb-sqlite',
		/** `unknown` when the handle does not report its transaction state. */
		readonly transactionState: 'active' | 'unknown'
	) {
		super(
			transactionState === 'active'
				? `${adapter}: atomic inbound journal commit refused: the SQLite connection is already inside a transaction ` +
						'this adapter did not open, where the commit would only be a savepoint; commit or roll back that transaction first'
				: `${adapter}: atomic inbound journal commit refused: the SQLite handle does not report whether it is inside ` +
						'a transaction (no boolean inTransaction), so a durable top-level commit cannot be proven'
		)
		this.name = 'InboundDecryptOuterTransactionError'
	}
}

/**
 * Fails closed unless `db` reports it is outside every transaction. Both
 * drivers derive `inTransaction` from SQLite's autocommit state, and it is the
 * flag their `transaction()` reads to choose `BEGIN` over `SAVEPOINT`, so this
 * refuses exactly the commits the driver would nest. Synchronous: run in the
 * same tick as `transaction()`, nothing can open a transaction in between.
 *
 * @internal
 */
export const assertTopLevelSqliteCommit = (db: unknown, adapter: 'sqlite' | 'multidb-sqlite'): void => {
	const inTransaction = (db as { readonly inTransaction?: unknown }).inTransaction
	if (inTransaction === false) return
	throw new InboundDecryptOuterTransactionError(adapter, inTransaction === true ? 'active' : 'unknown')
}

/**
 * Journal modes in which SQLite recovers an interrupted transaction from the
 * database's own files: WAL ignores the frames of a transaction whose commit
 * never reached the -wal file, and DELETE, TRUNCATE and PERSIST roll it back from
 * the hot -journal file on the next access. MEMORY keeps the rollback journal in
 * RAM and OFF keeps none, so a crash during the COMMIT can leave a database file
 * with part of the transaction, or corrupt. The app puts every file database in
 * WAL (synchronous NORMAL) or TRUNCATE (synchronous FULL) and leaves an
 * in-memory one in MEMORY (`io.requery...SQLiteConnection.setWalModeFromConfiguration`:
 * Consumer 2.26.42.2 `:652-666`, Business 2.26.40.73 `:651-665`).
 */
const CRASH_RECOVERABLE_JOURNAL_MODES: ReadonlySet<string> = new Set(['wal', 'delete', 'truncate', 'persist'])

/** The file of the connection's main database; empty for an in-memory or temporary database. */
const mainDatabaseFile = (db: { pragma(source: string): unknown }): string => {
	const rows = db.pragma('database_list') as Array<{ name?: string; file?: string }>
	return rows.find(row => row.name === 'main')?.file ?? ''
}

/**
 * The connection's journal mode when an atomic inbound commit must refuse it
 * (see {@link ensureAtomicCommitDurability}), or undefined when it is accepted.
 * Both adapters also log it when they open, so the misconfiguration shows
 * before the first refused commit.
 *
 * @internal
 */
export const unrecoverableJournalMode = (db: {
	pragma(source: string, options?: { simple?: boolean }): unknown
}): string | undefined => {
	const journalMode = String(db.pragma('journal_mode', { simple: true })).toLowerCase()
	if (CRASH_RECOVERABLE_JOURNAL_MODES.has(journalMode)) return undefined
	if (journalMode === 'memory' && !mainDatabaseFile(db)) return undefined
	return journalMode
}

/**
 * Throws {@link InboundDecryptDurabilityError} when an atomic inbound commit on
 * this connection would be refused for its journal mode (step 1 of
 * {@link ensureAtomicCommitDurability}). Only reads the connection: the adapters
 * expose it as `inboundDecryptPersistence.assertCrashRecoverable`, which
 * `makeSocket` calls before connecting.
 *
 * @internal
 */
export const assertCrashRecoverableJournalMode = (db: {
	pragma(source: string, options?: { simple?: boolean }): unknown
}): void => {
	const journalMode = unrecoverableJournalMode(db)
	if (journalMode !== undefined) throw new InboundDecryptDurabilityError('journal_mode', journalMode)
}

/**
 * Prepares the connection for an atomic inbound commit and fails closed, before
 * anything is written, with {@link InboundDecryptDurabilityError} (never retried,
 * since every attempt on this connection would be refused the same way) if that
 * commit could not be crash-atomic and durable:
 *
 * 1. Journal mode, only read (it stays the owner's configuration): a file
 *    database must use a mode with crash recovery
 *    ({@link CRASH_RECOVERABLE_JOURNAL_MODES}). A database without a file
 *    (in-memory, or SQLite's temporary database) does not outlive the process,
 *    so a crash leaves nothing of it to recover: it is also accepted in MEMORY,
 *    the only mode an in-memory database has, whose rollback journal still
 *    undoes a failed transaction. OFF is refused for every database, since it
 *    cannot roll a transaction back. A refusal leaves the connection untouched.
 * 2. `synchronous`: raised to FULL (EXTRA is kept), and the commit is refused if
 *    the level did not take effect. The auth connection opens at NORMAL, so plain
 *    key writes and ordered journal rows keep that cost; the first atomic commit
 *    raises it and the connection stays at FULL until it is closed.
 *
 * Both belong to the connection. SQLite refuses to change the level inside a
 * transaction, so this runs after {@link assertTopLevelSqliteCommit}, and it
 * runs synchronously before the commit's `BEGIN IMMEDIATE`, whose transaction
 * is synchronous adapter code: neither setting changes before that COMMIT. It
 * runs on every attempt: a caller sharing the handle that changes them during a
 * busy backoff is checked (and the level raised) again before the retry writes.
 *
 * @internal
 */
export const ensureAtomicCommitDurability = (db: {
	pragma(source: string, options?: { simple?: boolean }): unknown
}): void => {
	assertCrashRecoverableJournalMode(db)
	const atLeastFull = () => Number(db.pragma('synchronous', { simple: true })) >= 2
	if (atLeastFull()) return
	db.pragma('synchronous = FULL')
	if (!atLeastFull()) throw new InboundDecryptDurabilityError('synchronous')
}

const CREATE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS creds (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS signal_keys (
  type TEXT NOT NULL,
  id TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (type, id)
);
-- Audit S-05: PRIMARY KEY (type, id) already serves lookups by type.
DROP INDEX IF EXISTS signal_keys_type_idx;
CREATE TABLE IF NOT EXISTS start_chat_trust_signals (
  jid TEXT PRIMARY KEY NOT NULL,
  is_sender_suspicious INTEGER,
  is_sender_new_account INTEGER,
  created_ts REAL
);
`

/**
 * PRAGMA defaults aligned with WhatsApp's own mobile pattern:
 *   - `journal_mode = WAL`   — concurrent reads alongside a single writer
 *   - `synchronous = NORMAL` — fsync at checkpoint boundaries only (sufficient
 *     for auth state; data loss window is <= 1 WAL checkpoint). The first
 *     atomic inbound journal commit raises the connection to FULL
 *     (`ensureAtomicCommitDurability`) and it stays there until closed.
 *   - `busy_timeout = 5000`  — InfiniteAPI addition: lets the engine wait up to
 *     5 s on a contended write before returning SQLITE_BUSY. Combined with the
 *     `set()` retry wrapper below this absorbs short cross-process contention
 *     bursts (e.g. concurrent migrations or sidecar processes touching the same
 *     db) without escalating to the caller.
 */
// busy_timeout must precede WAL negotiation so a briefly contended database
// waits for the other connection instead of failing journal-mode setup.
// journal_size_limit bounds the -wal residue left by a large transaction
// (64 MiB); without it the file keeps its peak size (SQLite default -1).
const DEFAULT_PRAGMAS: ReadonlyArray<string> = [
	'busy_timeout = 5000',
	'journal_mode = WAL',
	'synchronous = NORMAL',
	'journal_size_limit = 67108864',
	// Audit S-02 / R1: deleted keys are overwritten, not left in free pages.
	// NB: the official app enables secure_delete only on its msgstore; its key
	// store (axolotl.db, C10390dT.java runs only foreign_keys=ON) does NOT use
	// it. We apply it to this key store too as a deliberate hardening choice
	// (broader than the app, not literal parity) — key material must never
	// linger in freed pages.
	'secure_delete = ON',
	// Audit S-12: the app runs its key store with the SQLite default page
	// cache (2000 KiB). Both drivers otherwise open with 16000 KiB; measured
	// with 50k keys (`scripts/bench/sqlite-app-pragmas.ts`) that only adds
	// ~13 MiB per session without faster reads or writes.
	'cache_size = -2000'
]

/**
 * Total attempts (NOT additional retries) for SQLITE_BUSY on the per-call
 * BEGIN IMMEDIATE write. A value of `5` means up to 5 calls into
 * `applySetTx.immediate(...)` before propagating the error.
 *
 * Copilot fix: previous name was `MAX_BUSY_RETRIES` paired with
 * `attempt <= MAX_BUSY_RETRIES`, which gave 6 total attempts when the
 * caller intuition was 5. Renamed to `MAX_BUSY_ATTEMPTS` + `attempt < ...`
 * so the loop bound matches the constant's meaning and the
 * `attempts: attempt + 1` log field reads consistently.
 */
const MAX_BUSY_ATTEMPTS = 5
/** Backoff floor between retry attempts (jittered 0.5× – 1.5×). */
const BUSY_RETRY_BASE_MS = 25

/**
 * Public configuration shape for {@link useSqliteAuthState}.
 *
 * Codex P1 fix (round-3): `database` is typed `unknown` rather than the
 * internal `Database` alias so this exported type does NOT carry a hard
 * dependency on a concrete SQLite driver's declarations. Consumers who never use
 * SQLite can import baileys' public types without needing
 * `@types/better-sqlite3` resolvable in their project. The runtime
 * expectation is unchanged for existing callers; a compatible handle from
 * `loadSqliteDriver` is also accepted.
 */
export type SqliteAuthStateOptions = {
	/**
	 * Filesystem path to the SQLite database file. The file will be created if
	 * it does not exist. Use `':memory:'` for an in-process ephemeral store
	 * (useful in tests).
	 */
	dbPath: string
	/**
	 * If supplied, overrides the default driver loader — primarily
	 * for tests / advanced consumers that want to inject a pre-opened
	 * handle.
	 *
	 * **Runtime contract**: must be a compatible SQLite `Database` handle.
	 * Typed as `unknown` here so consumers who don't use SQLite never need
	 * to resolve `better-sqlite3` types (the field is cast at the boundary
	 * inside the implementation).
	 */
	database?: unknown
	/**
	 * Additional `PRAGMA` statements to apply after the defaults. Use this for
	 * ops tuning (e.g. `'cache_size = -8000'`, `'mmap_size = 268435456'`)
	 * without re-implementing the whole init path. Each entry is passed
	 * verbatim to `db.pragma(...)`.
	 *
	 * A `journal_mode` without crash recovery on a database file (MEMORY; OFF
	 * also, where the driver lets it take effect) makes this adapter refuse every
	 * atomic inbound journal commit with `InboundDecryptDurabilityError`, so a
	 * socket that would use the atomic journal (the default) throws it in
	 * `makeSocket`. Keep WAL (the default), DELETE, TRUNCATE or PERSIST, or set
	 * `inboundDecryptJournalMode: 'ordered'` on the socket.
	 */
	extraPragmas?: ReadonlyArray<string>
	/**
	 * Optional logger for visibility into init / contention / migration paths.
	 * If omitted, the store runs silently.
	 */
	logger?: ILogger
}

function sleep(ms: number) {
	return new Promise<void>(resolve => setTimeout(resolve, ms))
}

/**
 * SQLite-backed authentication state for Baileys.
 *
 * Adapted from upstream WhiskeySockets/Baileys #2575 (Stage 5) with InfiniteAPI
 * additions:
 *   - `busy_timeout` PRAGMA + retry wrapper around the per-call BEGIN IMMEDIATE
 *     so transient SQLITE_BUSY under cross-process contention is absorbed
 *     rather than propagated to the caller as an error;
 *   - optional `extraPragmas` for ops tuning without forking;
 *   - optional `logger` for init / migration / contention observability.
 *
 * Why this and not `useMultiFileAuthState`?
 *   - cross-process safe (SQLite handles file locking);
 *   - true per-call atomicity via `BEGIN IMMEDIATE; ...; COMMIT` — a multi-type
 *     `set({ session, 'identity-key' })` either commits both types or rolls
 *     back the whole call (closes the cross-file gap that the multi-file
 *     adapter can only approximate);
 *   - constant-time point reads under arbitrarily large state;
 *   - efficient `list`/`listIds` enumeration for bulk operations and migration.
 *   - WhatsApp's mobile clients use SQLite + WAL for `msgstore.db` /
 *     `axolotl.db` — this adapter mirrors that pattern.
 *
 * Concurrency contract:
 *   - point reads via prepared statements (constant-time, no transaction);
 *   - each `set()` runs as a single `BEGIN IMMEDIATE` ... `COMMIT` so the
 *     entire multi-type payload commits atomically or rolls back; under
 *     SQLITE_BUSY the call retries up to `MAX_BUSY_ATTEMPTS` times with
 *     jittered backoff before propagating;
 *   - `clear()` is a single statement and serializes naturally;
 *   - `list`/`listIds` use streaming iterators — readers do not block the
 *     single writer under WAL mode.
 *
 * Lifecycle:
 *   - the returned `close()` closes the underlying SQLite handle;
 *   - the same `dbPath` can be reopened after `close()` to resume.
 *
 * For migrating an existing on-disk `useMultiFileAuthState` folder to this
 * store, see {@link migrateAuthState}.
 */
export async function useSqliteAuthState(opts: SqliteAuthStateOptions): Promise<{
	state: AuthenticationState
	saveCreds: () => Promise<void>
	close: () => void
}> {
	// Track whether this function created the handle. If we did and any
	// subsequent init step (pragma / exec / prepare / loadCreds) throws, we
	// need to close the native handle ourselves — otherwise the caller never
	// sees a `close()` to call and the file descriptor / WAL lock leaks on
	// the startup failure path.
	let db: SqliteDatabase | undefined
	const ownsDb = !opts.database
	try {
		if (opts.database) {
			// Boundary cast: public type is `unknown` to avoid leaking
			// Concrete driver types stay internal so the emitted .d.ts remains
			// optional-peer-dependency friendly.
			db = opts.database as SqliteDatabase
		} else {
			const driver = await loadSqliteDriver(opts.logger)
			const target = opts.dbPath ? sqliteDatabaseFile(driver.name, opts.dbPath) : undefined
			if (target) securePrivateDatabase(target.file, target.create)

			db = driver.open(opts.dbPath)
			opts.logger?.debug({ dbPath: opts.dbPath }, 'sqlite auth state opened')
		}

		for (const pragma of DEFAULT_PRAGMAS) {
			db.pragma(pragma)
		}

		if (ownsDb) restrictOpenedDatabase(db)

		if (opts.extraPragmas?.length) {
			for (const pragma of opts.extraPragmas) {
				db.pragma(pragma)
			}

			opts.logger?.debug({ extraPragmas: opts.extraPragmas }, 'applied extra pragmas')
		}

		if (Number(db.pragma('secure_delete', { simple: true })) !== 1) {
			opts.logger?.warn({}, 'sqlite auth state: secure_delete is not active on this database')
		}

		const journalMode = unrecoverableJournalMode(db)
		if (journalMode !== undefined) {
			opts.logger?.warn(
				{ journalMode },
				'sqlite auth state: journal_mode has no crash recovery, atomic inbound journal commits will be refused'
			)
		}

		db.exec(CREATE_SCHEMA_SQL)
		// Journal-only upgrade. The column checks run inside the same IMMEDIATE
		// transaction as the ALTERs, so processes opening one file concurrently wait
		// for the write lock instead of adding the same column twice.
		const journalDb = db as unknown as SqliteDbLike
		db.transaction(() => {
			db!.exec(`CREATE TABLE IF NOT EXISTS inbound_decrypt_journal (
			journal_key TEXT PRIMARY KEY, stanza_id TEXT NOT NULL, chat_jid TEXT, sender_jid TEXT,
			e2e_type TEXT NOT NULL, plaintext BLOB NOT NULL, create_time_ms INTEGER NOT NULL, stanza_json TEXT, atomic_commit INTEGER NOT NULL DEFAULT 0
		)`)
			addColumnIfMissing(journalDb, 'inbound_decrypt_journal', 'retry_attempts', 'INTEGER NOT NULL DEFAULT 0')
			addColumnIfMissing(journalDb, 'inbound_decrypt_journal', 'last_attempt_ms', 'INTEGER NOT NULL DEFAULT 0')
			upgradeInboundJournalSchema(journalDb)
		}).immediate()
		const inboundJournal = new InboundDecryptJournalBackend(db as unknown as SqliteDbLike)
		const historySync = new SqliteHistorySyncStore(db as unknown as SqliteDbLike)
		const appStateSyncKeys = new SqliteAppStateSyncKeyStore(db as unknown as SqliteDbLike)
		const startChatTrustSignalsBackend = new StartChatTrustSignalsBackend(db as unknown as SqliteDbLike)

		const stmts = {
			credsSelect: db.prepare('SELECT value FROM creds WHERE key = ?'),
			credsUpsert: db.prepare(
				'INSERT INTO creds (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
			),
			keySelect: db.prepare('SELECT value FROM signal_keys WHERE type = ? AND id = ?'),
			keyUpsert: db.prepare(
				'INSERT INTO signal_keys (type, id, value) VALUES (?, ?, ?) ON CONFLICT(type, id) DO UPDATE SET value = excluded.value'
			),
			keyDelete: db.prepare('DELETE FROM signal_keys WHERE type = ? AND id = ?'),
			keyListIds: db.prepare('SELECT id FROM signal_keys WHERE type = ?'),
			keyList: db.prepare('SELECT id, value FROM signal_keys WHERE type = ?'),
			clearKeys: db.prepare('DELETE FROM signal_keys')
		}
		// Cached batched `IN (…)` SELECT so a multi-id `keys.get(type, [a, b, c])`
		// lands as one round-trip instead of N point selects. The legacy loop
		// over `stmts.keySelect.get(type, id)` was a real fan-out cost on
		// group sends with ≥10 recipients.
		const keySelectIn = prepareInClause(
			db as unknown as Parameters<typeof prepareInClause>[0],
			'SELECT id, value FROM signal_keys WHERE type = ? AND id IN (',
			')'
		)
		const clearAuthKeysAndHistory = db.transaction(() => {
			stmts.clearKeys.run()
			db!.exec(
				'DELETE FROM inbound_decrypt_journal; DELETE FROM inbound_decrypt_journal_conversation_join; DELETE FROM inbound_decrypt_journal_conversation_join_v2'
			)
			startChatTrustSignalsBackend.clear()
			db!.exec(
				'DELETE FROM history_sync_jobs; DELETE FROM history_sync_checkpoints; DELETE FROM history_sync_metadata; ' +
					'DELETE FROM missing_keys; DELETE FROM peer_messages WHERE message_type IN (38, 39);'
			)
		})

		const loadCreds = (): AuthenticationCreds => {
			const row = stmts.credsSelect.get(CREDS_ROW_KEY) as { value: string } | undefined
			if (!row) return initAuthCreds()
			try {
				return JSON.parse(row.value, BufferJSON.reviver) as AuthenticationCreds
			} catch (cause) {
				// Copilot round-6 fix: wrap the raw `SyntaxError` so operators
				// get the same diagnostic context as the multi-file adapter's
				// `AuthFileCorruptError`. Without this, a torn write to the
				// SQLite `creds` row surfaces as a bare "Unexpected token ..."
				// stack with no indication of WHICH database / row failed.
				// `cause` preserves the original parse exception so any
				// existing handler chain still sees it.
				//
				// SEC fix: `dbPath` is logged INTERNALLY via the logger (which
				// goes to the operator's own structured logs) but NOT included
				// in the thrown Error's `message`. Session paths often encode
				// user identifiers (`/sessions/<userId>/creds.db`), and
				// external aggregators (Sentry, DataDog) routinely capture
				// `error.message` — keeping the path out of that string keeps
				// the identifier out of third-party logging surfaces.
				opts.logger?.error(
					{ dbPath: opts.dbPath, rowKey: CREDS_ROW_KEY, cause },
					'sqlite-auth-state: creds row corrupt or unreadable'
				)
				const error = new Error(`Auth state SQLite creds row is corrupt or unreadable (key=${CREDS_ROW_KEY})`)
				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				;(error as any).cause = cause
				// `dbPath` intentionally NOT attached to the Error object —
				// see the logger.error() above. Operators inspecting the
				// thrown Error get the row key without leaking session paths
				// into external structured logs.
				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				;(error as any).rowKey = CREDS_ROW_KEY
				throw error
			}
		}

		const persistCreds = (creds: AuthenticationCreds): void => {
			stmts.credsUpsert.run(CREDS_ROW_KEY, JSON.stringify(creds, BufferJSON.replacer))
		}

		// Statistics an earlier close stored, possibly by another build, are bounded
		// and reloaded before the first lookup. Best-effort: a failure leaves them as
		// stored and must not fail the auth state. A caller-injected handle keeps the
		// statistics its owner stored, for every table in its file (R9-R4-05): this
		// adapter neither rewrites them here nor maintains them at close.
		if (ownsDb) {
			try {
				boundPlannerStatistics(db as unknown as SqliteDbLike, true)
			} catch (err) {
				opts.logger?.warn({ dbPath: opts.dbPath, err }, 'sqlite auth state: bounding planner statistics failed')
			}
		}

		const creds = loadCreds()

		// One BEGIN IMMEDIATE transaction per `set` call covers every type +
		// every id at once. better-sqlite3's `transaction()` defaults to
		// DEFERRED — the write lock is only acquired on the first writing
		// statement, which under concurrency can produce `SQLITE_BUSY` if
		// two callers race to upgrade their readers to writers. We invoke
		// via the `.immediate(...)` flavour below so the write lock is
		// taken up front and the whole call either gets the lock or fails
		// fast, without leaving the caller mid-write.
		const applySetTx = db.transaction((data: SignalDataSet, entries: readonly InboundDecryptJournalEntry[] = []) => {
			for (const entry of entries) inboundJournal.putCommitted(entry)
			for (const category in data) {
				const type = category as keyof SignalDataTypeMap
				const bucket = data[type]
				if (!bucket) continue
				for (const id in bucket) {
					const value = bucket[id]
					// Copilot round-6 fix: treat BOTH `null` and `undefined` as the
					// delete sentinel, matching the multi-file adapter and the
					// cache layer (`makeCacheableSignalKeyStore`). The previous
					// `if (value === null)` would fall through to upsert when
					// `value === undefined`; `JSON.stringify(undefined, ...)`
					// returns the literal `undefined` (not a string), which
					// better-sqlite3 binds as NULL, violating the schema's
					// `value TEXT NOT NULL` constraint and surfacing as a
					// confusing SQLITE_CONSTRAINT_NOTNULL error to the caller.
					if (value === null || value === undefined) {
						stmts.keyDelete.run(type, id)
					} else {
						stmts.keyUpsert.run(type, id, JSON.stringify(value, BufferJSON.replacer))
					}
				}
			}
		})

		/**
		 * InfiniteAPI addition: retry `applySetTx.immediate(...)` on SQLITE_BUSY
		 * with jittered backoff. The `busy_timeout` pragma absorbs most
		 * contention internally, but if the timer expires under sustained
		 * contention the call still throws SQLITE_BUSY. This wrapper smooths
		 * that out for the multi-process case (sidecar inspectors, parallel
		 * migrations) without changing single-process behaviour.
		 *
		 * Only SQLITE_BUSY / SQLITE_BUSY_SNAPSHOT are retried. Other errors
		 * (SQLITE_CORRUPT, type errors, schema mismatch) propagate immediately.
		 */
		const runSetWithBusyRetry = async (
			data: SignalDataSet,
			entries: readonly InboundDecryptJournalEntry[] = [],
			beforeAttempt?: () => void
		) => {
			let lastError: unknown
			for (let attempt = 0; attempt < MAX_BUSY_ATTEMPTS; attempt++) {
				try {
					beforeAttempt?.()
					applySetTx.immediate(data, entries)
					if (attempt > 0) {
						opts.logger?.debug({ attempts: attempt + 1 }, 'sqlite set succeeded after retries')
					}

					return
				} catch (err: unknown) {
					lastError = err
					// eslint-disable-next-line @typescript-eslint/no-explicit-any
					const code = (err as any)?.code as string | undefined
					const isBusy = code === 'SQLITE_BUSY' || code === 'SQLITE_BUSY_SNAPSHOT'
					if (!isBusy || attempt === MAX_BUSY_ATTEMPTS - 1) {
						throw err
					}

					const jitter = 0.5 + Math.random()
					const delay = Math.round(BUSY_RETRY_BASE_MS * Math.pow(2, attempt) * jitter)
					opts.logger?.debug({ attempt: attempt + 1, delay, code }, 'sqlite set busy, retrying')
					await sleep(delay)
				}
			}

			// Defensive — loop above always either returns or throws when
			// MAX_BUSY_ATTEMPTS >= 1. The fallback `Error` covers the
			// impossible-today MAX_BUSY_ATTEMPTS=0 path so handlers that
			// look at `err.message`/`err.stack` never see `undefined`.
			throw lastError ?? new Error('runSetWithBusyRetry: no attempts were made (MAX_BUSY_ATTEMPTS=0?)')
		}

		// `db` is captured by `close` below; the non-null narrowing inside this
		// successful-init branch is local.
		const handle = db
		// Cubic/Codex P2 fix: close() must NOT tear down a caller-owned
		// `opts.database` handle. The caller passed an already-open instance
		// and may be reusing it elsewhere (e.g. shared connection pool,
		// inspector sidecar). Capture ownership at init time so `close()`
		// only acts on handles we opened ourselves.
		const closeOwnsDb = ownsDb
		const stateRef: { creds: AuthenticationCreds } = { creds }
		// Changes when `clear()` begins. A transaction's commit write carries the value it began
		// under and is refused, synchronously with its BEGIN, once a clear happened since: the
		// clear is one synchronous transaction, so it cannot interleave with an attempt.
		let keysClearGeneration = 0
		return {
			state: {
				get creds() {
					return stateRef.creds
				},
				set creds(value: AuthenticationCreds) {
					stateRef.creds = value
				},
				historySync,
				appStateSyncKeys,
				startChatTrustSignals: {
					get: jid => startChatTrustSignalsBackend.get(jid),
					save: record => startChatTrustSignalsBackend.save(record),
					exportState: async () => ({ records: startChatTrustSignalsBackend.list() }),
					importState: async snapshot => {
						for (const record of snapshot.records) startChatTrustSignalsBackend.save(record)
						return { records: snapshot.records.length }
					}
				},
				storage: {
					backend: 'sqlite' as const,
					historySyncDurable: true,
					tcTokenDurable: true
				},
				keys: {
					inboundDecryptPersistence: {
						journal: inboundJournal,
						assertCrashRecoverable: () => assertCrashRecoverableJournalMode(handle),
						commit: async (data, entries, options) => {
							assertInboundSignalMutations(data)
							// Success means a durable top-level COMMIT at synchronous=FULL in a journal
							// mode with crash recovery, never a savepoint inside a caller's transaction,
							// and never state staged before a clear. All are checked before every
							// attempt, synchronously with its BEGIN, the transaction first (the level
							// cannot change inside one): the first runs synchronously from here, before
							// any write; a retry follows a backoff during which a caller could have
							// opened one, changed the connection or cleared the keys.
							await runSetWithBusyRetry(data, entries, () => {
								assertTopLevelSqliteCommit(handle, 'sqlite')
								assertClearGeneration(options, keysClearGeneration)
								ensureAtomicCommitDurability(handle)
							})
						}
					},
					clearGeneration: () => keysClearGeneration,
					get: async (type, ids) => {
						const out: Record<string, SignalDataTypeMap[typeof type]> = {}
						if (ids.length === 0) return out
						const rows = keySelectIn.all([type], ids) as Array<{ id: string; value: string }>
						for (const row of rows) {
							// eslint-disable-next-line @typescript-eslint/no-explicit-any
							let value: any = JSON.parse(row.value, BufferJSON.reviver)
							if (type === 'app-state-sync-key' && value) {
								value = proto.Message.AppStateSyncKeyData.fromObject(value)
							}

							out[row.id] = value as SignalDataTypeMap[typeof type]
						}

						return out
					},
					set: async (data, options) => {
						await runSetWithBusyRetry(
							data,
							[],
							options?.clearGeneration === undefined
								? undefined
								: () => assertClearGeneration(options, keysClearGeneration)
						)
					},
					clear: async () => {
						keysClearGeneration++
						clearAuthKeysAndHistory.immediate()
					},
					list: async function* <T extends keyof SignalDataTypeMap>(
						type: T
					): AsyncIterable<readonly [string, SignalDataTypeMap[T]]> {
						for (const row of stmts.keyList.iterate(type) as Iterable<{ id: string; value: string }>) {
							// eslint-disable-next-line @typescript-eslint/no-explicit-any
							let value: any = JSON.parse(row.value, BufferJSON.reviver)
							if (type === 'app-state-sync-key' && value) {
								value = proto.Message.AppStateSyncKeyData.fromObject(value)
							}

							yield [row.id, value as SignalDataTypeMap[T]] as const
						}
					},
					listIds: async function* <T extends keyof SignalDataTypeMap>(type: T): AsyncIterable<string> {
						for (const row of stmts.keyListIds.iterate(type) as Iterable<{ id: string }>) {
							yield row.id
						}
					}
				}
			},
			saveCreds: async () => {
				// Read through the stateRef so a caller that REASSIGNS
				// `state.creds = newObj` (instead of mutating in place) is
				// honored — without this, the original `creds` captured in
				// the closure would silently shadow the new object and
				// `persistCreds(creds)` would serialize stale credentials.
				persistCreds(stateRef.creds)
			},
			close: () => {
				if (closeOwnsDb) {
					// Keep planner statistics current for the next session: PRAGMA
					// optimize against the measured sizes, then bound what was stored so
					// a table small now is not planned as small later
					// (optimizePlannerStatistics). Best-effort; skipped without waiting while another
					// connection holds the write lock, or a read transaction when the COMMIT of a
					// rollback-journal mode needs the file to itself.
					try {
						if (!optimizePlannerStatistics(handle as unknown as SqliteDbLike)) {
							opts.logger?.debug(
								{ dbPath: opts.dbPath },
								'sqlite auth state: planner statistics maintenance skipped, the file is busy'
							)
						}
					} catch (err) {
						opts.logger?.debug(
							{ dbPath: opts.dbPath, err },
							'sqlite auth state: optimizing planner statistics before close failed'
						)
					}

					handle.close()
					opts.logger?.debug({ dbPath: opts.dbPath }, 'sqlite auth state closed')
				} else {
					// Caller injected the handle — lifecycle belongs to them.
					opts.logger?.debug({ dbPath: opts.dbPath }, 'sqlite auth state released (injected handle, not closed)')
				}
			}
		}
	} catch (err) {
		// Init failed AFTER we opened the handle (or while opening it). If we
		// own the handle, close it so the file descriptor / WAL lock doesn't
		// leak — the caller never received a `close()` to call. If the caller
		// passed an existing `opts.database`, leave it alone; lifecycle is
		// theirs.
		if (ownsDb && db) {
			try {
				db.close()
			} catch {
				// best-effort — original error wins.
			}
		}

		opts.logger?.error({ err }, 'sqlite auth state init failed')
		throw err
	}
}
