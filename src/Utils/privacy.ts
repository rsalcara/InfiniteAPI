import { Boom } from '@hapi/boom'
import type { WAPrivacyCategory, WAPrivacyList, WAPrivacyListUser, WAPrivacyListValue } from '../Types'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildren, S_WHATSAPP_NET } from '../WABinary'

/**
 * Privacy settings as the app sends them.
 *
 * - Values per category: `X/AbstractC63211Sez.java` (value index in `A00`,
 *   validity in `A03`); the settings screens offer the same sets.
 * - A plain value: `<privacy><category name value/>` (`X/C22863A7c.java:52-62`).
 * - `contact_blacklist` ("my contacts except…") and `contact_allowlist`
 *   ("only share with…") never travel alone: the app reads the list
 *   (`X/AbstractC218079lP.java:62-81`) and sends the category together with
 *   the added and removed contacts and the list's dhash
 *   (`X/RunnableC23059AEs.java:1433-1482`, `X/C215109gO.java`).
 */
export const PRIVACY_CATEGORY_VALUES: Record<WAPrivacyCategory, readonly string[]> = {
	last: ['all', 'contacts', 'contact_blacklist', 'none'],
	profile: ['all', 'contacts', 'contact_blacklist', 'none'],
	status: ['all', 'contacts', 'contact_blacklist', 'none'],
	cover_photo: ['all', 'contacts', 'contact_blacklist', 'none'],
	pix: ['all', 'contacts', 'contact_blacklist', 'none'],
	linked_profiles: ['all', 'contacts', 'contact_blacklist', 'none'],
	groupadd: ['all', 'contacts', 'contact_blacklist'],
	online: ['all', 'match_last_seen'],
	readreceipts: ['all', 'none'],
	calladd: ['all', 'known'],
	messages: ['all', 'contacts'],
	dependentaccountmessages: ['all', 'contacts'],
	stickers: ['contacts', 'contact_allowlist', 'none'],
	statusview: ['contacts', 'contact_blacklist', 'contact_allowlist', 'none'],
	channelview: ['all', 'with_pin', 'none'],
	defense: ['off', 'on_standard'],
	channelcreation: ['off', 'on_standard'],
	groupcreation: ['off', 'on_standard']
}

export const isPrivacyListValue = (value: string): value is WAPrivacyListValue =>
	value === 'contact_blacklist' || value === 'contact_allowlist'

/** Rejects a category or value the app does not use (400). */
export const assertPrivacyValue = (category: string, value: string) => {
	const values = PRIVACY_CATEGORY_VALUES[category as WAPrivacyCategory]
	if (!values) {
		throw new Boom(`Unknown privacy category: ${category}`, { statusCode: 400 })
	}

	if (!values.includes(value)) {
		throw new Boom(`Invalid value "${value}" for privacy category "${category}"`, { statusCode: 400 })
	}
}

export const buildPrivacySetNode = (category: string, value: string): BinaryNode => ({
	tag: 'iq',
	attrs: {
		xmlns: 'privacy',
		to: S_WHATSAPP_NET,
		type: 'set'
	},
	content: [
		{
			tag: 'privacy',
			attrs: {},
			content: [{ tag: 'category', attrs: { name: category, value } }]
		}
	]
})

export const buildPrivacyListGetNode = (category: WAPrivacyCategory, value: WAPrivacyListValue): BinaryNode => ({
	tag: 'iq',
	attrs: {
		to: S_WHATSAPP_NET,
		xmlns: 'privacy',
		type: 'get'
	},
	content: [
		{
			tag: 'privacy',
			attrs: { addressing_mode: 'lid' },
			content: [{ tag: 'list', attrs: { name: category, value } }]
		}
	]
})

/** `<privacy><list dhash><user jid pn_jid username/>` (`X/A7V.java:313-355`). */
export const parsePrivacyListResponse = (
	result: BinaryNode,
	category: WAPrivacyCategory,
	value: WAPrivacyListValue
): WAPrivacyList => {
	const list = getBinaryNodeChild(getBinaryNodeChild(result, 'privacy'), 'list')
	const users: WAPrivacyListUser[] = []
	for (const { attrs } of getBinaryNodeChildren(list, 'user')) {
		// The app drops an entry with neither a jid nor a phone number.
		if (!attrs.jid && !attrs.pn_jid) {
			continue
		}

		users.push({
			...(attrs.jid ? { jid: attrs.jid } : {}),
			...(attrs.pn_jid ? { pnJid: attrs.pn_jid } : {}),
			...(attrs.username ? { username: attrs.username } : {})
		})
	}

	return { category, value, ...(list?.attrs.dhash ? { dhash: list.attrs.dhash } : {}), users }
}

/** One contact as the app writes it: the phone number as `pn_jid` with the LID as `jid`, or the LID alone. */
export type PrivacyListEntry = { pnJid?: string; lid?: string }

export const buildPrivacyListSetNode = (
	category: WAPrivacyCategory,
	value: WAPrivacyListValue,
	changes: { add: PrivacyListEntry[]; remove: PrivacyListEntry[] },
	dhash?: string
): BinaryNode => {
	const user = (action: 'add' | 'remove', { pnJid, lid }: PrivacyListEntry): BinaryNode => ({
		tag: 'user',
		attrs: { action, ...(pnJid ? { pn_jid: pnJid } : {}), ...(lid ? { jid: lid } : {}) }
	})
	return {
		tag: 'iq',
		attrs: {
			to: S_WHATSAPP_NET,
			xmlns: 'privacy',
			type: 'set'
		},
		content: [
			{
				tag: 'privacy',
				attrs: { addressing_mode: 'lid' },
				content: [
					{
						tag: 'category',
						attrs: { name: category, value, ...(dhash ? { dhash } : {}) },
						content: [
							...changes.add.map(entry => user('add', entry)),
							...changes.remove.map(entry => user('remove', entry))
						]
					}
				]
			}
		]
	}
}

/** The list's new dhash, `<privacy><category dhash/>` (`X/A7X.java:137-147`). Without it the app reads the list again. */
export const readPrivacyListSetDhash = (result: BinaryNode) =>
	getBinaryNodeChild(getBinaryNodeChild(result, 'privacy'), 'category')?.attrs.dhash || undefined

/**
 * Splits the wanted list against the server's: an account is the same when
 * its phone number or its LID matches, so a contact known in one form is not
 * removed and added again in the other.
 */
export const diffPrivacyList = (current: readonly PrivacyListEntry[], wanted: readonly PrivacyListEntry[]) => {
	const same = (left: PrivacyListEntry, right: PrivacyListEntry) =>
		(!!left.pnJid && left.pnJid === right.pnJid) || (!!left.lid && left.lid === right.lid)
	return {
		add: wanted.filter(entry => !current.some(existing => same(existing, entry))),
		remove: current.filter(entry => !wanted.some(kept => same(kept, entry)))
	}
}

/** Default disappearing mode GET (`X/C20090u8.java:18-23`). */
export const buildDefaultDisappearingModeGetNode = (): BinaryNode => ({
	tag: 'iq',
	attrs: {
		to: S_WHATSAPP_NET,
		xmlns: 'disappearing_mode',
		type: 'get'
	}
})

/** `<disappearing_mode duration t/>` (`X/A7S.java:58-65`). */
export const parseDefaultDisappearingMode = (result: BinaryNode) => {
	const node = getBinaryNodeChild(result, 'disappearing_mode')
	if (!node) {
		return undefined
	}

	return { duration: Number(node.attrs.duration) || 0, timestamp: Number(node.attrs.t) || 0 }
}
