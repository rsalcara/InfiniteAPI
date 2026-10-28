/**
 * Privacy settings as the app sends them (w4b 2.26.40.73): the values each
 * category accepts (`X/AbstractC63211Sez.java`), the contact lists of "my
 * contacts except…" / "only share with…" (`X/AbstractC218079lP.java`,
 * `X/RunnableC23059AEs.java:1433-1482`, `X/C215109gO.java`) and the default
 * disappearing mode GET (`X/C20090u8.java`).
 */
import {
	assertPrivacyValue,
	buildDefaultDisappearingModeGetNode,
	buildPrivacyListGetNode,
	buildPrivacyListSetNode,
	buildPrivacySetNode,
	diffPrivacyList,
	isPrivacyListValue,
	parseDefaultDisappearingMode,
	parsePrivacyListResponse,
	PRIVACY_CATEGORY_VALUES,
	readPrivacyListSetDhash
} from '../../Utils/privacy'
import { type BinaryNode, S_WHATSAPP_NET } from '../../WABinary'

const PN_A = '5511900000001@s.whatsapp.net'
const LID_A = '100000000000001@lid'
const PN_B = '5511900000002@s.whatsapp.net'
const LID_B = '100000000000002@lid'

describe('privacy categories and values', () => {
	it('covers the 18 categories the app reads and writes', () => {
		expect(Object.keys(PRIVACY_CATEGORY_VALUES).sort()).toEqual(
			[
				'calladd',
				'channelcreation',
				'channelview',
				'cover_photo',
				'defense',
				'dependentaccountmessages',
				'groupadd',
				'groupcreation',
				'last',
				'linked_profiles',
				'messages',
				'online',
				'pix',
				'profile',
				'readreceipts',
				'stickers',
				'status',
				'statusview'
			].sort()
		)
	})

	it('accepts the values the app offers per category and rejects the rest (400)', () => {
		expect(() => assertPrivacyValue('online', 'match_last_seen')).not.toThrow()
		expect(() => assertPrivacyValue('stickers', 'contact_allowlist')).not.toThrow()
		expect(() => assertPrivacyValue('statusview', 'contact_blacklist')).not.toThrow()
		expect(() => assertPrivacyValue('channelview', 'with_pin')).not.toThrow()
		expect(() => assertPrivacyValue('defense', 'on_standard')).not.toThrow()

		for (const [category, value] of [
			['online', 'none'],
			['readreceipts', 'contacts'],
			['groupadd', 'none'],
			['calladd', 'contacts'],
			['stickers', 'all'],
			['last', 'contact_allowlist']
		]) {
			expect(() => assertPrivacyValue(category!, value!)).toThrow(
				expect.objectContaining({ output: expect.objectContaining({ statusCode: 400 }) })
			)
		}

		expect(() => assertPrivacyValue('unknown', 'all')).toThrow('Unknown privacy category')
	})

	it('treats only contact_blacklist and contact_allowlist as list values', () => {
		expect(isPrivacyListValue('contact_blacklist')).toBe(true)
		expect(isPrivacyListValue('contact_allowlist')).toBe(true)
		expect(isPrivacyListValue('contacts')).toBe(false)
	})

	it('sets a plain value as <privacy><category name value/> (X/C22863A7c.java:52-62)', () => {
		expect(buildPrivacySetNode('statusview', 'contacts')).toEqual({
			tag: 'iq',
			attrs: { xmlns: 'privacy', to: S_WHATSAPP_NET, type: 'set' },
			content: [
				{ tag: 'privacy', attrs: {}, content: [{ tag: 'category', attrs: { name: 'statusview', value: 'contacts' } }] }
			]
		})
	})
})

describe('privacy contact lists', () => {
	it('reads the list with addressing_mode="lid" (X/AbstractC218079lP.java:62-81)', () => {
		expect(buildPrivacyListGetNode('last', 'contact_blacklist')).toEqual({
			tag: 'iq',
			attrs: { to: S_WHATSAPP_NET, xmlns: 'privacy', type: 'get' },
			content: [
				{
					tag: 'privacy',
					attrs: { addressing_mode: 'lid' },
					content: [{ tag: 'list', attrs: { name: 'last', value: 'contact_blacklist' } }]
				}
			]
		})
	})

	it('parses <list dhash><user jid pn_jid username/> and skips entries without a jid (X/A7V.java:313-355)', () => {
		const result: BinaryNode = {
			tag: 'iq',
			attrs: { type: 'result' },
			content: [
				{
					tag: 'privacy',
					attrs: {},
					content: [
						{
							tag: 'list',
							attrs: { name: 'last', value: 'contact_blacklist', dhash: 'd1' },
							content: [
								{ tag: 'user', attrs: { jid: LID_A, pn_jid: PN_A } },
								{ tag: 'user', attrs: { jid: LID_B, username: 'bob' } },
								{ tag: 'user', attrs: {} }
							]
						}
					]
				}
			]
		}

		expect(parsePrivacyListResponse(result, 'last', 'contact_blacklist')).toEqual({
			category: 'last',
			value: 'contact_blacklist',
			dhash: 'd1',
			users: [
				{ jid: LID_A, pnJid: PN_A },
				{ jid: LID_B, username: 'bob' }
			]
		})
	})

	it('sends the category with the added and removed contacts and the dhash (X/RunnableC23059AEs.java:1433-1482)', () => {
		const node = buildPrivacyListSetNode(
			'statusview',
			'contact_allowlist',
			{ add: [{ pnJid: PN_A, lid: LID_A }], remove: [{ lid: LID_B }] },
			'd1'
		)

		expect(node).toEqual({
			tag: 'iq',
			attrs: { to: S_WHATSAPP_NET, xmlns: 'privacy', type: 'set' },
			content: [
				{
					tag: 'privacy',
					attrs: { addressing_mode: 'lid' },
					content: [
						{
							tag: 'category',
							attrs: { name: 'statusview', value: 'contact_allowlist', dhash: 'd1' },
							content: [
								{ tag: 'user', attrs: { action: 'add', pn_jid: PN_A, jid: LID_A } },
								{ tag: 'user', attrs: { action: 'remove', jid: LID_B } }
							]
						}
					]
				}
			]
		})
	})

	it('omits the dhash when none is known (X/C215109gO.java)', () => {
		const category = (
			buildPrivacyListSetNode('last', 'contact_blacklist', { add: [], remove: [] }).content as BinaryNode[]
		)[0]!
		expect((category.content as BinaryNode[])[0]!.attrs).toEqual({ name: 'last', value: 'contact_blacklist' })
	})

	it('reads the new dhash from the SET answer (X/A7X.java:137-147)', () => {
		const answer = (attrs: Record<string, string>): BinaryNode => ({
			tag: 'iq',
			attrs: { type: 'result' },
			content: [{ tag: 'privacy', attrs: {}, content: [{ tag: 'category', attrs }] }]
		})
		expect(readPrivacyListSetDhash(answer({ dhash: 'd2' }))).toBe('d2')
		expect(readPrivacyListSetDhash(answer({}))).toBeUndefined()
	})

	it('matches one account by phone number or LID, so no contact is removed and added again', () => {
		const current = [{ pnJid: PN_A }, { lid: LID_B }]
		const wanted = [{ pnJid: PN_A, lid: LID_A }, { pnJid: PN_B }]

		expect(diffPrivacyList(current, wanted)).toEqual({ add: [{ pnJid: PN_B }], remove: [{ lid: LID_B }] })
	})
})

describe('default disappearing mode', () => {
	it('reads it with an IQ without children (X/C20090u8.java:18-23)', () => {
		expect(buildDefaultDisappearingModeGetNode()).toEqual({
			tag: 'iq',
			attrs: { to: S_WHATSAPP_NET, xmlns: 'disappearing_mode', type: 'get' }
		})
	})

	it('parses <disappearing_mode duration t/> (X/A7S.java:58-65)', () => {
		const result: BinaryNode = {
			tag: 'iq',
			attrs: { type: 'result' },
			content: [{ tag: 'disappearing_mode', attrs: { duration: '604800', t: '1770000000' } }]
		}
		expect(parseDefaultDisappearingMode(result)).toEqual({ duration: 604800, timestamp: 1770000000 })
		expect(parseDefaultDisappearingMode({ tag: 'iq', attrs: {} })).toBeUndefined()
	})
})
