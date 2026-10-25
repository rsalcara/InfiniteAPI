import { realpathSync } from 'fs'
import { resolve } from 'path'
import type { BinaryNode } from '../../WABinary'
import { BufferJSON } from '../generics'
import {
	type InboundDecryptJournal,
	type InboundDecryptJournalClaimCharge,
	type InboundDecryptJournalConversationDetach,
	type InboundDecryptJournalConversationJoin,
	type InboundDecryptJournalEntry,
	type InboundDecryptJournalPending,
	inboundJournalDeclaredLid,
	inboundJournalSourceChat,
	parseInboundJournalEnvelope
} from '../inbound-decrypt-journal'
import type { SqliteDbLike, SqliteStatementLike } from './types'

// SQL twin of `inboundJournalSourceChat`: the envelope's recipient for self-sync
// copies, its `from` for group/broadcast stanzas (identified by a participant),
// otherwise chat_jid. decode-wa-message stages chat_jid with that same source
// chat (the group, not the member, for group/broadcast children), so a row whose
// envelope is unreadable still resolves to its conversation. Self-sync rows
// staged before that rule stored the Signal sender (our own JID); with a corrupt
// envelope such a row can only resolve to our own chat.
const fromSql = "json_extract(stanza_json, '$.attrs.from')"
const sourceChatSql = `COALESCE(CASE WHEN json_valid(stanza_json) THEN CASE WHEN json_type(stanza_json, '$.attrs.recipient') = 'text' AND instr(json_extract(stanza_json, '$.attrs.recipient'), '@') > 1 THEN json_extract(stanza_json, '$.attrs.recipient') WHEN json_type(stanza_json, '$.attrs.participant') = 'text' AND json_type(stanza_json, '$.attrs.from') = 'text' AND (substr(${fromSql}, -5) = '@g.us' OR substr(${fromSql}, -10) = '@broadcast') THEN ${fromSql} END END, chat_jid)`
const sourceUserSql = `CASE WHEN instr(${sourceChatSql}, ':') > 0 THEN substr(${sourceChatSql}, 1, instr(${sourceChatSql}, ':') - 1) ELSE substr(${sourceChatSql}, 1, instr(${sourceChatSql}, '@') - 1) END`
export const INBOUND_JOURNAL_CHAT_SQL = `CASE WHEN instr(${sourceChatSql}, '@') > 0 THEN (CASE WHEN instr(${sourceUserSql}, '_') > 0 THEN substr(${sourceUserSql}, 1, instr(${sourceUserSql}, '_') - 1) ELSE ${sourceUserSql} END) || (CASE WHEN substr(${sourceChatSql}, instr(${sourceChatSql}, '@')) = '@c.us' THEN '@s.whatsapp.net' ELSE substr(${sourceChatSql}, instr(${sourceChatSql}, '@')) END) ELSE ${sourceChatSql} END`
/** Superseded chat-guard indexes (v1 sender-keyed, v2 without the time bound); dropped on upgrade. */
export const INBOUND_JOURNAL_LEGACY_CHAT_INDEXES = [
	'inbound_decrypt_journal_chat_idx',
	'inbound_decrypt_journal_chat_v2_idx'
] as const
/**
 * The write time follows the chat expression, so the live guard seeks straight
 * to the rows of one source chat inside its window; the older-row lookup of
 * recovery reads one source chat through it. Rows that are released or
 * excluded (`guard_released <> 0`) are not in this partial index.
 */
export const INBOUND_JOURNAL_CHAT_INDEX_SQL = `CREATE INDEX IF NOT EXISTS inbound_decrypt_journal_chat_v3_idx ON inbound_decrypt_journal (${INBOUND_JOURNAL_CHAT_SQL}, create_time_ms, journal_key) WHERE stanza_json IS NOT NULL AND atomic_commit = 1 AND guard_released = 0`
const conversationSql = (withConversationColumn: boolean) =>
	withConversationColumn ? `COALESCE(conversation_jid, ${INBOUND_JOURNAL_CHAT_SQL})` : INBOUND_JOURNAL_CHAT_SQL
/**
 * Conversation key of a row: `conversation_jid` when set (the LID its writer
 * stored, see `InboundDecryptJournalEntry.conversationJid` and
 * `inboundJournalDeclaredLid`; rows that a round-10 build merged carry the LID it
 * merged them under), otherwise its source chat. The claim takes the keys that a
 * join recorded together ({@link INBOUND_JOURNAL_CONVERSATION_JOIN_TABLE_SQL}) as
 * one conversation.
 */
export const INBOUND_JOURNAL_CONVERSATION_SQL = conversationSql(true)
/**
 * Conversation joins: each `member` key is claimed with the conversation
 * `conversation`. The table is flat (a `conversation` is never a `member`), so
 * one lookup resolves a key, and one conversation has at most
 * {@link MAX_CONVERSATION_KEYS} keys including its own. A join writes here only,
 * never a journal row, so its cost does not grow with the joined backlogs.
 * Every join here was checked by recovery against the local mapping (see
 * `InboundDecryptJournal.mergePendingConversation`); the joins of earlier builds
 * live in {@link INBOUND_JOURNAL_UNCHECKED_JOIN_TABLE} and are never read.
 */
export const INBOUND_JOURNAL_CONVERSATION_JOIN_TABLE_SQL =
	'CREATE TABLE IF NOT EXISTS inbound_decrypt_journal_conversation_join_v2 (member TEXT PRIMARY KEY NOT NULL, conversation TEXT NOT NULL) WITHOUT ROWID'
export const INBOUND_JOURNAL_CONVERSATION_JOIN_INDEX_SQL =
	'CREATE INDEX IF NOT EXISTS inbound_decrypt_journal_conversation_join_v2_idx ON inbound_decrypt_journal_conversation_join_v2 (conversation)'
const CONVERSATION_JOIN_TABLE = 'inbound_decrypt_journal_conversation_join_v2'
/**
 * Join table of the builds before axolotl.db v14, which joined through an older
 * row's stored conversation without checking it against the local mapping, so a
 * row that falsely declared another peer's LID could join that peer's rows with
 * its own chat. This build never reads it; the upgrade keeps it, empty, because
 * the auth-key clear of those builds deletes from it.
 */
export const INBOUND_JOURNAL_UNCHECKED_JOIN_TABLE = 'inbound_decrypt_journal_conversation_join'
/** Keys of one joined conversation, its own included: the PN, LID and hosted forms of a peer, with room to spare. */
const MAX_CONVERSATION_KEYS = 16
/**
 * The kind and user of a conversation key (`user@server`, device and agent
 * stripped): `pn` for `s.whatsapp.net`, `c.us` and `hosted`, `lid` for `lid` and
 * `hosted.lid`, otherwise the server. A peer's PN-addressed forms share its phone
 * number and its LID-addressed forms its LID user, so two keys of one kind and
 * different users are never forms of one identity.
 */
const peerKeyOf = (key: string) => {
	const at = key.indexOf('@')
	const server = at < 0 ? '' : key.slice(at + 1)
	const user = (at < 0 ? key : key.slice(0, at)).split(':')[0]!.split('_')[0]!
	const kind =
		server === 'lid' || server === 'hosted.lid'
			? 'lid'
			: server === 's.whatsapp.net' || server === 'c.us' || server === 'hosted'
				? 'pn'
				: server
	return { kind, user }
}

/**
 * The claim's index: one conversation's pending rows in insertion order (an
 * index entry ends with the rowid), so the claim takes each conversation's head
 * and prefix without sorting its backlog.
 */
export const INBOUND_JOURNAL_CONVERSATION_INDEX_SQL = `CREATE INDEX IF NOT EXISTS inbound_decrypt_journal_conversation_idx ON inbound_decrypt_journal (${INBOUND_JOURNAL_CONVERSATION_SQL}) WHERE stanza_json IS NOT NULL AND atomic_commit = 1 AND guard_released = 0`
/** Pending rows by account binding, for {@link InboundDecryptJournalBackend.bindAccount}. */
export const INBOUND_JOURNAL_ACCOUNT_INDEX_SQL =
	'CREATE INDEX IF NOT EXISTS inbound_decrypt_journal_account_idx ON inbound_decrypt_journal (account_key) WHERE stanza_json IS NOT NULL AND atomic_commit = 1 AND guard_released = 0'
/** Row-level retry order index of v7; the claim rotates conversations by their oldest row instead (v11 drops it). */
export const INBOUND_JOURNAL_LEGACY_RETRY_INDEX = 'inbound_decrypt_journal_retry_idx'
/**
 * A pending row blocks newer live stanzas of its chat only for this long after
 * it was written. The row, its plaintext and its recovery replay are kept; only
 * the live NACK barrier expires, so one envelope that never completes cannot
 * silence a chat. The lookup is bounded on both sides: a row dated after
 * `now + window` (the wall clock moved back) does not defer anything, so a row
 * defers live work at most until one window after its own write time.
 */
export const INBOUND_JOURNAL_ORDER_GUARD_WINDOW_MS = 5 * 60_000
/** `guard_released` values: still pending, released after a confirmed CIPHERTEXT outcome, excluded by account binding. */
export const INBOUND_JOURNAL_ROW_PENDING = 0
export const INBOUND_JOURNAL_ROW_RELEASED = 1
export const INBOUND_JOURNAL_ROW_OTHER_ACCOUNT = 2

const pendingSql = (withGuardColumn: boolean) =>
	`stanza_json IS NOT NULL AND atomic_commit = 1${withGuardColumn ? ' AND guard_released = 0' : ''}`
/**
 * Plaintext by key (a primary-key seek), never from a row the binding excluded.
 * For an account (the parameter is NULL when it is unknown) the committed
 * lookup, which answers before any Signal decrypt, reads only rows bound to it;
 * the fallback read after a failed decrypt also reads rows without an account
 * that are not pending (develop, ordered or released rows, read as develop
 * reads them): a pending row without an account is one the binding excludes.
 */
const readSql = (committedOnly: boolean, withGuardColumn: boolean, forAccount: boolean) =>
	`SELECT plaintext FROM inbound_decrypt_journal WHERE journal_key = ?${committedOnly ? ' AND atomic_commit = 1' : ''}` +
	(withGuardColumn ? ` AND guard_released <> ${INBOUND_JOURNAL_ROW_OTHER_ACCOUNT}` : '') +
	(forAccount
		? committedOnly
			? ' AND account_key = ?'
			: ` AND (account_key = ? OR (account_key IS NULL AND NOT (${pendingSql(true)})))`
		: '')
/**
 * Row caps are SQL literals, never bound: a bound `LIMIT ?` made SQLite prepare
 * these long statements again on every call (about 0.5-1 ms per lookup in both
 * drivers, against microseconds with a literal). Callers iterate and stop at
 * their own smaller bound.
 */
const MAX_EXCLUDED_KEYS = 4096
const LOOKUP_ROW_CAP = MAX_EXCLUDED_KEYS + 1
const CLAIM_ROW_CAP = 4096
const LIST_ROW_CAP = 256
const pendingChatSql = (withGuardColumn: boolean) =>
	`SELECT journal_key FROM inbound_decrypt_journal WHERE ${pendingSql(withGuardColumn)} AND (${INBOUND_JOURNAL_CHAT_SQL}) = ? AND create_time_ms >= ? AND create_time_ms <= ? LIMIT ${LOOKUP_ROW_CAP}`
/** The exact live-guard lookup on an upgraded schema (chat, since, until). */
export const INBOUND_JOURNAL_PENDING_CHAT_SQL = pendingChatSql(true)
// Insertion order is the rowid: the app reads its stanza queue `ORDER BY _id`.
const claimHeadsSql = (withGuardColumn: boolean, withConversationColumn: boolean) => {
	const conversation = conversationSql(withConversationColumn)
	return `SELECT h.conversation AS conversation, h.head_rid AS head_rid, j.retry_attempts AS retry_attempts, j.last_attempt_ms AS last_attempt_ms FROM (SELECT (${conversation}) AS conversation, MIN(rowid) AS head_rid FROM inbound_decrypt_journal WHERE ${pendingSql(withGuardColumn)} AND (${conversation}) IS NOT NULL GROUP BY (${conversation}) UNION ALL SELECT NULL, rowid FROM inbound_decrypt_journal WHERE ${pendingSql(withGuardColumn)} AND (${conversation}) IS NULL) h JOIN inbound_decrypt_journal j ON j.rowid = h.head_rid ORDER BY j.retry_attempts, j.last_attempt_ms, h.head_rid`
}

const claimColumns =
	'journal_key, stanza_json, sender_jid, create_time_ms, rowid AS sequence, retry_attempts, last_attempt_ms'
const claimKeySql = (withGuardColumn: boolean, withConversationColumn: boolean) =>
	`SELECT ${claimColumns}, (${INBOUND_JOURNAL_CHAT_SQL}) AS chat_jid FROM inbound_decrypt_journal WHERE ${pendingSql(withGuardColumn)} AND (${conversationSql(withConversationColumn)}) = ?`
const claimChatSql = (withGuardColumn: boolean, withConversationColumn: boolean) =>
	`${claimKeySql(withGuardColumn, withConversationColumn)} ORDER BY rowid LIMIT ${CLAIM_ROW_CAP}`
/**
 * The pending rows of `keys` conversation keys in insertion order: one index range
 * per key, merged by SQLite (`MERGE (UNION ALL)`) without sorting, so reading a
 * prefix stops after the prefix whatever the keys' backlogs.
 */
const claimJoinedSql = (keys: number) =>
	`${Array.from({ length: keys }, () => claimKeySql(true, true)).join(' UNION ALL ')} ORDER BY sequence LIMIT ${CLAIM_ROW_CAP}`
const claimRowSql = (withGuardColumn: boolean) =>
	`SELECT ${claimColumns}, NULL AS chat_jid FROM inbound_decrypt_journal WHERE rowid = ? AND ${pendingSql(withGuardColumn)}`
/**
 * Claim, step 1: one head per conversation key with pending rows (its oldest row
 * in insertion order), ordered by the head's retry state, then insertion order.
 * Keys a join recorded together then count as one conversation, whose head is
 * the oldest of their heads. A row without a resolvable conversation has no
 * order to keep and is its own head.
 */
export const INBOUND_JOURNAL_CLAIM_HEADS_SQL = claimHeadsSql(true, true)
/** Claim, step 2 (conversation): the oldest pending rows of one conversation key in insertion order. */
export const INBOUND_JOURNAL_CLAIM_CHAT_SQL = claimChatSql(true, true)
/**
 * Claim, step 2 (joined conversation, here of two keys): their pending rows in
 * insertion order. Named apart from the single-key `INBOUND_JOURNAL_CLAIM_*`
 * statements, which take one conversation key.
 */
export const INBOUND_JOURNAL_JOINED_CLAIM_SQL = claimJoinedSql(2)
// Every pending row of one source chat in the guard index range; the excluded keys are a JSON array.
const oldestChatSql = (withGuardColumn: boolean) =>
	`SELECT MIN(rowid) AS sequence FROM inbound_decrypt_journal WHERE ${pendingSql(withGuardColumn)} AND (${INBOUND_JOURNAL_CHAT_SQL}) = ? AND journal_key NOT IN (SELECT value FROM json_each(?))`

/** Journal-only, idempotent upgrade shared by both SQLite auth adapters. */
export const upgradeInboundJournalChatGuard = (db: SqliteDbLike): void => {
	const columns = db.prepare('PRAGMA table_info(inbound_decrypt_journal)').all() as Array<{ name: string }>
	if (!columns.some(column => column.name === 'guard_released'))
		db.exec('ALTER TABLE inbound_decrypt_journal ADD COLUMN guard_released INTEGER NOT NULL DEFAULT 0')
	for (const index of INBOUND_JOURNAL_LEGACY_CHAT_INDEXES) db.exec(`DROP INDEX IF EXISTS ${index}`)
	db.exec(INBOUND_JOURNAL_CHAT_INDEX_SQL)
}

/**
 * Latest journal-only schema, idempotent (multi-db axolotl.db v11 to v14, which
 * all run it; single-db on every open): the chat guard above, the account
 * binding column with its pending index, no row-level retry index, the
 * conversation column with the claim's conversation index, and the checked
 * conversation join table. The unchecked join table of earlier builds is kept
 * for their auth-key clear and emptied. Callers run it inside one write
 * transaction so the column checks and the ALTERs cannot interleave with
 * another connection.
 */
export const upgradeInboundJournalSchema = (db: SqliteDbLike): void => {
	upgradeInboundJournalChatGuard(db)
	const columns = db.prepare('PRAGMA table_info(inbound_decrypt_journal)').all() as Array<{ name: string }>
	if (!columns.some(column => column.name === 'account_key'))
		db.exec('ALTER TABLE inbound_decrypt_journal ADD COLUMN account_key TEXT')
	db.exec(INBOUND_JOURNAL_ACCOUNT_INDEX_SQL)
	db.exec(`DROP INDEX IF EXISTS ${INBOUND_JOURNAL_LEGACY_RETRY_INDEX}`)
	if (!columns.some(column => column.name === 'conversation_jid'))
		db.exec('ALTER TABLE inbound_decrypt_journal ADD COLUMN conversation_jid TEXT')
	db.exec(INBOUND_JOURNAL_CONVERSATION_INDEX_SQL)
	db.exec(
		`CREATE TABLE IF NOT EXISTS ${INBOUND_JOURNAL_UNCHECKED_JOIN_TABLE} (member TEXT PRIMARY KEY NOT NULL, conversation TEXT NOT NULL) WITHOUT ROWID`
	)
	db.exec(`DELETE FROM ${INBOUND_JOURNAL_UNCHECKED_JOIN_TABLE}`)
	db.exec(INBOUND_JOURNAL_CONVERSATION_JOIN_TABLE_SQL)
	db.exec(INBOUND_JOURNAL_CONVERSATION_JOIN_INDEX_SQL)
}

type ClaimedRow = {
	journal_key: string
	stanza_json: string
	chat_jid: string | null
	sender_jid: string | null
	create_time_ms: number | bigint
	sequence?: number | bigint
	retry_attempts?: number | bigint
	last_attempt_ms?: number | bigint
	conversation?: string
	charge?: InboundDecryptJournalClaimCharge
}

type ClaimHead = {
	conversation: string | null
	head_rid: number | bigint
	retry_attempts: number | bigint
	last_attempt_ms: number | bigint
}

const byRetryState = (a: ClaimHead, b: ClaimHead) =>
	Number(a.retry_attempts) - Number(b.retry_attempts) ||
	Number(a.last_attempt_ms) - Number(b.last_attempt_ms) ||
	Number(a.head_rid) - Number(b.head_rid)

/**
 * Charge times are strictly increasing in this process, so two claims of this
 * process never charge a row with the same `(retry_attempts, last_attempt_ms)`
 * pair and a refund's compare-and-set only matches the claim it belongs to.
 */
let lastChargedAtMs = 0
const nextChargeTime = () => (lastChargedAtMs = Math.max(Date.now(), lastChargedAtMs + 1))

/** Reads at most `count` rows and closes the cursor (`return()` resets the statement). */
const takeRows = <T>(rows: Iterator<unknown>, count: number): T[] => {
	const taken: T[] = []
	try {
		while (taken.length < count) {
			const next = rows.next()
			if (next.done) break
			taken.push(next.value as T)
		}
	} finally {
		rows.return?.()
	}

	return taken
}

/** Persisted identity of a row, returned whether or not its envelope can be used. */
const rowIdentity = (row: ClaimedRow) => ({
	key: row.journal_key,
	chatJid: row.chat_jid ?? undefined,
	senderJid: row.sender_jid ?? undefined,
	createTimeMs: Number(row.create_time_ms),
	...(row.sequence === undefined ? {} : { sequence: Number(row.sequence) })
})

/**
 * Database a journal object stands for, for the process-wide in-flight registry:
 * the main database file as SQLite reports it, resolved to its real path (the
 * file exists once SQLite opened it; if it cannot be resolved, the absolute
 * path), or the connection itself for an in-memory or temporary database. On
 * Windows the native real path follows junctions and symbolic links and spells
 * every component as it is on disk (8.3 short names included), and the result
 * is lower-cased: a directory with per-directory case sensitivity could then
 * share one registry between two files differing only by case, which only
 * holds their rows longer, never replays one concurrently. On other platforms
 * the case of a path on a case-insensitive volume is kept as resolved.
 */
const storageScopeOf = (db: SqliteDbLike): object | string => {
	const databases = db.prepare('PRAGMA database_list').all() as Array<{ name: string; file?: string | null }>
	const file = databases.find(database => database.name === 'main')?.file
	if (!file) return db
	let path: string
	try {
		path = realpathSync.native(file)
	} catch {
		path = resolve(file)
	}

	return `sqlite:${process.platform === 'win32' ? path.toLowerCase() : path}`
}

/**
 * Engine plaintext journal in the auth database (multi-db migrations v5-v14).
 * Adapter committers write and mark atomic rows on the same connection and in
 * the same transaction as their Signal mutations. Plain put() remains an
 * ordered-write surface; its rows do not prove an atomic Signal commit.
 * Confirmed rows are removed by receive cleanup. Pending envelopes are never
 * age-pruned; rows that only an exact-cipher server redelivery can use (legacy
 * rows without envelopes, ordered rows, released rows) and rows the account
 * binding excluded follow the retention prune.
 */
export class InboundDecryptJournalBackend implements InboundDecryptJournal {
	private readonly stmts: {
		upsert: SqliteStatementLike
		select: SqliteStatementLike
		remove: SqliteStatementLike
		prune: SqliteStatementLike
		pending: SqliteStatementLike
		committed: SqliteStatementLike
		markCommitted: SqliteStatementLike
		pendingChat: SqliteStatementLike
		oldestChat: SqliteStatementLike
		releaseGuard?: SqliteStatementLike
		selectForAccount?: SqliteStatementLike
		committedForAccount?: SqliteStatementLike
	}

	/** The account of the last {@link bindAccount}: reads without an explicit account answer for it. */
	private boundAccountKey?: string
	private readonly hasAccountColumn: boolean
	private readonly hasConversationColumn: boolean
	private readonly pruneConversationJoins?: () => number
	readonly storageScope: object | string
	readonly claimPending?: (limit: number) => InboundDecryptJournalPending[]
	readonly refundClaimAttempts?: (
		rows: ReadonlyArray<Pick<InboundDecryptJournalPending, 'key' | 'claimCharge'>>
	) => number
	readonly pendingConversationKeys?: (sequences: readonly number[]) => Array<string | undefined>
	readonly mergePendingConversation?: (joins: readonly InboundDecryptJournalConversationJoin[]) => boolean[]
	readonly detachPendingConversation?: (rows: readonly InboundDecryptJournalConversationDetach[]) => number
	readonly bindAccount?: (accountKey: string) => number

	constructor(db: SqliteDbLike) {
		// Read-only legacy backends keep listPending and the bounded guard without schema writes.
		const columns = db.prepare('PRAGMA table_info(inbound_decrypt_journal)').all() as Array<{ name: string }>
		const hasColumn = (name: string) => columns.some(column => column.name === name)
		const hasGuardColumn = hasColumn('guard_released')
		this.hasAccountColumn = hasColumn('account_key')
		this.hasConversationColumn = hasColumn('conversation_jid')
		const hasJoins =
			hasGuardColumn &&
			this.hasConversationColumn &&
			!!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(CONVERSATION_JOIN_TABLE)
		this.storageScope = storageScopeOf(db)
		const upsertColumns =
			(this.hasAccountColumn ? ', account_key' : '') + (this.hasConversationColumn ? ', conversation_jid' : '')
		const upsertValues = (this.hasAccountColumn ? ', ?' : '') + (this.hasConversationColumn ? ', ?' : '')
		const upsertUpdates =
			(this.hasAccountColumn
				? ', account_key = COALESCE(excluded.account_key, inbound_decrypt_journal.account_key)'
				: '') +
			// A stored conversation outlives a rewrite of the same row; a row without one
			// (never set, or detached) takes the rewrite's.
			(this.hasConversationColumn
				? ', conversation_jid = COALESCE(inbound_decrypt_journal.conversation_jid, excluded.conversation_jid)'
				: '')
		this.stmts = {
			upsert: db.prepare(
				`INSERT INTO inbound_decrypt_journal (journal_key, stanza_id, chat_jid, sender_jid, e2e_type, plaintext, create_time_ms, stanza_json${upsertColumns}) ` +
					`VALUES (?, ?, ?, ?, ?, ?, ?, ?${upsertValues}) ` +
					`ON CONFLICT(journal_key) DO UPDATE SET atomic_commit = 0, plaintext = excluded.plaintext, create_time_ms = excluded.create_time_ms, stanza_json = COALESCE(excluded.stanza_json, inbound_decrypt_journal.stanza_json)${upsertUpdates}`
			),
			select: db.prepare(readSql(false, hasGuardColumn, false)),
			remove: db.prepare('DELETE FROM inbound_decrypt_journal WHERE journal_key = ?'),
			// Only rows no local replay can use: no envelope, ordered (not committed with
			// their Signal state, so never claimed and never guarding), released, or
			// excluded by the account binding (never replayed nor read). Pending atomic
			// envelopes are kept.
			prune: db.prepare(
				`DELETE FROM inbound_decrypt_journal WHERE create_time_ms < ? AND (stanza_json IS NULL OR atomic_commit = 0${hasGuardColumn ? ` OR guard_released IN (${INBOUND_JOURNAL_ROW_RELEASED}, ${INBOUND_JOURNAL_ROW_OTHER_ACCOUNT})` : ''})`
			),
			pending: db.prepare(
				`SELECT journal_key, stanza_json, (${INBOUND_JOURNAL_CHAT_SQL}) AS chat_jid, sender_jid, create_time_ms FROM inbound_decrypt_journal WHERE journal_key > ? AND ${pendingSql(hasGuardColumn)} ORDER BY journal_key LIMIT ${LIST_ROW_CAP}`
			),
			committed: db.prepare(readSql(true, hasGuardColumn, false)),
			markCommitted: db.prepare('UPDATE inbound_decrypt_journal SET atomic_commit = 1 WHERE journal_key = ?'),
			pendingChat: db.prepare(pendingChatSql(hasGuardColumn)),
			oldestChat: db.prepare(oldestChatSql(hasGuardColumn)),
			...(hasGuardColumn
				? {
						releaseGuard: db.prepare(
							`UPDATE inbound_decrypt_journal SET guard_released = ${INBOUND_JOURNAL_ROW_RELEASED} WHERE journal_key = ? AND atomic_commit = 1 AND guard_released = ${INBOUND_JOURNAL_ROW_PENDING}`
						)
					}
				: {}),
			...(hasGuardColumn && this.hasAccountColumn
				? {
						selectForAccount: db.prepare(readSql(false, true, true)),
						committedForAccount: db.prepare(readSql(true, true, true))
					}
				: {})
		}
		if (hasGuardColumn && this.hasAccountColumn) {
			// One branch per excluded account range (NULL account_key is "written before
			// the binding"), each a seek on the pending account index: every branch's WHERE
			// implies that partial index's predicate, so released and excluded rows are
			// never read. A single `IS NULL OR < OR >` WHERE let the planner pick a full scan
			// of another pending index of the same predicate (the conversation index), which
			// reads every pending row on each binding (sqlite-planner-statistics.test.ts).
			const exclude = db.prepare(
				`UPDATE inbound_decrypt_journal SET guard_released = ${INBOUND_JOURNAL_ROW_OTHER_ACCOUNT} WHERE rowid IN (` +
					`SELECT rowid FROM inbound_decrypt_journal WHERE ${pendingSql(true)} AND account_key IS NULL UNION ALL ` +
					`SELECT rowid FROM inbound_decrypt_journal WHERE ${pendingSql(true)} AND account_key < ? UNION ALL ` +
					`SELECT rowid FROM inbound_decrypt_journal WHERE ${pendingSql(true)} AND account_key > ?)`
			)
			const bind = db.transaction((accountKey: string) => exclude.run(accountKey, accountKey).changes)
			this.bindAccount = accountKey => {
				if (!accountKey) throw new Error('inbound journal account binding requires an account key')
				// Set before the exclusion: if it fails, reads still answer only this account.
				this.boundAccountKey = accountKey
				return bind.immediate(accountKey)
			}
		}

		// Conversation joins: one flat lookup resolves a key, and a join or a detach
		// writes a bounded number of rows, never a backlog.
		const joins = hasJoins
			? {
					all: db.prepare(`SELECT member, conversation FROM ${CONVERSATION_JOIN_TABLE}`),
					conversationOf: db.prepare(`SELECT conversation FROM ${CONVERSATION_JOIN_TABLE} WHERE member = ?`),
					members: db.prepare(`SELECT member FROM ${CONVERSATION_JOIN_TABLE} WHERE conversation = ?`),
					roots: db.prepare(`SELECT DISTINCT conversation FROM ${CONVERSATION_JOIN_TABLE}`),
					repoint: db.prepare(`UPDATE ${CONVERSATION_JOIN_TABLE} SET conversation = ? WHERE conversation = ?`),
					add: db.prepare(
						`INSERT INTO ${CONVERSATION_JOIN_TABLE} (member, conversation) VALUES (?, ?) ON CONFLICT(member) DO UPDATE SET conversation = excluded.conversation`
					),
					drop: db.prepare(`DELETE FROM ${CONVERSATION_JOIN_TABLE} WHERE conversation = ?`)
				}
			: undefined
		if (joins) {
			const keyOfRow = db.prepare(
				`SELECT (${INBOUND_JOURNAL_CONVERSATION_SQL}) AS conversation FROM inbound_decrypt_journal WHERE rowid = ? AND ${pendingSql(true)}`
			)
			const pendingKey = db.prepare(
				`SELECT 1 FROM inbound_decrypt_journal WHERE ${pendingSql(true)} AND (${INBOUND_JOURNAL_CONVERSATION_SQL}) = ? LIMIT 1`
			)
			const detach = db.prepare(
				`UPDATE inbound_decrypt_journal SET conversation_jid = NULL WHERE rowid = ? AND conversation_jid = ? AND ${pendingSql(true)}`
			)
			const conversationOf = (key: string) =>
				(joins.conversationOf.get(key) as { conversation: string } | undefined)?.conversation ?? key
			const membersOf = (conversation: string) =>
				(joins.members.all(conversation) as Array<{ member: string }>).map(row => row.member)
			/** Joins two conversations under the one with more keys; false when the result would exceed the bound. */
			const join = (a: string, b: string) => {
				const left = conversationOf(a)
				const right = conversationOf(b)
				if (left === right) return true
				const leftMembers = membersOf(left)
				const rightMembers = membersOf(right)
				if (2 + leftMembers.length + rightMembers.length > MAX_CONVERSATION_KEYS) return false
				const [kept, joined] = leftMembers.length >= rightMembers.length ? [left, right] : [right, left]
				joins.repoint.run(kept, joined)
				joins.add.run(joined, kept)
				return true
			}

			const keyOf = (sequence: number) =>
				(keyOfRow.get(sequence) as { conversation: string | null } | undefined)?.conversation ?? undefined
			this.pendingConversationKeys = sequences => {
				if (sequences.length > 2 * CLAIM_ROW_CAP) {
					throw new Error(`inbound journal conversation key lookup takes at most ${2 * CLAIM_ROW_CAP} rows`)
				}

				return sequences.map(keyOf)
			}

			const joinAll = db.transaction((requests: readonly InboundDecryptJournalConversationJoin[]) => {
				const resolved = requests.map(request => {
					// A listed row still pending under another key than the caller checked is not joined.
					let changed = false
					const keys = new Set<string>()
					request.sequences.forEach((sequence, index) => {
						const key = keyOf(sequence)
						if (!key) return
						if (request.keys && request.keys[index] !== key) changed = true
						else keys.add(key)
					})
					return { conversation: request.conversation, keys: [...keys], changed }
				})
				// Read before any join of this call: a later request may find joined what an
				// earlier request of the same call joined.
				const separate = resolved.map(({ conversation, keys }) => {
					const own = conversationOf(conversation)
					return keys.some(key => conversationOf(key) !== own)
				})
				for (const { conversation, keys } of resolved) for (const key of keys) join(conversation, key)
				return resolved.map(({ conversation, keys, changed }, index) => {
					const own = conversationOf(conversation)
					return !changed && separate[index]! && keys.every(key => conversationOf(key) === own)
				})
			})
			this.mergePendingConversation = requests => {
				if (
					requests.length > CLAIM_ROW_CAP ||
					requests.some(
						request =>
							!request.conversation ||
							request.sequences.length > MAX_CONVERSATION_KEYS ||
							(request.keys !== undefined && request.keys.length !== request.sequences.length)
					)
				) {
					throw new Error(
						`inbound journal conversation join takes at most ${CLAIM_ROW_CAP} requests, each a conversation and at most ${MAX_CONVERSATION_KEYS} rows (with one checked key per row when keys are given)`
					)
				}

				return requests.length ? joinAll.immediate(requests) : []
			}

			/**
			 * Separates a row's chat from the group of the LID recovery rejected for it,
			 * rewriting at most that group's 15 join rows. `keys` are the keys recovery
			 * accepts for the chat. A key of the group leaves with the chat when it is one of them (same
			 * kind and user), or when it can be another key of the chat: it is not a form
			 * of the LID's own user, and the chat has no accepted key of its kind (PN or
			 * LID). Every other key stays with the LID: another form of its user, or a PN
			 * (or LID) of another user than the chat's, which cannot be the chat's. Each
			 * part keeps its joins: the old root heads its own part, the LID heads its part
			 * otherwise, and the chat's part is otherwise headed by its first key in
			 * `keys` order. A part of one key has no join.
			 */
			const ungroup = (rejected: string, keys: readonly string[]) => {
				const chatKeys = keys.filter(key => key !== rejected).map(peerKeyOf)
				if (!chatKeys.length) return
				const root = conversationOf(rejected)
				const group = [root, ...membersOf(root)]
				const lid = peerKeyOf(rejected)
				const ofChat = (key: string) => {
					if (key === rejected) return false
					const { kind, user } = peerKeyOf(key)
					if (chatKeys.some(chat => chat.kind === kind && chat.user === user)) return true
					if (kind === lid.kind && user === lid.user) return false
					return !chatKeys.some(chat => chat.kind === kind)
				}

				const moved = group.filter(ofChat)
				if (!moved.length) return
				const kept = group.filter(key => !moved.includes(key))
				joins.drop.run(root)
				const headOf = (part: string[]) => {
					if (part.includes(root)) return root
					if (part === kept) return rejected
					return keys.find(key => part.includes(key)) ?? part[0]!
				}

				for (const part of [kept, moved]) {
					const head = headOf(part)
					for (const key of part) if (key !== head) joins.add.run(key, head)
				}
			}

			const detachAll = db.transaction((rows: readonly InboundDecryptJournalConversationDetach[]) => {
				let detached = 0
				for (const row of rows) {
					detached += Number(detach.run(row.sequence, row.conversation).changes)
					if (row.keys?.length) ungroup(row.conversation, row.keys)
				}

				return detached
			})
			this.detachPendingConversation = rows => {
				if (rows.length > CLAIM_ROW_CAP || rows.some(row => (row.keys?.length ?? 0) > MAX_CONVERSATION_KEYS)) {
					throw new Error(
						`inbound journal conversation detach takes at most ${CLAIM_ROW_CAP} rows, each with at most ${MAX_CONVERSATION_KEYS} keys`
					)
				}

				return rows.length ? detachAll.immediate(rows) : 0
			}

			// A join stays while any of its keys has a pending row (released, excluded,
			// retired and detached rows are not pending); then the prune drops it.
			const pruneJoins = db.transaction(() => {
				let dropped = 0
				for (const { conversation } of joins.roots.all() as Array<{ conversation: string }>) {
					const keys = [conversation, ...membersOf(conversation)]
					if (!keys.some(key => pendingKey.get(key))) dropped += Number(joins.drop.run(conversation).changes)
				}

				return dropped
			})
			this.pruneConversationJoins = () => pruneJoins.immediate()
		}

		if (hasColumn('retry_attempts') && hasColumn('last_attempt_ms')) {
			const heads = db.prepare(claimHeadsSql(hasGuardColumn, this.hasConversationColumn))
			const chatRows = db.prepare(claimChatSql(hasGuardColumn, this.hasConversationColumn))
			const joinedRows = new Map<number, SqliteStatementLike>()
			const rowsOfKeys = (keys: readonly string[]) => {
				if (keys.length === 1) return chatRows.iterate(keys[0])
				let statement = joinedRows.get(keys.length)
				if (!statement) {
					statement = db.prepare(claimJoinedSql(keys.length))
					joinedRows.set(keys.length, statement)
				}

				return statement.iterate(...keys)
			}

			const singleRow = db.prepare(claimRowSql(hasGuardColumn))
			const attempt = db.prepare(
				'UPDATE inbound_decrypt_journal SET retry_attempts = retry_attempts + 1, last_attempt_ms = ? WHERE journal_key = ? AND atomic_commit = 1'
			)
			const claim = db.transaction((limit: number) => {
				let ordered = heads.all() as ClaimHead[]
				const keysOf = new Map<string, string[]>()
				if (joins) {
					const conversationOf = new Map<string, string>()
					for (const { member, conversation } of joins.all.all() as Array<{ member: string; conversation: string }>) {
						conversationOf.set(member, conversation)
						const keys = keysOf.get(conversation) ?? [conversation]
						keys.push(member)
						keysOf.set(conversation, keys)
					}

					if (conversationOf.size) {
						// Joined keys are one conversation, headed by the oldest of their heads.
						const loose: ClaimHead[] = []
						const joined = new Map<string, ClaimHead>()
						for (const head of ordered) {
							if (head.conversation === null) {
								loose.push(head)
								continue
							}

							const conversation = conversationOf.get(head.conversation) ?? head.conversation
							const seen = joined.get(conversation)
							if (!seen || Number(head.head_rid) < Number(seen.head_rid))
								joined.set(conversation, { ...head, conversation })
						}

						ordered = [...loose, ...joined.values()].sort(byRetryState)
					}
				}

				// Conversations rotate by their head; each contributes a prefix of its pending
				// rows in insertion order, so a newer row is never claimed without the older ones.
				const rows: ClaimedRow[] = []
				for (const head of ordered) {
					if (rows.length >= limit) break
					if (head.conversation === null) {
						rows.push(...(singleRow.all(head.head_rid) as ClaimedRow[]))
						continue
					}

					const keys = keysOf.get(head.conversation) ?? [head.conversation]
					for (const row of takeRows<ClaimedRow>(rowsOfKeys(keys), limit - rows.length)) {
						rows.push({ ...row, conversation: head.conversation })
					}
				}

				const now = nextChargeTime()
				for (const row of rows) {
					attempt.run(now, row.journal_key)
					row.charge = {
						attempts: Number(row.retry_attempts),
						lastAttemptMs: Number(row.last_attempt_ms),
						chargedAtMs: now
					}
				}

				return rows
			})
			// Compare-and-set: a row charged again since, by any claim, keeps its state.
			const refund = db.prepare(
				'UPDATE inbound_decrypt_journal SET retry_attempts = ?, last_attempt_ms = ? WHERE journal_key = ? AND retry_attempts = ? AND last_attempt_ms = ?'
			)
			const refundAll = db.transaction((charges: ReadonlyArray<[string, InboundDecryptJournalClaimCharge]>) => {
				let refunded = 0
				for (const [key, charge] of charges) {
					refunded += Number(
						refund.run(charge.attempts, charge.lastAttemptMs, key, charge.attempts + 1, charge.chargedAtMs).changes
					)
				}

				return refunded
			})
			this.refundClaimAttempts = rows => {
				// The charges travel with the rows of the claim that made them, never in this
				// object, so a late settle of an earlier socket cannot revert a newer claim.
				const charges = new Map<string, InboundDecryptJournalClaimCharge>()
				for (const row of rows) if (row.claimCharge && !charges.has(row.key)) charges.set(row.key, row.claimCharge)
				return charges.size ? refundAll.immediate([...charges]) : 0
			}

			this.claimPending = limit => {
				if (!Number.isInteger(limit) || limit <= 0) return []
				// Persist before parsing: one poisoned envelope cannot pin the retry head.
				const rows = claim.immediate(Math.min(CLAIM_ROW_CAP, limit))
				return rows.map(row => {
					// The persisted identity travels with every row, usable envelope or not.
					const identity = {
						...rowIdentity(row),
						...(row.conversation === undefined ? {} : { conversation: row.conversation }),
						...(row.charge ? { claimCharge: row.charge } : {})
					}
					try {
						const stanza = parseInboundJournalEnvelope(row.journal_key, JSON.parse(row.stanza_json, BufferJSON.reviver))
						return { ...identity, stanza }
					} catch (error) {
						return { ...identity, error }
					}
				})
			}
		}
	}

	put(entry: InboundDecryptJournalEntry): void {
		const values: unknown[] = [
			entry.key,
			entry.stanzaId,
			entry.chatJid ?? null,
			entry.senderJid ?? null,
			entry.e2eType,
			Buffer.from(entry.plaintext),
			Date.now(),
			entry.stanza ? JSON.stringify(entry.stanza, BufferJSON.replacer) : null
		]
		if (this.hasAccountColumn) values.push(entry.accountKey ?? null)
		if (this.hasConversationColumn) {
			const attrs = entry.stanza?.attrs
			const source = attrs && (entry.chatJid ?? inboundJournalSourceChat(attrs, attrs.from))
			// The writer's choice (the socket also excludes the account's own LID), else the envelope's declaration.
			const conversation =
				entry.conversationJid === undefined ? attrs && inboundJournalDeclaredLid(attrs, source) : entry.conversationJid
			values.push(conversation ?? null)
		}

		this.stmts.upsert.run(...values)
	}

	/** Only call within the same synchronous transaction as the Signal mutations. */
	putCommitted(entry: InboundDecryptJournalEntry): void {
		this.put(entry)
		this.stmts.markCommitted.run(entry.key)
	}

	getCommitted(key: string, accountKey?: string | null): Uint8Array | undefined {
		return this.read(this.stmts.committed, this.stmts.committedForAccount, key, accountKey)
	}

	/** One key's plaintext, for the reading account when one is given or bound (see `InboundDecryptJournal.get`). */
	private read(
		any: SqliteStatementLike,
		forAccount: SqliteStatementLike | undefined,
		key: string,
		accountKey: string | null | undefined
	): Uint8Array | undefined {
		const account = accountKey === undefined ? this.boundAccountKey : accountKey
		const row = (forAccount && account !== undefined ? forAccount.get(key, account) : any.get(key)) as
			| { plaintext: Uint8Array }
			| undefined
		return row ? new Uint8Array(row.plaintext) : undefined
	}

	hasPendingForChat(chatJids: readonly string[], excludeKeys: readonly string[], nowMs: number = Date.now()): boolean {
		if (chatJids.length > 16 || excludeKeys.length > MAX_EXCLUDED_KEYS) {
			throw new Error('inbound journal chat lookup bound exceeded')
		}

		const excluded = new Set(excludeKeys)
		const since = nowMs - INBOUND_JOURNAL_ORDER_GUARD_WINDOW_MS
		const until = nowMs + INBOUND_JOURNAL_ORDER_GUARD_WINDOW_MS
		for (const chat of new Set(chatJids)) {
			// Index range inside the window: N excluded rows plus one witness, no JSON parsing.
			const rows = takeRows<{ journal_key: string }>(
				this.stmts.pendingChat.iterate(chat, since, until),
				excluded.size + 1
			)
			if (rows.some(row => !excluded.has(row.journal_key))) return true
		}

		return false
	}

	oldestPendingSequenceForChat(chatJid: string, excludeKeys: readonly string[]): number | undefined {
		if (excludeKeys.length > MAX_EXCLUDED_KEYS) throw new Error('inbound journal chat lookup bound exceeded')
		const row = this.stmts.oldestChat.get(chatJid, JSON.stringify([...new Set(excludeKeys)])) as
			| { sequence: number | bigint | null }
			| undefined
		return row?.sequence === null || row?.sequence === undefined ? undefined : Number(row.sequence)
	}

	/** The envelope reached a confirmed CIPHERTEXT outcome: keep the evidence, stop blocking and replaying it. */
	releasePendingGuard(keys: string[]): void {
		if (!this.stmts.releaseGuard) return
		for (const key of keys) this.stmts.releaseGuard.run(key)
	}

	listPending(afterKey: string, limit: number): InboundDecryptJournalPending[] {
		const rows = takeRows<ClaimedRow>(this.stmts.pending.iterate(afterKey), Math.max(1, Math.min(LIST_ROW_CAP, limit)))
		return rows.map(row => {
			try {
				return { key: row.journal_key, stanza: JSON.parse(row.stanza_json, BufferJSON.reviver) as BinaryNode }
			} catch (error) {
				// One unreadable row never aborts the scan; its identity still holds its chat.
				return { ...rowIdentity(row), error }
			}
		})
	}

	get(key: string, accountKey?: string | null): Uint8Array | undefined {
		return this.read(this.stmts.select, this.stmts.selectForAccount, key, accountKey)
	}

	delete(keys: string[]): void {
		for (const key of keys) this.stmts.remove.run(key)
	}

	prune(createdBeforeMs: number): number {
		const pruned = Number(this.stmts.prune.run(createdBeforeMs).changes)
		this.pruneConversationJoins?.()
		return pruned
	}
}
