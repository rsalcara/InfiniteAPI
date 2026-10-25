import type { NativeGroupAckCountContext } from '../../Types/Message'
import type { AbProps } from '../../Utils/ab-props'
import {
	buildNativeGroupAckCountContext,
	calculateNativeGroupAckRecipientCount,
	isNativeAdditionalBotUserJid,
	isNativeBotUserJid,
	isNativeFixedBotParticipantJid,
	type NativeGroupAckTrustedInputs,
	nativeRawStatus
} from '../../Utils/native-group-recipient-count'

// Source: WhatsApp consumer 2.26.42.2 (`study/` of libwhatsapp_2.26.42.2), cross-checked against
// Business 2.26.40.73; file:line and SHA-256 in docs/pr53nativeproof.md.
const context: NativeGroupAckCountContext = {
	specialMessage: false,
	group: true,
	userJid: false,
	fixedBotParticipantCount: 2,
	additionalBotUserJids: ['99@bot', '100@bot'],
	botCountGate: true
}

const AB_ON: AbProps = { '37766': 'true' }
// A LID-addressed group (C1Y6.A00 != 0), the only addressing in which bot participants are kept.
const group = (
	participants: string[],
	devices: string[],
	abProps: AbProps | undefined,
	lidAddressed: boolean | null | 'absent' = true
) =>
	buildNativeGroupAckCountContext({
		specialMessage: false,
		group: true,
		...(lidAddressed === 'absent' ? {} : { lidAddressed }),
		completeParticipantJids: participants,
		messageDeviceJids: devices,
		abProps
	})

describe('native group ack recipient count', () => {
	it('uses the user-chat predicate for the special zero case, not group', () => {
		// C233411t.java:2888-2894, FJj.1.smali:700-740: (R == 0 && C0DS.A0k(chat)) ? 2 : R + 1.
		expect(
			calculateNativeGroupAckRecipientCount(0, { ...context, specialMessage: true, group: true, userJid: true })
		).toBe(2)
		expect(
			calculateNativeGroupAckRecipientCount(0, { ...context, specialMessage: true, group: true, userJid: false })
		).toBe(1)
		expect(calculateNativeGroupAckRecipientCount(3, { ...context, specialMessage: true, userJid: true })).toBe(4)
	})

	it('never reads the group predicate, participants or gate for a special message', () => {
		const special = {
			specialMessage: true,
			group: null,
			fixedBotParticipantCount: null,
			additionalBotUserJids: null,
			botCountGate: null
		}
		expect(calculateNativeGroupAckRecipientCount(3, special)).toBe(4)
		expect(calculateNativeGroupAckRecipientCount(0, { ...special, userJid: true })).toBe(2)
		expect(calculateNativeGroupAckRecipientCount(2_147_483_647, special)).toBeNull()
	})

	it.each([null, undefined])('does not guess special-zero A0k from group when userJid=%s', userJid => {
		for (const isGroup of [true, false]) {
			expect(
				calculateNativeGroupAckRecipientCount(0, { ...context, specialMessage: true, group: isGroup, userJid })
			).toBeNull()
			expect(
				calculateNativeGroupAckRecipientCount(3, { ...context, specialMessage: true, group: isGroup, userJid })
			).toBe(4)
		}
	})

	it('adds fixed-bot participants and gated distinct additional bots to a group ACK', () => {
		// C233411t.java:2862-2886, FJj.1.smali:1119 and 1532: N = R + P + B.
		expect(calculateNativeGroupAckRecipientCount(3, context)).toBe(7)
		expect(calculateNativeGroupAckRecipientCount(3, { ...context, botCountGate: false })).toBe(5)
		expect(calculateNativeGroupAckRecipientCount(3, { ...context, additionalBotUserJids: ['99@bot', '99@bot'] })).toBe(
			6
		)
		expect(calculateNativeGroupAckRecipientCount(2_147_483_647, context)).toBeNull()
		expect(
			calculateNativeGroupAckRecipientCount(0, { ...context, fixedBotParticipantCount: 0, additionalBotUserJids: [] })
		).toBeNull()
	})

	it('reads AB 37766 only when additional-bot candidates exist', () => {
		// FJj.1.smali:1488-1512 (Business 89B.smali:1291-1327): isEmpty() is tested before the gate.
		const noCandidates = { ...context, additionalBotUserJids: [], botCountGate: null }
		expect(calculateNativeGroupAckRecipientCount(3, noCandidates)).toBe(5)
		expect(calculateNativeGroupAckRecipientCount(3, { ...context, botCountGate: null })).toBeNull()
	})

	it.each([null, undefined, false, true])(
		'returns R for a non-group normal ACK without consulting A0k (userJid=%s)',
		userJid => {
			// C233411t.java:2813, FJj.1.smali:953-965 and 1123: only C0DS.A0l(chat) gates P and B.
			for (const fixedBotParticipantCount of [null, 0, 2]) {
				expect(
					calculateNativeGroupAckRecipientCount(3, {
						...context,
						group: false,
						userJid,
						fixedBotParticipantCount,
						additionalBotUserJids: null,
						botCountGate: null
					})
				).toBe(3)
			}
		}
	)

	it.each([-1, 3, 1.5, Number.NaN, null])(
		'rejects an impossible fixed-bot participant count %s',
		fixedBotParticipantCount => {
			expect(calculateNativeGroupAckRecipientCount(3, { ...context, fixedBotParticipantCount })).toBeNull()
		}
	)

	it.each([
		'1@s.whatsapp.net',
		'1@lid',
		'99:0@bot',
		'867051314767696@bot',
		'1273596044787272@bot',
		'2942131436135992@bot'
	])('rejects %s as additional-bot evidence even with the gate disabled', jid => {
		for (const botCountGate of [true, false]) {
			expect(
				calculateNativeGroupAckRecipientCount(3, { ...context, botCountGate, additionalBotUserJids: [jid] })
			).toBeNull()
		}
	})

	it('leaves unknown message or group predicates unproven', () => {
		expect(calculateNativeGroupAckRecipientCount(3, { ...context, specialMessage: null })).toBeNull()
		expect(calculateNativeGroupAckRecipientCount(3, { ...context, group: null })).toBeNull()
		expect(calculateNativeGroupAckRecipientCount(3, { ...context, additionalBotUserJids: null })).toBeNull()
		expect(calculateNativeGroupAckRecipientCount(-1, context)).toBeNull()
	})

	it('classifies bot users like AbstractC19950u6.A03, including the PN bot ranges', () => {
		// AbstractC19950u6.java:81-121: bot user, or PN user in [13135550000,13135559999] U [13165550000,13165550099].
		for (const jid of [
			'1@bot',
			'13135550000@s.whatsapp.net',
			'13135559999@s.whatsapp.net',
			'13165550099@s.whatsapp.net'
		]) {
			expect(isNativeBotUserJid(jid)).toBe(true)
		}

		for (const jid of [
			'13135549999@s.whatsapp.net',
			'13135560000@s.whatsapp.net',
			'13165550100@s.whatsapp.net',
			'13135550000@lid',
			'1:0@bot',
			'0@bot',
			'123456789012345678901@bot'
		]) {
			expect(isNativeBotUserJid(jid)).toBe(false)
		}
	})

	it.each([
		'867051314767696@bot',
		'718584497008509@bot',
		'13135550002@s.whatsapp.net',
		'13135550202@s.whatsapp.net',
		'1807055946647697@bot',
		'1807055946647698@bot',
		'2942131436135992@bot',
		'867051314767696555@bot',
		'1273596044787272@bot',
		'1807055946647699@bot'
	])('excludes the special identity %s from the additional-bot term', jid => {
		// AbstractC194418eW.java:6-13 with C1V4.java:190-192, C1SR.java:40-47, AbstractC32625EaX.java:15-18.
		expect(isNativeBotUserJid(jid)).toBe(true)
		expect(isNativeAdditionalBotUserJid(jid)).toBe(false)
	})

	it('accepts non-excluded bot users and PN bot-range users as additional bots', () => {
		expect(isNativeAdditionalBotUserJid('99@bot')).toBe(true)
		expect(isNativeAdditionalBotUserJid('13135551234@s.whatsapp.net')).toBe(true)
		expect(isNativeAdditionalBotUserJid('13165550000@s.whatsapp.net')).toBe(true)
	})

	it('matches only the two fixed bot user JIDs for A0J', () => {
		// C22614A0g.java:708-719 with AbstractC192438bI.java:343-347 and AbstractC28983Csi.java:10.
		expect(isNativeFixedBotParticipantJid('867051314767696@bot')).toBe(true)
		expect(isNativeFixedBotParticipantJid('1273596044787272@bot')).toBe(true)
		for (const jid of [
			'1@bot',
			'867051314767696:0@bot',
			'867051314767696:3@bot',
			'867051314767696@s.whatsapp.net',
			'1273596044787272@lid',
			'867051314767696',
			undefined
		]) {
			// Jid.smali:142-216 compares user, server and type; a ':' device is the type-27 bot device.
			expect(isNativeFixedBotParticipantJid(jid)).toBe(false)
		}
	})

	it('counts a message-device bot even when it is also a participant (no membership test)', () => {
		// C233411t.java:2864-2876, FJj.1.smali:1390-1484 (Business 89B.smali:1189-1282).
		const built = group(['1@s.whatsapp.net', '99@bot'], ['1:3@s.whatsapp.net', '99:0@bot'], AB_ON)
		expect(built).toMatchObject({ fixedBotParticipantCount: 0, additionalBotUserJids: ['99@bot'], botCountGate: true })
		expect(calculateNativeGroupAckRecipientCount(3, built!)).toBe(4)
	})

	it('counts PN bot-range message devices and skips excluded identities', () => {
		const built = group(
			['1@s.whatsapp.net'],
			[
				'13135551234:0@s.whatsapp.net',
				'13135551234:2@s.whatsapp.net',
				'2942131436135992:0@bot',
				'1807055946647699@bot'
			],
			AB_ON
		)
		expect(built).toMatchObject({ additionalBotUserJids: ['13135551234@s.whatsapp.net'] })
		expect(calculateNativeGroupAckRecipientCount(3, built!)).toBe(4)
	})

	it('counts 1273596044787272@bot as a participant only when a message device belongs to it', () => {
		// FJj.1.smali:1218-1374 (consumer 2.26.42.2); Business 2.26.40.73 89B.smali:1111-1169 counts it unconditionally.
		const participants = ['1@s.whatsapp.net', '867051314767696@bot', '1273596044787272@bot']
		const without = group(participants, ['1:0@s.whatsapp.net'], { '37766': 'false' })
		expect(without).toMatchObject({ fixedBotParticipantCount: 1, additionalBotUserJids: [] })
		expect(calculateNativeGroupAckRecipientCount(3, without!)).toBe(4)
		const withDevice = group(participants, ['1:0@s.whatsapp.net', '1273596044787272:0@bot'], { '37766': 'false' })
		expect(withDevice).toMatchObject({ fixedBotParticipantCount: 2, additionalBotUserJids: [] })
		expect(calculateNativeGroupAckRecipientCount(3, withDevice!)).toBe(5)
	})

	it('counts no fixed-bot participant in a PN-addressed group', () => {
		// C1Y6.java:65-79 and 383-397 (consumer 2.26.42.2), C35531ht.java:599 and 317-331 (Business
		// 2.26.40.73): bot participants enter the LID map A0A only when A00 != 0; A08 reads A0A.
		const participants = ['1@s.whatsapp.net', '867051314767696@bot', '1273596044787272@bot']
		const devices = ['1:0@s.whatsapp.net', '1273596044787272:0@bot', '99:0@bot']
		const pnAddressed = group(participants, devices, AB_ON, false)
		expect(pnAddressed).toMatchObject({ fixedBotParticipantCount: 0, additionalBotUserJids: ['99@bot'] })
		expect(calculateNativeGroupAckRecipientCount(3, pnAddressed!)).toBe(4)
		const lidAddressed = group(participants, devices, AB_ON, true)
		expect(lidAddressed).toMatchObject({ fixedBotParticipantCount: 2, additionalBotUserJids: ['99@bot'] })
		expect(calculateNativeGroupAckRecipientCount(3, lidAddressed!)).toBe(6)
	})

	it.each([null, 'absent'] as const)('needs the addressing mode only when a fixed bot is a participant (%s)', mode => {
		expect(group(['1@s.whatsapp.net', '867051314767696@bot'], ['1:0@s.whatsapp.net'], AB_ON, mode)).toBeNull()
		expect(group(['1@s.whatsapp.net', '1273596044787272@bot'], ['1:0@s.whatsapp.net'], AB_ON, mode)).toBeNull()
		// Without a fixed-bot participant P is 0 in both addressing modes.
		const withoutFixedBot = group(['1@s.whatsapp.net', '88@bot'], ['1:0@s.whatsapp.net', '99:0@bot'], AB_ON, mode)
		expect(withoutFixedBot).toMatchObject({ fixedBotParticipantCount: 0, additionalBotUserJids: ['99@bot'] })
		expect(calculateNativeGroupAckRecipientCount(3, withoutFixedBot!)).toBe(4)
	})

	it('rejects a non-boolean addressing mode', () => {
		const inputs = {
			specialMessage: false,
			group: true,
			lidAddressed: 'lid',
			completeParticipantJids: ['1@s.whatsapp.net'],
			messageDeviceJids: ['1:0@s.whatsapp.net'],
			abProps: AB_ON
		}
		expect(buildNativeGroupAckCountContext(inputs as unknown as NativeGroupAckTrustedInputs)).toBeNull()
	})

	it('counts 867051314767696@bot participants once and ignores phone lookalikes', () => {
		const built = group(
			['1@s.whatsapp.net', '867051314767696@s.whatsapp.net', '867051314767696@bot', '867051314767696@bot', '88@bot'],
			['88:0@bot', '99:0@bot', '867051314767696:0@bot'],
			AB_ON
		)
		expect(built).toMatchObject({ fixedBotParticipantCount: 1, additionalBotUserJids: ['88@bot', '99@bot'] })
		expect(calculateNativeGroupAckRecipientCount(3, built!)).toBe(6)
	})

	it.each(['true', '1', 'false', '0'])('applies the known AB 37766 value %s to the additional-bot term', gate => {
		const built = group(['1@s.whatsapp.net'], ['99:0@bot'], { '37766': gate })
		expect(calculateNativeGroupAckRecipientCount(3, built!)).toBe(gate === 'true' || gate === '1' ? 4 : 3)
	})

	const unknownAbCases: Array<AbProps | undefined> = [undefined, {}, { '37766': 'unknown' }, { '37766': '' }]
	it.each(unknownAbCases)('keeps unknown AB evidence %j unknown, never false', abProps => {
		const withCandidate = group(['1@s.whatsapp.net'], ['99:0@bot'], abProps)
		expect(withCandidate).toMatchObject({ botCountGate: null, additionalBotUserJids: ['99@bot'] })
		expect(calculateNativeGroupAckRecipientCount(3, withCandidate!)).toBeNull()
		// Without candidates the native code never reads the gate.
		const withoutCandidate = group(['1@s.whatsapp.net', '867051314767696@bot'], ['1:0@s.whatsapp.net'], abProps)
		expect(calculateNativeGroupAckRecipientCount(3, withoutCandidate!)).toBe(4)
	})

	it('needs no participants or devices for a non-group normal ACK or a special message', () => {
		const nonGroup = buildNativeGroupAckCountContext({
			specialMessage: false,
			group: false,
			completeParticipantJids: null,
			messageDeviceJids: null,
			abProps: undefined
		})
		expect(calculateNativeGroupAckRecipientCount(3, nonGroup!)).toBe(3)
		for (const userJid of [true, false, null, undefined]) {
			const built = buildNativeGroupAckCountContext({
				specialMessage: true,
				group: null,
				userJid,
				completeParticipantJids: null,
				messageDeviceJids: null,
				abProps: { '37766': 'false' }
			})
			expect(calculateNativeGroupAckRecipientCount(0, built!)).toBe(userJid === true ? 2 : userJid === false ? 1 : null)
			expect(calculateNativeGroupAckRecipientCount(3, built!)).toBe(4)
		}
	})

	it.each(['completeParticipantJids', 'messageDeviceJids'] as const)(
		'requires the complete proven %s input for a normal group ACK',
		field => {
			expect(
				buildNativeGroupAckCountContext({
					specialMessage: false,
					group: true,
					completeParticipantJids: ['1@s.whatsapp.net'],
					messageDeviceJids: ['99@bot'],
					abProps: { '37766': 'true' },
					[field]: null
				})
			).toBeNull()
		}
	)

	it('requires known message and group predicates for a normal ACK', () => {
		const trusted = {
			completeParticipantJids: ['1@s.whatsapp.net'],
			messageDeviceJids: ['1:0@s.whatsapp.net'],
			abProps: { '37766': 'true' }
		}
		expect(buildNativeGroupAckCountContext({ ...trusted, specialMessage: null, group: true })).toBeNull()
		expect(buildNativeGroupAckCountContext({ ...trusted, specialMessage: false, group: null })).toBeNull()
	})

	it.each([
		'1:bad@lid',
		'1:@bot',
		'1:2:3@bot',
		'1:-2@bot',
		'1:2@bot@bot',
		'1@bot ',
		'1',
		'0@bot',
		'0@s.whatsapp.net',
		'1.1:2@s.whatsapp.net',
		'1@hosted',
		'1@hosted.lid',
		'1@g.us',
		'123456789012345678901@bot'
	])('rejects malformed or unsupported JID %s before projection', jid => {
		for (const field of ['completeParticipantJids', 'messageDeviceJids'] as const) {
			expect(
				buildNativeGroupAckCountContext({
					specialMessage: false,
					group: true,
					completeParticipantJids: [],
					messageDeviceJids: [],
					abProps: { '37766': 'true' },
					[field]: [jid]
				})
			).toBeNull()
		}
	})

	it.each(['1:2@lid', '867051314767696:0@bot'])('rejects the device form %s as a participant', jid => {
		// Participant maps are keyed by user JIDs (C1Y6.java:212-220 iterates the bot-typed keys).
		expect(group(['1@s.whatsapp.net', jid], [], AB_ON)).toBeNull()
	})

	it('rejects a bot device with a non-zero device index', () => {
		// 2.26.36.72 C26884Bqx.java:14-20 asserts bot device index 0.
		expect(group(['1@s.whatsapp.net'], ['99:2@bot'], AB_ON)).toBeNull()
	})

	it('keeps native threshold status separate from evidence N=0', () => {
		expect(nativeRawStatus({ delivered: 2, read: 1, played: 0, recipientCount: 2 })).toBe('delivered')
		expect(nativeRawStatus({ delivered: 2, read: 2, played: 1, recipientCount: 2 })).toBe('read')
		expect(nativeRawStatus({ delivered: 3, read: 2, played: 2, recipientCount: 2 })).toBe('played')
		expect(nativeRawStatus({ delivered: 0, read: 0, played: 0, recipientCount: 0 })).toBeNull()
	})
})
