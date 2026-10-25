import type { SqliteDbLike } from './types'

/**
 * SQLite's row estimate for a table without statistics (`nRowLogEst = 200`,
 * i.e. 2^20 rows): the size the planner assumes on a never-analyzed database.
 */
export const PLANNER_NO_STATISTICS_ROWS = 1_048_576

/**
 * SQLite's row estimate for a partial index without statistics: half of its
 * table's estimate (`sqlite3DefaultRowEst`), so 2^19 rows on a table without
 * statistics.
 */
export const PLANNER_NO_STATISTICS_PARTIAL_ROWS = PLANNER_NO_STATISTICS_ROWS / 2

/**
 * Trailing `sqlite_stat1` argument that keeps the row count ANALYZE measured
 * when {@link boundPlannerStatistics} raised it. SQLite reads the integers of a
 * stat entry, then skips every argument it does not recognize (it knows
 * `unordered`, `sz=N` and `noskipscan`), so the planner only sees the raised
 * count. A new ANALYZE of the table rewrites its entries without it.
 */
const MEASURED_ARGUMENT = 'measured='

const STATISTICS_TABLES_SQL =
	"SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('sqlite_stat1', 'sqlite_stat4')"

// Every sqlite_stat1 entry with whether it describes a partial index. A table
// entry (idx NULL), and an entry of an index that no longer exists, has none.
const STAT1_ENTRIES_SQL =
	'SELECT s.rowid AS id, s.stat AS stat, il.partial AS partial FROM sqlite_stat1 AS s ' +
	'LEFT JOIN pragma_index_list(s.tbl) AS il ON il.name = s.idx'

type Stat1Entry = { id: number | bigint; stat: unknown; partial: number | bigint | null }

const statisticsTables = (db: SqliteDbLike) =>
	new Set((db.prepare(STATISTICS_TABLES_SQL).all() as { name: string }[]).map(row => row.name))

/**
 * Splits a stat value into the leading row count as SQLite reads it (its
 * leading digits, 0 without any), the other tokens in order, and the measured
 * argument, if present.
 */
const parseStat = (stat: string) => {
	const [first = '', ...others] = stat.split(' ')
	const leading = Number(/^\d*/.exec(first)![0] || 0)
	const rest: string[] = []
	let measured: number | undefined
	for (const token of others) {
		const value = token.startsWith(MEASURED_ARGUMENT) ? token.slice(MEASURED_ARGUMENT.length) : undefined
		if (value !== undefined && /^\d+$/.test(value)) measured = Number(value)
		else rest.push(token)
	}

	return { leading, rest, measured }
}

/**
 * Raises each stored row count below SQLite's own estimate without statistics
 * (a table's, or a partial index's) to that estimate, keeping the measured
 * count as the trailing argument, and deletes the `sqlite_stat4` samples.
 * Runs inside the caller's transaction; returns the number of changed rows.
 */
const raiseStatistics = (db: SqliteDbLike): number => {
	const present = statisticsTables(db)
	let changed = 0
	if (present.has('sqlite_stat1')) {
		const update = db.prepare('UPDATE sqlite_stat1 SET stat = ? WHERE rowid = ?')
		for (const entry of db.prepare(STAT1_ENTRIES_SQL).all() as Stat1Entry[]) {
			if (entry.stat === null || entry.stat === undefined) continue
			const floor = entry.partial ? PLANNER_NO_STATISTICS_PARTIAL_ROWS : PLANNER_NO_STATISTICS_ROWS
			const { leading, rest } = parseStat(String(entry.stat))
			if (leading >= floor) continue
			changed += Number(
				update.run([String(floor), ...rest, `${MEASURED_ARGUMENT}${leading}`].join(' '), entry.id).changes
			)
		}
	}

	if (present.has('sqlite_stat4')) changed += Number(db.prepare('DELETE FROM sqlite_stat4').run().changes)
	return changed
}

/**
 * Puts the measured row count back in front of every entry that carries one.
 * Runs inside the caller's transaction; returns the number of changed rows.
 */
const restoreMeasuredStatistics = (db: SqliteDbLike): number => {
	if (!statisticsTables(db).has('sqlite_stat1')) return 0
	const update = db.prepare('UPDATE sqlite_stat1 SET stat = ? WHERE rowid = ?')
	let changed = 0
	for (const entry of db.prepare('SELECT rowid AS id, stat FROM sqlite_stat1').all() as Stat1Entry[]) {
		if (typeof entry.stat !== 'string') continue
		const { rest, measured } = parseStat(entry.stat)
		if (measured === undefined) continue
		changed += Number(update.run([String(measured), ...rest].join(' '), entry.id).changes)
	}

	return changed
}

/**
 * Keeps persisted planner statistics usable after the tables grow (audit R4-01).
 *
 * `PRAGMA optimize` (run by {@link optimizePlannerStatistics} when an adapter
 * closes its own handle) stores, per index, the number of rows in the index and
 * the average number of rows for each key prefix (`sqlite_stat1`). The next
 * connection loads that snapshot when it reads its schema and keeps it while
 * open, unless ANALYZE runs on it or the schema changes. A table analyzed while
 * it held a few rows is planned as a few rows for that whole session, so
 * lookups an index serves become full scans as the table grows.
 *
 * This rewrite keeps the measured averages, which tell the planner how
 * selective each index is, and raises a stored row count below what SQLite
 * assumes without statistics to that estimate: {@link PLANNER_NO_STATISTICS_ROWS}
 * for a table and its full indexes, {@link PLANNER_NO_STATISTICS_PARTIAL_ROWS}
 * for a partial index. A partial index holds a subset of its table (the pending
 * journal rows, the parked star facts); raised to the table's size, a scan of it
 * would cost as much as a scan of the table, and statements only it serves
 * would scan the table instead (R9-R4-01). The measured count stays in the entry
 * as a trailing argument that the planner skips, for the close (R9-R4-03).
 * `sqlite_stat4` key samples (kept only by builds with STAT4, such as
 * better-sqlite3) are deleted: they are a snapshot with the same problem.
 *
 * A database without statistics tables is left without them. With `reload`,
 * changed statistics are loaded into this connection with
 * `PRAGMA writable_schema = RESET`, which turns schema writing off (it is never
 * turned on here) and makes the connection read its schema again, statistics
 * included, on its next statement; prepared statements are prepared again on
 * their next run. `ANALYZE sqlite_schema` would reload the numbers too, but
 * the SQLite of better-sqlite3 11.10 (3.49) keeps an index's "low quality" flag
 * set by the old statistics (more than 100 rows, one key value), which disables
 * equality seeks on that index for the rest of the connection (R9-R4-04).
 * Returns whether a stored statistic changed.
 */
export const boundPlannerStatistics = (db: SqliteDbLike, reload = false): boolean => {
	if (!statisticsTables(db).size) return false
	const changed = db.transaction(() => raiseStatistics(db)).immediate()
	if (changed && reload) db.exec('PRAGMA writable_schema = RESET')
	return changed > 0
}

/** The stored statistics, order-independent: sqlite_stat1 entries and the sqlite_stat4 sample count. */
const statisticsSnapshot = (db: SqliteDbLike): string => {
	const present = statisticsTables(db)
	const entries = present.has('sqlite_stat1')
		? db
				.prepare('SELECT tbl, idx, stat FROM sqlite_stat1')
				.all()
				.map(row => JSON.stringify(row))
				.sort()
		: null
	const samples = present.has('sqlite_stat4')
		? Number((db.prepare('SELECT count(*) AS n FROM sqlite_stat4').get() as { n: number | bigint }).n)
		: null
	return JSON.stringify([entries, samples])
}

/** SQLITE_BUSY and its extended codes (both drivers report the code as a string). */
const isBusy = (err: unknown) => String((err as { code?: unknown } | null)?.code).startsWith('SQLITE_BUSY')

/**
 * The close-time statistics maintenance of both adapters, for a handle the
 * adapter owns, inside one `BEGIN IMMEDIATE` transaction:
 *
 * 1. puts back the row counts ANALYZE measured, which {@link boundPlannerStatistics}
 *    raised, and reloads them with `ANALYZE sqlite_schema` (it keeps the record
 *    of which tables this session's queries planned with statistics);
 * 2. runs `PRAGMA optimize`, as on a build that never raises the counts: it
 *    analyzes a table with an index that has no statistics, and a table this
 *    session's queries planned with statistics only if its size changed
 *    tenfold since that measurement;
 * 3. raises the stored counts again ({@link boundPlannerStatistics}).
 *
 * Without step 1, every used table under about 105k rows looked more than ten
 * times smaller than its raised count and was analyzed again on every close
 * (R9-R4-03). The transaction commits only if the stored statistics differ
 * from what they were before step 1; when nothing was analyzed, or the analysis
 * found the same counts, it rolls back and the close writes nothing. If a step
 * fails with anything but SQLITE_BUSY (see below), it rolls back too and the
 * failure is thrown for the caller to log.
 * This connection then plans with the measured counts: run it just before
 * closing.
 *
 * The maintenance never waits for another connection: the connection's busy
 * timeout is 0 from before `BEGIN IMMEDIATE` until the transaction has ended
 * (COMMIT or ROLLBACK), and is restored after. Any SQLITE_BUSY in that window
 * skips the maintenance at once: while another writer holds the write lock,
 * `BEGIN IMMEDIATE` fails; in a rollback-journal mode (DELETE, TRUNCATE,
 * PERSIST) the COMMIT also needs every reader of the file gone, and while one
 * holds a read transaction it fails. The transaction is rolled back (nothing
 * written) and the call returns false, instead of blocking the synchronous
 * close for up to the busy timeout per file. Nothing durable depends on it: the
 * stored statistics stay as the last maintenance left them (raised), and a
 * later close runs it again. Returns whether it ran.
 */
export const optimizePlannerStatistics = (db: SqliteDbLike): boolean => {
	const busyTimeout = Number(db.pragma('busy_timeout', { simple: true }))
	db.pragma('busy_timeout = 0')
	try {
		try {
			db.exec('BEGIN IMMEDIATE')
		} catch (err) {
			if (isBusy(err)) return false
			throw err
		}

		try {
			const before = statisticsSnapshot(db)
			if (restoreMeasuredStatistics(db)) db.exec('ANALYZE sqlite_schema')
			db.exec('PRAGMA optimize')
			raiseStatistics(db)
			db.exec(statisticsSnapshot(db) === before ? 'ROLLBACK' : 'COMMIT')
			return true
		} catch (err) {
			// A COMMIT that fails with SQLITE_BUSY leaves the transaction open; any other
			// failure may already have rolled it back. Either way none of it is kept.
			try {
				db.exec('ROLLBACK')
			} catch {
				// SQLite may already have rolled the transaction back; the original error wins.
			}

			if (isBusy(err)) return false
			throw err
		}
	} finally {
		if (Number.isSafeInteger(busyTimeout) && busyTimeout > 0) db.pragma(`busy_timeout = ${busyTimeout}`)
	}
}
