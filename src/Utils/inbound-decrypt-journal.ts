import { createHash } from 'crypto'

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
 * Divergence: the app replays a leftover `chat_stanza_queue` row locally on
 * restart, without decrypting again (`X/RunnableC30384DRo.java:246-313`). The
 * engine has no stanza queue; the journal is read when the server redelivers
 * the stanza and the decrypt fails.
 */
export type InboundDecryptJournalEntry = {
	/** see {@link inboundDecryptJournalKey} */
	key: string
	stanzaId: string
	chatJid?: string
	senderJid?: string
	e2eType: 'pkmsg' | 'msg' | 'skmsg'
	/** the cipher output as the decrypt returned it (still padded) */
	plaintext: Uint8Array
}

export interface InboundDecryptJournal {
	/** Must be durable on return; a throw aborts the Signal key commit. */
	put(entry: InboundDecryptJournalEntry): void | Promise<void>
	get(key: string): Uint8Array | undefined | Promise<Uint8Array | undefined>
	delete(keys: string[]): void | Promise<void>
	/** Drops entries created before `createdBeforeMs`; returns how many. */
	prune?(createdBeforeMs: number): number | Promise<number>
}

/**
 * How long an unconfirmed entry is kept before the start-up prune drops it.
 * Engine choice: the app source read for A51-01 gives no server redelivery
 * horizon to copy.
 */
export const DEFAULT_INBOUND_DECRYPT_JOURNAL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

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
