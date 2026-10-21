import type { InboundDecryptJournal, InboundDecryptJournalEntry } from '../inbound-decrypt-journal'
import type { SqliteDbLike, SqliteStatementLike } from './types'

/**
 * `axolotl.db.inbound_decrypt_journal` (engine table, migration v5): the
 * plaintext journal of {@link InboundDecryptJournal}.
 *
 * It lives in the same database file as the Signal state, so both share one
 * WAL. A journal row is committed before the session/sender-key advance it
 * protects, and WAL recovery keeps a prefix of commits, so a lost journal row
 * cannot coexist with a kept advance.
 *
 * Rows hold decrypted message bytes. They are removed once the stanza is
 * confirmed, and older rows are pruned on socket start.
 */
export class InboundDecryptJournalBackend implements InboundDecryptJournal {
	private readonly stmts: {
		upsert: SqliteStatementLike
		select: SqliteStatementLike
		remove: SqliteStatementLike
		prune: SqliteStatementLike
	}

	constructor(db: SqliteDbLike) {
		this.stmts = {
			upsert: db.prepare(
				'INSERT INTO inbound_decrypt_journal (journal_key, stanza_id, chat_jid, sender_jid, e2e_type, plaintext, create_time_ms) ' +
					'VALUES (?, ?, ?, ?, ?, ?, ?) ' +
					'ON CONFLICT(journal_key) DO UPDATE SET plaintext = excluded.plaintext, create_time_ms = excluded.create_time_ms'
			),
			select: db.prepare('SELECT plaintext FROM inbound_decrypt_journal WHERE journal_key = ?'),
			remove: db.prepare('DELETE FROM inbound_decrypt_journal WHERE journal_key = ?'),
			prune: db.prepare('DELETE FROM inbound_decrypt_journal WHERE create_time_ms < ?')
		}
	}

	put(entry: InboundDecryptJournalEntry): void {
		this.stmts.upsert.run(
			entry.key,
			entry.stanzaId,
			entry.chatJid ?? null,
			entry.senderJid ?? null,
			entry.e2eType,
			Buffer.from(entry.plaintext),
			Date.now()
		)
	}

	get(key: string): Uint8Array | undefined {
		const row = this.stmts.select.get(key) as { plaintext: Uint8Array } | undefined
		return row ? new Uint8Array(row.plaintext) : undefined
	}

	delete(keys: string[]): void {
		for (const key of keys) this.stmts.remove.run(key)
	}

	prune(createdBeforeMs: number): number {
		return this.stmts.prune.run(createdBeforeMs).changes
	}
}
