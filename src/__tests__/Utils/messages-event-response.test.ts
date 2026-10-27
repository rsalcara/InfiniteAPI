import { createDecipheriv, createHmac, randomBytes } from 'crypto'
import { proto } from '../../../WAProto/index.js'
import type { AnyMessageContent, MessageContentGenerationOptions } from '../../Types'
import { generateWAMessageContent } from '../../Utils/messages'
import { decryptEventResponse } from '../../Utils/process-message'

const eventSecret = randomBytes(32)
const responder = '5511900000000@s.whatsapp.net'
const creator = '5511800000000@s.whatsapp.net'
const groupKey = { remoteJid: '120363400000000000@g.us', id: 'EVENT-1', fromMe: false, participant: creator }

const generationOptions = {
	userJid: `${responder.split('@')[0]}:7@s.whatsapp.net`
} as unknown as MessageContentGenerationOptions

const rsvp = async (eventResponse: Record<string, unknown>) =>
	generateWAMessageContent(
		{
			eventResponse: { eventKey: groupKey, eventMessageSecret: eventSecret, ...eventResponse }
		} as unknown as AnyMessageContent,
		generationOptions
	)

const decrypt = (message: proto.IMessage, responderJid = responder, eventCreatorJid = creator) =>
	decryptEventResponse(message.encEventResponseMessage!, {
		eventEncKey: eventSecret,
		eventMsgId: 'EVENT-1',
		eventCreatorJid,
		responderJid
	})

/** Decrypts independently of the receive path, deriving the key as Android does. */
const androidPlaintext = (message: proto.IMessage) => {
	const envelope = message.encEventResponseMessage!
	const base = createHmac('sha256', Buffer.alloc(32)).update(eventSecret).digest()
	const key = createHmac('sha256', base)
		.update(Buffer.concat([Buffer.from(`EVENT-1${creator}${responder}Event Response`), Buffer.from([1])]))
		.digest()
	const payload = Buffer.from(envelope.encPayload!)
	const decipher = createDecipheriv('aes-256-gcm', key, envelope.encIv!)
	decipher.setAAD(Buffer.from(`EVENT-1\u0000${responder}`))
	decipher.setAuthTag(payload.subarray(-16))
	return Buffer.concat([decipher.update(payload.subarray(0, -16)), decipher.final()])
}

describe('event response (RSVP) send', () => {
	it('round-trips through the receive path with every answer', async () => {
		for (const [answer, expected] of [
			['going', proto.Message.EventResponseMessage.EventResponseType.GOING],
			['not_going', proto.Message.EventResponseMessage.EventResponseType.NOT_GOING],
			['maybe', proto.Message.EventResponseMessage.EventResponseType.MAYBE]
		] as const) {
			const message = await rsvp({ response: answer, extraGuestCount: 2, timestampMs: 1_761_000_000_000 })
			const decrypted = decrypt(message)
			expect(decrypted.response).toBe(expected)
			expect(decrypted.extraGuestCount).toBe(2)
			expect(Number(decrypted.timestampMs)).toBe(1_761_000_000_000)
		}
	})

	it('matches the Android derivation: HKDF info id‖creator‖responder‖purpose‖0x01, AAD id\\0responder', async () => {
		const message = await rsvp({ response: 'going' })
		expect(message.encEventResponseMessage!.encIv).toHaveLength(12)
		expect(proto.Message.EventResponseMessage.decode(androidPlaintext(message)).response).toBe(
			proto.Message.EventResponseMessage.EventResponseType.GOING
		)
	})

	it('always carries extraGuestCount, as Android sets its has-bit even when zero', async () => {
		const message = await rsvp({ response: 'maybe' })
		const decoded = proto.Message.EventResponseMessage.decode(androidPlaintext(message))
		// Present on the wire (decode only sets own properties for fields it read).
		expect(Object.prototype.hasOwnProperty.call(decoded, 'extraGuestCount')).toBe(true)
		expect(decoded.extraGuestCount).toBe(0)
		expect(Number(decoded.timestampMs)).toBeGreaterThan(0)
	})

	it('carries only the creation key on the envelope, with no message secret of its own', async () => {
		const message = await rsvp({ response: 'going' })
		expect(message.encEventResponseMessage!.eventCreationMessageKey).toMatchObject(groupKey)
		expect(message.messageContextInfo?.messageSecret ?? null).toBeNull()
		expect(message.eventMessage ?? null).toBeNull()
	})

	it('binds the responder: another responder identity cannot decrypt it', async () => {
		const message = await rsvp({ response: 'going' })
		expect(() => decrypt(message, '5511700000000@s.whatsapp.net')).toThrow()
		expect(() => decrypt(message, responder, '5511700000000@s.whatsapp.net')).toThrow()
	})

	it('takes the creator from the key: participant in groups, the chat in 1:1, ourselves when fromMe', async () => {
		const direct = await generateWAMessageContent(
			{
				eventResponse: {
					eventKey: { remoteJid: creator, id: 'EVENT-1', fromMe: false },
					eventMessageSecret: eventSecret,
					response: 'going'
				}
			},
			generationOptions
		)
		expect(decrypt(direct).response).toBe(proto.Message.EventResponseMessage.EventResponseType.GOING)

		const own = await generateWAMessageContent(
			{
				eventResponse: {
					eventKey: { remoteJid: groupKey.remoteJid, id: 'EVENT-1', fromMe: true },
					eventMessageSecret: eventSecret,
					response: 'not_going'
				}
			},
			generationOptions
		)
		expect(decrypt(own, responder, responder).response).toBe(
			proto.Message.EventResponseMessage.EventResponseType.NOT_GOING
		)
	})

	it('rejects invalid input with 400', async () => {
		const cases: Array<[Record<string, unknown>, string]> = [
			[{ response: 'yes' }, 'eventResponse.response must be going, not_going or maybe'],
			[{ response: 'going', extraGuestCount: -1 }, 'eventResponse.extraGuestCount must be a non-negative integer'],
			[{ response: 'going', extraGuestCount: 1.5 }, 'eventResponse.extraGuestCount must be a non-negative integer'],
			[{ response: 'going', eventMessageSecret: randomBytes(16) }, 'eventResponse.eventMessageSecret must be'],
			[{ response: 'going', eventKey: { remoteJid: groupKey.remoteJid, fromMe: false } }, 'eventResponse.eventKey.id']
		]
		for (const [input, message] of cases) {
			await expect(rsvp(input)).rejects.toMatchObject({
				message: expect.stringContaining(message),
				output: { statusCode: 400 }
			})
		}
	})
})
