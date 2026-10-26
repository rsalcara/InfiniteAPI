import { createHmac } from 'crypto'
import * as libsignal from 'libsignal'

/**
 * Reconciles a contact's PN session record with its LID one when the PN→LID session migration
 * (`migrateSession`) learns the pair (re-audits F55-R2-01, F55-R3).
 *
 * Before the pair is known the two addresses are separate rows. The same Signal session (one base
 * key) can then be used under both: a stanza from the LID with no PN announced decrypts on the LID
 * row, one from the PN with no LID announced on the PN row, so each copy consumed messages the
 * other still has keys for. Once the pair is known every encrypt and decrypt of the contact uses
 * the LID row, so what the LID row ends up holding must carry everything either copy consumed or
 * sent: keeping the LID copy as it is let a ciphertext the PN copy had consumed be accepted
 * again, and copying the PN copy over it did the same for one the LID copy had consumed (and
 * rolled back a LID session that went on after an earlier migration).
 *
 * For a session (base key) present in both, the copy that is ahead in the ratchet is the base:
 * the one holding a receiving chain the other lacks; with the same chains, the one that sent on
 * the shared sending chain or, after separate ratchet steps, the only one that sent; otherwise
 * the one further along its receiving chains. On every receiving chain both hold, the result keeps
 * the base's chain key at the higher counter and only the message keys that both copies still
 * have, so a message either one decrypted stays consumed; a receiving chain only the other copy
 * holds is added; a longer shared sending chain is taken, so no message key is sent twice. A
 * session either copy closed stays closed. A session only the PN record holds is added to the
 * LID record, and of the open sessions the most recently created stays open (as libsignal opens
 * the newest session a prekey message brings).
 *
 * When both copies sent after separate ratchet steps, each on a sending chain of its own (or each
 * holds a receiving chain the other lacks), the session forked: the peer takes the step whose
 * message reaches it first, and nothing here tells which. Picking one breaks the session whenever
 * the peer took the other. Both are kept instead, closed: the LID branch under the base key and
 * the PN branch next to it (`forkedKey`), with what both consumed on the receiving chains they
 * share. The peer's next message decrypts on the branch it took (libsignal tries every session of
 * the record, closed ones included), and with no open session our next send fetches the peer's
 * bundle and starts a new session (`assertSessions`). A later migration (a restart) leaves a forked
 * session as it is: the PN copy has not moved since, every encrypt and decrypt having used the LID
 * row.
 *
 * Chains are matched by their remote ephemeral key, which within one session is the input of one
 * chain only. When both still hold a chain key and are at most `MAX_FORWARD_DERIVATION` apart,
 * deriving the lower one forward also has to meet the higher; a chain that does not is left as the
 * base has it.
 *
 * libsignal (libsignal-node 6) keeps this state in plain objects its typings do not describe:
 * `SessionRecord.sessions` by key (the base key; any key works, the record only reads the
 * entries), each entry's `_chains` by ephemeral key with `chainKey.counter` (the last message key
 * derived), `chainKey.key` (absent once the chain is closed) and `messageKeys` (derived and not
 * used yet), as `session_cipher.js` reads them.
 */

type MessageChain = {
	chainKey: { counter: number; key?: Buffer }
	chainType: number
	messageKeys: Record<string, Buffer>
}

type SessionEntry = {
	currentRatchet: { ephemeralKeyPair: { pubKey: Buffer } }
	indexInfo: { closed: number; used?: number; created?: number }
	pendingPreKey?: unknown
	_chains: Record<string, MessageChain>
}

type SessionRecordState = libsignal.SessionRecord & {
	sessions: Record<string, SessionEntry>
	removeOldSessions(): void
}

/** libsignal `ChainType`. */
const SENDING = 1
const RECEIVING = 2

/** libsignal refuses to derive more than this many message keys ahead (`fillMessageKeys`). */
const MAX_FORWARD_DERIVATION = 2000

/** The key of a forked session's PN branch, next to its base key (no base64 key holds a `#`). */
export const forkedKey = (baseKey: string) => `${baseKey}#pn-branch`

export type MigratedSessionDecision =
	/** The PN row holds no open session: nothing to migrate. */
	| { outcome: 'none' }
	/** The LID row holds no session: it takes the PN record. */
	| { outcome: 'copied'; record: Uint8Array }
	/** The LID record already holds everything the PN record has: it stays. */
	| { outcome: 'kept' }
	/** The LID row takes the reconciliation of both records; `forked` when a session forked. */
	| { outcome: 'merged'; record: Uint8Array; forked: boolean }

const deserialize = (stored: Uint8Array) => libsignal.SessionRecord.deserialize(stored) as SessionRecordState

const serialized = (record: libsignal.SessionRecord) => record.serialize()

/** A copy of one entry of `record`. */
const cloneEntry = (record: SessionRecordState, key: string) => deserialize(serialized(record)).sessions[key]!

/** JSON with object keys sorted, to compare two serialized records by content. */
const canonical = (value: unknown): string =>
	JSON.stringify(value, (_key, item: unknown) =>
		item && typeof item === 'object' && !Array.isArray(item)
			? Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)))
			: item
	)

const cloneChain = (chain: MessageChain): MessageChain => ({
	chainKey: {
		counter: chain.chainKey.counter,
		...(chain.chainKey.key ? { key: Buffer.from(chain.chainKey.key) } : {})
	},
	chainType: chain.chainType,
	messageKeys: Object.fromEntries(Object.entries(chain.messageKeys).map(([index, key]) => [index, Buffer.from(key)]))
})

/**
 * Whether two chains under one ephemeral key are the same chain: the lower one derived forward
 * meets the higher. Beyond what libsignal derives, the ephemeral key alone names the chain (see
 * the module doc): a copy that went more than 2000 messages further must still lose the keys the
 * other consumed (re-audit F55-R3-04).
 */
const sameChain = (a: MessageChain, b: MessageChain): boolean => {
	if (!a.chainKey.key || !b.chainKey.key) return true
	const [low, high] = a.chainKey.counter <= b.chainKey.counter ? [a, b] : [b, a]
	const steps = high.chainKey.counter - low.chainKey.counter
	if (steps > MAX_FORWARD_DERIVATION) return true
	let key = low.chainKey.key!
	for (let step = 0; step < steps; step++)
		key = createHmac('sha256', key)
			.update(Buffer.from([2]))
			.digest()
	return key.equals(high.chainKey.key!)
}

/** Whether `chain` still has the message key at `index`: never derived, or derived and not used. */
const available = (chain: MessageChain, index: number) =>
	index > chain.chainKey.counter || Object.prototype.hasOwnProperty.call(chain.messageKeys, String(index))

/** The receiving chain both copies hold: the further chain key, with only the message keys neither copy used. */
const intersectReceiving = (a: MessageChain, b: MessageChain): MessageChain => {
	const [high, low] = a.chainKey.counter >= b.chainKey.counter ? [a, b] : [b, a]
	const chain = cloneChain(high)
	for (const index of Object.keys(chain.messageKeys)) {
		if (!available(low, Number(index))) delete chain.messageKeys[index]
	}

	return chain
}

const receivingIds = (entry: SessionEntry) =>
	new Set(
		Object.entries(entry._chains)
			.filter(([, chain]) => chain.chainType === RECEIVING)
			.map(([id]) => id)
	)

const sendingId = (entry: SessionEntry) => entry.currentRatchet.ephemeralKeyPair.pubKey.toString('base64')

/** Message keys sent on the current sending chain, minus one (-1: none). */
const sent = (entry: SessionEntry) => entry._chains[sendingId(entry)]?.chainKey.counter ?? -1

const receiveProgress = (entry: SessionEntry) =>
	Math.max(
		-1,
		...Object.values(entry._chains)
			.filter(chain => chain.chainType === RECEIVING)
			.map(chain => chain.chainKey.counter)
	)

/**
 * Which copy of one session is ahead in the ratchet, and so the base of the result, or `forked`
 * when the copies took separate ratchet steps the peer cannot both follow (see the module doc).
 */
const aheadOf = (pn: SessionEntry, lid: SessionEntry): 'pn' | 'lid' | 'forked' => {
	const pnChains = receivingIds(pn)
	const lidChains = receivingIds(lid)
	const pnOnly = [...pnChains].some(id => !lidChains.has(id))
	const lidOnly = [...lidChains].some(id => !pnChains.has(id))
	if (lidOnly !== pnOnly) return lidOnly ? 'lid' : 'pn'
	if (sendingId(pn) === sendingId(lid)) return sent(pn) > sent(lid) ? 'pn' : 'lid'
	// Separate ratchet steps: both sent, or each received what the other did not (re-audit F55-R3-03).
	if ((sent(pn) >= 0 && sent(lid) >= 0) || lidOnly) return 'forked'
	if (sent(pn) >= 0 !== sent(lid) >= 0) return sent(pn) >= 0 ? 'pn' : 'lid'
	return receiveProgress(pn) > receiveProgress(lid) ? 'pn' : 'lid'
}

/** The reconciliation of one session's two copies, built on the copy ahead in the ratchet. */
const reconcileEntry = (
	pnRecord: SessionRecordState,
	lidRecord: SessionRecordState,
	baseKey: string,
	ahead: 'pn' | 'lid'
) => {
	const [baseRecord, other] =
		ahead === 'pn' ? [pnRecord, lidRecord.sessions[baseKey]!] : [lidRecord, pnRecord.sessions[baseKey]!]
	const merged = cloneEntry(baseRecord, baseKey)
	for (const [id, chain] of Object.entries(other._chains)) {
		const mine = merged._chains[id]
		if (chain.chainType === SENDING) {
			// Only the shared sending chain: a longer one means the other copy sent past this one.
			if (mine?.chainType === SENDING && chain.chainKey.counter > mine.chainKey.counter && sameChain(mine, chain)) {
				merged._chains[id] = cloneChain(chain)
			}

			continue
		}

		if (!mine) merged._chains[id] = cloneChain(chain)
		else if (mine.chainType === RECEIVING && sameChain(mine, chain))
			merged._chains[id] = intersectReceiving(mine, chain)
	}

	// The peer answered one copy: it no longer needs our prekey message.
	if (!other.pendingPreKey) delete merged.pendingPreKey
	if ((other.indexInfo.used ?? 0) > (merged.indexInfo.used ?? 0)) merged.indexInfo.used = other.indexInfo.used
	// The copy that closed the session saw a newer one (or forked it): it does not open again.
	if (merged.indexInfo.closed === -1 && other.indexInfo.closed !== -1) merged.indexInfo.closed = other.indexInfo.closed
	return merged
}

/**
 * Both branches of a forked session, closed, each with what both copies consumed on the receiving
 * chains they share (see the module doc).
 */
const forkedEntries = (pnRecord: SessionRecordState, lidRecord: SessionRecordState, baseKey: string) => {
	const branches = [cloneEntry(lidRecord, baseKey), cloneEntry(pnRecord, baseKey)] as const
	const [lid, pn] = branches
	for (const [id, chain] of Object.entries(lid._chains)) {
		const theirs = pn._chains[id]
		if (chain.chainType !== RECEIVING || theirs?.chainType !== RECEIVING || !sameChain(chain, theirs)) continue
		const shared = intersectReceiving(chain, theirs)
		lid._chains[id] = shared
		pn._chains[id] = cloneChain(shared)
	}

	const now = Date.now()
	for (const branch of branches) if (branch.indexInfo.closed === -1) branch.indexInfo.closed = now
	return branches
}

/**
 * What the LID row of a migrated device must hold, from the PN and LID records read under the
 * migration's locks (see the module doc). `pnStored`/`lidStored` are the stored session values.
 */
export const reconcileMigratedSession = (
	pnStored: Uint8Array | undefined,
	lidStored: Uint8Array | undefined
): MigratedSessionDecision => {
	if (!pnStored) return { outcome: 'none' }
	const pn = deserialize(pnStored)
	if (!pn.haveOpenSession()) return { outcome: 'none' }
	const lid = lidStored ? deserialize(lidStored) : undefined
	// A LID record with only closed sessions is reconciled too: copying the PN record over it would
	// reopen a session the LID closed, or a forked one.
	if (!lid || !Object.keys(lid.sessions).length) return { outcome: 'copied', record: serialized(pn) }

	const result = deserialize(serialized(lid))
	let forked = false
	for (const baseKey of Object.keys(pn.sessions)) {
		if (result.sessions[forkedKey(baseKey)]) continue
		if (!result.sessions[baseKey]) {
			result.sessions[baseKey] = cloneEntry(pn, baseKey)
			continue
		}

		const ahead = aheadOf(pn.sessions[baseKey]!, lid.sessions[baseKey]!)
		if (ahead === 'forked') {
			;[result.sessions[baseKey], result.sessions[forkedKey(baseKey)]] = forkedEntries(pn, lid, baseKey)
			forked = true
		} else result.sessions[baseKey] = reconcileEntry(pn, lid, baseKey, ahead)
	}

	const open = Object.values(result.sessions).filter(entry => entry.indexInfo.closed === -1)
	if (open.length > 1) {
		const newest = open.reduce((a, b) => ((b.indexInfo.created ?? 0) > (a.indexInfo.created ?? 0) ? b : a))
		const now = Date.now()
		for (const entry of open) if (entry !== newest) entry.indexInfo.closed = now
	}

	result.removeOldSessions()
	const record = serialized(result)
	return canonical(record) === canonical(serialized(lid)) ? { outcome: 'kept' } : { outcome: 'merged', record, forked }
}
