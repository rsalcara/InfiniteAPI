import { jest } from '@jest/globals'
import {
	blocklistRequestDhash,
	buildBlocklistGetNode,
	makeBlocklistStore,
	parseBlocklistItems,
	readBlocklistGetResponse,
	type StoredBlocklist
} from '../../Utils/blocklist-dhash'
import { type BinaryNode, S_WHATSAPP_NET } from '../../WABinary'

const A = '111@lid'
const B = '222@lid'
const C = '333@lid'
const PN_A = '5511111@s.whatsapp.net'

const item = (jid: string, action?: string): BinaryNode => ({
	tag: 'item',
	attrs: { jid, ...(action ? { action } : {}) }
})

const iqResult = (content?: BinaryNode[]): BinaryNode => ({
	tag: 'iq',
	attrs: { type: 'result' },
	...(content ? { content } : {})
})

const listResult = (jids: string[], attrs: Record<string, string> = {}) =>
	iqResult([{ tag: 'list', attrs, content: jids.map(jid => item(jid)) }])

const makeHarness = (initial?: StoredBlocklist, responses: Array<BinaryNode | Error> = []) => {
	let stored = initial
	const sent: BinaryNode[] = []
	const updates: Array<{ jids: string[]; type: 'add' | 'remove' }> = []
	const snapshots: string[][] = []
	const query = jest.fn(async (node: BinaryNode) => {
		sent.push(node)
		const next = responses.shift()
		if (!next) throw new Error('no response queued')
		if (next instanceof Error) throw next
		return next
	})
	const setStored = jest.fn((value: StoredBlocklist | undefined) => {
		stored = value
	})
	const store = makeBlocklistStore({
		query,
		getStored: () => stored,
		setStored,
		emitUpdate: (jids, type) => {
			updates.push({ jids, type })
		},
		emitSet: jids => {
			snapshots.push(jids)
		}
	})
	return {
		store,
		sent,
		updates,
		snapshots,
		query,
		setStored,
		getStored: () => stored,
		setRaw: (v: StoredBlocklist) => (stored = v)
	}
}

const sentItem = (node: BinaryNode) => (Array.isArray(node.content) ? node.content[0] : undefined)

describe('blocklist dhash protocol helpers', () => {
	it('sends <item dhash> only with a stored dhash and list (C1TA.java:937-939)', () => {
		expect(blocklistRequestDhash(undefined)).toBeUndefined()
		expect(blocklistRequestDhash({ jids: [A] })).toBeUndefined()
		expect(blocklistRequestDhash({ jids: [A], dhash: '' })).toBeUndefined()
		expect(blocklistRequestDhash({ jids: [], dhash: 'h1' })).toBe('h1')

		expect(buildBlocklistGetNode(undefined)).toEqual({
			tag: 'iq',
			attrs: { xmlns: 'blocklist', to: S_WHATSAPP_NET, type: 'get' }
		})
		expect(buildBlocklistGetNode('h1').content).toEqual([{ tag: 'item', attrs: { dhash: 'h1' } }])
	})

	it('parses items like C2IX.A02: action defaults to block, pn_jid fallback, no-jid items skipped', () => {
		const node: BinaryNode = {
			tag: 'list',
			attrs: {},
			content: [
				item(A),
				item(B, 'unblock'),
				{ tag: 'item', attrs: { pn_jid: '5511@s.whatsapp.net' } },
				{ tag: 'item', attrs: {} },
				item(A)
			]
		}
		expect(parseBlocklistItems(node)).toEqual({ blocked: [A, '5511@s.whatsapp.net'], unblocked: [B], pnAliases: {} })
		expect(
			parseBlocklistItems({ tag: 'list', attrs: {}, content: [{ tag: 'item', attrs: { jid: A, pn_jid: PN_A } }] })
				.pnAliases
		).toEqual({ [A]: PN_A })
	})

	it('reads no <list> as unchanged and a <list> as the full set', () => {
		expect(readBlocklistGetResponse(iqResult(), 'h1', { jids: [A], dhash: 'h1' })).toEqual({ type: 'unchanged' })
		expect(readBlocklistGetResponse(listResult([B], { dhash: 'h2' }), 'h1', { jids: [A], dhash: 'h1' })).toEqual({
			type: 'full',
			jids: [B],
			dhash: 'h2'
		})
		// Empty list with a dhash is an emptied blocklist, not ambiguity.
		expect(readBlocklistGetResponse(listResult([], { dhash: 'h0' }), 'h1', { jids: [A], dhash: 'h1' })).toEqual({
			type: 'full',
			jids: [],
			dhash: 'h0'
		})
		expect(readBlocklistGetResponse(listResult([]), 'h1', { jids: [A], dhash: 'h1' }).type).toBe('ambiguous')
	})
})

describe('makeBlocklistStore.fetchBlocklist', () => {
	it('GET without dhash returns the full list and stores it with the dhash', async () => {
		const h = makeHarness(undefined, [listResult([A, B], { dhash: 'h1' })])

		await expect(h.store.fetchBlocklist()).resolves.toEqual([A, B])

		expect(h.sent[0]!.content).toBeUndefined()
		expect(h.getStored()).toEqual({ jids: [A, B], dhash: 'h1' })
		// First sync has no baseline: no diff events.
		expect(h.updates).toEqual([])
	})

	it('GET with dhash answered "unchanged" (no <list>) returns the local list', async () => {
		const h = makeHarness({ jids: [A, B], dhash: 'h1' }, [iqResult()])

		await expect(h.store.fetchBlocklist()).resolves.toEqual([A, B])

		expect(sentItem(h.sent[0]!)).toEqual({ tag: 'item', attrs: { dhash: 'h1' } })
		expect(h.setStored).not.toHaveBeenCalled()
		expect(h.updates).toEqual([])
	})

	it('a new full list replaces the local one, emits the diff and saves the new dhash', async () => {
		const h = makeHarness({ jids: [A, B], dhash: 'h1' }, [listResult([B, C], { dhash: 'h2' })])

		await expect(h.store.fetchBlocklist()).resolves.toEqual([B, C])

		expect(h.getStored()).toEqual({ jids: [B, C], dhash: 'h2' })
		expect(h.updates).toEqual([
			{ jids: [C], type: 'add' },
			{ jids: [A], type: 'remove' }
		])
	})

	it('a stored list without dhash asks for the full list but still diffs against it', async () => {
		const h = makeHarness({ jids: [A] }, [listResult([A, B], { dhash: 'h3' })])

		await expect(h.store.fetchBlocklist()).resolves.toEqual([A, B])

		expect(h.sent[0]!.content).toBeUndefined()
		expect(h.getStored()).toEqual({ jids: [A, B], dhash: 'h3' })
		expect(h.updates).toEqual([{ jids: [B], type: 'add' }])
	})

	it('falls back to a full GET when the dhash answer is ambiguous', async () => {
		const h = makeHarness({ jids: [A], dhash: 'h1' }, [listResult([]), listResult([A], { dhash: 'h1b' })])

		await expect(h.store.fetchBlocklist()).resolves.toEqual([A])

		expect(h.sent).toHaveLength(2)
		expect(sentItem(h.sent[0]!)).toEqual({ tag: 'item', attrs: { dhash: 'h1' } })
		expect(h.sent[1]!.content).toBeUndefined()
		expect(h.getStored()).toEqual({ jids: [A], dhash: 'h1b' })
	})

	it('falls back to a full GET when the dhash GET errors', async () => {
		const h = makeHarness({ jids: [A], dhash: 'h1' }, [new Error('bad-request'), listResult([B], { dhash: 'h2' })])

		await expect(h.store.fetchBlocklist()).resolves.toEqual([B])

		expect(h.sent[1]!.content).toBeUndefined()
		expect(h.getStored()).toEqual({ jids: [B], dhash: 'h2' })
	})

	it('propagates errors of a full GET (no retry loop)', async () => {
		const h = makeHarness(undefined, [new Error('timeout')])

		await expect(h.store.fetchBlocklist()).rejects.toThrow('timeout')
		expect(h.query).toHaveBeenCalledTimes(1)
	})

	it('does not let a raced GET answer overwrite a newer change: asks again from the new state', async () => {
		const h = makeHarness({ jids: [A], dhash: 'h1' }, [iqResult()])
		h.query.mockImplementationOnce(async node => {
			h.sent.push(node)
			// A notification lands while the GET is in flight.
			h.setRaw({ jids: [A, C], dhash: 'h9' })
			return listResult([A, B], { dhash: 'h2' })
		})

		await expect(h.store.fetchBlocklist()).resolves.toEqual([A, C])

		expect(h.sent).toHaveLength(2)
		expect(sentItem(h.sent[1]!)).toEqual({ tag: 'item', attrs: { dhash: 'h9' } })
		expect(h.getStored()).toEqual({ jids: [A, C], dhash: 'h9' })
		expect(h.updates).toEqual([])
	})

	it('keeps the local list when the retried GET races again (no loop)', async () => {
		const h = makeHarness({ jids: [A], dhash: 'h1' })
		h.query
			.mockImplementationOnce(async () => {
				h.setRaw({ jids: [A, C], dhash: 'h9' })
				return listResult([A, B], { dhash: 'h2' })
			})
			.mockImplementationOnce(async () => {
				h.setRaw({ jids: [C] })
				return listResult([A, B], { dhash: 'h3' })
			})

		await expect(h.store.fetchBlocklist()).resolves.toEqual([C])

		expect(h.query).toHaveBeenCalledTimes(2)
		expect(h.getStored()).toEqual({ jids: [C] })
	})

	it('a change written while the diff is being emitted is not overwritten', async () => {
		let stored: StoredBlocklist | undefined = { jids: [A], dhash: 'h1' }
		const store = makeBlocklistStore({
			query: async () => listResult([A, B], { dhash: 'h2' }),
			getStored: () => stored,
			setStored: value => {
				stored = value
			},
			emitUpdate: async () => {
				// A notification applied during the async emit.
				stored = { jids: [A, B, C], dhash: 'h3' }
			}
		})

		await store.fetchBlocklist()

		expect(stored).toEqual({ jids: [A, B, C], dhash: 'h3' })
	})
})

describe('makeBlocklistStore.updateBlockStatus', () => {
	const blockItem = { action: 'block' as const, jid: C, pn_jid: '5533@s.whatsapp.net' }

	it('carries the stored dhash and applies a matched answer with the new dhash', async () => {
		const h = makeHarness({ jids: [A], dhash: 'h1' }, [listResult([], { dhash: 'h2' })])

		await h.store.updateBlockStatus(blockItem)

		// Every block carries the opt-out marker (`X/C32791dC.java:776-817`).
		expect(sentItem(h.sent[0]!)).toEqual({
			tag: 'item',
			attrs: { ...blockItem, dhash: 'h1' },
			content: [{ tag: 'biz_opt_out', attrs: { first_message: 'none' } }]
		})
		expect(h.getStored()).toEqual({ jids: [A, C], dhash: 'h2' })
		expect(h.updates).toEqual([])
	})

	it('unblock removes every alias of the target', async () => {
		const h = makeHarness({ jids: [A, '5511@s.whatsapp.net'], dhash: 'h1' }, [listResult([], { dhash: 'h2' })])

		await h.store.updateBlockStatus({ action: 'unblock', jid: A }, ['5511@s.whatsapp.net'])

		expect(h.getStored()).toEqual({ jids: [], dhash: 'h2' })
	})

	it('matched="false" with c_dhash == sent dhash replaces the list and keeps the new dhash', async () => {
		const h = makeHarness({ jids: [A], dhash: 'h1' }, [
			listResult([B, C], { dhash: 'h5', matched: 'false', c_dhash: 'h1' })
		])

		await h.store.updateBlockStatus(blockItem)

		expect(h.getStored()).toEqual({ jids: [B, C], dhash: 'h5' })
		// C is the target of the SET itself; only the drift is reported.
		expect(h.updates).toEqual([
			{ jids: [B], type: 'add' },
			{ jids: [A], type: 'remove' }
		])
	})

	it('matched="false" with a different c_dhash replaces the list and drops the dhash', async () => {
		const h = makeHarness({ jids: [A], dhash: 'h1' }, [
			listResult([C], { dhash: 'h5', matched: 'false', c_dhash: 'other' })
		])

		await h.store.updateBlockStatus(blockItem)

		expect(h.getStored()).toEqual({ jids: [C] })
	})

	it('drops the dhash and rethrows on error', async () => {
		const h = makeHarness({ jids: [A], dhash: 'h1' }, [new Error('400')])

		await expect(h.store.updateBlockStatus(blockItem)).rejects.toThrow('400')
		expect(h.getStored()).toEqual({ jids: [A] })
	})

	it('does not build a list from a single change when nothing is stored', async () => {
		const h = makeHarness(undefined, [listResult([], { dhash: 'h2' })])

		await h.store.updateBlockStatus(blockItem)

		expect(sentItem(h.sent[0]!)!.attrs.dhash).toBeUndefined()
		expect(h.setStored).not.toHaveBeenCalled()
	})

	it('a SET sent without dhash never adopts the answer dhash', async () => {
		const h = makeHarness({ jids: [A] }, [listResult([], { dhash: 'h2' })])

		await h.store.updateBlockStatus(blockItem)

		expect(h.getStored()).toEqual({ jids: [A, C] })
	})
})

describe('makeBlocklistStore.applyNotification', () => {
	const notification = (attrs: Record<string, string>, items: BinaryNode[]): BinaryNode => ({
		tag: 'blocklist',
		attrs,
		content: items
	})

	it('applies add/remove when prev_dhash matches and saves the new dhash', () => {
		const h = makeHarness({ jids: [A, B], dhash: 'h1' })

		const result = h.store.applyNotification(
			notification({ dhash: 'h2', prev_dhash: 'h1' }, [item(C, 'block'), item(A, 'unblock')])
		)

		expect(result).toEqual({ needsFullFetch: false, changes: { added: [C], removed: [A] } })
		expect(h.getStored()).toEqual({ jids: [B, C], dhash: 'h2' })
	})

	it('prev_dhash mismatch applies the delta, drops the dhash and asks for a full GET', () => {
		const h = makeHarness({ jids: [A], dhash: 'h1' })

		const result = h.store.applyNotification(notification({ dhash: 'h3', prev_dhash: 'h2' }, [item(B, 'block')]))

		expect(result).toEqual({ needsFullFetch: true, changes: { added: [B], removed: [] } })
		expect(h.getStored()).toEqual({ jids: [A, B] })
	})

	it('action="modify" re-syncs without touching the list', () => {
		const h = makeHarness({ jids: [A], dhash: 'h1' })

		const result = h.store.applyNotification(
			notification({ action: 'modify', dhash: 'h3', prev_dhash: 'h1' }, [item(A, 'block')])
		)

		// The re-sync GET reports the changes.
		expect(result).toEqual({ needsFullFetch: true, changes: { added: [], removed: [] } })
		expect(h.getStored()).toEqual({ jids: [A] })
	})

	it('without a stored list nothing is kept and no fetch is forced', () => {
		const h = makeHarness(undefined)

		expect(h.store.applyNotification(notification({ dhash: 'h1' }, [item(A, 'block')]))).toEqual({
			needsFullFetch: false,
			changes: { added: [A], removed: [] }
		})
		expect(h.setStored).not.toHaveBeenCalled()
	})

	it('a notification followed by a dhash GET answered "unchanged" returns the updated list', async () => {
		const h = makeHarness({ jids: [A], dhash: 'h1' }, [iqResult()])

		h.store.applyNotification(notification({ dhash: 'h2', prev_dhash: 'h1' }, [item(B, 'block')]))
		await expect(h.store.fetchBlocklist()).resolves.toEqual([A, B])
		expect(sentItem(h.sent[0]!)).toEqual({ tag: 'item', attrs: { dhash: 'h2' } })
	})
})

describe('makeBlocklistStore: PN and LID forms of one account', () => {
	it('compares and reports changes in one identity space (no add+remove of the same contact)', async () => {
		let stored: StoredBlocklist | undefined = { jids: [PN_A], dhash: 'h1' }
		const updates: Array<{ jids: string[]; type: string }> = []
		const store = makeBlocklistStore({
			query: async () => listResult([A, B], { dhash: 'h2' }),
			getStored: () => stored,
			setStored: value => {
				stored = value
			},
			emitUpdate: (jids, type) => {
				updates.push({ jids, type })
			},
			canonicalize: jid => (jid === A ? PN_A : jid)
		})

		await store.fetchBlocklist()

		// The raw list (what the dhash describes) is kept as the server sent it.
		expect(stored).toEqual({ jids: [A, B], dhash: 'h2' })
		expect(updates).toEqual([{ jids: [B], type: 'add' }])
	})

	it('block by LID replaces the PN form already stored', async () => {
		const h = makeHarness({ jids: [PN_A, B], dhash: 'h1' }, [listResult([], { dhash: 'h2' })])

		await h.store.updateBlockStatus({ action: 'block', jid: A, pn_jid: PN_A })

		expect(h.getStored()).toEqual({ jids: [B, A], dhash: 'h2' })
	})

	it('unblock by LID with its PN alias removes the stored PN form', async () => {
		const h = makeHarness({ jids: [PN_A, B], dhash: 'h1' }, [listResult([], { dhash: 'h2' })])

		await h.store.updateBlockStatus({ action: 'unblock', jid: A }, [A, PN_A])

		expect(h.getStored()).toEqual({ jids: [B], dhash: 'h2' })
	})

	it('unblock of an account not held locally drops the dhash (next GET is full)', async () => {
		const h = makeHarness({ jids: [B], dhash: 'h1' }, [listResult([], { dhash: 'h2' })])

		await h.store.updateBlockStatus({ action: 'unblock', jid: A }, [A])

		expect(h.getStored()).toEqual({ jids: [B] })
	})

	it('notification items reconcile through pn_jid', () => {
		const h = makeHarness({ jids: [PN_A, B], dhash: 'h1' })

		const result = h.store.applyNotification({
			tag: 'blocklist',
			attrs: { dhash: 'h2', prev_dhash: 'h1' },
			content: [{ tag: 'item', attrs: { jid: A, pn_jid: PN_A, action: 'unblock' } }]
		})

		expect(result).toEqual({ needsFullFetch: false, changes: { added: [], removed: [A] } })
		expect(h.getStored()).toEqual({ jids: [B], dhash: 'h2' })
	})

	it('a notification unblocking an account not held locally re-syncs', () => {
		const h = makeHarness({ jids: [B], dhash: 'h1' })

		const result = h.store.applyNotification({
			tag: 'blocklist',
			attrs: { dhash: 'h2', prev_dhash: 'h1' },
			content: [item(A, 'unblock')]
		})

		// Nothing to report: A was not held. The re-sync GET settles it.
		expect(result).toEqual({ needsFullFetch: true, changes: { added: [], removed: [] } })
		expect(h.getStored()).toEqual({ jids: [B] })
	})
})

describe('blocklist parity with the app (Lote 3)', () => {
	it('an unblock item carries no opt-out marker', async () => {
		const h = makeHarness({ jids: [A], dhash: 'h1' }, [listResult([], { dhash: 'h2' })])

		await h.store.updateBlockStatus({ action: 'unblock', jid: A })

		expect(sentItem(h.sent[0]!)).toEqual({ tag: 'item', attrs: { action: 'unblock', jid: A, dhash: 'h1' } })
	})

	it('a block without a known phone number carries unknown_identifier', async () => {
		const h = makeHarness({ jids: [], dhash: 'h1' }, [listResult([], { dhash: 'h2' })])

		await h.store.updateBlockStatus({ action: 'block', jid: C, unknown_identifier: 'true' })

		expect(sentItem(h.sent[0]!)?.attrs).toEqual({ action: 'block', jid: C, unknown_identifier: 'true', dhash: 'h1' })
	})

	it('reports only notification items that change the list; an item without action is a block', () => {
		const h = makeHarness({ jids: [A, B], dhash: 'h1' })

		const result = h.store.applyNotification({
			tag: 'blocklist',
			attrs: { dhash: 'h2', prev_dhash: 'h1' },
			content: [item(A, 'block'), item(C)]
		})

		// A was already blocked (no change); C has no action, so it is a block.
		expect(result.changes).toEqual({ added: [C], removed: [] })
		expect(h.getStored()?.dhash).toBe('h2')
		expect([...h.getStored()!.jids].sort()).toEqual([A, B, C].sort())
	})

	it('emits the whole list as a snapshot after a full GET', async () => {
		const h = makeHarness(undefined, [listResult([A, B], { dhash: 'h1' })])

		await h.store.fetchBlocklist()

		expect(h.snapshots).toEqual([[A, B]])
	})

	it('emits the stored list as a snapshot when the GET answers "unchanged"', async () => {
		const h = makeHarness({ jids: [A], dhash: 'h1' }, [iqResult()])

		await h.store.fetchBlocklist()

		expect(h.snapshots).toEqual([[A]])
		expect(h.updates).toEqual([])
	})
	it('a notification applied during the async diff is in the snapshot, not the older GET list', async () => {
		let stored: StoredBlocklist | undefined = { jids: [A], dhash: 'h1' }
		const snapshots: string[][] = []
		let raced = false
		const store = makeBlocklistStore({
			query: async () => listResult([A, B], { dhash: 'h2' }),
			getStored: () => stored,
			setStored: value => {
				stored = value
			},
			emitUpdate: () => {},
			emitSet: jids => {
				snapshots.push(jids)
			},
			// The chats socket canonicalizes asynchronously (LID to PN lookups):
			// a notification lands while the GET's diff is being computed.
			canonicalize: async jid => {
				if (!raced && stored?.dhash === 'h2') {
					raced = true
					store.applyNotification({
						tag: 'blocklist',
						attrs: { dhash: 'h3', prev_dhash: 'h2' },
						content: [item(C, 'block')]
					})
				}

				return jid
			}
		})

		await store.fetchBlocklist()

		expect(raced).toBe(true)
		expect([...snapshots.at(-1)!].sort()).toEqual([A, B, C].sort())
	})
})
