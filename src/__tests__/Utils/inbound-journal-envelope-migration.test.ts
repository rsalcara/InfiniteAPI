/**
 * axolotl.db migration v6 — inbound journal restart envelope columns
 * (`stanza_json`, `atomic_commit`).
 *
 * Drift case (audit #629 rule): a pre-v6 journal that already carries one or
 * both columns, with no v6 bookkeeping row, must open. A raw `ALTER TABLE ADD
 * COLUMN` throws "duplicate column name" and fails open() for the whole store.
 */
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { MultiDbSqliteStore } from '../../Utils/multi-db-sqlite'
import { openSqliteDatabase } from '../../Utils/sqlite-driver'

const drivers =
	Number(process.versions.node.split('.')[0]) >= 22
		? (['better-sqlite3', 'node:sqlite'] as const)
		: (['better-sqlite3'] as const)

/** The v5 journal columns (develop) plus whichever envelope columns predate v6. */
const preV6Journal = (extra: string) => `
CREATE TABLE inbound_decrypt_journal (
  journal_key TEXT PRIMARY KEY,
  stanza_id TEXT NOT NULL,
  chat_jid TEXT,
  sender_jid TEXT,
  e2e_type TEXT NOT NULL,
  plaintext BLOB NOT NULL,
  create_time_ms INTEGER NOT NULL${extra}
);`

const cases = [
	{ label: 'stanza_json only', extra: ',\n  stanza_json TEXT', atomicColumn: false },
	{
		label: 'stanza_json and atomic_commit',
		extra: ',\n  stanza_json TEXT,\n  atomic_commit INTEGER NOT NULL DEFAULT 0',
		atomicColumn: true
	}
]

for (const driver of drivers) {
	describe(`axolotl.db migration v6 — journal envelope columns (${driver})`, () => {
		let dir: string
		let store: MultiDbSqliteStore | undefined
		let previous: string | undefined

		beforeEach(async () => {
			dir = await mkdtemp(join(tmpdir(), 'journal-v6-mig-'))
			previous = process.env.INFINITEAPI_SQLITE_DRIVER
			process.env.INFINITEAPI_SQLITE_DRIVER = driver
		})

		afterEach(async () => {
			store?.close()
			store = undefined
			if (previous === undefined) delete process.env.INFINITEAPI_SQLITE_DRIVER
			else process.env.INFINITEAPI_SQLITE_DRIVER = previous
			await rm(dir, { recursive: true, force: true })
		})

		it.each(cases)('opens a pre-v6 journal that already has $label', async ({ extra, atomicColumn }) => {
			const pre = await openSqliteDatabase(join(dir, 'axolotl.db'), undefined, { driver })
			pre.exec(preV6Journal(extra))
			const columns = atomicColumn
				? '(journal_key, stanza_id, chat_jid, sender_jid, e2e_type, plaintext, create_time_ms, stanza_json, atomic_commit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)'
				: '(journal_key, stanza_id, chat_jid, sender_jid, e2e_type, plaintext, create_time_ms, stanza_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
			pre
				.prepare(`INSERT INTO inbound_decrypt_journal ${columns}`)
				.run('k1', 'S1', '5511@s.whatsapp.net', '5511@s.whatsapp.net', 'msg', Buffer.from([1, 2]), 1_000, '{"tag":"m"}')
			pre.close()

			store = new MultiDbSqliteStore({ sessionDir: dir })
			await expect(store.open()).resolves.toBeUndefined()

			const db = store.handle('axolotl.db')
			const names = (db.prepare('PRAGMA table_info(inbound_decrypt_journal)').all() as { name: string }[]).map(
				column => column.name
			)
			for (const column of [
				'stanza_json',
				'atomic_commit',
				'retry_attempts',
				'last_attempt_ms',
				'guard_released',
				'account_key'
			]) {
				expect(names.filter(name => name === column)).toHaveLength(1)
			}

			expect(db.prepare('SELECT name FROM schema_migrations WHERE version = 6').get()).toEqual({
				name: 'inbound journal restart envelope (engine)'
			})
			// Later migrations still ran, through the latest journal migration (v11).
			expect(
				(db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as { version: number }).version
			).toBeGreaterThanOrEqual(11)
			// The indexes they leave: v10's chat guard and v11's account binding; v11
			// drops the row-level retry index v7 built (the claim reads the chat index).
			const indexes = (
				db
					.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'inbound_decrypt_journal'")
					.all() as {
					name: string
				}[]
			).map(index => index.name)
			expect(indexes).toEqual(
				expect.arrayContaining(['inbound_decrypt_journal_chat_v3_idx', 'inbound_decrypt_journal_account_idx'])
			)
			expect(indexes).not.toContain('inbound_decrypt_journal_retry_idx')
			// The pre-existing row and its envelope survive; a pre-existing atomic flag is kept.
			expect(
				db.prepare('SELECT stanza_json, atomic_commit FROM inbound_decrypt_journal WHERE journal_key = ?').get('k1')
			).toEqual({ stanza_json: '{"tag":"m"}', atomic_commit: atomicColumn ? 1 : 0 })
		})
	})
}
