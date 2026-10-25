import { createHash } from 'crypto'
import type { SignalDataSet } from '../Types/Auth'
import type { BinaryNode } from '../WABinary'
import { isHostedLidUser, isHostedPnUser, isLidUser, isPnUser, jidNormalizedUser } from '../WABinary/jid-utils'

/**
 * Plaintext journal for inbound Signal decrypts (A51-01).
 *
 * The Signal key store commits the ratchet advance when the decrypt
 * transaction closes, before the message reaches the consumer. Without a
 * journal, a crash or a rejected admission in that window leaves the chain
 * advanced and the plaintext nowhere: the redelivered ciphertext then fails
 * with "Key used already" / "old counter".
 *
 * Same ordering as the app (Messenger 2.26.36.72), which is ordered, not
 * atomic: the libsignal DecryptionCallback persists the plaintext before the
 * key store runs (pkmsg `X/C29345Cti.java:591-594`, msg `:650-653`, skmsg
 * `X/AbstractC29177CqL.java:126-128`); the plaintext goes into a generated
 * `chat_stanza_queue` row in its own committed transaction
 * (`X/C34751fd.java:254-283`), and the session is stored afterwards in another
 * one (`X/C09320bg.java:3045-3082`).
 *
 * Here `put` runs inside the decrypt transaction, before the key commit, and
 * must be durable when it returns. If it throws, the transaction rolls back and
 * the stanza is not confirmed. Entries are deleted after the success ACK.
 *
 * Atomic-capable adapters commit this journal with Signal mutations. Pending
 * envelopes of the current account can be replayed locally on restart; legacy
 * rows without envelopes remain available only for server-redelivery fallback.
 * Delivery is at-least-once.
 */
export type InboundDecryptJournalEntry = {
	/** see {@link inboundDecryptJournalKey} */
	key: string
	stanzaId: string
	/**
	 * Source chat of the envelope ({@link inboundJournalSourceChat}): the peer of a
	 * self-sync copy, the group/broadcast of a member's stanza, otherwise the
	 * sender. Kept so a row whose envelope is unreadable still names its chat.
	 */
	chatJid?: string
	/** Signal author of the child (the member for group/broadcast stanzas). */
	senderJid?: string
	e2eType: 'pkmsg' | 'msg' | 'skmsg'
	/** the cipher output as the decrypt returned it (still padded) */
	plaintext: Uint8Array
	/** Original envelope for local at-least-once restart recovery. */
	stanza?: BinaryNode
	/**
	 * Account that decrypted the row ({@link inboundJournalAccountKey}). The SQLite
	 * adapters persist it so that `bindAccount` can exclude rows of a previous
	 * account from replay, and answer reads of the row to that account only.
	 */
	accountKey?: string
	/**
	 * Claim conversation the writer chose for the row: the LID the envelope
	 * declares for its own source chat ({@link inboundJournalDeclaredLid}, never
	 * the account's own LID for another chat); `null` stores none. When it is
	 * absent the SQLite adapters derive it from the envelope, without the account
	 * check.
	 */
	conversationJid?: string | null
}

/**
 * Retry state a claim found on a row and the time it charged it. It travels with
 * the claimed row, so a refund reverts exactly that claim's charge
 * ({@link InboundDecryptJournal.refundClaimAttempts}).
 */
export type InboundDecryptJournalClaimCharge = {
	attempts: number
	lastAttemptMs: number
	chargedAtMs: number
}

/** One join request: a claim conversation and pending rows (by sequence) to claim with it. */
export type InboundDecryptJournalConversationJoin = {
	conversation: string
	sequences: readonly number[]
	/**
	 * The conversation key the caller checked for each listed row, in the order of
	 * `sequences` ({@link InboundDecryptJournal.pendingConversationKeys}). A row
	 * still pending under another key is not joined, and the request then reports
	 * `false`.
	 */
	keys?: readonly string[]
}

/** A pending row to detach from a claim conversation its chat does not map to. */
export type InboundDecryptJournalConversationDetach = {
	sequence: number
	conversation: string
	/**
	 * Keys recovery accepts for the row's own chat: its source chat and its
	 * accepted identities, never its claim conversation (for a row stored under
	 * `conversation`, the root of that LID's group, which can be a key of the peer
	 * the LID belongs to). Whether or not the row was still stored under
	 * `conversation`, the row's chat leaves that LID's group: the group's keys that
	 * are, or can be, keys of the chat (see
	 * {@link InboundDecryptJournal.detachPendingConversation}) form their own group,
	 * and the LID keeps its other keys joined.
	 */
	keys?: readonly string[]
}

export type InboundDecryptJournalPending = {
	key: string
	/** Present only for an envelope that passed {@link parseInboundJournalEnvelope}. */
	stanza?: BinaryNode
	/** Why the persisted envelope cannot be used; its row is retained. */
	error?: unknown
	/**
	 * Persisted, normalized source-chat identity of the row. The SQLite adapters
	 * return it for every claimed row, so a corrupt or malformed envelope still
	 * holds back its own chat.
	 */
	chatJid?: string
	/** Persisted Signal author; orders status rows per poster when the envelope is unusable. */
	senderJid?: string
	/** Persisted write time (wall clock); bounds the live guard window, never the order. */
	createTimeMs?: number
	/**
	 * Persisted insertion order (the SQLite rowid), as the app reads its stanza
	 * queue `ORDER BY _id`. Recovery dispatches rows in this order; claims
	 * without it fall back to {@link createTimeMs}.
	 */
	sequence?: number
	/**
	 * Claim conversation the row was claimed under (SQLite claims): every row of
	 * one conversation in a claim carries the same value.
	 */
	conversation?: string
	/** The retry charge this claim made on the row (SQLite claims). */
	claimCharge?: InboundDecryptJournalClaimCharge
}

export interface InboundDecryptJournal {
	/**
	 * The storage this object writes to. Journal objects with the same scope share
	 * the process-wide in-flight registry ({@link inboundJournalInFlight}), so a
	 * re-created auth adapter over the same database still sees the rows an
	 * earlier socket is handling. The SQLite adapters use the database file
	 * SQLite reports, resolved to its real path (links, `..` and, on Windows, the
	 * on-disk case of every component, then lower-cased), or the connection itself
	 * for an in-memory database; other journals default to the object.
	 */
	readonly storageScope?: object | string
	/**
	 * Bounded indexed existence check, independent of the recovery quota. Current
	 * cipher keys may retry. `chatJids` are one conversation's normalized source
	 * identities ({@link inboundJournalSourceChat} and its PN/LID aliases): the
	 * peer of a self-sync copy, the group/broadcast chat of a member's stanza,
	 * never our own account for another conversation. The SQLite adapters only
	 * count pending rows (not released, not excluded by {@link bindAccount}) whose
	 * write time lies within a few minutes of now, on either side.
	 */
	hasPendingForChat?(chatJids: readonly string[], excludeKeys: readonly string[]): boolean | Promise<boolean>
	/**
	 * Insertion order ({@link InboundDecryptJournalPending.sequence}) of the oldest
	 * pending row of exactly this normalized source chat whose key is not
	 * excluded, without the live guard's time window. Recovery uses it to hold a
	 * claimed row while an older row of the row's own chat or of one of its
	 * PN/LID aliases is pending outside the claim.
	 */
	oldestPendingSequenceForChat?(
		chatJid: string,
		excludeKeys: readonly string[]
	): number | undefined | Promise<number | undefined>
	/**
	 * The envelope reached a confirmed CIPHERTEXT outcome: keep its decrypted
	 * children for an exact-cipher redelivery, but stop blocking its chat and
	 * exclude it from local recovery replay.
	 */
	releasePendingGuard?(keys: string[]): void | Promise<void>
	/**
	 * Excludes, durably, every pending row not bound to `accountKey` (rows of a
	 * previous account and rows written before the binding existed) from claims,
	 * the live guard and {@link get}/{@link getCommitted}. The rows are kept until
	 * the retention {@link prune}, never replayed. Returns how many rows this call
	 * excluded.
	 */
	bindAccount?(accountKey: string): number | Promise<number>
	/**
	 * Persist a bounded retry claim before parsing or processing envelopes. Never
	 * deletes evidence. Within one conversation the claimed rows are a prefix of
	 * its pending rows in insertion order; conversations are rotated by the retry
	 * state of their oldest pending row. The SQLite adapters key a row by the LID
	 * its writer stored for it ({@link InboundDecryptJournalEntry.conversationJid},
	 * else {@link inboundJournalDeclaredLid}) or else its source chat, and claim the
	 * keys a join recorded together ({@link mergePendingConversation}) as one
	 * conversation; each claimed row carries that conversation and its charge.
	 */
	claimPending?(limit: number): InboundDecryptJournalPending[] | Promise<InboundDecryptJournalPending[]>
	/**
	 * Reverts the retry charge that the claim which returned these rows made on
	 * them (their {@link InboundDecryptJournalPending.claimCharge}), for claimed
	 * rows the caller held without attempting them. A row whose retry state
	 * changed since (any later claim charged it) keeps that state. Returns how
	 * many rows were reverted.
	 */
	refundClaimAttempts?(
		rows: ReadonlyArray<Pick<InboundDecryptJournalPending, 'key' | 'claimCharge'>>
	): number | Promise<number>
	/**
	 * The claim conversation key each pending row (by
	 * {@link InboundDecryptJournalPending.sequence}) is stored under: its stored
	 * conversation, else its source chat; `undefined` for a row that is no longer
	 * pending. A joined key is returned as itself, not as its joined conversation.
	 * Recovery checks these keys against the local mapping before it joins
	 * through them; without this method it joins nothing.
	 */
	pendingConversationKeys?(sequences: readonly number[]): Array<string | undefined> | Promise<Array<string | undefined>>
	/**
	 * Durably joins claim conversations: for each request, the conversation of
	 * every listed pending row (by {@link InboundDecryptJournalPending.sequence},
	 * at most 16) is joined with `conversation`, so the next claims take their
	 * rows as one insertion-order prefix. Only the grouping changes: no journal
	 * row is written, deleted, released or reordered. Returns, per request,
	 * whether this call joined `conversation` with every listed row's conversation
	 * and at least one of them was not joined with it before; a joined
	 * conversation never exceeds 16 conversation keys. With `keys`, a row whose
	 * stored key changed since the caller read it is not joined.
	 */
	mergePendingConversation?(joins: readonly InboundDecryptJournalConversationJoin[]): boolean[] | Promise<boolean[]>
	/**
	 * Clears the claim conversation of these pending rows (by sequence) when it is
	 * still `conversation`, so they are claimed under their source chat again, and
	 * separates the row's chat from the group of `conversation`. A key of that
	 * group leaves with the chat when it is one of the row's `keys`, or when it is
	 * not a form of the LID's own user and the chat has no accepted key of its
	 * kind (PN or LID), so it can be another key of the chat; every other key (a
	 * form of the LID's user, a PN or LID of another user than the chat's) stays
	 * joined with the LID. Each part keeps its joins under one root; nothing is
	 * written when no key of the group is, or can be, the chat's. Recovery calls
	 * it for a row whose envelope declares, or whose stored conversation is, a
	 * LID the local mapping or the account check rejects for the row's chat.
	 * Returns how many journal rows changed.
	 */
	detachPendingConversation?(rows: readonly InboundDecryptJournalConversationDetach[]): number | Promise<number>
	/**
	 * Bounded keyset scan. Legacy rows without envelopes are redelivery-only. A
	 * row whose envelope cannot be read is returned with `error` (and its
	 * persisted identity) instead of `stanza`, so it cannot abort the scan.
	 */
	listPending?(
		afterKey: string,
		limit: number
	): InboundDecryptJournalPending[] | Promise<InboundDecryptJournalPending[]>
	/** Must be durable on return; a throw aborts the Signal key commit. */
	put(entry: InboundDecryptJournalEntry): void | Promise<void>
	/**
	 * The stored plaintext of a cipher key. `accountKey` is the reading account
	 * ({@link inboundJournalAccountKey}), `null` when it is unknown. The SQLite
	 * adapters never answer a row excluded by {@link bindAccount}; for a reading
	 * account (`accountKey`, else the account this object was last bound to) they
	 * answer only rows bound to it and rows without an account that are not
	 * pending (develop rows, ordered or released rows, read as develop reads
	 * them); for `null`, only the latter. A row bound to another account is never
	 * answered; a row without an account cannot be attributed and keeps
	 * develop's semantics.
	 */
	get(key: string, accountKey?: string | null): Uint8Array | undefined | Promise<Uint8Array | undefined>
	/**
	 * As {@link get}, only rows proven to have committed with their Signal
	 * mutations, and for a reading account only rows bound to it: this lookup
	 * answers before any Signal decrypt, so a row without an account is left to
	 * the decrypt and to {@link get} after it. Legacy rows are excluded.
	 */
	getCommitted?(key: string, accountKey?: string | null): Uint8Array | undefined | Promise<Uint8Array | undefined>
	delete(keys: string[]): void | Promise<void>
	/**
	 * Drops, before the cutoff, only rows that can never be replayed locally:
	 * legacy entries without recovery envelopes, ordered rows (written by
	 * {@link put} outside an atomic Signal commit, so never claimed and never
	 * guarding), released rows (confirmed CIPHERTEXT outcomes kept for an
	 * exact-cipher redelivery) and rows excluded by {@link bindAccount} (never
	 * replayed nor read). Never pending atomic envelopes. The SQLite adapters also
	 * drop the conversation joins none of whose keys still has a pending row; the
	 * count returned is journal rows only.
	 */
	prune?(createdBeforeMs: number): number | Promise<number>
}

/** Reject cross-database categories before the atomic writer has any side effects. */
export const assertInboundSignalMutations = (data: SignalDataSet): void => {
	const allowed = new Set(['session', 'identity-key', 'pre-key', 'sender-key'])
	for (const [type, bucket] of Object.entries(data)) {
		if (bucket && Object.keys(bucket).length && !allowed.has(type)) {
			throw new Error(`atomic inbound journal cannot include key category ${type}`)
		}
	}
}

/**
 * Retention of rows that only a server redelivery of the same ciphertext can
 * use (legacy entries without envelopes, ordered rows and released rows) and of
 * rows the account binding excluded, pruned on socket start in every journal
 * mode. Pending atomic envelopes are never expired. Engine choice: the app
 * source supplies no server redelivery horizon; 30 days matches the period
 * WhatsApp's privacy policy states for keeping undelivered messages.
 */
export const DEFAULT_INBOUND_DECRYPT_JOURNAL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

/**
 * Account binding of journal rows: the SHA-256 of the account's Signal identity
 * public key. A new pairing or registration generates a new identity key, so
 * rows of a previous account never match, even for the same phone number.
 */
export const inboundJournalAccountKey = (identityPublicKey: Uint8Array | undefined): string | undefined =>
	identityPublicKey?.length ? createHash('sha256').update(identityPublicKey).digest('hex') : undefined

const inFlightByObject = new WeakMap<object, Map<string, number>>()
const inFlightByStorage = new Map<string, Map<string, number>>()

/**
 * Process-wide registry of journal keys whose stanza a socket is still
 * handling, per storage ({@link InboundDecryptJournal.storageScope}, else the
 * journal object). A socket whose teardown drain expired can still be admitting
 * a row when the next socket over the same database claims it, also through a
 * new auth adapter; the new socket holds such rows (and their chat) instead of
 * replaying them concurrently. It lives in memory: a crash leaves nothing held,
 * and another process over the same file does not see it.
 */
export const inboundJournalInFlight = (journal: object & { readonly storageScope?: object | string }) => {
	const scope = journal.storageScope ?? journal
	const registryOf = (create: boolean) => {
		let keys = typeof scope === 'string' ? inFlightByStorage.get(scope) : inFlightByObject.get(scope)
		if (!keys && create) {
			keys = new Map()
			if (typeof scope === 'string') inFlightByStorage.set(scope, keys)
			else inFlightByObject.set(scope, keys)
		}

		return keys
	}

	return {
		has: (key: string) => !!registryOf(false)?.has(key),
		/** Registers the keys and returns the matching release, which is idempotent. */
		hold: (held: readonly string[]) => {
			const registry = registryOf(true)!
			for (const key of held) registry.set(key, (registry.get(key) ?? 0) + 1)
			let released = false
			return () => {
				if (released) return
				released = true
				for (const key of held) {
					const count = (registry.get(key) ?? 1) - 1
					if (count > 0) registry.set(key, count)
					else registry.delete(key)
				}

				if (!registry.size && typeof scope === 'string' && inFlightByStorage.get(scope) === registry) {
					inFlightByStorage.delete(scope)
				}
			}
		}
	}
}

/** Infrastructure failures must escape the ciphertext/retry-receipt path. */
export class InboundDecryptJournalError extends Error {
	constructor(
		readonly operation: 'read' | 'write' | 'key-commit',
		readonly cause: unknown
	) {
		super(`inbound decrypt journal ${operation} failed: ${cause instanceof Error ? cause.message : String(cause)}`)
		this.name = 'InboundDecryptJournalError'
	}
}

/** Thrown when the journal could not store a plaintext; the decrypt is aborted. */
export class InboundDecryptJournalWriteError extends InboundDecryptJournalError {
	constructor(cause: unknown) {
		super('write', cause)
		this.name = 'InboundDecryptJournalWriteError'
	}
}

/**
 * One entry per encrypted child: the stanza id plus a digest of that child's
 * ciphertext. A redelivery carries the same bytes; a sender resend after a
 * retry receipt carries new ciphertext and so never matches an old entry.
 */
export const inboundDecryptJournalKey = (stanzaId: string, ciphertext: Uint8Array): string =>
	`${stanzaId}:${createHash('sha256').update(ciphertext).digest('hex')}`

const hasChatAt = (value: unknown): value is string =>
	typeof value === 'string' && value.indexOf('@') > 0 && value.indexOf('@') < value.length - 1

/**
 * Source chat of an envelope, before normalization: the `recipient` of a copy
 * we sent from another device (self-sync), the group/broadcast `from` of a
 * member's stanza, otherwise `fallback` (the sender). This is the TypeScript
 * twin of `INBOUND_JOURNAL_CHAT_SQL`; both must stay identical so a persisted
 * row and a live stanza of one conversation meet on the same identity.
 */
export const inboundJournalSourceChat = (
	attrs: Readonly<Record<string, unknown>>,
	fallback?: string
): string | undefined => {
	const { recipient, participant, from } = attrs
	if (typeof recipient === 'string' && recipient.indexOf('@') > 0) return recipient
	if (
		typeof participant === 'string' &&
		typeof from === 'string' &&
		(from.endsWith('@g.us') || from.endsWith('@broadcast'))
	) {
		return from
	}

	return fallback
}

/**
 * The LID a PN-addressed envelope declares for its own source chat: the
 * `peer_recipient_lid` (else `recipient_lid`) of a self-sync copy, the
 * `sender_lid` of any other stanza from a PN user, in the matching domain (a
 * `@lid` for `@s.whatsapp.net`, a `@hosted.lid` for `@hosted`). The SQLite claim
 * keeps such a row in the conversation of that LID, the form to which the app's
 * jid_map store resolves a PN user (`JidMapStore/GET_LIDS_BY_JID`: Business
 * 2.26.40.73 `X/C0YR.java:22`, Consumer 2.26.42.2 `X/C08640ai.java:24`). With
 * `ownJids` (the account's PN and LID), the account's own LID is declared only
 * for the account's own chat. Group, status and LID chats declare nothing here.
 * It only groups rows for the claim: it never becomes a task key, a stored
 * mapping or a session migration.
 */
export const inboundJournalDeclaredLid = (
	attrs: Readonly<Record<string, unknown>>,
	sourceChat: string | undefined,
	ownJids: ReadonlyArray<string | undefined> = []
): string | undefined => {
	const source = jidNormalizedUser(sourceChat)
	const hosted = isHostedPnUser(source)
	if (!hosted && !isPnUser(source)) return undefined
	const { recipient, peer_recipient_lid, recipient_lid, sender_lid } = attrs
	const declared =
		typeof recipient === 'string' && recipient.indexOf('@') > 0 ? peer_recipient_lid || recipient_lid : sender_lid
	const lid = typeof declared === 'string' ? jidNormalizedUser(declared) : ''
	if (!(hosted ? isHostedLidUser(lid) : isLidUser(lid))) return undefined
	const own = ownJids.map(jid => jidNormalizedUser(jid)).filter(Boolean)
	return own.includes(lid) && !own.includes(source) ? undefined : lid
}

const MAX_ENVELOPE_DEPTH = 32

const assertNodeShape = (value: unknown, depth: number): void => {
	if (depth > MAX_ENVELOPE_DEPTH) throw new Error('inbound journal envelope is nested too deeply')
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		throw new Error('inbound journal envelope node is not an object')
	}

	const { tag, attrs, content } = value as { tag?: unknown; attrs?: unknown; content?: unknown }
	if (typeof tag !== 'string' || !tag) throw new Error('inbound journal envelope node has no tag')
	if (typeof attrs !== 'object' || attrs === null || Array.isArray(attrs)) {
		throw new Error('inbound journal envelope node has no attrs')
	}

	for (const attr of Object.values(attrs)) {
		if (attr !== undefined && typeof attr !== 'string') throw new Error('inbound journal envelope attr is not a string')
	}

	if (Array.isArray(content)) {
		for (const child of content) assertNodeShape(child, depth + 1)
	} else if (
		content !== undefined &&
		content !== null &&
		typeof content !== 'string' &&
		!(content instanceof Uint8Array)
	) {
		throw new Error('inbound journal envelope node has invalid content')
	}
}

/**
 * Validates a persisted envelope before recovery relies on any of its fields:
 * a `message` node of string attrs with an id, a sender/recipient/participant
 * that are JIDs, and an `enc` child whose ciphertext produces exactly this
 * row's journal key. A JSON-valid but malformed envelope is as unusable as
 * corrupt JSON: the caller retains the row and holds its persisted chat.
 */
export const parseInboundJournalEnvelope = (key: string, value: unknown): BinaryNode => {
	assertNodeShape(value, 0)
	const node = value as BinaryNode
	if (node.tag !== 'message') throw new Error('inbound journal envelope is not a message stanza')
	const { id, from, recipient, participant } = node.attrs
	if (!id) throw new Error('inbound journal envelope has no stanza id')
	if (!hasChatAt(from)) throw new Error('inbound journal envelope has no valid sender')
	for (const jid of [recipient, participant]) {
		if (jid !== undefined && !hasChatAt(jid)) throw new Error('inbound journal envelope has an invalid address')
	}

	const bound =
		Array.isArray(node.content) &&
		node.content.some(
			child =>
				child.tag === 'enc' &&
				child.content instanceof Uint8Array &&
				inboundDecryptJournalKey(id, child.content) === key
		)
	if (!bound) throw new Error('inbound journal envelope does not carry the ciphertext of its row')
	return node
}
