import type { GroupReceiptAggregate, GroupRecipientEvidence, WAMessageKey } from '../Types/Message'
import { isJidGroup, jidNormalizedUser } from '../WABinary'
import type { SqliteDbLike } from './multi-db-sqlite/types'

type Kind = 'delivery' | 'read' | 'played'
type Entry = {
	key: WAMessageKey
	evidence: GroupRecipientEvidence[]
	receipts: Map<string, Kind>
	incomplete?: boolean
	lids?: Set<string>
}
type KeyRow = { chat_jid: string; from_me: number; key_id: string }
type KeyCursor = [string, number, string]
/** One resumable merge step: the next key, `pending` (page budget spent, call again), or `done`. */
export type GroupAggregateKeyStep = { key: WAMessageKey } | { pending: true } | { done: true }
export type GroupAggregateKeyCursor = { next(pageBudget: number): GroupAggregateKeyStep }
/**
 * Progress of account-level (invalidation) republication: the last invalidation version whose full
 * pass completed, and the resume point an unfinished pass recorded for its version.
 */
export type GroupAggregateRepublication = { completed: number; resume?: { version: number; after: WAMessageKey } }

/** Whole-key retention bounds (durable ledgers): newest keys kept, and keys untouched for this long expire. */
export const GROUP_AGGREGATE_RETAINED_KEYS = 10_000
export const GROUP_AGGREGATE_RETENTION_MS = 7 * 86_400_000
/**
 * `recipientJids` entries one key retains across all of its evidence records. A trusted audience
 * lists the whole recipient set and every other trusted audience must equal it, so one consistent
 * key never needs more than one full audience; the bound keeps a read and a key's retention cost
 * constant. A record beyond it is refused.
 */
export const GROUP_AGGREGATE_MAX_AUDIENCE_JIDS = 4096
const MAX_EVIDENCE_RECORDS = 32
const MAX_RECEIPT_USERS = 4096
/** Rows per indexed keyset page; every page query is a single-index SEARCH of at most this many rows. */
const PAGE = 64
/** One maintenance slice deletes at most this many whole keys, cut early by the row budget. */
const MAINTENANCE_KEYS = 64
/**
 * Receipt plus reverse-index (audience) rows one retention slice deletes at most. In a large ledger
 * each deleted row can dirty its own page of the user or LID index, so the budget also bounds the
 * pages one slice adds to the WAL.
 */
export const GROUP_AGGREGATE_RETENTION_SLICE_ROWS = 128
const MAINTENANCE_ROWS = GROUP_AGGREGATE_RETENTION_SLICE_ROWS
/** Meta row naming a retired key whose receipt or audience rows a later slice still has to delete. */
const RETIRED_KEY = 'retired_key:'
/**
 * Key-prefix index of each per-key table. Retention statements name it (INDEXED BY) so a slice stays
 * on the key's index range whatever the planner statistics say; the automatic index names follow
 * from the tables' unchanged CREATE TABLE definitions.
 */
const KEY_INDEX = {
	engine_group_receipt_state: 'sqlite_autoindex_engine_group_receipt_state_1',
	engine_group_evidence_lid: 'engine_group_evidence_lid_key_idx',
	engine_group_aggregate_touch: 'sqlite_autoindex_engine_group_aggregate_touch_1',
	engine_group_recipient_evidence: 'sqlite_autoindex_engine_group_recipient_evidence_1'
} as const
const TOUCH_AGE_INDEX = 'engine_group_aggregate_touch_age_idx'
/** Per-key tables a retirement sweeps in budgeted chunks, in this order. */
const SWEPT_TABLES = ['engine_group_receipt_state', 'engine_group_evidence_lid'] as const
type SweptTable = (typeof SWEPT_TABLES)[number]
/** Meta row naming the version and last confirmed key of an unfinished invalidation pass. */
const REPUBLICATION_CURSOR = 'alias_republish_cursor:'
/**
 * Meta row of a LID whose alias change a targeted republication pass has not finished publishing.
 * Its value is the stamp of the latest change, so a pass completes only the changes it covered.
 */
const TARGETED_REPUBLICATION = 'alias_republish_lid:'
/** Meta counter that stamps targeted republication rows (one stamp per applied alias batch). */
const TARGETED_SEQUENCE = 'alias_republish_sequence'
/**
 * Pending targeted republication LIDs one ledger keeps. Beyond this the batch turns them into one
 * account-level invalidation (a full, resumable republication pass) instead of growing the table.
 */
export const GROUP_AGGREGATE_MAX_TARGETED_REPUBLICATION_LIDS = 4096
const META_INDEX = 'sqlite_autoindex_engine_group_aggregate_meta_1'
/**
 * Retry delay of self identities that failed to persist with a non-transient error: doubles from
 * the first value up to the second, so a persistent fault is reported at a decreasing rate and
 * never holds retention behind it.
 */
const SELF_IDENTITY_RETRY_MS = 1000
const SELF_IDENTITY_RETRY_MAX_MS = 3_600_000
/**
 * Inbox capture watchers per database handle. Every owner of a handle (a stopped queue's ledger
 * included) notifies the live queues of the other owners when it writes the alias inbox.
 */
const aliasCaptureWatchers = new WeakMap<SqliteDbLike, Set<() => void>>()
/** Transient lock contention (another connection's write transaction), as both drivers report it. */
const isTransientSqliteError = (error: unknown) => {
	const code = (error as { code?: unknown } | undefined)?.code
	return typeof code === 'string' && (code.startsWith('SQLITE_BUSY') || code.startsWith('SQLITE_LOCKED'))
}

/**
 * Code-point order, which is SQLite's BINARY (UTF-8 memcmp) order. Plain `<` compares UTF-16
 * code units and disagrees for supplementary characters versus U+E000..U+FFFF.
 */
const compareText = (a: string, b: string): number => {
	if (a === b) return 0
	const length = Math.min(a.length, b.length)
	for (let i = 0; i < length; i++) {
		const x = a.charCodeAt(i)
		const y = b.charCodeAt(i)
		if (x === y) continue
		const xSurrogate = x >= 0xd800 && x <= 0xdfff
		const ySurrogate = y >= 0xd800 && y <= 0xdfff
		if (xSurrogate !== ySurrogate && (xSurrogate ? y >= 0xe000 : x >= 0xe000)) return xSurrogate ? 1 : -1
		return x - y
	}

	return a.length - b.length
}

const compareKeys = (a: WAMessageKey, b: WAMessageKey): number =>
	compareText(a.remoteJid!, b.remoteJid!) || Number(a.fromMe) - Number(b.fromMe) || compareText(a.id!, b.id!)
const compareRows = (a: KeyRow, b: KeyRow): number =>
	compareText(a.chat_jid, b.chat_jid) || a.from_me - b.from_me || compareText(a.key_id, b.key_id)
const rank: Record<Kind, number> = { delivery: 1, read: 2, played: 3 }
const validCount = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0 && Number(n) <= 2_147_483_647
/**
 * User-level PN or LID identity of a JID, or '' when it has none. A hosted device is device 99 of
 * an ordinary user, and the app's user JID for it is that PN or LID user: `C0D0.A02` builds the LID
 * user for `hosted.lid` exactly as for `lid`, and `hosted` shares the `s.whatsapp.net` branch
 * (`PhoneUserJid`); `C0DA.A02` derives the hosted servers only from device 99 of a PN/LID user.
 */
const userJid = (jid: string) => {
	const normalized = jidNormalizedUser(jid).replace(/@hosted(\.lid)?$/, (_, lid) => (lid ? '@lid' : '@s.whatsapp.net'))
	return /^\d+@(s\.whatsapp\.net|lid)$/.test(normalized) ? normalized : ''
}

const isLid = (jid: string) => jid.endsWith('@lid')
const isPn = (jid: string) => jid.endsWith('@s.whatsapp.net')
const SELF_PN = 'self_pn:'
const SELF_LID = 'self_lid:'
const selfIdentityName = (jid: string) => (isLid(jid) ? `${SELF_LID}${jid}` : `${SELF_PN}${jid}`)
/** Evidence that can change what a read returns: trusted, message-scoped and with a valid denominator. */
const isTrustedProof = (evidence: GroupRecipientEvidence) =>
	evidence.authoritative && evidence.source !== 'server_ack_count' && validCount(evidence.recipientCount)
const keyArgs = (key: WAMessageKey): KeyCursor => [key.remoteJid!, key.fromMe ? 1 : 0, key.id!]

/**
 * Canonical LID -> PN alias updates for one batch. Normalizes bare numbers and devices; a LID mapped
 * to two different PNs (or to the explicit `''` conflict marker) collapses to the `''` tombstone.
 */
export const normalizeGroupAliasMappings = (mappings: { lid: string; pn: string }[]): Map<string, string> => {
	const updates = new Map<string, string>()
	for (const mapping of mappings) {
		const lid = userJid(mapping.lid.includes('@') ? mapping.lid : `${mapping.lid}@lid`)
		const pn = mapping.pn === '' ? '' : userJid(mapping.pn.includes('@') ? mapping.pn : `${mapping.pn}@s.whatsapp.net`)
		if (!isLid(lid) || (pn && !isPn(pn))) continue
		const prior = updates.get(lid)
		updates.set(lid, prior !== undefined && prior !== pn ? '' : pn)
	}

	return updates
}

// Per-source keyset pages over the two LID reverse indexes. Each is an equality prefix plus a
// row-value range on the same index, which SQLite SEARCHes, returning rows already ordered, unless
// stale planner statistics make it prefer a scan (the store keeps those statistics current).
const RECEIPT_LID_PAGE =
	'SELECT chat_jid,from_me,key_id FROM engine_group_receipt_state WHERE user_jid=? AND (chat_jid,from_me,key_id)>(?,?,?) ORDER BY chat_jid,from_me,key_id LIMIT 64'
const EVIDENCE_LID_PAGE =
	'SELECT chat_jid,from_me,key_id FROM engine_group_evidence_lid WHERE lid=? AND (chat_jid,from_me,key_id)>(?,?,?) ORDER BY chat_jid,from_me,key_id LIMIT 64'
// Identity lookups take one JSON array of LIDs, so the statement count of a read does not grow
// with the number of identities. CROSS JOIN keeps json_each as the outer loop and INDEXED BY pins
// each identity to one primary-key probe: with stale planner statistics (tables recorded as tiny)
// SQLite would otherwise rescan the inner table once per identity. The automatic index names follow
// from these tables' unchanged CREATE TABLE definitions (`lid TEXT PRIMARY KEY`, evidence PK).
const ALIASES_OF =
	'SELECT a.lid,a.pn FROM json_each(?) AS j CROSS JOIN engine_group_receipt_alias AS a INDEXED BY sqlite_autoindex_engine_group_receipt_alias_1 ON a.lid=j.value'
const ANY_EVICTED =
	'SELECT EXISTS(SELECT 1 FROM json_each(?) AS j CROSS JOIN engine_group_alias_evicted AS e INDEXED BY sqlite_autoindex_engine_group_alias_evicted_1 ON e.lid=j.value) AS lost'
// Alias state per LID: active PN or conflict tombstone, eviction marker, inbox row, eviction history.
const ALIAS_STATE =
	'SELECT j.value AS lid,(SELECT pn FROM engine_group_receipt_alias INDEXED BY sqlite_autoindex_engine_group_receipt_alias_1 WHERE lid=j.value) AS pn,EXISTS(SELECT 1 FROM engine_group_alias_evicted INDEXED BY sqlite_autoindex_engine_group_alias_evicted_1 WHERE lid=j.value) AS evicted,EXISTS(SELECT 1 FROM engine_group_alias_pending INDEXED BY sqlite_autoindex_engine_group_alias_pending_1 WHERE lid=j.value) AS pending,EXISTS(SELECT 1 FROM engine_group_alias_history INDEXED BY sqlite_autoindex_engine_group_alias_history_1 WHERE lid=j.value) AS history FROM json_each(?) AS j'
// LIDs that some retained key holds as a receipt user or a proven-audience member.
const REFERENCED_LIDS =
	'SELECT j.value AS lid FROM json_each(?) AS j WHERE EXISTS(SELECT 1 FROM engine_group_receipt_state INDEXED BY engine_group_receipt_user_idx WHERE user_jid=j.value) OR EXISTS(SELECT 1 FROM engine_group_evidence_lid INDEXED BY sqlite_autoindex_engine_group_evidence_lid_1 WHERE lid=j.value)'
type AliasStateRow = { lid: string; pn: string | null; evicted: number; pending: number; history: number }

export const socketGroupReceiptAggregates = new WeakMap<object, GroupReceiptAggregateStore>()

export { calculateNativeGroupAckRecipientCount } from './native-group-recipient-count'

/** An account/session-scoped ledger. Current group membership is never consulted. */
export class GroupReceiptAggregateStore {
	get isDurable(): boolean {
		return !!this.db
	}
	private readonly entries = new Map<string, Entry>()
	private readonly aliases = new Map<string, string>()
	private readonly selfJids: Set<string>
	private readonly conflictingAliases = new Set<string>()
	private readonly evictedAliases = new Map<string, string>()
	private readonly lidKeys = new Map<string, Set<string>>()
	private readonly statements = new Map<string, ReturnType<SqliteDbLike['prepare']>>()
	private readonly writeListeners = new Set<() => void>()
	private historyLost = false
	private invalidationVersion = 0
	private republication: GroupAggregateRepublication = { completed: 0 }
	/** Memory ledgers: pending targeted republication LIDs and their stamps, oldest first. */
	private readonly targetedRepublication = new Map<string, number>()
	private targetedSequence = 0
	/** The constructor could not persist the self identities (lock contention): `maintain()` retries. */
	private selfIdentitiesPending = false
	/** After a non-transient persistence failure: the earliest next attempt and the following delay. */
	private selfIdentitiesRetryAt = 0
	private selfIdentitiesRetryDelay = SELF_IDENTITY_RETRY_MS
	private statement(sql: string) {
		let statement = this.statements.get(sql)
		if (!statement) {
			statement = this.db!.prepare(sql)
			this.statements.set(sql, statement)
		}

		return statement
	}
	/**
	 * `selfJids` are the account's own PN/LID. A durable ledger persists them, and every reader of
	 * the same ledger excludes the union of persisted and constructor identities, so owners opened
	 * without `selfJids` still agree with the socket owner. An owner states the account's current
	 * identity for each kind it supplies: persisted identities of that kind it does not list (an old
	 * number after a number change) are removed, and a kind it does not supply is left as persisted.
	 * If another connection holds the write lock past the busy timeout, the constructor does not
	 * fail: this owner's reads already include its constructor identities, and `maintain()` (the
	 * queue's first retention unit, retried with backoff) persists them. Any other error is thrown.
	 */
	constructor(
		private readonly db?: SqliteDbLike,
		selfJids: string[] = []
	) {
		this.selfJids = new Set(selfJids.map(userJid).filter(Boolean))
		if (!this.db || !this.selfJids.size) return
		try {
			this.persistSelfIdentities()
		} catch (error) {
			if (!isTransientSqliteError(error)) throw error
			this.selfIdentitiesPending = true
		}
	}
	private persistSelfIdentities(): void {
		this.db!.transaction(() => {
			let changed = false
			for (const [prefix, ofKind] of [
				[SELF_PN, isPn],
				[SELF_LID, isLid]
			] as const) {
				const current = [...this.selfJids].filter(ofKind)
				if (!current.length) continue
				for (const { name } of this.statement(
					`SELECT name FROM engine_group_aggregate_meta WHERE name GLOB '${prefix}*'`
				).all() as { name: string }[]) {
					if (current.includes(userJid(name.slice(prefix.length)))) continue
					this.statement('DELETE FROM engine_group_aggregate_meta WHERE name=?').run(name)
					changed = true
				}

				for (const jid of current)
					changed =
						this.statement('INSERT OR IGNORE INTO engine_group_aggregate_meta(name,value) VALUES (?,1)').run(
							selfIdentityName(jid)
						).changes > 0 || changed
			}

			// A changed self identity can change retained aggregates: schedule bounded republication.
			if (changed && this.statement('SELECT 1 FROM engine_group_aggregate_touch LIMIT 1').get())
				this.invalidateAliases()
		}).immediate()
	}
	/**
	 * Subscribe to committed key writes (evidence or receipt). Queue owners use it to run bounded
	 * retention on any traffic, including send-only snapshots. Returns the unsubscribe function.
	 */
	onKeyWrite(listener: () => void): () => void {
		this.writeListeners.add(listener)
		return () => this.writeListeners.delete(listener)
	}
	private notifyKeyWrite(): void {
		for (const listener of this.writeListeners) {
			try {
				listener()
			} catch {
				// Write observers must never fail a committed write.
			}
		}
	}
	private evictMemoryEntry(): void {
		const id = this.entries.keys().next().value!
		const entry = this.entries.get(id)!
		for (const lid of entry.lids || []) {
			const keys = this.lidKeys.get(lid)!
			keys.delete(id)
			if (!keys.size) this.lidKeys.delete(lid)
		}

		this.entries.delete(id)
	}
	private boundStorage(): void {
		if (!this.db) while (this.entries.size > 10_000) this.evictMemoryEntry()
	}
	/** Queue owners compare this account-local version to schedule bounded full republication. */
	aliasInvalidationVersion(): number {
		if (!this.db) return this.invalidationVersion
		const rows = this.statement(
			"SELECT name,value FROM engine_group_aggregate_meta WHERE name IN ('alias_invalidation_version','alias_history_lost')"
		).all() as { name: string; value: number }[]
		return (
			(rows.find(row => row.name === 'alias_invalidation_version')?.value || 0) * 2 +
			(rows.find(row => row.name === 'alias_history_lost')?.value ? 1 : 0)
		)
	}
	private invalidateAliases(): void {
		if (this.db)
			this.statement(
				"INSERT INTO engine_group_aggregate_meta(name,value) VALUES ('alias_invalidation_version',1) ON CONFLICT(name) DO UPDATE SET value=MIN(value+1,4503599627370495)"
			).run()
		else this.invalidationVersion = Math.min(this.invalidationVersion + 1, Number.MAX_SAFE_INTEGER)
	}
	/**
	 * Shared by every queue owner of this ledger: a new owner republishes only an invalidation whose
	 * full pass never completed, resuming after the recorded key of that version. With several
	 * recorded passes (owners that ran different versions), the newest version's cursor is returned.
	 */
	aliasRepublication(): GroupAggregateRepublication {
		if (!this.db)
			return {
				completed: this.republication.completed,
				...(this.republication.resume ? { resume: { ...this.republication.resume } } : {})
			}
		const resume = this.republicationCursors().reduce<{ version: number; after: WAMessageKey } | undefined>(
			(newest, cursor) => (!newest || cursor.version > newest.version ? cursor : newest),
			undefined
		)
		const completed = this.completedRepublication()
		return resume ? { completed, resume: { version: resume.version, after: resume.after } } : { completed }
	}
	private completedRepublication(): number {
		return (
			(
				this.statement("SELECT value FROM engine_group_aggregate_meta WHERE name='alias_republished_version'").get() as
					| { value: number }
					| undefined
			)?.value || 0
		)
	}
	/** Recorded invalidation-pass cursors: at most one per version that some owner is republishing. */
	private republicationCursors(): { name: string; version: number; after: WAMessageKey }[] {
		return (
			this.statement(
				`SELECT name FROM engine_group_aggregate_meta WHERE name GLOB '${REPUBLICATION_CURSOR}*'`
			).all() as {
				name: string
			}[]
		).map(({ name }) => {
			const [version, chat, fromMe, id] = JSON.parse(name.slice(REPUBLICATION_CURSOR.length)) as [number, ...KeyCursor]
			return { name, version, after: { remoteJid: chat, fromMe: !!fromMe, id } }
		})
	}
	/**
	 * Records `after` as the last confirmed key of the pass for `version`; without `after`, the pass
	 * completed. Owners share these rows without erasing each other's newer progress: a record only
	 * replaces cursors of its own or older versions, progress of a version older than a recorded
	 * cursor or than the completed version is ignored, and the completed version never decreases.
	 */
	recordAliasRepublication(version: number, after?: WAMessageKey): void {
		if (!this.db) {
			const { completed, resume } = this.republication
			if (after) {
				if (version > completed && (!resume || resume.version <= version))
					this.republication = { completed, resume: { version, after: { ...after } } }
			} else
				this.republication = {
					completed: Math.max(completed, version),
					...(resume && resume.version > version ? { resume } : {})
				}
			return
		}

		this.db
			.transaction(() => {
				const cursors = this.republicationCursors()
				const completed = this.completedRepublication()
				if (after && (version <= completed || cursors.some(cursor => cursor.version > version))) return
				for (const cursor of cursors)
					if (cursor.version <= version)
						this.statement('DELETE FROM engine_group_aggregate_meta WHERE name=?').run(cursor.name)
				if (after)
					this.statement('INSERT INTO engine_group_aggregate_meta(name,value) VALUES (?,1)').run(
						`${REPUBLICATION_CURSOR}${JSON.stringify([version, ...keyArgs(after)])}`
					)
				else
					this.statement(
						"INSERT INTO engine_group_aggregate_meta(name,value) VALUES ('alias_republished_version',?) ON CONFLICT(name) DO UPDATE SET value=MAX(value,excluded.value)"
					).run(version)
			})
			.immediate()
	}
	/**
	 * Stamps `lids` (changed and referenced by an applied alias batch) as pending targeted
	 * republication, in the caller's transaction. Rows are keyed by LID, so a LID changed again
	 * keeps one row with the newer stamp. Past {@link GROUP_AGGREGATE_MAX_TARGETED_REPUBLICATION_LIDS}
	 * rows the pending set becomes one invalidation: its full pass (from the first key, after this
	 * commit) republishes every retained key, so the rows are dropped in the same transaction.
	 */
	private recordTargetedRepublication(lids: string[]): void {
		if (!lids.length) return
		if (!this.db) {
			this.targetedSequence = Math.min(this.targetedSequence + 1, Number.MAX_SAFE_INTEGER)
			for (const lid of lids) {
				this.targetedRepublication.delete(lid)
				this.targetedRepublication.set(lid, this.targetedSequence)
			}

			if (this.targetedRepublication.size > GROUP_AGGREGATE_MAX_TARGETED_REPUBLICATION_LIDS) {
				this.targetedRepublication.clear()
				this.invalidateAliases()
			}

			return
		}

		this.statement(
			`INSERT INTO engine_group_aggregate_meta(name,value) VALUES ('${TARGETED_SEQUENCE}',1) ON CONFLICT(name) DO UPDATE SET value=MIN(value+1,4503599627370495)`
		).run()
		const sequence = this.targetedRepublicationSequence()
		for (const lid of lids)
			this.statement(
				'INSERT INTO engine_group_aggregate_meta(name,value) VALUES (?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value'
			).run(`${TARGETED_REPUBLICATION}${lid}`, sequence)
		const pending = (
			this.statement(
				`SELECT COUNT(*) AS count FROM (SELECT 1 FROM engine_group_aggregate_meta INDEXED BY ${META_INDEX} WHERE name GLOB '${TARGETED_REPUBLICATION}*' LIMIT ${GROUP_AGGREGATE_MAX_TARGETED_REPUBLICATION_LIDS + 1})`
			).get() as { count: number }
		).count
		if (pending > GROUP_AGGREGATE_MAX_TARGETED_REPUBLICATION_LIDS) {
			this.statement(
				`DELETE FROM engine_group_aggregate_meta INDEXED BY ${META_INDEX} WHERE name GLOB '${TARGETED_REPUBLICATION}*'`
			).run()
			this.invalidateAliases()
		}
	}
	/**
	 * LIDs with a pending targeted republication (alias changed and applied, pass not finished), at
	 * most `limit`, in name order (memory ledgers: oldest stamp first). A new queue resumes them.
	 */
	pendingTargetedRepublication(limit: number): string[] {
		if (!this.db) {
			const lids: string[] = []
			for (const lid of this.targetedRepublication.keys()) {
				if (lids.length >= limit) break
				lids.push(lid)
			}

			return lids
		}

		return (
			this.statement(
				`SELECT name FROM engine_group_aggregate_meta INDEXED BY ${META_INDEX} WHERE name GLOB '${TARGETED_REPUBLICATION}*' ORDER BY name LIMIT ?`
			).all(limit) as { name: string }[]
		).map(({ name }) => name.slice(TARGETED_REPUBLICATION.length))
	}
	/** Current stamp of each of `lids` that has a pending targeted republication. */
	targetedRepublicationTokens(lids: string[]): Map<string, number> {
		const tokens = new Map<string, number>()
		if (!this.db) {
			for (const lid of lids) {
				const stamp = this.targetedRepublication.get(lid)
				if (stamp !== undefined) tokens.set(lid, stamp)
			}

			return tokens
		}

		if (!lids.length) return tokens
		for (const row of this.statement(
			`SELECT m.name,m.value FROM json_each(?) AS j CROSS JOIN engine_group_aggregate_meta AS m INDEXED BY ${META_INDEX} ON m.name=j.value`
		).all(JSON.stringify(lids.map(lid => `${TARGETED_REPUBLICATION}${lid}`))) as { name: string; value: number }[])
			tokens.set(row.name.slice(TARGETED_REPUBLICATION.length), row.value)
		return tokens
	}
	/**
	 * A targeted pass that read `tokens` before its first key has published every key of those
	 * LIDs: their rows are removed unless a later change re-stamped them (that change needs a pass).
	 */
	completeTargetedRepublication(tokens: Map<string, number>): void {
		if (!tokens.size) return
		if (!this.db) {
			for (const [lid, stamp] of tokens)
				if (this.targetedRepublication.get(lid) === stamp) this.targetedRepublication.delete(lid)
			return
		}

		this.db
			.transaction(() => {
				for (const [lid, stamp] of tokens)
					this.statement('DELETE FROM engine_group_aggregate_meta WHERE name=? AND value=?').run(
						`${TARGETED_REPUBLICATION}${lid}`,
						stamp
					)
			})
			.immediate()
	}
	/** Latest targeted republication stamp (0 before the first). */
	targetedRepublicationSequence(): number {
		if (!this.db) return this.targetedSequence
		return (
			(
				this.statement(`SELECT value FROM engine_group_aggregate_meta WHERE name='${TARGETED_SEQUENCE}'`).get() as
					| { value: number }
					| undefined
			)?.value || 0
		)
	}
	/**
	 * A full pass that read `sequence` before its first key has republished every retained key:
	 * every targeted change stamped up to `sequence` is covered.
	 */
	completeTargetedRepublicationThrough(sequence: number): void {
		if (!this.db) {
			for (const [lid, stamp] of this.targetedRepublication)
				if (stamp <= sequence) this.targetedRepublication.delete(lid)
			return
		}

		this.statement(
			`DELETE FROM engine_group_aggregate_meta INDEXED BY ${META_INDEX} WHERE name GLOB '${TARGETED_REPUBLICATION}*' AND value<=?`
		).run(sequence)
	}
	/** Constructor identities plus, for a durable ledger, every identity persisted by any owner. */
	private selfIdentities(): Set<string> {
		if (!this.db) return this.selfJids
		const identities = new Set(this.selfJids)
		for (const row of this.statement("SELECT name FROM engine_group_aggregate_meta WHERE name GLOB 'self_*'").all() as {
			name: string
		}[]) {
			const jid = userJid(row.name.slice(row.name.indexOf(':') + 1))
			if (jid) identities.add(jid)
		}

		return identities
	}
	private selfAliasState(): string {
		const selfLids = [...this.selfIdentities()].filter(isLid).sort(compareText)
		return JSON.stringify(
			selfLids.map(lid => {
				if (!this.db)
					return [lid, this.conflictingAliases.has(lid) ? '' : this.aliases.get(lid), this.evictedAliases.has(lid)]
				const alias = this.statement('SELECT pn FROM engine_group_receipt_alias WHERE lid=?').get(lid) as
					| { pn: string }
					| undefined
				return [lid, alias?.pn, !!this.statement('SELECT 1 FROM engine_group_alias_evicted WHERE lid=?').get(lid)]
			})
		)
	}
	/** Primary-key keyset pages, without scanning receipt/audience arrays. */
	*allKeys(cursor?: WAMessageKey): Generator<WAMessageKey> {
		if (!this.db) {
			for (const key of [...this.entries.values()].map(entry => entry.key).sort(compareKeys))
				if (!cursor || compareKeys(key, cursor) > 0) yield key
			return
		}

		let after: KeyCursor = cursor ? [cursor.remoteJid!, cursor.fromMe ? 1 : 0, cursor.id!] : ['', -1, '']
		for (;;) {
			const rows = this.statement(
				'SELECT chat_jid,from_me,key_id FROM engine_group_aggregate_touch WHERE (chat_jid,from_me,key_id)>(?,?,?) ORDER BY chat_jid,from_me,key_id LIMIT 64'
			).all(...after) as KeyRow[]
			if (!rows.length) return
			for (const row of rows) {
				after = [row.chat_jid, row.from_me, row.key_id]
				yield { remoteJid: row.chat_jid, fromMe: !!row.from_me, id: row.key_id }
			}
		}
	}
	private touch(key: WAMessageKey): void {
		if (this.db) {
			const args = [key.remoteJid!, key.fromMe ? 1 : 0, key.id!]
			// Both callers hold an immediate transaction; only absent legacy keys need COUNT.
			if (
				this.statement(
					'UPDATE engine_group_aggregate_touch SET touched_at=? WHERE chat_jid=? AND from_me=? AND key_id=?'
				).run(Date.now(), ...args).changes
			)
				return
			this.statement(
				'INSERT INTO engine_group_aggregate_touch(chat_jid,from_me,key_id,touched_at,receipt_count) VALUES (?,?,?,?,(SELECT COUNT(*) FROM engine_group_receipt_state WHERE chat_jid=? AND from_me=? AND key_id=?))'
			).run(...args, Date.now(), ...args)
		}
	}
	/** Rows of one key in `table` (receipts or audience index), counted up to `limit`. */
	private keyRows(table: SweptTable, args: KeyCursor, limit: number): number {
		return (
			this.statement(
				`SELECT COUNT(*) AS count FROM (SELECT 1 FROM ${table} INDEXED BY ${KEY_INDEX[table]} WHERE chat_jid=? AND from_me=? AND key_id=? LIMIT ?)`
			).get(...args, limit) as { count: number }
		).count
	}
	/**
	 * Deletes up to `budget` receipt and audience rows of one retired key, receipts first. Returns the
	 * rows deleted and whether some remain for a later slice.
	 */
	private sweepKeyRows(args: KeyCursor, budget: number): { deleted: number; remaining: boolean } {
		let deleted = 0
		for (const table of SWEPT_TABLES) {
			const left = budget - deleted
			const rows = this.keyRows(table, args, left + 1)
			if (rows <= left) {
				if (rows)
					this.statement(
						`DELETE FROM ${table} INDEXED BY ${KEY_INDEX[table]} WHERE chat_jid=? AND from_me=? AND key_id=?`
					).run(...args)
				deleted += rows
				continue
			}

			if (left)
				deleted += this.statement(
					`DELETE FROM ${table} INDEXED BY ${KEY_INDEX[table]} WHERE chat_jid=? AND from_me=? AND key_id=? AND rowid IN (SELECT rowid FROM ${table} INDEXED BY ${KEY_INDEX[table]} WHERE chat_jid=? AND from_me=? AND key_id=? LIMIT ?)`
				).run(...args, ...args, left).changes
			return { deleted, remaining: true }
		}

		return { deleted, remaining: false }
	}
	/**
	 * One bounded retention slice, off the receipt path: keys untouched for 7 days, then keys beyond
	 * the newest 10 000. A slice retires at most 64 keys and deletes at most
	 * {@link GROUP_AGGREGATE_RETENTION_SLICE_ROWS} receipt plus audience rows: in a large ledger those
	 * rows sit on scattered pages of the user and LID indexes, so the row budget is what bounds the
	 * slice. Retiring a key deletes its touch and evidence rows first, so the key is no longer retained
	 * and reads `unknown`; its receipt and audience rows are then deleted in budgeted chunks, the
	 * remainder behind a `retired_key:` marker that the next slices finish before retiring more keys
	 * (always at least one key or one chunk per slice). If the key is written again before that, its
	 * remaining rows are kept: they are that message's own receipts and audience index rows, and cannot
	 * be told apart from new ones. A slice that deleted rows ends with a PASSIVE WAL checkpoint (it
	 * never waits for readers or writers), so slices do not pile their pages into one large automatic
	 * checkpoint. Self identities the constructor could not persist are persisted first: lock
	 * contention rethrows (the queue's backoff retries the slice); any other failure throws a
	 * `GROUP_AGGREGATE_SELF_IDENTITIES_NOT_PERSISTED` error once and is retried only after a delay
	 * doubling from 1 s to 1 h, while the slices in between run retention. Returns true when another
	 * slice may still find work.
	 */
	maintain(): boolean {
		if (!this.db) return false
		if (this.selfIdentitiesPending && Date.now() >= this.selfIdentitiesRetryAt) {
			try {
				this.persistSelfIdentities()
				this.selfIdentitiesPending = false
			} catch (error) {
				if (isTransientSqliteError(error)) throw error
				this.selfIdentitiesRetryAt = Date.now() + this.selfIdentitiesRetryDelay
				this.selfIdentitiesRetryDelay = Math.min(this.selfIdentitiesRetryDelay * 2, SELF_IDENTITY_RETRY_MAX_MS)
				throw Object.assign(
					new Error('group aggregate self identities could not be persisted; retention continues, retrying later'),
					{ cause: error, code: 'GROUP_AGGREGATE_SELF_IDENTITIES_NOT_PERSISTED' }
				)
			}
		}

		const now = Date.now()
		let more = false
		let wrote = false
		this.db
			.transaction(() => {
				let budget = MAINTENANCE_ROWS
				const leftover = this.statement(
					`SELECT name FROM engine_group_aggregate_meta WHERE name GLOB '${RETIRED_KEY}*' LIMIT 1`
				).get() as { name: string } | undefined
				if (leftover) {
					const args = JSON.parse(leftover.name.slice(RETIRED_KEY.length)) as KeyCursor
					const revived = !!this.statement(
						`SELECT 1 FROM engine_group_aggregate_touch INDEXED BY ${KEY_INDEX.engine_group_aggregate_touch} WHERE chat_jid=? AND from_me=? AND key_id=?`
					).get(...args)
					const swept = revived ? { deleted: 0, remaining: false } : this.sweepKeyRows(args, budget)
					wrote = true
					if (swept.remaining) {
						more = true
						return
					}

					this.statement('DELETE FROM engine_group_aggregate_meta WHERE name=?').run(leftover.name)
					budget -= swept.deleted
				}

				const candidates = new Map<string, KeyRow & { receipt_count: number }>()
				const aged = this.statement(
					`SELECT chat_jid,from_me,key_id,receipt_count FROM engine_group_aggregate_touch INDEXED BY ${TOUCH_AGE_INDEX} WHERE touched_at<? ORDER BY touched_at LIMIT 64`
				).all(now - GROUP_AGGREGATE_RETENTION_MS) as (KeyRow & { receipt_count: number })[]
				for (const row of aged) candidates.set(JSON.stringify([row.chat_jid, row.from_me, row.key_id]), row)
				// Constant-size walk of the age index: ranks 10 001..10 064 by recency.
				const overCap =
					candidates.size < MAINTENANCE_KEYS
						? (this.statement(
								`SELECT chat_jid,from_me,key_id,receipt_count FROM engine_group_aggregate_touch INDEXED BY ${TOUCH_AGE_INDEX} ORDER BY touched_at DESC LIMIT 64 OFFSET ${GROUP_AGGREGATE_RETAINED_KEYS}`
							).all() as (KeyRow & { receipt_count: number })[])
						: []
				for (const row of overCap)
					if (candidates.size < MAINTENANCE_KEYS)
						candidates.set(JSON.stringify([row.chat_jid, row.from_me, row.key_id]), row)
				let retired = 0
				for (const row of candidates.values()) {
					const args: KeyCursor = [row.chat_jid, row.from_me, row.key_id]
					// Progress is one retired key, or the leftover chunk this slice already deleted.
					if (
						(retired || budget < MAINTENANCE_ROWS) &&
						row.receipt_count + this.keyRows('engine_group_evidence_lid', args, budget + 1) > budget
					)
						break
					retired++
					wrote = true
					for (const table of ['engine_group_aggregate_touch', 'engine_group_recipient_evidence'] as const)
						this.statement(
							`DELETE FROM ${table} INDEXED BY ${KEY_INDEX[table]} WHERE chat_jid=? AND from_me=? AND key_id=?`
						).run(...args)
					const swept = this.sweepKeyRows(args, budget)
					budget -= swept.deleted
					if (swept.remaining) {
						this.statement('INSERT OR IGNORE INTO engine_group_aggregate_meta(name,value) VALUES (?,1)').run(
							`${RETIRED_KEY}${JSON.stringify(args)}`
						)
						more = true
						break
					}
				}

				more ||= aged.length >= MAINTENANCE_KEYS || overCap.length >= MAINTENANCE_KEYS || retired < candidates.size
			})
			.immediate()
		if (wrote) {
			try {
				// A no-op outside WAL mode. Best effort: on failure SQLite's automatic checkpoint still runs.
				this.db.pragma('wal_checkpoint(PASSIVE)')
			} catch {
				// The slice is committed; the checkpoint is only a latency measure.
			}
		}

		return more
	}
	/** Earliest wall-clock time at which age retention can delete a retained key (durable ledgers). */
	nextRetentionAt(): number | undefined {
		if (!this.db) return undefined
		const row = this.statement(
			`SELECT MIN(touched_at) AS touched_at FROM engine_group_aggregate_touch INDEXED BY ${TOUCH_AGE_INDEX}`
		).get() as { touched_at: number | null } | undefined
		return typeof row?.touched_at === 'number' ? row.touched_at + GROUP_AGGREGATE_RETENTION_MS : undefined
	}
	private indexMemory(key: WAMessageKey, lids: string[]): void {
		for (const lid of lids) {
			if (!isLid(lid)) continue
			let keys = this.lidKeys.get(lid)
			if (!keys) this.lidKeys.set(lid, (keys = new Set()))
			const id = this.id(key)
			keys.add(id)
			const entry = this.entries.get(id)!
			entry.lids ||= new Set()
			entry.lids.add(lid)
		}
	}

	private id(key: WAMessageKey): string {
		if (!key.id || !key.remoteJid || !isJidGroup(key.remoteJid) || typeof key.fromMe !== 'boolean') {
			throw new TypeError('Group aggregate requires group chat, fromMe and message id')
		}

		return JSON.stringify([key.remoteJid, key.fromMe, key.id])
	}

	/** Reads never create memory entries: a read must not evict retained receipt state. */
	private entry(key: WAMessageKey, create = true): Entry {
		const id = this.id(key)
		let entry = this.db ? undefined : this.entries.get(id)
		if (!entry) {
			entry = { key: { remoteJid: key.remoteJid, fromMe: key.fromMe, id: key.id }, evidence: [], receipts: new Map() }
			if (this.db) {
				const row = this.db
					.prepare(
						'SELECT evidence_json FROM engine_group_recipient_evidence WHERE chat_jid = ? AND from_me = ? AND key_id = ?'
					)
					.get(...keyArgs(key)) as { evidence_json: string } | undefined
				if (row) entry.evidence = JSON.parse(row.evidence_json)
				for (const receipt of this.db
					.prepare(
						'SELECT user_jid, kind FROM engine_group_receipt_state WHERE chat_jid = ? AND from_me = ? AND key_id = ?'
					)
					.all(...keyArgs(key)) as { user_jid: string; kind: Kind }[]) {
					if (rank[receipt.kind]) entry.receipts.set(receipt.user_jid, receipt.kind)
				}
			} else if (create) {
				while (this.entries.size >= 10_000) this.evictMemoryEntry()
				this.entries.set(id, entry)
			}
		}

		return entry
	}

	/**
	 * Explicit trusted-adapter boundary; do not call this on untrusted message annotations. A key keeps
	 * at most 32 distinct records and {@link GROUP_AGGREGATE_MAX_AUDIENCE_JIDS} audience entries in
	 * total. A record beyond either bound (including one record whose own `recipientJids` exceed the
	 * audience bound) is refused with `RangeError`; when it is a trusted proof (it could have
	 * contradicted the retained proof) the key is first marked incomplete, so its aggregate stays
	 * `unknown` instead of keeping a claim the refused record might have disproved.
	 */
	observeEvidence(key: WAMessageKey, evidence: GroupRecipientEvidence): GroupReceiptAggregate {
		const { refused } = this.recordEvidence(key, evidence)
		if (refused) throw refused
		return this.get(key)
	}

	/**
	 * The write half of {@link observeEvidence}: validates (`TypeError`, nothing written), then stores
	 * the record or refuses it. Returns whether the key was written (a stored record, or a refused
	 * trusted proof that marked the key incomplete) and the refusal, which the caller throws once it
	 * has published the written state.
	 */
	recordEvidence(key: WAMessageKey, evidence: GroupRecipientEvidence): { written: boolean; refused?: RangeError } {
		if (
			!['sender_snapshot', 'server_ack_count', 'message_recipient_count'].includes(evidence.source) ||
			!Number.isFinite(evidence.observedAt) ||
			evidence.observedAt < 0 ||
			(evidence.recipientCount !== null && !validCount(evidence.recipientCount)) ||
			(evidence.recipientJids !== undefined && !Array.isArray(evidence.recipientJids))
		) {
			throw new TypeError('Invalid group recipient evidence')
		}

		this.id(key)
		let refused: RangeError | undefined
		let written = false
		const markIncomplete = (entry?: Entry) => {
			if (this.db) {
				this.touch(key)
				this.statement(
					'UPDATE engine_group_aggregate_touch SET incomplete=1 WHERE chat_jid=? AND from_me=? AND key_id=?'
				).run(...keyArgs(key))
			} else (entry ?? this.entry(key)).incomplete = true
			written = true
		}

		const apply = () => {
			// One record alone beyond the total bound can never be stored: refuse it before copying it.
			if ((evidence.recipientJids?.length || 0) > GROUP_AGGREGATE_MAX_AUDIENCE_JIDS) {
				refused = new RangeError('Group evidence audience limit exceeded')
				if (evidence.authoritative === true && isTrustedProof(evidence)) markIncomplete()
				return
			}

			const entry = this.entry(key)
			// Wire ack count has client-specific adjustments; a raw count is never audience proof.
			const copy: GroupRecipientEvidence = {
				...evidence,
				authoritative: evidence.authoritative === true && evidence.source !== 'server_ack_count',
				...(evidence.recipientJids ? { recipientJids: [...evidence.recipientJids] } : {})
			}
			const identity = JSON.stringify({ ...copy, observedAt: 0 })
			const same = entry.evidence.some(e => JSON.stringify({ ...e, observedAt: 0 }) === identity)
			if (!same) {
				const audience = entry.evidence.reduce((sum, e) => sum + (e.recipientJids?.length || 0), 0)
				if (entry.evidence.length >= MAX_EVIDENCE_RECORDS) refused = new RangeError('Group evidence limit exceeded')
				else if (audience + (copy.recipientJids?.length || 0) > GROUP_AGGREGATE_MAX_AUDIENCE_JIDS)
					refused = new RangeError('Group evidence audience limit exceeded')
				if (refused) {
					if (isTrustedProof(copy)) markIncomplete(entry)
					return
				}
			}

			written = true
			const next = same ? entry.evidence : [...entry.evidence, copy]
			if (this.db)
				this.db
					.prepare(
						'INSERT INTO engine_group_recipient_evidence(chat_jid, from_me, key_id, evidence_json) VALUES (?, ?, ?, ?) ON CONFLICT(chat_jid, from_me, key_id) DO UPDATE SET evidence_json = excluded.evidence_json'
					)
					.run(key.remoteJid!, key.fromMe ? 1 : 0, key.id!, JSON.stringify(next))
			entry.evidence = next
			this.touch(key)
			// Only the new record's audience needs indexing; earlier records were indexed when stored.
			const lids = [...new Set((same ? [] : copy.recipientJids || []).map(userJid).filter(isLid))]
			if (this.db)
				for (const lid of lids)
					this.statement(
						'INSERT OR IGNORE INTO engine_group_evidence_lid(lid,chat_jid,from_me,key_id) VALUES (?,?,?,?)'
					).run(lid, key.remoteJid!, key.fromMe ? 1 : 0, key.id!)
			else this.indexMemory(key, lids)
		}

		if (this.db) this.db.transaction(apply).immediate()
		else apply()
		this.boundStorage()
		if (written) this.notifyKeyWrite()
		return refused ? { written, refused } : { written }
	}

	/** Constant-size durable ingest; aggregate scans are explicitly separate. */
	ingestReceipt(key: WAMessageKey, jid: string, kind: Kind): void {
		this.id(key)
		const user = userJid(jid)
		if (!user || !rank[kind]) return
		if (this.db) {
			let capped = false
			this.db
				.transaction(() => {
					this.statement(
						"INSERT INTO engine_group_recipient_evidence(chat_jid,from_me,key_id,evidence_json) VALUES (?,?,?,'[]') ON CONFLICT DO NOTHING"
					).run(key.remoteJid!, key.fromMe ? 1 : 0, key.id!)
					this.touch(key)
					const args = [key.remoteJid!, key.fromMe ? 1 : 0, key.id!]
					const size = this.statement(
						'SELECT receipt_count FROM engine_group_aggregate_touch WHERE chat_jid=? AND from_me=? AND key_id=?'
					).get(...args) as { receipt_count: number }
					const prior = this.statement(
						'SELECT kind FROM engine_group_receipt_state WHERE chat_jid=? AND from_me=? AND key_id=? AND user_jid=?'
					).get(...args, user)
					if (!prior && size.receipt_count >= MAX_RECEIPT_USERS) {
						// Fail closed per key: retained proof stays, the aggregate becomes unknown,
						// and the refusal is visible. Never silently drop toward a false all-*.
						this.statement(
							'UPDATE engine_group_aggregate_touch SET incomplete=1 WHERE chat_jid=? AND from_me=? AND key_id=?'
						).run(...args)
						capped = true
						return
					}

					this.statement(
						"INSERT INTO engine_group_receipt_state(chat_jid,from_me,key_id,user_jid,kind) VALUES (?,?,?,?,?) ON CONFLICT(chat_jid,from_me,key_id,user_jid) DO UPDATE SET kind=CASE WHEN engine_group_receipt_state.kind='played' OR excluded.kind='played' THEN 'played' WHEN engine_group_receipt_state.kind='read' OR excluded.kind='read' THEN 'read' ELSE 'delivery' END"
					).run(...args, user, kind)
					if (!prior)
						this.statement(
							'UPDATE engine_group_aggregate_touch SET receipt_count=receipt_count+1 WHERE chat_jid=? AND from_me=? AND key_id=?'
						).run(...args)
				})
				.immediate()
			this.notifyKeyWrite()
			if (capped) throw new RangeError('Group receipt limit exceeded')
		} else {
			const entry = this.entry(key)
			const prior = entry.receipts.get(user)
			if (!prior && entry.receipts.size >= MAX_RECEIPT_USERS) {
				entry.incomplete = true
				throw new RangeError('Group receipt limit exceeded')
			}

			if (!prior || rank[kind] > rank[prior]) entry.receipts.set(user, kind)
			this.indexMemory(key, [user])
			this.notifyKeyWrite()
		}
	}
	observeReceipt(key: WAMessageKey, jid: string, kind: Kind): GroupReceiptAggregate {
		this.ingestReceipt(key, jid, kind)
		return this.get(key)
	}

	/** Durable alias state of `lids` in one statement (json_each drives one PK probe per table and LID). */
	private aliasStates(lids: string[]): Map<string, AliasStateRow> {
		const states = new Map<string, AliasStateRow>()
		if (lids.length)
			for (const row of this.statement(ALIAS_STATE).all(JSON.stringify(lids)) as AliasStateRow[])
				states.set(row.lid, row)
		return states
	}
	/**
	 * Canonical mappings (see {@link normalizeGroupAliasMappings}) that can still change alias
	 * state. A pair is dropped when its LID already holds that PN, or a sticky conflict tombstone,
	 * and has no pending inbox row or eviction history: applying it would change nothing, so a known
	 * mapping repeated on every receipt costs one read and never reaches reconciliation.
	 */
	unappliedAliases(mappings: { lid: string; pn: string }[]): Map<string, string> {
		const updates = normalizeGroupAliasMappings(mappings)
		if (!this.db) {
			for (const [lid, pn] of updates)
				if (this.conflictingAliases.has(lid) || (pn && this.aliases.get(lid) === pn)) updates.delete(lid)
			return updates
		}

		for (const [lid, state] of this.aliasStates([...updates.keys()]))
			if (!state.pending && !state.history && state.pn !== null && (state.pn === '' || state.pn === updates.get(lid)))
				updates.delete(lid)
		return updates
	}
	/**
	 * Writes the mappings that can still change alias state into the durable inbox, in one
	 * transaction, and returns how many it wrote (a memory ledger has no inbox: always 0). Callers
	 * pass bounded batches: the socket only forwards the mapping store's committed chunks (at most
	 * its 975-pair batch size) and single receipt pairs.
	 */
	captureAliases(mappings: { lid: string; pn: string }[]): number {
		if (!this.db) return 0
		const values = [...this.unappliedAliases(mappings)]
		if (!values.length) return 0
		this.db
			.transaction(() => {
				for (let i = 0; i < values.length; i += 64) {
					const chunk = values.slice(i, i + 64)
					this.statement(
						`INSERT INTO engine_group_alias_pending(lid,pn) VALUES ${chunk.map(() => '(?,?)').join(',')} ON CONFLICT(lid) DO UPDATE SET pn=CASE WHEN engine_group_alias_pending.pn=excluded.pn THEN excluded.pn ELSE '' END`
					).run(...chunk.flat())
				}
			})
			.immediate()
		for (const watcher of aliasCaptureWatchers.get(this.db) ?? []) {
			try {
				watcher()
			} catch {
				// Watchers must never fail a committed capture.
			}
		}

		return values.length
	}
	/**
	 * Subscribes to inbox captures by any owner of this ledger's database handle, this one included
	 * (durable ledgers; a memory ledger has no inbox). Returns the unsubscribe function.
	 */
	onAliasCapture(listener: () => void): () => void {
		if (!this.db) return () => {}

		let watchers = aliasCaptureWatchers.get(this.db)
		if (!watchers) {
			watchers = new Set()
			aliasCaptureWatchers.set(this.db, watchers)
		}

		watchers.add(listener)
		return () => watchers.delete(listener)
	}
	/** Whether the durable inbox holds any row (one primary-key probe). */
	hasPendingAliases(): boolean {
		return !!this.db && !!this.statement('SELECT 1 FROM engine_group_alias_pending LIMIT 1').get()
	}
	pendingAliases(): { lid: string; pn: string }[] {
		return this.db
			? (this.statement('SELECT lid,pn FROM engine_group_alias_pending LIMIT 64').all() as {
					lid: string
					pn: string
				}[])
			: []
	}
	/** Memory alias state of one LID as a read sees it: active PN or conflict, and eviction. */
	private memoryAliasState(lid: string): string {
		return JSON.stringify([
			this.conflictingAliases.has(lid) ? '' : (this.aliases.get(lid) ?? null),
			this.evictedAliases.has(lid)
		])
	}
	/** The subset of `lids` that some retained key holds as a receipt user or proven-audience member. */
	private referencedLids(lids: Iterable<string>): string[] {
		const unique = [...new Set(lids)]
		if (!this.db) return unique.filter(lid => this.lidKeys.has(lid))
		if (!unique.length) return []
		return (this.statement(REFERENCED_LIDS).all(JSON.stringify(unique)) as { lid: string }[]).map(row => row.lid)
	}
	/**
	 * Applies at most 64 mappings (SQL and canonicalization stay bounded per scheduler turn) and
	 * returns the LIDs whose alias, conflict or eviction state actually changed and that a retained
	 * key references: only their keys can read differently. Account-level changes (self-LID alias
	 * state, alias-history loss) bump the invalidation version instead. The returned LIDs are also
	 * recorded as pending targeted republication in the same transaction as the alias (see
	 * {@link pendingTargetedRepublication}); a queue removes them only after its pass published
	 * their keys, so a close or crash before that leaves them for the next queue.
	 */
	applyAliasBatch(mappings: { lid: string; pn: string }[]): string[] {
		if (mappings.length > 64) throw new RangeError('Alias batch must be at most 64')
		const updates = normalizeGroupAliasMappings(mappings)
		if (!updates.size) return []
		const changed = new Set<string>()
		const historyWasLost = this.historyLost
		const memorySelfState = this.db ? undefined : this.selfAliasState()
		let affected: string[] = []
		if (this.db)
			this.db
				.transaction(() => {
					const selfState = this.selfAliasState()
					const captured = [...updates]
					const readState = (row?: AliasStateRow) => JSON.stringify([row?.pn ?? null, !!row?.evicted])
					const before = this.aliasStates([...updates.keys()])
					for (const [lid, pn] of updates) {
						const history = this.statement('SELECT pn FROM engine_group_alias_history WHERE lid=?').get(lid) as
							| { pn: string }
							| undefined
						if (!history) continue
						if (history.pn !== pn) updates.set(lid, '')
						this.statement('DELETE FROM engine_group_alias_evicted WHERE lid=?').run(lid)
						this.statement('DELETE FROM engine_group_alias_history WHERE lid=?').run(lid)
					}

					this.statement(
						`INSERT INTO engine_group_receipt_alias(lid,pn) VALUES ${[...updates].map(() => '(?,?)').join(',')} ON CONFLICT(lid) DO UPDATE SET pn=CASE WHEN engine_group_receipt_alias.pn=excluded.pn THEN excluded.pn ELSE '' END`
					).run(...[...updates].flat())
					// Timestamp-only legacy markers cannot prove safe recovery.
					for (const [lid, pn] of captured)
						this.statement('DELETE FROM engine_group_alias_pending WHERE lid=? AND pn=?').run(lid, pn)
					const count = (
						this.statement('SELECT COUNT(*) AS count FROM engine_group_receipt_alias').get() as { count: number }
					).count
					if (count > 100_000) {
						const evictCount = count - 100_000
						for (const row of this.statement('SELECT lid FROM engine_group_receipt_alias ORDER BY rowid LIMIT ?').all(
							evictCount
						) as { lid: string }[])
							changed.add(row.lid)
						// Preserve prior PN/conflict evidence before dropping active mappings.
						this.statement(
							`INSERT INTO engine_group_alias_history(lid,pn) SELECT a.lid,a.pn FROM (SELECT lid,pn FROM engine_group_receipt_alias ORDER BY rowid LIMIT ?) a WHERE NOT EXISTS (SELECT 1 FROM engine_group_alias_evicted e WHERE e.lid=a.lid) OR EXISTS (SELECT 1 FROM engine_group_alias_history h WHERE h.lid=a.lid) ON CONFLICT(lid) DO UPDATE SET pn=CASE WHEN engine_group_alias_history.pn=excluded.pn THEN excluded.pn ELSE '' END`
						).run(evictCount)
						this.statement(
							`INSERT INTO engine_group_alias_evicted(lid,evicted_at) SELECT lid,? FROM engine_group_receipt_alias ORDER BY rowid LIMIT ? ON CONFLICT(lid) DO UPDATE SET evicted_at=excluded.evicted_at`
						).run(Date.now(), evictCount)
						this.statement(
							"INSERT INTO engine_group_aggregate_meta(name,value) VALUES ('alias_evicted_count',?) ON CONFLICT(name) DO UPDATE SET value=value+excluded.value"
						).run(evictCount)
						this.statement(
							'DELETE FROM engine_group_receipt_alias WHERE rowid IN (SELECT rowid FROM engine_group_receipt_alias ORDER BY rowid LIMIT ?)'
						).run(evictCount)
					}

					const historyCount = (
						this.statement('SELECT COUNT(*) AS count FROM engine_group_alias_evicted').get() as { count: number }
					).count
					if (historyCount > 100_000) {
						if (
							!(
								this.statement(
									"SELECT value FROM engine_group_aggregate_meta WHERE name='alias_history_lost'"
								).get() as { value: number } | undefined
							)?.value
						)
							this.invalidateAliases()
						// A bounded history cannot recover discarded identity proof: degrade explicitly.
						this.statement(
							"INSERT INTO engine_group_aggregate_meta(name,value) VALUES ('alias_history_lost',1) ON CONFLICT(name) DO UPDATE SET value=1"
						).run()
						this.statement(
							'DELETE FROM engine_group_alias_history WHERE lid IN (SELECT lid FROM engine_group_alias_evicted ORDER BY rowid LIMIT ?)'
						).run(historyCount - 100_000)
						this.statement(
							'DELETE FROM engine_group_alias_evicted WHERE rowid IN (SELECT rowid FROM engine_group_alias_evicted ORDER BY rowid LIMIT ?)'
						).run(historyCount - 100_000)
					}

					const after = this.aliasStates([...updates.keys()])
					for (const lid of updates.keys())
						if (readState(before.get(lid)) !== readState(after.get(lid))) changed.add(lid)
					affected = this.referencedLids(changed)
					// Applied together with the alias: a close or crash before the pass finishes cannot lose it.
					this.recordTargetedRepublication(affected)
					if (selfState !== this.selfAliasState()) this.invalidateAliases()
				})
				.immediate()
		else
			for (const [lid, pn] of updates) {
				const state = this.memoryAliasState(lid)
				const prior = this.conflictingAliases.has(lid) ? '' : (this.aliases.get(lid) ?? this.evictedAliases.get(lid))
				this.evictedAliases.delete(lid)
				if (!pn || (prior !== undefined && prior !== pn)) {
					this.aliases.delete(lid)
					this.conflictingAliases.add(lid)
				} else this.aliases.set(lid, pn)
				if (this.memoryAliasState(lid) !== state) changed.add(lid)
				if (this.aliases.size + this.conflictingAliases.size > 100_000) {
					const oldest = this.aliases.size
						? this.aliases.keys().next().value!
						: this.conflictingAliases.keys().next().value!
					changed.add(oldest)
					this.evictedAliases.set(oldest, this.aliases.get(oldest) ?? '')
					this.aliases.delete(oldest)
					this.conflictingAliases.delete(oldest)
					if (this.evictedAliases.size > 100_000) {
						this.historyLost = true
						this.evictedAliases.delete(this.evictedAliases.keys().next().value!)
					}
				}
			}

		if (!this.db) {
			affected = this.referencedLids(changed)
			this.recordTargetedRepublication(affected)
			if ((!historyWasLost && this.historyLost) || memorySelfState !== this.selfAliasState()) this.invalidateAliases()
		}

		return affected
	}
	/**
	 * Keys that hold a receipt or proven-audience entry for any of `lids`, strictly after `cursor`,
	 * in key order. Unbounded per call; event-loop owners use {@link affectedKeyCursor} instead.
	 */
	*affectedKeys(lids: string[], cursor?: WAMessageKey): Generator<WAMessageKey> {
		const merge = this.affectedKeyCursor(lids, cursor)
		for (;;) {
			const step = merge.next(Infinity)
			if ('done' in step) return
			if ('key' in step) yield step.key
		}
	}
	/**
	 * Resumable form of {@link affectedKeys}. Durable ledgers merge one indexed keyset cursor per
	 * LID and source (receipt user index, evidence LID primary key); every refill is a single-index
	 * SEARCH of at most 64 rows, and `next(pageBudget)` runs at most `pageBudget` refills before it
	 * answers `pending`. Work per call is therefore bounded by the budget, not by the number of
	 * LIDs or the remaining suffix. A cursor whose refill threw must be discarded and recreated
	 * from the last returned key.
	 */
	affectedKeyCursor(lids: string[], cursor?: WAMessageKey): GroupAggregateKeyCursor {
		const unique = [...new Set(lids)]
		if (!this.db) {
			let keys: WAMessageKey[] | undefined
			let index = 0
			return {
				next: () => {
					if (!keys) {
						const ids = new Set<string>()
						for (const lid of unique) for (const id of this.lidKeys.get(lid) || []) ids.add(id)
						keys = [...ids]
							.map(id => this.entries.get(id)?.key)
							.filter((key): key is WAMessageKey => !!key && (!cursor || compareKeys(key, cursor) > 0))
							.sort(compareKeys)
					}

					return index < keys.length ? { key: keys[index++]! } : { done: true }
				}
			}
		}

		const start: KeyCursor = cursor ? [cursor.remoteJid!, cursor.fromMe ? 1 : 0, cursor.id!] : ['', -1, '']
		type Source = { sql: string; lid: string; after: KeyCursor; rows: KeyRow[]; next: number; exhausted: boolean }
		let sources: Source[] = unique.flatMap(lid =>
			[RECEIPT_LID_PAGE, EVIDENCE_LID_PAGE].map(sql => ({
				sql,
				lid,
				after: start,
				rows: [],
				next: 0,
				exhausted: false
			}))
		)
		return {
			next: pageBudget => {
				let pages = 0
				for (const source of sources) {
					if (source.next < source.rows.length || source.exhausted) continue
					if (pages >= pageBudget) return { pending: true }
					pages++
					source.rows = this.statement(source.sql).all(source.lid, ...source.after) as KeyRow[]
					source.next = 0
					source.exhausted = source.rows.length < PAGE
					const last = source.rows.at(-1)
					if (last) source.after = [last.chat_jid, last.from_me, last.key_id]
				}

				sources = sources.filter(source => source.next < source.rows.length)
				if (!sources.length) return { done: true }
				let min = sources[0]!.rows[sources[0]!.next]!
				for (const source of sources) {
					const head = source.rows[source.next]!
					if (compareRows(head, min) < 0) min = head
				}

				// The same key may sit at the head of several sources: consume it from all of them.
				for (const source of sources) if (compareRows(source.rows[source.next]!, min) === 0) source.next++
				return { key: { remoteJid: min.chat_jid, fromMe: !!min.from_me, id: min.key_id } }
			}
		}
	}
	/**
	 * Applies `mappings` and reads every affected key synchronously (unbounded; event-loop owners use
	 * the queue). The returned aggregates cover the targeted republication the batches recorded.
	 */
	reconcileAliases(mappings: { lid: string; pn: string }[]): GroupReceiptAggregate[] {
		const results = new Map<string, GroupReceiptAggregate>()
		for (let i = 0; i < mappings.length; i += 64) {
			const lids = this.applyAliasBatch(mappings.slice(i, i + 64))
			const tokens = this.targetedRepublicationTokens(lids)
			for (const key of this.affectedKeys(lids)) results.set(this.id(key), this.get(key))
			this.completeTargetedRepublication(tokens)
		}

		return [...results.values()]
	}

	get(key: WAMessageKey): GroupReceiptAggregate {
		const read = () => this.readAggregate(key)
		return this.db ? this.db.transaction(read)() : read()
	}

	/**
	 * A constant number of statements per durable read (evidence, receipts, self registry, history
	 * flag, one alias join, one eviction join, incomplete flag), whatever the number of identities;
	 * every stored identity is normalized once.
	 */
	private readAggregate(key: WAMessageKey): GroupReceiptAggregate {
		const entry = this.entry(key, false)
		const self = this.selfIdentities()
		const selfPns = [...self].filter(isPn)
		const selfLids = [...self].filter(isLid)
		const receiptJids = [...entry.receipts.keys()]
		const audiences = entry.evidence.map(e => e.recipientJids?.map(userJid))
		const keyLids = new Set<string>()
		let keyHasPn = false
		for (const jids of [receiptJids, ...audiences])
			for (const jid of jids || []) {
				if (isLid(jid)) keyLids.add(jid)
				else if (isPn(jid)) keyHasPn = true
			}

		// Self exclusion needs a self-LID alias only when no self PN is known and the key has PN identities.
		const selfNeedsAlias = !selfPns.length && keyHasPn
		const dependencies = [...new Set([...keyLids, ...(selfNeedsAlias ? selfLids : [])])]
		const lookups = [...new Set([...keyLids, ...selfLids])]
		let lostIdentity =
			dependencies.some(lid => this.evictedAliases.has(lid)) || (this.historyLost && dependencies.length > 0)
		if (this.db) {
			lostIdentity =
				dependencies.length > 0 &&
				!!(
					this.statement("SELECT value FROM engine_group_aggregate_meta WHERE name='alias_history_lost'").get() as
						| { value: number }
						| undefined
				)?.value
			this.aliases.clear()
			this.conflictingAliases.clear()
			if (lookups.length)
				for (const row of this.statement(ALIASES_OF).all(JSON.stringify(lookups)) as { lid: string; pn: string }[]) {
					if (row.pn) this.aliases.set(row.lid, row.pn)
					else this.conflictingAliases.add(row.lid)
				}

			if (dependencies.length && !lostIdentity)
				lostIdentity = !!(this.statement(ANY_EVICTED).get(JSON.stringify(dependencies)) as { lost: number }).lost
		}

		const canonical = (jid: string) => this.aliases.get(jid) || jid
		const selfUsers = new Set([...self].map(canonical))
		// Whether a non-excluded identity could still be the account itself with current knowledge.
		const selfPnKnown = selfPns.length > 0 || (selfLids.length > 0 && selfLids.every(lid => this.aliases.has(lid)))
		const decidable = (jid: string) =>
			isLid(jid) ? selfLids.length > 0 || (this.aliases.has(jid) && selfPnKnown) : selfPnKnown
		let undecidedSelf = false
		const users = new Map<string, number>()
		for (const [jid, kind] of entry.receipts) {
			const user = canonical(jid)
			if (selfUsers.has(user)) continue
			if (!decidable(jid)) undecidedSelf = true
			users.set(user, Math.max(users.get(user) || 0, rank[kind]))
		}

		const trusted = entry.evidence.flatMap((e, index) => (isTrustedProof(e) ? [{ e, audience: audiences[index] }] : []))
		const counts = new Set(trusted.map(({ e }) => e.recipientCount!))
		// A conflicting self-LID alias matters only to keys that depend on it (the same rule as eviction):
		// when it is one of the key's own identities (checked below), or when self exclusion needs it.
		let conflict =
			counts.size > 1 ||
			(selfNeedsAlias && selfLids.some(jid => this.conflictingAliases.has(jid))) ||
			receiptJids.some(jid => this.conflictingAliases.has(jid)) ||
			trusted.some(({ audience }) => audience?.some(jid => this.conflictingAliases.has(jid)))
		let audience: Set<string> | undefined
		for (const { e: proof, audience: normalized } of trusted) {
			if (!normalized) continue
			const recipients = new Set(normalized.map(canonical).filter(jid => jid && !selfUsers.has(jid)))
			if (normalized.some(jid => !jid) || recipients.size !== proof.recipientCount) conflict = true
			if (audience && (audience.size !== recipients.size || [...audience].some(jid => !recipients.has(jid))))
				conflict = true
			audience = recipients
		}

		const eligible = [...users].filter(([jid]) => !audience || audience.has(jid))
		const deliveredCount = eligible.filter(([, state]) => state >= 1).length
		const readCount = eligible.filter(([, state]) => state >= 2).length
		const playedCount = eligible.filter(([, state]) => state >= 3).length
		const count = counts.size === 1 ? [...counts][0]! : null
		// Unknown PN/LID overlap must not double-count a user in count-only evidence.
		const unresolvedAliases =
			!audience &&
			[...users.keys()].some(jid => jid.endsWith('@lid')) &&
			[...users.keys()].some(jid => jid.endsWith('@s.whatsapp.net'))
		// Count-only proof cannot exclude an identity that might be the account itself. A trusted
		// audience proof attests its members as recipients, and only audience members are counted.
		const unknownSelf = !audience && undecidedSelf
		const incomplete =
			entry.incomplete ||
			(!!this.db &&
				!!(
					this.statement(
						'SELECT incomplete FROM engine_group_aggregate_touch WHERE chat_jid=? AND from_me=? AND key_id=?'
					).get(...keyArgs(key)) as { incomplete: number } | undefined
				)?.incomplete)
		const state = conflict
			? 'conflict'
			: count !== null && !unresolvedAliases && !lostIdentity && !incomplete && !unknownSelf
				? 'authoritative'
				: 'unknown'
		return {
			key: { ...entry.key },
			recipientCount: state === 'authoritative' ? count : null,
			deliveredCount,
			readCount,
			playedCount,
			allDelivered: state === 'authoritative' ? deliveredCount >= count! : null,
			allRead: state === 'authoritative' ? readCount >= count! : null,
			allPlayed: state === 'authoritative' ? playedCount >= count! : null,
			evidenceState: state,
			evidence: entry.evidence.map(e => ({
				...e,
				...(e.recipientJids ? { recipientJids: [...e.recipientJids] } : {})
			})),
			durable: !!this.db
		}
	}
}
