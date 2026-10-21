import { parseSyncdMessageRange } from '../../Utils/chat-utils'

const CHAT = '5511988887777@s.whatsapp.net'
const GROUP = '120363000000000002@g.us'
const entry = (remoteJid: string, participant?: string) => ({
	key: { remoteJid, fromMe: false, id: 'TARGET', ...(participant ? { participant } : {}) },
	timestamp: 5
})
const parse = (remoteJid: string, participant?: string) =>
	parseSyncdMessageRange({ messages: [entry(remoteJid, participant)] })
// Constructor rules, not merely a server allowlist: M36 921a6e9.
describe('range JID constructor parity with Messenger 2.26.36.72', () => {
	it.each([
		'abc@s.whatsapp.net',
		'1234@s.whatsapp.net',
		'012345@s.whatsapp.net',
		'101234@s.whatsapp.net',
		'abc@lid',
		'0123@lid',
		'1234567890123456@lid',
		'0@hosted.lid',
		'abc@bot',
		'123@interop',
		'0@newsletter',
		'01@newsletter',
		' @newsletter',
		'12345@temp',
		'abc@g.us',
		'0@interop.g.us',
		'abc@broadcast',
		'0@broadcast',
		'abc@call',
		'5511988887777:@s.whatsapp.net',
		'5511988887777:abc@s.whatsapp.net',
		'5511988887777:100@s.whatsapp.net',
		'5511988887777:-1@s.whatsapp.net',
		'5511988887777:99@s.whatsapp.net',
		'5511988887777:256@s.whatsapp.net',
		's.whatsapp.net',
		'g.us',
		'call'
	])('rejects a JID whose constructor rejects it: %s', jid => {
		expect(parse(jid)).toEqual({ rejected: 'key-invalid-remote-jid' })
	})
	it.each(['gdpr@s.whatsapp.net', 'abc@lid', '0@hosted.lid', 'abc@bot', '123@interop'])(
		'requires an actual UserJid for a group participant: %s',
		participant => {
			expect(parse(GROUP, participant)).toEqual({ rejected: 'group-key-without-participant' })
		}
	)
	it.each(['status_me', 'lid_me'])('accepts special JIDs supported by C02860Cz/C0D0: %s', jid =>
		expect(parse(jid)).toHaveProperty('range')
	)
	it('deduplicates participants whose hosted aliases construct the same UserJid', () => {
		const parsed = parseSyncdMessageRange({ messages: [entry(GROUP, CHAT), entry(GROUP, '5511988887777@hosted')] })
		expect(parsed).toHaveProperty('range')
		if ('range' in parsed) expect(parsed.range.messages).toHaveLength(1)
	})
	it('deduplicates hosted user aliases that construct the same PhoneUserJid', () => {
		const parsed = parseSyncdMessageRange({ messages: [entry(CHAT), entry('5511988887777@hosted')] })
		expect(parsed).toHaveProperty('range')
		if ('range' in parsed) expect(parsed.range.messages).toHaveLength(1)
	})
	it.each([
		['10081234@s.whatsapp.net', undefined],
		['123@lid', undefined],
		['12345-67890@temp', '123@lid'],
		[GROUP, '5511988887777@hosted'],
		[GROUP, '1-123@interop'],
		['Server@s.whatsapp.net', undefined]
	])('keeps valid constructor cases %s / %s', (jid, participant) =>
		expect(parse(jid, participant)).toHaveProperty('range')
	)
	it('drops gdpr as a non-user participant outside a group', () => {
		const parsed = parse(CHAT, 'gdpr@s.whatsapp.net')
		expect(parsed).toHaveProperty('range')
		if ('range' in parsed) expect(parsed.range.messages[0]!.key.participant).toBeUndefined()
	})
})
