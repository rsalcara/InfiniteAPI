import { Boom } from '@hapi/boom'
import type { ILogger } from '../Utils/logger'
import {
	type BinaryNode,
	getBinaryNodeChild,
	getBinaryNodeChildren,
	isAnyLidUser,
	isAnyPnUser,
	jidNormalizedUser,
	S_WHATSAPP_NET
} from '../WABinary'

/**
 * LID→PN resolution through a throwaway broadcast list (`w:b`).
 *
 * The server only returns `pn_jid` next to a LID in flows where the LID is a
 * *recipient* the server has to address: broadcast lists are one of them. The
 * app reads exactly that (`BroadcastXmppMethods/sendGetBroadcastLists`:
 * `<recipient jid="…@lid" pn_jid="…@s.whatsapp.net">`) and persists the pair.
 * A plain usync `<lid/>` asks the opposite direction (PN→LID) and answers empty
 * for a LID-only user.
 *
 * The list is created, read and deleted in the same call, so nothing is left
 * behind. Failures are best-effort: unresolved LIDs simply stay unresolved.
 */

export type LidPnFetchDeps = {
	query: (node: BinaryNode) => Promise<BinaryNode>
	generateMessageTag: () => string
	logger: ILogger
}

export type LidPnFetchOptions = {
	/** Recipients per temporary list. WhatsApp caps broadcast lists at 256. */
	chunkSize?: number
	/** Per-IQ budget; the whole fetch is bounded by chunk count × this. */
	timeoutMs?: number
}

export type LidPnFetchResult = {
	pairs: Array<{ lid: string; pn: string }>
	unresolved: string[]
}

const DEFAULT_CHUNK_SIZE = 200
const DEFAULT_TIMEOUT_MS = 20_000
const LIST_NAME_PREFIX = 'LID sync '

const withTimeout = <T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> =>
	new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Boom(`w:b ${label} timed out after ${timeoutMs}ms`)), timeoutMs)
		promise.then(
			value => {
				clearTimeout(timer)
				resolve(value)
			},
			error => {
				clearTimeout(timer)
				reject(error)
			}
		)
	})

/** `jid` and `pn_jid` of every `<recipient>` in a list node. */
const readRecipients = (list: BinaryNode | undefined): Array<{ lid: string; pn: string }> => {
	const pairs: Array<{ lid: string; pn: string }> = []
	for (const recipient of getBinaryNodeChildren(list, 'recipient')) {
		const lid = recipient.attrs?.jid
		const pn = recipient.attrs?.pn_jid
		if (lid && pn && isAnyLidUser(lid) && isAnyPnUser(pn)) {
			pairs.push({ lid: jidNormalizedUser(lid), pn: jidNormalizedUser(pn) })
		}
	}

	return pairs
}

export const createLidPnFetcher =
	(deps: LidPnFetchDeps) =>
	async (lids: readonly string[], options: LidPnFetchOptions = {}): Promise<LidPnFetchResult> => {
		const chunkSize = Math.min(Math.max(options.chunkSize ?? DEFAULT_CHUNK_SIZE, 1), 256)
		const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
		const wanted = new Set<string>()
		for (const lid of lids) {
			if (isAnyLidUser(lid)) wanted.add(jidNormalizedUser(lid))
		}

		if (wanted.size === 0) return { pairs: [], unresolved: [] }

		const found = new Map<string, string>()
		const queue = [...wanted]

		const iqSet = async (content: BinaryNode[], label: string) =>
			withTimeout(
				deps.query({
					tag: 'iq',
					attrs: { id: deps.generateMessageTag(), to: S_WHATSAPP_NET, type: 'set', xmlns: 'w:b' },
					content
				}),
				timeoutMs,
				label
			)

		for (let offset = 0; offset < queue.length; offset += chunkSize) {
			const chunk = queue.slice(offset, offset + chunkSize)
			const listName = `${LIST_NAME_PREFIX}${Date.now().toString(36)}`
			let listJid: string | undefined

			try {
				// Create the list with the recipients already inline. The response
				// echoes the list (and, on current servers, each recipient with its
				// pn_jid), which already answers the chunk without a second round trip.
				const created = await iqSet(
					[
						{
							tag: 'list',
							attrs: { id: '1', name: listName },
							content: chunk.map(jid => ({ tag: 'recipient', attrs: { jid } }))
						}
					],
					'create'
				)
				const createdList = getBinaryNodeChild(created, 'list')
				listJid = createdList?.attrs?.jid ?? createdList?.attrs?.id
				for (const pair of readRecipients(createdList)) {
					if (wanted.has(pair.lid)) found.set(pair.lid, pair.pn)
				}

				// Read the lists back: the create response is not guaranteed to carry
				// pn_jid, and this is the shape the app itself parses.
				const listed = await withTimeout(
					deps.query({
						tag: 'iq',
						attrs: { id: deps.generateMessageTag(), to: S_WHATSAPP_NET, type: 'get', xmlns: 'w:b' },
						content: [{ tag: 'list', attrs: {} }]
					}),
					timeoutMs,
					'list'
				)
				const lists = getBinaryNodeChildren(getBinaryNodeChild(listed, 'lists') ?? listed, 'list')
				for (const list of lists) {
					const byName = list.attrs?.name === listName
					const byJid = Boolean(listJid && (list.attrs?.jid === listJid || list.attrs?.id === listJid))
					if (!byName && !byJid) continue
					// wanted é sempre pequeno (páginas de broadcast); varrer direto
					// evita um quinto nível de aninhamento aqui.
					for (const pair of readRecipients(list).filter(pair => wanted.has(pair.lid))) {
						found.set(pair.lid, pair.pn)
					}
				}
			} catch (error) {
				deps.logger.warn({ error, size: chunk.length }, 'LID→PN broadcast-list fetch failed')
			} finally {
				if (listJid) {
					void iqSet(
						[{ tag: 'delete', attrs: {}, content: [{ tag: 'list', attrs: { id: listJid } }] }],
						'delete'
					).catch(error => deps.logger.debug({ error, listJid }, 'temporary LID sync list was not deleted'))
				}
			}
		}

		const pairs = [...found].map(([lid, pn]) => ({ lid, pn }))
		const unresolved = queue.filter(lid => !found.has(lid))
		return { pairs, unresolved }
	}
