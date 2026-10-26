import { describe, expect, it } from '@jest/globals'
import {
	BOT_PHONE_TO_FBID,
	convertBotJidToPhoneJid,
	convertBotPhoneJidToBotJid,
	isKnownBotFbid,
	META_AI_BOTS
} from '../../Utils/meta-ai-addressing'

describe('bot addressing (the app bot bi-map)', () => {
	it("holds the app's 206 phone↔FBID pairs, one to one, all inside the bot phone ranges", () => {
		const pairs = Object.entries(BOT_PHONE_TO_FBID)
		expect(pairs).toHaveLength(206)
		expect(new Set(pairs.map(([, fbid]) => fbid)).size).toBe(206)
		for (const [phone] of pairs) {
			const value = Number(phone)
			const inRange = (value >= 13135550000 && value <= 13135559999) || (value >= 13165550000 && value <= 13165550099)
			expect(inRange).toBe(true)
		}

		// First, last and both Meta AI entries of Consumer `X/D2G` / Business `X/AbstractC190188Vk`.
		expect(BOT_PHONE_TO_FBID['13135550002']).toBe('867051314767696')
		expect(BOT_PHONE_TO_FBID['13135550005']).toBe('1061492271844689')
		expect(BOT_PHONE_TO_FBID['13135550202']).toBe('718584497008509')
		expect(BOT_PHONE_TO_FBID['13165550064']).toBe('491811473512352')
	})

	it('gives each account type its own Meta AI: Consumer "Meta AI" and Business "Business assistant"', () => {
		expect(META_AI_BOTS.consumer).toEqual({
			botJid: '867051314767696@bot',
			phoneJid: '13135550002@s.whatsapp.net'
		})
		expect(META_AI_BOTS.business).toEqual({
			botJid: '718584497008509@bot',
			phoneJid: '13135550202@s.whatsapp.net'
		})
		for (const { botJid, phoneJid } of Object.values(META_AI_BOTS)) {
			expect(convertBotPhoneJidToBotJid(phoneJid)).toBe(botJid)
			expect(convertBotJidToPhoneJid(botJid)).toBe(phoneJid)
		}
	})

	it("converts a bot phone JID to the bot's primary @bot JID and back, as the app does", () => {
		// App `Jids/convertPNJidtoBotJidIfExists` returns the bot's primary device.
		expect(convertBotPhoneJidToBotJid('13135550202:2@s.whatsapp.net')).toBe('718584497008509@bot')
		expect(convertBotPhoneJidToBotJid('13135550002@c.us')).toBe('867051314767696@bot')
		expect(convertBotJidToPhoneJid('718584497008509:2@bot')).toBe('13135550202@s.whatsapp.net')
	})

	it('leaves every other JID unchanged', () => {
		expect(convertBotPhoneJidToBotJid('5511999999999@s.whatsapp.net')).toBe('5511999999999@s.whatsapp.net')
		// A bot phone range number the bi-map does not hold stays a phone JID.
		expect(convertBotPhoneJidToBotJid('13135559998@s.whatsapp.net')).toBe('13135559998@s.whatsapp.net')
		expect(convertBotPhoneJidToBotJid('718584497008509@bot')).toBe('718584497008509@bot')
		expect(convertBotJidToPhoneJid('1273596044787272@bot')).toBe('1273596044787272@bot')
		expect(convertBotJidToPhoneJid('5511999999999@s.whatsapp.net')).toBe('5511999999999@s.whatsapp.net')
	})

	it('knows the bot FBIDs with no phone: the group bot and the LID-routed bots', () => {
		for (const fbid of [
			'1273596044787272',
			'1807055946647697',
			'1807055946647698',
			'1807055946647699',
			'2942131436135992',
			'867051314767696555',
			'718584497008509'
		]) {
			expect(isKnownBotFbid(fbid)).toBe(true)
		}

		expect(isKnownBotFbid('5511999999999')).toBe(false)
	})
})
