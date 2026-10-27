/**
 * Received event responses (RSVP): the sender pairs creator and responder in one
 * addressing — phone numbers in 1:1 chats, LID↔LID in a LID group (Android ELF.A03)
 * — and Android's receiver tries the pair it got and then the other one (ELF.A04).
 * The engine used to try phone numbers only, so a LID-group response was dropped.
 */
import { randomBytes } from 'crypto'
import { EventEmitter } from 'events'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import type {
	AuthenticationCreds,
	BaileysEventEmitter,
	BaileysEventMap,
	Contact,
	SignalKeyStoreWithTransaction,
	SignalRepositoryWithLIDStore,
	WAMessage
} from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import { encryptEventResponse } from '../../Utils/message-secret-envelope'
import processMessage from '../../Utils/process-message'

type ProcessContext = Parameters<typeof processMessage>[1]

const ME_PN = '5511999990009@s.whatsapp.net'
const ME_LID = '190000000000009@lid'
const CREATOR_PN = '5511999990041@s.whatsapp.net'
const CREATOR_LID = '190000000000041@lid'
const RESPONDER_PN = '5511999990042@s.whatsapp.net'
const RESPONDER_LID = '190000000000042@lid'
const GROUP = '120363000000000099@g.us'
const PAIRS: Record<string, string> = {
	[CREATOR_LID]: CREATOR_PN,
	[RESPONDER_LID]: RESPONDER_PN,
	[ME_LID]: ME_PN
}

const BASE_CREDS = initAuthCreds()
const secret = randomBytes(32)

const run = async (message: WAMessage, eventKey: proto.IMessageKey, usyncLookups: string[] = []) => {
	const events = new EventEmitter() as unknown as BaileysEventEmitter
	const updates: BaileysEventMap['messages.update'][] = []
	events.on('messages.update', update => updates.push(update))
	const ctx: ProcessContext = {
		shouldProcessHistoryMsg: false,
		placeholderResendCache: undefined,
		ev: events,
		creds: {
			...BASE_CREDS,
			me: { id: `${ME_PN.split('@')[0]}:3@s.whatsapp.net`, lid: ME_LID } as Contact
		} as AuthenticationCreds,
		keyStore: {} as unknown as SignalKeyStoreWithTransaction,
		signalRepository: {
			lidMapping: {
				getPNForLID: async (jid: string) => PAIRS[jid] ?? null,
				getKnownLIDForPN: async (jid: string) => Object.keys(PAIRS).find(lid => PAIRS[lid] === jid) ?? null,
				// may query the server (USync) for an unknown mapping
				getLIDForPN: async (jid: string) => {
					usyncLookups.push(jid)
					return Object.keys(PAIRS).find(lid => PAIRS[lid] === jid) ?? null
				}
			}
		} as unknown as SignalRepositoryWithLIDStore,
		logger: P({ level: 'silent' }),
		options: {},
		getMessage: async key =>
			key.id === eventKey.id
				? { eventMessage: { name: 'Reunião' }, messageContextInfo: { messageSecret: secret } }
				: undefined
	}
	await processMessage(message, ctx)
	return updates.flat().flatMap(update => update.update.eventResponses ?? [])
}

const response = (input: {
	eventKey: proto.IMessageKey
	creator: string
	responder: string
	key: WAMessage['key']
	answer?: proto.Message.EventResponseMessage.EventResponseType
}): WAMessage => {
	const { encIv, encPayload } = encryptEventResponse(
		{
			response: input.answer ?? proto.Message.EventResponseMessage.EventResponseType.GOING,
			timestampMs: 1_770_000_000_000,
			extraGuestCount: 0
		},
		{
			eventMsgId: input.eventKey.id!,
			eventEncKey: secret,
			eventCreatorJid: input.creator,
			responderJid: input.responder
		}
	)
	return {
		key: input.key,
		message: { encEventResponseMessage: { eventCreationMessageKey: input.eventKey, encPayload, encIv } },
		messageTimestamp: 1_770_000_000
	}
}

describe('processMessage — received event responses across addressings', () => {
	const groupEvent = { remoteJid: GROUP, fromMe: false, id: 'EVENT-G', participant: CREATOR_LID }
	const groupKey = {
		remoteJid: GROUP,
		fromMe: false,
		id: 'RSVP-G',
		participant: RESPONDER_LID,
		participantAlt: RESPONDER_PN
	}

	it('decrypts a LID-group response encrypted LID↔LID, as Android sends it', async () => {
		const responses = await run(
			response({ eventKey: groupEvent, creator: CREATOR_LID, responder: RESPONDER_LID, key: groupKey }),
			groupEvent
		)
		expect(responses).toHaveLength(1)
		expect((responses[0] as { response?: proto.Message.IEventResponseMessage }).response?.response).toBe(
			proto.Message.EventResponseMessage.EventResponseType.GOING
		)
	})

	it('still decrypts the phone-number pair first (unchanged behavior)', async () => {
		const responses = await run(
			response({ eventKey: groupEvent, creator: CREATOR_PN, responder: RESPONDER_PN, key: groupKey }),
			groupEvent
		)
		expect(responses).toHaveLength(1)
	})

	it('decrypts a 1:1 response to our own event, its key written from the responder side', async () => {
		const ownEvent = { remoteJid: ME_PN, fromMe: false, id: 'EVENT-1' }
		const responses = await run(
			response({
				eventKey: ownEvent,
				creator: ME_PN,
				responder: RESPONDER_PN,
				key: { remoteJid: RESPONDER_PN, fromMe: false, id: 'RSVP-1' },
				answer: proto.Message.EventResponseMessage.EventResponseType.MAYBE
			}),
			ownEvent
		)
		expect(responses).toHaveLength(1)
		expect((responses[0] as { response?: proto.Message.IEventResponseMessage }).response?.response).toBe(
			proto.Message.EventResponseMessage.EventResponseType.MAYBE
		)
	})

	it('never queries the server for a mapping while receiving', async () => {
		const ownEvent = { remoteJid: ME_PN, fromMe: false, id: 'EVENT-1' }
		const usyncLookups: string[] = []
		const responses = await run(
			response({
				eventKey: ownEvent,
				creator: ME_PN,
				responder: RESPONDER_PN,
				key: { remoteJid: RESPONDER_PN, fromMe: false, id: 'RSVP-1' }
			}),
			ownEvent,
			usyncLookups
		)
		expect(responses).toHaveLength(1)
		expect(usyncLookups).toEqual([])
	})

	it('emits nothing when no addressing pair authenticates', async () => {
		const responses = await run(
			response({
				eventKey: groupEvent,
				creator: '5511999990077@s.whatsapp.net',
				responder: RESPONDER_LID,
				key: groupKey
			}),
			groupEvent
		)
		expect(responses).toHaveLength(0)
	})
})
