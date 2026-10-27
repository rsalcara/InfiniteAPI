import type { AnyMessageContent, MessageContentGenerationOptions, WAMessage } from '../../Types'
import {
	generateForwardMessageContent,
	generateWAMessageContent,
	generateWAMessageFromContent,
	resolveQuotedSelfJid
} from '../../Utils/messages'

const ME_PN = '5511999990000:12@s.whatsapp.net'
const ME_LID = '101234567890123:12@lid'
const GROUP = '120363000000000001@g.us'

const ownQuoted = (key: WAMessage['key']): WAMessage =>
	({ key, message: { conversation: 'original' }, messageTimestamp: 1 }) as WAMessage

describe('quoting our own message', () => {
	it('authors it with our LID when the quoted key is LID-addressed', () => {
		expect(resolveQuotedSelfJid({ remoteJid: GROUP, fromMe: true, id: 'Q', addressingMode: 'lid' }, ME_LID)).toBe(
			'101234567890123@lid'
		)
		expect(
			resolveQuotedSelfJid({ remoteJid: GROUP, fromMe: true, id: 'Q', participant: '101234567890123@lid' }, ME_LID)
		).toBe('101234567890123@lid')
		expect(resolveQuotedSelfJid({ remoteJid: '101234567890123@lid', fromMe: true, id: 'Q' }, ME_LID)).toBe(
			'101234567890123@lid'
		)
	})

	it('reads the alternate JIDs: a direct send routed over LID keeps the wire LID in remoteJidAlt', () => {
		expect(
			resolveQuotedSelfJid(
				{ remoteJid: '5511888880000@s.whatsapp.net', remoteJidAlt: '209876543210987@lid', fromMe: true, id: 'Q' },
				ME_LID
			)
		).toBe('101234567890123@lid')
		expect(
			resolveQuotedSelfJid(
				{ remoteJid: GROUP, participantAlt: '209876543210987@hosted.lid', fromMe: true, id: 'Q' },
				ME_LID,
				'pn'
			)
		).toBe('101234567890123@lid')
		expect(resolveQuotedSelfJid({ remoteJid: '209876543210987@hosted.lid', fromMe: true, id: 'Q' }, ME_LID)).toBe(
			'101234567890123@lid'
		)
	})

	it('uses the chat addressing mode for a direct chat whose key carries no LID', () => {
		const key = { remoteJid: '5511888880000@s.whatsapp.net', fromMe: true, id: 'Q' }
		expect(resolveQuotedSelfJid(key, ME_LID, 'lid')).toBe('101234567890123@lid')
		expect(resolveQuotedSelfJid(key, ME_LID, 'pn')).toBeUndefined()
	})

	it('falls back to the group addressing mode, and keeps the PN for PN-addressed chats', () => {
		const key = { remoteJid: GROUP, fromMe: true, id: 'Q' }
		expect(resolveQuotedSelfJid(key, ME_LID, 'lid')).toBe('101234567890123@lid')
		expect(resolveQuotedSelfJid(key, ME_LID, 'pn')).toBeUndefined()
		expect(resolveQuotedSelfJid({ ...key, addressingMode: 'pn' }, ME_LID, 'lid')).toBeUndefined()
		expect(resolveQuotedSelfJid({ remoteJid: '5511888880000@s.whatsapp.net', fromMe: true, id: 'Q' }, ME_LID)).toBe(
			undefined
		)
		expect(resolveQuotedSelfJid({ remoteJid: GROUP, fromMe: false, id: 'Q' }, ME_LID, 'lid')).toBeUndefined()
		expect(resolveQuotedSelfJid({ remoteJid: GROUP, fromMe: true, id: 'Q' }, undefined, 'lid')).toBeUndefined()
	})

	it('writes the resolved author into contextInfo.participant', () => {
		const msg = generateWAMessageFromContent(
			GROUP,
			{ extendedTextMessage: { text: 'reply' } },
			{
				userJid: ME_PN,
				quoted: ownQuoted({ remoteJid: GROUP, fromMe: true, id: 'QUOTED' }),
				quotedSelfJid: '101234567890123@lid'
			}
		)
		const contextInfo = msg.message?.extendedTextMessage?.contextInfo
		expect(contextInfo?.participant).toBe('101234567890123@lid')
		expect(contextInfo?.stanzaId).toBe('QUOTED')
		expect(contextInfo?.quotedMessage?.conversation).toBe('original')
	})

	it('keeps the PN author when no self identity is resolved', () => {
		const msg = generateWAMessageFromContent(
			'5511888880000@s.whatsapp.net',
			{ extendedTextMessage: { text: 'reply' } },
			{ userJid: ME_PN, quoted: ownQuoted({ remoteJid: '5511888880000@s.whatsapp.net', fromMe: true, id: 'Q' }) }
		)
		expect(msg.message?.extendedTextMessage?.contextInfo?.participant).toBe('5511999990000@s.whatsapp.net')
	})
})

describe('forwarding', () => {
	const ORIGINAL_SECRET = new Uint8Array(32).fill(7)

	it('stamps the forward context on the content node even when it follows messageContextInfo', () => {
		const original = {
			key: { remoteJid: '5511888880000@s.whatsapp.net', fromMe: false, id: 'PTV' },
			message: {
				messageContextInfo: { messageSecret: ORIGINAL_SECRET },
				ptvMessage: { url: 'https://mmg.whatsapp.net/v/x', mimetype: 'video/mp4', mediaKey: new Uint8Array(32) }
			}
		} as WAMessage

		const content = generateForwardMessageContent(original)
		expect(content.ptvMessage?.contextInfo).toEqual(expect.objectContaining({ forwardingScore: 1, isForwarded: true }))
		expect(content.messageContextInfo).toBeFalsy()
	})

	it('does not reuse the original secret for secret-bound content', () => {
		const original = {
			key: { remoteJid: '5511888880000@s.whatsapp.net', fromMe: false, id: 'POLL' },
			message: {
				messageContextInfo: { messageSecret: ORIGINAL_SECRET },
				pollCreationMessageV3: {
					name: 'Q?',
					options: [{ optionName: 'a' }, { optionName: 'b' }],
					selectableOptionsCount: 1
				}
			}
		} as WAMessage

		const content = generateForwardMessageContent(original)
		expect(content.pollCreationMessageV3?.contextInfo?.isForwarded).toBe(true)
		const secret = content.messageContextInfo?.messageSecret
		expect(secret).toHaveLength(32)
		expect(Buffer.from(secret!).equals(Buffer.from(ORIGINAL_SECRET))).toBe(false)
	})

	it('keeps text forwards as extendedTextMessage and leaves own messages unmarked', () => {
		const own = {
			key: { remoteJid: '5511888880000@s.whatsapp.net', fromMe: true, id: 'T' },
			message: { conversation: 'hello', messageContextInfo: { messageSecret: ORIGINAL_SECRET } }
		} as WAMessage

		const content = generateForwardMessageContent(own)
		expect(content.conversation).toBeFalsy()
		expect(content.extendedTextMessage?.text).toBe('hello')
		expect(content.extendedTextMessage?.contextInfo?.isForwarded).toBeFalsy()
		expect(content.messageContextInfo).toBeFalsy()

		const forced = generateForwardMessageContent(own, true)
		expect(forced.extendedTextMessage?.contextInfo).toEqual(
			expect.objectContaining({ forwardingScore: 1, isForwarded: true })
		)
	})
})

describe('mention everyone', () => {
	it('encodes @all as the EVERYONE_MENTION bit of nonJidMentions (app enum bitmask = 1)', async () => {
		const content = await generateWAMessageContent(
			{ text: '@all reunião às 15h', mentionAll: true } as AnyMessageContent,
			{ upload: async () => ({}) } as unknown as MessageContentGenerationOptions
		)
		expect(content.extendedTextMessage?.contextInfo?.nonJidMentions).toBe(1)
	})
})
