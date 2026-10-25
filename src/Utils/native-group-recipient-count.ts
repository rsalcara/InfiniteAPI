import type { NativeGroupAckCountContext } from '../Types/Message'
import { type AbProps, isAbPropEnabled } from './ab-props'

/*
 * Server-ACK recipient count (message `recipient_count`) of WhatsApp consumer 2.26.42.2,
 * the newest verified build. Citations are relative to `study/` of that decompilation;
 * docs/pr53nativeproof.md records the Business 2.26.40.73 and 2.26.36.72 cross-checks
 * and SHA-256 of every cited file.
 *
 *   02_jadx/sources/X/C233411t.java:2809-2897, 01_apktool/base/smali_classes8/X/FJj.1.smali:700-1535
 *   special C1WY.A04(msg):  N = (R == 0 && C0DS.A0k(chat)) ? 2 : R + 1
 *   normal:                 N = R + (C0DS.A0l(chat) ? P + B : 0)
 *     P = participants with A0J; 1273596044787272@bot counts only if a message device belongs to it
 *     B = AB 37766 && candidates non-empty ? |distinct message-device users with 1Rv.A00 && !A0J| : 0
 *
 * P reads `C1Y6.A08`, the bot keys of the LID participant map `A0A` (C1Y6.java:212-220). A bot
 * participant enters `A0A` only when the group is LID-addressed (`C1Y6.A00 != 0`: C1Y6.java:66
 * in the add path 65-79, :384 in setLidParticipants 383-397; Business 2.26.40.73 C35531ht.java:599
 * and :318), so P is 0 in a PN-addressed group. No membership test applies to B. Business
 * 2.26.40.73 counts every A0J participant in P.
 */

/** AB 37766 (`C1LV.A0t`, read by `C194208eB.A07`); its compiled default is not a server value. */
export const NATIVE_ADDITIONAL_BOT_COUNT_AB_PROP = '37766'

/** A0J identities: `AbstractC192438bI.A0U` and `AbstractC28983Csi.A00` (C22614A0g.java:708-719). */
const FIXED_BOT_PRIMARY = '867051314767696@bot'
const FIXED_BOT_DEVICE_GATED = '1273596044787272@bot'

/**
 * `AbstractC194418eW.A00` exclusions: AbstractC19950u6.A09 list (C1V4.java:190-192), C1SR.A03
 * (C1SR.java:40-47), AbstractC19950u6.A07 (AbstractC19950u6.java:15, 88-90, 108), Csi.A00 and
 * AbstractC32625EaX.A00 (AbstractC32625EaX.java:15-18).
 */
const NATIVE_BOT_EXCLUSIONS: ReadonlySet<string> = new Set([
	'867051314767696@bot',
	'718584497008509@bot',
	'13135550002@s.whatsapp.net',
	'13135550202@s.whatsapp.net',
	'1807055946647697@bot',
	'1807055946647698@bot',
	'165332417282214@lid',
	'2942131436135992@bot',
	'867051314767696555@bot',
	'1273596044787272@bot',
	'1807055946647699@bot'
])

/** PN bot ranges of `AbstractC19950u6.A0A` (AbstractC19950u6.java:92-104), inclusive. */
const PN_BOT_RANGES: ReadonlyArray<readonly [bigint, bigint]> = [
	[13135550000n, 13135559999n],
	[13165550000n, 13165550099n]
]

export type NativeGroupAckTrustedInputs = {
	/** `C1WY.A04(message)` result, never inferred from message type or current metadata. */
	specialMessage: boolean | null
	/** `C0DS.A0l(chat)`; required only for a normal (non-special) message. */
	group: boolean | null
	/** `C0DS.A0k(chat)`; required only for a special message with raw count 0. */
	userJid?: boolean | null
	/**
	 * Complete native participant user JIDs of the group. Required for a normal group message; a
	 * current roster or SKDM subset is not this set. Only its bot users can count, and only when
	 * {@link lidAddressed} is true (they are then the keys `C1Y6.A08` filters, C1Y6.java:212-220).
	 */
	completeParticipantJids: string[] | null
	/**
	 * `C1Y6.A00 != 0`: the group's participant map is LID-addressed. Native code keeps bot
	 * participants only in that case (C1Y6.java:65-79, 384-397), so a PN-addressed group has P = 0.
	 * Required (a boolean) for a normal group message whose participants include a fixed bot.
	 */
	lidAddressed?: boolean | null
	/** `C09460c5.A03(message)` device set (C09460c5.java:322-337); required for a normal group message. */
	messageDeviceJids: string[] | null
	abProps: AbProps | undefined
}

/** A0J on a serialized JID: a type-26 bot user equal to a fixed bot; `N:0@bot` is type 27 and never equal. */
export const isNativeFixedBotParticipantJid = (jid: string | undefined): boolean =>
	jid === FIXED_BOT_PRIMARY || jid === FIXED_BOT_DEVICE_GATED

/** `AbstractC19950u6.A03` (lines 113-121): any bot user, or a PN user inside a PN bot range. */
export const isNativeBotUserJid = (jid: string | undefined): boolean => {
	const match = typeof jid === 'string' ? /^([1-9]\d*)@(bot|s\.whatsapp\.net)$/.exec(jid) : null
	if (!match) return false
	if (match[2] === 'bot') return match[1]!.length <= 20
	const user = BigInt(match[1]!)
	return PN_BOT_RANGES.some(([low, high]) => user >= low && user <= high)
}

/** `AbstractC29411Rv.A00(jid) && !A0J(jid)`: the additional-bot candidate filter (C233411t.java:2874). */
export const isNativeAdditionalBotUserJid = (jid: string | undefined): boolean =>
	isNativeBotUserJid(jid) && !NATIVE_BOT_EXCLUSIONS.has(jid!) && !isNativeFixedBotParticipantJid(jid)

export const calculateNativeGroupAckRecipientCount = (
	rawCount: number,
	context: NativeGroupAckCountContext
): number | null => {
	if (!isJavaNonNegativeInt(rawCount)) return null
	if (context.specialMessage === true) {
		// R > 0 never consults C0DS.A0k; an unknown result for R == 0 must not become false.
		if (rawCount > 0) return validCount(rawCount + 1)
		if (typeof context.userJid !== 'boolean') return null
		return context.userJid ? 2 : 1
	}

	if (context.specialMessage !== false || typeof context.group !== 'boolean') return null
	if (!context.group) return validCount(rawCount)
	const fixedBots = context.fixedBotParticipantCount
	if (!Number.isSafeInteger(fixedBots) || fixedBots! < 0 || fixedBots! > 2) return null
	const candidates = context.additionalBotUserJids
	if (!Array.isArray(candidates) || !candidates.every(isNativeAdditionalBotUserJid)) return null
	const distinct = new Set(candidates).size
	// FJj.1.smali:1488-1512: the AB gate is read only when the candidate list is non-empty.
	if (distinct > 0 && typeof context.botCountGate !== 'boolean') return null
	return validCount(rawCount + fixedBots! + (distinct > 0 && context.botCountGate ? distinct : 0))
}

export type NativeRawStatus = 'played' | 'read' | 'delivered' | 'server_ack'

/** Native MessageStatusStore.A02 uses >=; N=0 is invalid evidence and intentionally has no status. */
export const nativeRawStatus = (counts: {
	delivered: number
	read: number
	played: number
	recipientCount: number
}): NativeRawStatus | null => {
	const values = [counts.delivered, counts.read, counts.played, counts.recipientCount]
	if (!values.every(value => Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647)) return null
	if (!validCount(counts.recipientCount)) return null
	if (counts.played >= counts.recipientCount) return 'played'
	if (counts.read >= counts.recipientCount) return 'read'
	if (counts.delivered >= counts.recipientCount) return 'delivered'
	return 'server_ack'
}

/**
 * Builds a context from trusted adapter results, not independent native proof. Participants
 * and message devices are read only for a normal group message; malformed, hosted or
 * other-server entries return null instead of being projected. Fixed-bot participants count only
 * in a LID-addressed group; with one among the participants and `lidAddressed` unknown the result
 * is null. An unknown AB 37766 value is kept as `botCountGate: null`, which the calculator
 * rejects only when candidates exist.
 */
export const buildNativeGroupAckCountContext = (
	inputs: NativeGroupAckTrustedInputs
): NativeGroupAckCountContext | null => {
	if (!isOptionalBoolean(inputs.group) || !isOptionalBoolean(inputs.userJid) || !isOptionalBoolean(inputs.lidAddressed))
		return null
	const abValue = inputs.abProps?.[NATIVE_ADDITIONAL_BOT_COUNT_AB_PROP]
	const context: NativeGroupAckCountContext = {
		specialMessage: inputs.specialMessage,
		group: inputs.group ?? null,
		userJid: inputs.userJid ?? null,
		fixedBotParticipantCount: null,
		additionalBotUserJids: null,
		botCountGate: ['true', 'false', '1', '0'].includes(abValue ?? '')
			? isAbPropEnabled(inputs.abProps, NATIVE_ADDITIONAL_BOT_COUNT_AB_PROP)
			: null
	}
	if (inputs.specialMessage === true) return context
	if (inputs.specialMessage !== false || typeof inputs.group !== 'boolean') return null
	if (!inputs.group) return context
	if (!Array.isArray(inputs.completeParticipantJids) || !Array.isArray(inputs.messageDeviceJids)) return null
	if (!inputs.completeParticipantJids.every(isNativeParticipantUserJid)) return null
	const deviceUsers = inputs.messageDeviceJids.map(nativeDeviceUserJid)
	if (deviceUsers.some(user => user === null)) return null
	const messageUsers = new Set(deviceUsers as string[])
	const participants = new Set(inputs.completeParticipantJids)
	const fixedBots = [FIXED_BOT_PRIMARY, FIXED_BOT_DEVICE_GATED].filter(bot => participants.has(bot))
	// A fixed-bot participant counts only through the LID participant map (C1Y6.A00 != 0).
	if (fixedBots.length && typeof inputs.lidAddressed !== 'boolean') return null
	// FJj.1.smali:1218-1374: the device-gated fixed bot counts only when a message device belongs to it.
	context.fixedBotParticipantCount = inputs.lidAddressed
		? fixedBots.filter(bot => bot !== FIXED_BOT_DEVICE_GATED || messageUsers.has(bot)).length
		: 0
	context.additionalBotUserJids = [...messageUsers].filter(isNativeAdditionalBotUserJid)
	return context
}

/** Participant-map user JIDs (PN, LID, interop, bot); bot users are 1-20 digits. */
const isNativeParticipantUserJid = (jid: unknown): boolean =>
	typeof jid === 'string' && /^(?:[1-9]\d*@(?:s\.whatsapp\.net|lid|interop)|[1-9]\d{0,19}@bot)$/.test(jid)

/**
 * `DeviceJid.userJid` projection (AbstractC28974CsZ.java:552-554). Bot devices must use
 * index 0 (2.26.36.72 C26884Bqx.java:14-20); hosted and agent forms are rejected.
 */
const nativeDeviceUserJid = (jid: unknown): string | null => {
	const match =
		typeof jid === 'string' ? /^([1-9]\d*)(?::(0|[1-9]\d{0,9}))?@(s\.whatsapp\.net|lid|interop|bot)$/.exec(jid) : null
	if (!match || Number(match[2] ?? 0) > 2_147_483_647) return null
	if (match[3] === 'bot' && (match[1]!.length > 20 || (match[2] ?? '0') !== '0')) return null
	return `${match[1]}@${match[3]}`
}

const isOptionalBoolean = (value: unknown) => value === null || value === undefined || typeof value === 'boolean'

const isJavaNonNegativeInt = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= 2_147_483_647

const validCount = (n: number): number | null => (Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647 ? n : null)
