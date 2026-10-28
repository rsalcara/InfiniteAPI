import type { AuthenticationCreds } from '../Types'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildren, S_WHATSAPP_NET } from '../WABinary'
import type { ILogger } from './logger'

/**
 * Blocklist v2 with `dhash`, as the app's `BlockListManager` (`X/C1TA.java`)
 * runs it.
 *
 * The server keeps a digest (`dhash`) of the account's blocklist. The app
 * stores the last one it saw (`block_list_v2_dhash`, `C1TA.java:203`, `:1028`)
 * next to its local set (`C1TA.A0U`) and sends it back:
 *
 * - GET: `<iq xmlns="blocklist" type="get">` carries `<item dhash="…"/>` only
 *   when a dhash is stored, otherwise no child (full list)
 *   (`C1TA.java:937-939`). The answer (`X/C39061o3.C7i`, lines 79-87) is
 *   either no `<list>` at all, meaning "unchanged since your dhash", or a
 *   `<list dhash="…">` holding the FULL list (`X/C2IX.A02` parses every
 *   `item`, `action` defaulting to `block`), which replaces the local set
 *   and stores the new dhash (`C1TA.A0O`, `C1TA.java:174-262`).
 * - SET: the block/unblock `<item>` carries the stored dhash
 *   (`C1TA.java:548`, `:655`). The answer is `<list dhash="…">`; when
 *   `matched="false"` the list is the server's full set and `c_dhash` tells
 *   whether only the digest drifted (`X/C76263ah.C7i`).
 * - Notification `<notification type="account_sync"><blocklist dhash prev_dhash>`:
 *   the delta is applied only when `prev_dhash` equals the stored dhash and
 *   `action` is not `modify`; anything else re-syncs the full list
 *   (`X/C1FH.java:539-590`).
 *
 * Any error or inconsistency takes the safe path: drop the dhash (the local
 * set stays as the baseline for diffs) and fetch the full list.
 */

/** Persisted blocklist. `dhash` is only present while `jids` is known to match it. */
export type StoredBlocklist = NonNullable<AuthenticationCreds['blocklist']>

export type BlocklistItemAction = 'block' | 'unblock'

/**
 * `item` children of a `<list>`/`<blocklist>` node, split by action (`X/C2IX.A02`).
 * `pnAliases` maps an item's `jid` to the `pn_jid` it also carries, so a list
 * still holding the PN form of the same account can be reconciled.
 */
export const parseBlocklistItems = (node: BinaryNode | undefined) => {
	const blocked: string[] = []
	const unblocked: string[] = []
	const pnAliases: Record<string, string> = {}
	for (const item of getBinaryNodeChildren(node, 'item')) {
		// The app falls back to `pn_jid` when `jid` is missing and skips items with neither.
		const jid = item.attrs.jid || item.attrs.pn_jid
		if (!jid) {
			continue
		}

		if (item.attrs.pn_jid && item.attrs.pn_jid !== jid) {
			pnAliases[jid] = item.attrs.pn_jid
		}

		if ((item.attrs.action || 'block') === 'block') {
			blocked.push(jid)
		} else {
			unblocked.push(jid)
		}
	}

	return { blocked: unique(blocked), unblocked: unique(unblocked), pnAliases }
}

/** The dhash to send: only with a stored dhash AND a stored list to fall back on. */
export const blocklistRequestDhash = (stored: StoredBlocklist | undefined) =>
	stored && Array.isArray(stored.jids) && typeof stored.dhash === 'string' && stored.dhash.length > 0
		? stored.dhash
		: undefined

export const buildBlocklistGetNode = (dhash: string | undefined): BinaryNode => ({
	tag: 'iq',
	attrs: {
		xmlns: 'blocklist',
		to: S_WHATSAPP_NET,
		type: 'get'
	},
	...(dhash ? { content: [{ tag: 'item', attrs: { dhash } }] } : {})
})

export type BlocklistGetOutcome =
	| { type: 'unchanged' }
	| { type: 'full'; jids: string[]; dhash?: string }
	| { type: 'ambiguous'; reason: string }

/**
 * Reads a blocklist GET result. No `<list>` is "unchanged" (`X/C39061o3.java:80-87`);
 * a `<list>` is the full set. One shape is not trusted: an empty `<list>`
 * without a `dhash`, answering a request that carried a dhash, while the
 * local list is not empty — that could be a "nothing to send" the app's code
 * does not show, so it is re-asked without dhash.
 */
export const readBlocklistGetResponse = (
	result: BinaryNode,
	requestedDhash: string | undefined,
	stored: StoredBlocklist | undefined
): BlocklistGetOutcome => {
	const listNode = getBinaryNodeChild(result, 'list')
	if (!listNode) {
		return { type: 'unchanged' }
	}

	const { blocked } = parseBlocklistItems(listNode)
	const dhash = listNode.attrs.dhash || undefined
	if (requestedDhash && !dhash && blocked.length === 0 && (stored?.jids.length ?? 0) > 0) {
		return { type: 'ambiguous', reason: 'empty <list> without dhash' }
	}

	return { type: 'full', jids: blocked, dhash }
}

export const diffBlocklists = (previous: readonly string[], next: readonly string[]) => {
	const before = new Set(previous)
	const after = new Set(next)
	return {
		added: next.filter(jid => !before.has(jid)),
		removed: previous.filter(jid => !after.has(jid))
	}
}

const unique = (jids: Iterable<string>) => [...new Set(jids)]

const withoutDhash = (stored: StoredBlocklist | undefined): StoredBlocklist | undefined =>
	stored ? { jids: [...stored.jids] } : undefined

export type BlocklistStoreDeps = {
	query: (node: BinaryNode) => Promise<BinaryNode>
	/** Current persisted blocklist (read fresh on every call). */
	getStored: () => StoredBlocklist | undefined
	/** Persists the blocklist (`undefined` removes it). */
	setStored: (stored: StoredBlocklist | undefined) => void
	/** Emits `blocklist.update` for changes found while syncing. */
	emitUpdate: (jids: string[], type: 'add' | 'remove') => void | Promise<void>
	/** Emits `blocklist.set` with the whole list after each successful GET. */
	emitSet?: (jids: string[]) => void | Promise<void>
	/**
	 * Identity the changes are compared and reported in (the chats socket maps
	 * LID to PN), so the PN and LID forms of one account are not reported as
	 * an add plus a remove of the same contact.
	 */
	canonicalize?: (jid: string) => string | Promise<string>
	logger?: ILogger
}

/**
 * A block/unblock `<item>` (`X/C32791dC.java:700-817`): `jid` plus, on a block,
 * the phone number as `pn_jid` or `unknown_identifier="true"` when it is not
 * known.
 */
export type BlocklistSetItem = {
	action: BlocklistItemAction
	jid: string
	pn_jid?: string
	unknown_identifier?: 'true'
}

/** Effective changes of a notification, in the item forms the server sent. */
export type BlocklistNotificationChanges = { added: string[]; removed: string[] }

/**
 * Keeps the persisted blocklist and its dhash in step with the server. The
 * state lives in the credentials only, so separate instances (chats and
 * notification handling) share it.
 */
export const makeBlocklistStore = ({
	query,
	getStored,
	setStored,
	emitUpdate,
	emitSet,
	canonicalize,
	logger
}: BlocklistStoreDeps) => {
	const toCanonical = async (jids: readonly string[]) =>
		unique(canonicalize ? await Promise.all(jids.map(jid => canonicalize(jid))) : jids)

	const emitDiff = async (previous: readonly string[], next: readonly string[], exclude: readonly string[] = []) => {
		const [before, after, excluded] = await Promise.all([
			toCanonical(previous),
			toCanonical(next),
			toCanonical(exclude)
		])
		const skip = new Set(excluded)
		const { added, removed } = diffBlocklists(before, after)
		const add = added.filter(jid => !skip.has(jid))
		const remove = removed.filter(jid => !skip.has(jid))
		if (add.length) {
			await emitUpdate(add, 'add')
		}

		if (remove.length) {
			await emitUpdate(remove, 'remove')
		}
	}

	/**
	 * Emits the list as it is stored when the snapshot goes out, not the list
	 * the GET answered: a notification applied during the async diff or the
	 * canonicalization is newer, and a snapshot carrying the older list would
	 * undo it for the consumer.
	 */
	const emitSnapshot = async (fallback: readonly string[]) => {
		if (!emitSet) {
			return
		}

		let stored = getStored()
		let canonical = await toCanonical(stored?.jids ?? fallback)
		for (let attempt = 0; attempt < 3 && getStored() !== stored; attempt++) {
			stored = getStored()
			canonical = await toCanonical(stored?.jids ?? fallback)
		}

		await emitSet(canonical)
	}

	/** Safe path: keep the list as diff baseline, forget the dhash so the next GET is a full one. */
	const dropDhash = () => {
		const current = getStored()
		if (current?.dhash !== undefined) {
			setStored(withoutDhash(current))
		}
	}

	const fetchBlocklist = async (forceFull = false, retryOnRace = true): Promise<string[]> => {
		const stored = getStored()
		const dhash = forceFull ? undefined : blocklistRequestDhash(stored)

		let result: BinaryNode
		try {
			result = await query(buildBlocklistGetNode(dhash))
		} catch (error) {
			if (!dhash) {
				throw error
			}

			logger?.warn({ err: error }, 'blocklist GET with dhash failed, retrying full list')
			dropDhash()
			return fetchBlocklist(true)
		}

		const outcome = readBlocklistGetResponse(result, dhash, stored)
		if (outcome.type === 'ambiguous') {
			logger?.warn({ reason: outcome.reason }, 'ambiguous blocklist GET response, fetching full list')
			dropDhash()
			return fetchBlocklist(true)
		}

		const current = getStored()
		if (outcome.type === 'unchanged') {
			const jids = [...(current?.jids ?? [])]
			await emitSnapshot(jids)
			return jids
		}

		// A notification or SET that landed while the GET was in flight is newer
		// than this answer, which must not overwrite it: ask again from the new
		// state once; if that races too, the local list (already the newest
		// change) stays as it is.
		if (current !== stored) {
			if (retryOnRace) {
				logger?.debug('blocklist changed during GET, fetching again')
				return fetchBlocklist(forceFull, false)
			}

			logger?.warn('blocklist changed during GET again, keeping the local list')
			return [...(current?.jids ?? [])]
		}

		// Persist before emitting so nothing written during the (async) emit is overwritten.
		setStored({ jids: [...outcome.jids], ...(outcome.dhash ? { dhash: outcome.dhash } : {}) })
		if (current) {
			await emitDiff(current.jids, outcome.jids)
		}

		await emitSnapshot(outcome.jids)
		return [...outcome.jids]
	}

	/**
	 * Sends a block/unblock and applies the answer to the stored list
	 * (`X/C76263ah.C7i`). Without a stored list nothing is kept: one change
	 * does not make a list.
	 */
	const updateBlockStatus = async (item: BlocklistSetItem, aliases: readonly string[] = []) => {
		const stored = getStored()
		const dhash = blocklistRequestDhash(stored)

		let result: BinaryNode
		try {
			result = await query({
				tag: 'iq',
				attrs: {
					xmlns: 'blocklist',
					to: S_WHATSAPP_NET,
					type: 'set'
				},
				content: [
					{
						tag: 'item',
						attrs: { ...item, ...(dhash ? { dhash } : {}) },
						// Every block carries the opt-out marker; `first_message` is
						// "none" when no first-message state is known (`X/C32791dC.java:776-817`).
						...(item.action === 'block' ? { content: [{ tag: 'biz_opt_out', attrs: { first_message: 'none' } }] } : {})
					}
				]
			})
		} catch (error) {
			dropDhash()
			throw error
		}

		const current = getStored()
		if (!current) {
			return
		}

		const targets = unique([item.jid, ...(item.pn_jid ? [item.pn_jid] : []), ...aliases])
		const listNode = getBinaryNodeChild(result, 'list')
		const raced = current !== stored

		if (listNode?.attrs.matched === 'false') {
			// The list is the server's full set. Its dhash can be kept only when
			// the server's view of our digest (`c_dhash`) is the one we sent.
			const { blocked } = parseBlocklistItems(listNode)
			const keepDhash = !!dhash && !raced && listNode.attrs.c_dhash === dhash && !!listNode.attrs.dhash
			logger?.warn({ dhashOnly: keepDhash }, 'blocklist SET answered matched="false", replacing local list')
			setStored({ jids: blocked, ...(keepDhash ? { dhash: listNode.attrs.dhash } : {}) })
			await emitDiff(current.jids, blocked, targets)
			return
		}

		const next = new Set(current.jids)
		// An unblock that finds none of the target's forms locally means the
		// local list and the server's disagree about this account.
		const reconciled = item.action === 'block' || targets.some(jid => next.has(jid))
		// Any other form of the target goes, so one account is kept once.
		for (const jid of targets) next.delete(jid)
		if (item.action === 'block') {
			next.add(item.jid)
		}

		// The new dhash describes the server's list; it matches ours only when
		// the request carried our dhash, nothing changed it meanwhile and the
		// change was applied to an entry we had.
		const newDhash = dhash && !raced && reconciled ? listNode?.attrs.dhash : undefined
		if (!listNode) {
			logger?.warn('blocklist SET answered without <list>, dropping dhash')
		} else if (!reconciled) {
			logger?.info('unblocked JID not in the local blocklist, dropping dhash')
		}

		setStored({ jids: [...next], ...(newDhash ? { dhash: newDhash } : {}) })
	}

	/**
	 * Applies an account_sync `<blocklist>` notification to the stored list
	 * (`X/C1FH.java:539-590`). Returns whether a full GET is needed to
	 * re-sync (prev_dhash mismatch, `modify`, or no usable delta) and the
	 * changes the items make: like the app, an item that changes nothing is
	 * not a change, and an item without `action` is a block. Without a local
	 * list every item counts. A `modify` reports nothing (the GET does).
	 */
	const applyNotification = (node: BinaryNode): { needsFullFetch: boolean; changes: BlocklistNotificationChanges } => {
		const current = getStored()
		const { blocked, unblocked, pnAliases } = parseBlocklistItems(node)
		if (!current) {
			return { needsFullFetch: false, changes: { added: blocked, removed: unblocked } }
		}

		if (node.attrs.action === 'modify') {
			dropDhash()
			return { needsFullFetch: true, changes: { added: [], removed: [] } }
		}

		const formsOf = (jid: string) => (pnAliases[jid] ? [jid, pnAliases[jid]] : [jid])
		const held = (jid: string) => formsOf(jid).some(form => current.jids.includes(form))
		const changes = { added: blocked.filter(jid => !held(jid)), removed: unblocked.filter(held) }
		// An unblock of an account the local list does not hold (in any form)
		// means the two lists already disagree: re-sync instead of advancing.
		const reconciled = unblocked.every(jid => formsOf(jid).some(form => current.jids.includes(form)))

		const next = new Set(current.jids)
		for (const jid of blocked) {
			for (const form of formsOf(jid)) next.delete(form)
			next.add(jid)
		}

		for (const jid of unblocked) {
			for (const form of formsOf(jid)) next.delete(form)
		}

		const inStep =
			!!current.dhash &&
			node.attrs.prev_dhash === current.dhash &&
			!!node.attrs.dhash &&
			blocked.length + unblocked.length > 0 &&
			reconciled

		if (!inStep) {
			logger?.info(
				{ hasDhash: !!current.dhash, hasPrev: !!node.attrs.prev_dhash },
				'blocklist notification out of step with stored dhash, re-syncing full list'
			)
		}

		setStored({ jids: [...next], ...(inStep ? { dhash: node.attrs.dhash } : {}) })
		return { needsFullFetch: !inStep, changes }
	}

	return { fetchBlocklist: () => fetchBlocklist(), updateBlockStatus, applyNotification }
}
