/**
 * EPHEMERAL_SYNC_RESPONSE: a contact replies with its chat timer when a message of ours
 * carried an old or missing setting. The app takes it only from the contact, in 1:1, and
 * never dated after the envelope (W4B 2.26.40.73 X/C12I.java:5476,
 * X/AnonymousClass197.java:69-90), reading the setting timestamp in seconds or ms
 * (X/C175677oW.java:93-100). The engine had no `case` for it, so the timer never reached
 * `chats.update`.
 */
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
import processMessage from '../../Utils/process-message'

const silent = P({ level: 'silent' })

type ProcessContext = Parameters<typeof processMessage>[1]

const ENVELOPE_SECONDS = 1_790_000_000
const SETTING_SECONDS = ENVELOPE_SECONDS - 3600
const CONTACT = '5511999999999@s.whatsapp.net'
const CONTACT_LID = '100000000000001@lid'
const WEEK = 604800

const makeContext = () => {
	const events = new EventEmitter() as unknown as BaileysEventEmitter
	const chatUpdates: BaileysEventMap['chats.update'][] = []
	events.on('chats.update', update => chatUpdates.push(update))

	const creds: AuthenticationCreds = {
		...initAuthCreds(),
		me: { id: '5511888888888@s.whatsapp.net', lid: '200000000000002@lid' } as Contact
	}
	const ctx: ProcessContext = {
		shouldProcessHistoryMsg: false,
		placeholderResendCache: undefined,
		ev: events,
		creds,
		keyStore: {} as unknown as SignalKeyStoreWithTransaction,
		signalRepository: {
			lidMapping: { getPNForLID: async (jid: string) => jid }
		} as unknown as SignalRepositoryWithLIDStore,
		logger: silent,
		options: {},
		getMessage: async () => undefined
	}
	return { ctx, chatUpdates }
}

const syncResponse = (extra: Partial<proto.Message.IProtocolMessage>): proto.IMessage => ({
	protocolMessage: {
		type: proto.Message.ProtocolMessage.Type.EPHEMERAL_SYNC_RESPONSE,
		ephemeralExpiration: WEEK,
		ephemeralSettingTimestamp: SETTING_SECONDS,
		...extra
	}
})

const inbound = (message: proto.IMessage, key: Partial<WAMessage['key']> = {}): WAMessage => ({
	key: { remoteJid: CONTACT, fromMe: false, id: 'esr-1', ...key },
	message,
	messageTimestamp: ENVELOPE_SECONDS
})

describe('processMessage — EPHEMERAL_SYNC_RESPONSE', () => {
	it('applies the timer a contact sends in a 1:1 chat', async () => {
		const { ctx, chatUpdates } = makeContext()

		await processMessage(inbound(syncResponse({})), ctx)

		expect(chatUpdates).toEqual([
			[{ id: CONTACT, ephemeralSettingTimestamp: SETTING_SECONDS, ephemeralExpiration: WEEK, afterReadDuration: null }]
		])
	})

	it('carries the after-read duration the app stores with the timer', async () => {
		const { ctx, chatUpdates } = makeContext()

		await processMessage(inbound(syncResponse({ afterReadDuration: 86400 })), ctx)

		expect(chatUpdates[0]?.[0]?.afterReadDuration).toBe(86400)
	})

	it('reads the timestamp as it decodes from the wire (int64)', async () => {
		const { ctx, chatUpdates } = makeContext()
		const decoded = proto.Message.decode(proto.Message.encode(syncResponse({})).finish())

		expect(typeof decoded.protocolMessage?.ephemeralSettingTimestamp).toBe('object')

		await processMessage(inbound(decoded), ctx)

		expect(chatUpdates[0]?.[0]?.ephemeralSettingTimestamp).toBe(SETTING_SECONDS)
	})

	it('reports a turned-off timer as null, like EPHEMERAL_SETTING', async () => {
		const { ctx, chatUpdates } = makeContext()

		await processMessage(inbound(syncResponse({ ephemeralExpiration: 0 })), ctx)

		expect(chatUpdates[0]?.[0]?.ephemeralExpiration).toBeNull()
	})

	it('accepts a timestamp in ms and reports it in seconds', async () => {
		const { ctx, chatUpdates } = makeContext()

		await processMessage(inbound(syncResponse({ ephemeralSettingTimestamp: SETTING_SECONDS * 1000 + 250 })), ctx)

		expect(chatUpdates[0]?.[0]?.ephemeralSettingTimestamp).toBe(SETTING_SECONDS)
	})

	it.each([
		['a LID chat', CONTACT_LID],
		['a bot chat', '867051314767696@bot']
	])('treats %s as 1:1', async (_label, remoteJid) => {
		const { ctx, chatUpdates } = makeContext()

		await processMessage(inbound(syncResponse({}), { remoteJid }), ctx)

		expect(chatUpdates[0]?.[0]).toMatchObject({ id: remoteJid, ephemeralExpiration: WEEK })
	})

	it('accepts a timestamp equal to the envelope', async () => {
		const { ctx, chatUpdates } = makeContext()

		await processMessage(inbound(syncResponse({ ephemeralSettingTimestamp: ENVELOPE_SECONDS })), ctx)

		expect(chatUpdates[0]?.[0]?.ephemeralSettingTimestamp).toBe(ENVELOPE_SECONDS)
	})

	it.each<[string, Partial<proto.Message.IProtocolMessage>]>([
		['dated after the envelope', { ephemeralSettingTimestamp: ENVELOPE_SECONDS + 1 }],
		// the app compares in ms: flooring to seconds first would let this through
		['1 ms after the envelope', { ephemeralSettingTimestamp: ENVELOPE_SECONDS * 1000 + 1 }],
		['without a timestamp', { ephemeralSettingTimestamp: undefined }],
		['with a zero timestamp', { ephemeralSettingTimestamp: 0 }],
		['with a negative timestamp', { ephemeralSettingTimestamp: -1 }]
	])('ignores a response %s', async (_label, extra) => {
		const { ctx, chatUpdates } = makeContext()

		await processMessage(inbound(syncResponse(extra)), ctx)

		expect(chatUpdates).toEqual([])
	})

	it.each([
		['a group', { remoteJid: '120363000000000000@g.us', participant: CONTACT }],
		['the status broadcast', { remoteJid: 'status@broadcast', participant: CONTACT }],
		['a broadcast list', { remoteJid: '1790000000@broadcast', participant: CONTACT }],
		['a newsletter', { remoteJid: '120363000000000000@newsletter' }]
	])('ignores a response in %s', async (_label, key) => {
		const { ctx, chatUpdates } = makeContext()

		await processMessage(inbound(syncResponse({}), key), ctx)

		expect(chatUpdates).toEqual([])
	})

	it('ignores our own response, sent to the contact from another device', async () => {
		const { ctx, chatUpdates } = makeContext()

		await processMessage(inbound(syncResponse({}), { fromMe: true }), ctx)

		expect(chatUpdates).toEqual([])
	})

	it('ignores a response from our own account without fromMe', async () => {
		const { ctx, chatUpdates } = makeContext()

		await processMessage(inbound(syncResponse({}), { remoteJid: '5511888888888@s.whatsapp.net' }), ctx)

		expect(chatUpdates).toEqual([])
	})

	it('ignores a response without an envelope time to check it against', async () => {
		const { ctx, chatUpdates } = makeContext()
		const message = inbound(syncResponse({}))
		delete message.messageTimestamp

		await processMessage(message, ctx)

		expect(chatUpdates).toEqual([])
	})

	it('leaves EPHEMERAL_SETTING on the envelope time', async () => {
		const { ctx, chatUpdates } = makeContext()
		const message = inbound({
			protocolMessage: {
				type: proto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING,
				ephemeralExpiration: WEEK,
				ephemeralSettingTimestamp: SETTING_SECONDS
			}
		})

		await processMessage(message, ctx)

		expect(chatUpdates[0]?.[0]?.ephemeralSettingTimestamp).toBe(ENVELOPE_SECONDS)
	})

	it('EPHEMERAL_SETTING carries the after-read duration too, and clears it when absent', async () => {
		const { ctx, chatUpdates } = makeContext()
		const setting = (afterReadDuration?: number) =>
			inbound({
				protocolMessage: {
					type: proto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING,
					ephemeralExpiration: WEEK,
					afterReadDuration
				}
			})

		await processMessage(setting(86400), ctx)
		await processMessage(setting(), ctx)

		expect(chatUpdates.map(update => update[0]?.afterReadDuration)).toEqual([86400, null])
	})
})
