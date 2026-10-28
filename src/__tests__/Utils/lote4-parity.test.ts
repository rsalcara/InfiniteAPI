/**
 * Lote 4 parity with the app (w4b 2.26.40.73): pin, star, delete for me,
 * disappearing messages in a 1:1 chat, label edits and the address book.
 */
import { readFileSync } from 'fs'
import { join } from 'path'
import { proto } from '../../../WAProto/index.js'
import type { AnyMessageContent, BaileysEventEmitter, BaileysEventMap, ChatMutation } from '../../Types'
import {
	chatModificationToAppPatch,
	decodePatches,
	encodeSyncdPatch,
	newLTHashState,
	processSyncAction
} from '../../Utils/chat-utils'
import { makeEventBuffer } from '../../Utils/event-buffer'
import type { ILogger } from '../../Utils/logger'
import { generateWAMessageContent, prepareDisappearingMessageSettingContent } from '../../Utils/messages'
import { cleanMessage } from '../../Utils/process-message'

const CHAT = '5511999990051@s.whatsapp.net'
const GROUP = '120363000000000051@g.us'
const MEMBER = '5511999990052@s.whatsapp.net'
const options = { upload: async () => ({}) } as never

const content = (message: AnyMessageContent, jid = CHAT) =>
	generateWAMessageContent(message, { ...(options as object), jid } as never)

describe('pin a message (X/C35611i1.java, X/C190998aA.java)', () => {
	const key = { remoteJid: CHAT, fromMe: false, id: 'PIN-TARGET' }

	it('pins for 7 days by default, with a STATIC expiry and no message secret', async () => {
		const message = await content({ pin: key, type: proto.PinInChat.Type.PIN_FOR_ALL })
		expect(message.messageContextInfo?.messageAddOnDurationInSecs).toBe(604800)
		expect(message.messageContextInfo?.messageAddOnExpiryType).toBe(
			proto.MessageContextInfo.MessageAddonExpiryType.STATIC
		)
		expect(message.messageContextInfo?.messageSecret).toBeFalsy()
	})

	it('accepts the app durations and rejects the rest', async () => {
		const day = await content({ pin: key, type: proto.PinInChat.Type.PIN_FOR_ALL, time: 86400 })
		expect(day.messageContextInfo?.messageAddOnDurationInSecs).toBe(86400)
		await expect(content({ pin: key, type: proto.PinInChat.Type.PIN_FOR_ALL, time: 3600 } as never)).rejects.toThrow(
			'Unsupported pin duration'
		)
	})

	it('unpins with no duration and the same STATIC expiry', async () => {
		const message = await content({ pin: key, type: proto.PinInChat.Type.UNPIN_FOR_ALL })
		expect(message.pinInChatMessage?.type).toBe(proto.PinInChat.Type.UNPIN_FOR_ALL)
		expect(message.messageContextInfo?.messageAddOnDurationInSecs).toBe(0)
		expect(message.messageContextInfo?.messageAddOnExpiryType).toBe(
			proto.MessageContextInfo.MessageAddonExpiryType.STATIC
		)
	})
})

describe('star and delete for me (X/C28481ChA.java, X/C28485ChE.java)', () => {
	it('stars in regular_high with the group sender in the index', () => {
		const patch = chatModificationToAppPatch(
			{ star: { messages: [{ id: 'M1', fromMe: false, participant: MEMBER }], star: true } },
			GROUP
		)
		expect(patch.type).toBe('regular_high')
		expect(patch.index).toEqual(['star', GROUP, 'M1', '0', MEMBER])
	})

	it('uses "0" for a 1:1 chat and for our own message in a group', () => {
		expect(
			chatModificationToAppPatch({ star: { messages: [{ id: 'M2', fromMe: false }], star: true } }, CHAT).index[4]
		).toBe('0')
		expect(
			chatModificationToAppPatch(
				{ star: { messages: [{ id: 'M3', fromMe: true, participant: MEMBER }], star: true } },
				GROUP
			).index[4]
		).toBe('0')
	})

	it('names the group sender when deleting for me', () => {
		const patch = chatModificationToAppPatch(
			{
				deleteForMe: {
					deleteMedia: true,
					key: { remoteJid: GROUP, id: 'M4', fromMe: false, participant: MEMBER },
					timestamp: 1_770_000_000
				}
			},
			GROUP
		)
		expect(patch.index).toEqual(['deleteMessageForMe', GROUP, 'M4', '0', MEMBER])
		expect(patch.syncAction.deleteMessageForMeAction).toEqual({ deleteMedia: true, messageTimestamp: 1_770_000_000 })
	})
})

describe('disappearing messages in a 1:1 chat (X/C175717oa.java:105-133)', () => {
	it('sends the protocol message itself, keyed to the chat, with who turned it on', async () => {
		const message = await content({ disappearingMessagesInChat: 604800 })
		expect(message.ephemeralMessage).toBeFalsy()
		expect(message.protocolMessage?.type).toBe(proto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING)
		expect(message.protocolMessage?.ephemeralExpiration).toBe(604800)
		expect(message.protocolMessage?.key).toEqual(expect.objectContaining({ remoteJid: CHAT, fromMe: true }))
		expect(message.protocolMessage?.disappearingMode).toEqual(
			expect.objectContaining({ trigger: proto.DisappearingMode.Trigger.CHAT_SETTING, initiatedByMe: true })
		)
	})

	it('turns it off with trigger UNKNOWN', async () => {
		const message = await content({ disappearingMessagesInChat: false })
		expect(message.protocolMessage?.ephemeralExpiration).toBe(0)
		expect(message.protocolMessage?.disappearingMode?.trigger).toBe(proto.DisappearingMode.Trigger.UNKNOWN)
	})

	it('rejects a duration the app does not offer (the receiver would drop it)', async () => {
		await expect(content({ disappearingMessagesInChat: 3600 })).rejects.toThrow('Unsupported disappearing duration')
	})

	it('keeps the previous shape for callers of the helper without a chat', () => {
		expect(
			prepareDisappearingMessageSettingContent(86400).ephemeralMessage?.message?.protocolMessage?.ephemeralExpiration
		).toBe(86400)
	})
})

describe('label edits carry the whole state (X/FH7.java:54-102)', () => {
	it('fills type, order, active, immutable and mute like the app', () => {
		const patch = chatModificationToAppPatch({ addLabel: { id: '12', name: ' Clientes VIP ', color: 3 } }, '12')
		expect(patch.index).toEqual(['label_edit', '12'])
		expect(patch.syncAction.labelEditAction).toEqual({
			name: 'Clientes VIP',
			color: 3,
			orderIndex: 12,
			deleted: false,
			type: proto.SyncActionValue.LabelEditAction.ListType.CUSTOM,
			isActive: true,
			isImmutable: false,
			muteEndTimeMs: 0
		})
	})

	it('marks a predefined label as PREDEFINED', () => {
		const patch = chatModificationToAppPatch({ addLabel: { id: '8', name: 'Lead', color: 7, predefinedId: 8 } }, '8')
		expect(patch.syncAction.labelEditAction?.type).toBe(proto.SyncActionValue.LabelEditAction.ListType.PREDEFINED)
		expect(patch.syncAction.labelEditAction?.predefinedId).toBe(8)
	})

	it('deletes with color 0 and inactive', () => {
		const patch = chatModificationToAppPatch({ addLabel: { id: '12', name: 'Clientes VIP', deleted: true } }, '12')
		expect(patch.syncAction.labelEditAction).toEqual(
			expect.objectContaining({ deleted: true, color: 0, isActive: false })
		)
	})

	it('refuses a partial edit that would erase the name on the phone, and invalid ids or colors', () => {
		expect(() => chatModificationToAppPatch({ addLabel: { id: '12', color: 4 } }, '12')).toThrow('name is required')
		expect(() => chatModificationToAppPatch({ addLabel: { id: 'abc', name: 'X' } }, 'abc')).toThrow('positive number')
		expect(() => chatModificationToAppPatch({ addLabel: { id: '12', name: 'X', color: 20 } }, '12')).toThrow('0 to 19')
	})
})

describe('address book (X/C190048Uv.java:29-92)', () => {
	it('removes a contact with only the timestamp', () => {
		const patch = chatModificationToAppPatch({ contact: null }, CHAT)
		expect(patch.syncAction.contactAction).toBeUndefined()
		expect(Object.keys(patch.syncAction)).toEqual(['timestamp'])
		expect(patch.operation).toBe(proto.SyncdMutation.SyncdOperation.REMOVE)
		expect(patch.index).toEqual(['contact', CHAT])
	})

	it('tells consumers the contact left the address book when a removal arrives', () => {
		const emitted: { event: string; data: unknown }[] = []
		const ev = {
			emit: (event: string, data: unknown) => emitted.push({ event, data })
		} as unknown as BaileysEventEmitter
		const removal: ChatMutation = {
			syncAction: { value: { timestamp: 1_700_000_000_000 } },
			index: ['contact', CHAT],
			operation: proto.SyncdMutation.SyncdOperation.REMOVE
		}
		processSyncAction(removal, ev, { id: '5511999990050@s.whatsapp.net' })
		expect(emitted).toEqual([{ event: 'contacts.upsert', data: [{ id: CHAT, name: null, phoneNumber: CHAT }] }])
	})

	it('keeps the removal through the event buffer when it merges with an earlier upsert', async () => {
		const silent = { level: 'silent', child: () => silent, trace() {}, debug() {}, info() {}, warn() {}, error() {} }
		const ev = makeEventBuffer(silent as unknown as ILogger)
		const flushed: BaileysEventMap['contacts.upsert'][] = []
		ev.process(async data => {
			const upserts = (data as Partial<BaileysEventMap>)['contacts.upsert']
			if (upserts) flushed.push(upserts)
		})
		ev.buffer()
		ev.emit('contacts.upsert', [{ id: CHAT, name: 'Cliente', notify: 'Push' }])
		const removal: ChatMutation = {
			syncAction: { value: { timestamp: 1_700_000_000_000 } },
			index: ['contact', CHAT],
			operation: proto.SyncdMutation.SyncdOperation.REMOVE
		}
		processSyncAction(removal, ev, { id: '5511999990050@s.whatsapp.net' })
		ev.flush()
		await new Promise(resolve => setTimeout(resolve, 30))
		expect(flushed.flat()).toEqual([expect.objectContaining({ id: CHAT, name: null, notify: 'Push' })])
	})

	it('builds the contact from the phone number, with fullName and without pnJid (socket wiring)', () => {
		const chats = readFileSync(join(process.cwd(), 'src/Socket/chats.ts'), 'utf8')
		const start = chats.indexOf('\tconst addOrEditContact = ')
		const body = chats.slice(start, chats.indexOf('\n\tconst ', start + 1))
		expect(body).toContain('await addressBookPhoneJid(jid)')
		expect(body).toContain('saveOnPrimaryAddressbook: contact.saveOnPrimaryAddressbook ?? false')
		expect(body).not.toMatch(/pnJid\s*:/)
	})
})

describe('socket wiring (star every message, inline history answers)', () => {
	const chats = readFileSync(join(process.cwd(), 'src/Socket/chats.ts'), 'utf8')
	const recv = readFileSync(join(process.cwd(), 'src/Socket/messages-recv.ts'), 'utf8')

	it('stars every message in a single patch, not only the first', () => {
		const start = chats.indexOf('\tconst star = ')
		const body = chats.slice(start, chats.indexOf('\n\tconst ', start + 1))
		expect(body).toContain('await appPatch(messages.map(')
	})

	it('asks the phone for an inline history answer', () => {
		expect(recv).toContain('supportInlineResponse: true')
	})
})

describe('a pin received from a contact names its target from our side (X/AbstractC175517oG.java:257, X/DJI.A00)', () => {
	const ME = '5511999990050@s.whatsapp.net'
	const ME_LID = '100000000000050@lid'
	const received = (pinKey: proto.IMessageKey, remoteJid = CHAT, participant?: string) => ({
		key: { remoteJid, fromMe: false, id: 'PIN-IN', ...(participant ? { participant } : {}) },
		message: { pinInChatMessage: { key: pinKey, type: proto.PinInChat.Type.PIN_FOR_ALL, senderTimestampMs: 1 } },
		messageTimestamp: 1
	})

	it('flips a 1:1 pin of our message (the sender saw it as not theirs)', () => {
		const message = received({ remoteJid: ME, fromMe: false, id: 'OURS' })
		cleanMessage(message as never, ME, ME_LID)
		expect(message.message.pinInChatMessage.key).toMatchObject({ remoteJid: CHAT, fromMe: true, id: 'OURS' })
	})

	it('takes a 1:1 target that is not the sender own as ours, whatever jid it names (smali :cond_8)', () => {
		const peer = received({ remoteJid: CHAT, fromMe: false, id: 'OURS-PEER' })
		cleanMessage(peer as never, ME, ME_LID)
		expect(peer.message.pinInChatMessage.key).toMatchObject({ remoteJid: CHAT, fromMe: true, id: 'OURS-PEER' })
		const lid = received({ remoteJid: '100000000000099@lid', fromMe: false, id: 'OURS-LID', participant: CHAT })
		cleanMessage(lid as never, ME, '')
		expect(lid.message.pinInChatMessage.key).toMatchObject({ remoteJid: CHAT, fromMe: true, id: 'OURS-LID' })
		expect(lid.message.pinInChatMessage.key.participant).toBeUndefined()
	})

	it('keeps no participant on a 1:1 pin of the sender own message', () => {
		const message = received({ remoteJid: ME, fromMe: true, id: 'THEIRS', participant: CHAT })
		cleanMessage(message as never, ME, ME_LID)
		expect(message.message.pinInChatMessage.key).toMatchObject({ remoteJid: CHAT, fromMe: false, id: 'THEIRS' })
		expect(message.message.pinInChatMessage.key.participant).toBeUndefined()
	})

	it('keeps a group target of another member as theirs, with no participant when none was named', () => {
		const other = received(
			{ remoteJid: GROUP, fromMe: false, id: 'OTHER-G', participant: '5511999990077@s.whatsapp.net' },
			GROUP,
			MEMBER
		)
		cleanMessage(other as never, ME, ME_LID)
		expect(other.message.pinInChatMessage.key).toMatchObject({
			remoteJid: GROUP,
			fromMe: false,
			participant: '5511999990077@s.whatsapp.net'
		})
		const unnamed = received({ remoteJid: GROUP, fromMe: false, id: 'UNNAMED-G' }, GROUP, MEMBER)
		cleanMessage(unnamed as never, ME, ME_LID)
		expect(unnamed.message.pinInChatMessage.key).toMatchObject({ remoteJid: GROUP, fromMe: false })
		expect(unnamed.message.pinInChatMessage.key.participant).toBeUndefined()
	})

	it('keeps a pin of the sender own message as not ours', () => {
		const message = received({ remoteJid: ME, fromMe: true, id: 'THEIRS' })
		cleanMessage(message as never, ME, ME_LID)
		expect(message.message.pinInChatMessage.key).toMatchObject({ remoteJid: CHAT, fromMe: false, id: 'THEIRS' })
	})

	it('recognizes our message in a group by its participant, then drops the participant like the app', () => {
		const message = received({ remoteJid: GROUP, fromMe: false, id: 'OURS-G', participant: ME }, GROUP, MEMBER)
		cleanMessage(message as never, ME, ME_LID)
		expect(message.message.pinInChatMessage.key).toMatchObject({ remoteJid: GROUP, fromMe: true, id: 'OURS-G' })
		expect(message.message.pinInChatMessage.key.participant).toBeUndefined()
	})

	it('names the sender as the author when it pins its own group message without a participant', () => {
		const message = received({ remoteJid: GROUP, fromMe: true, id: 'THEIRS-G' }, GROUP, MEMBER)
		cleanMessage(message as never, ME, ME_LID)
		expect(message.message.pinInChatMessage.key).toMatchObject({ remoteJid: GROUP, fromMe: false, participant: MEMBER })
	})
})

describe('one patch carries a mutation per message (star several messages)', () => {
	const keyData = Buffer.alloc(32, 7)
	const getKey = async () => ({ keyData })
	const KEY_ID = Buffer.from('lote4-key').toString('base64')
	const starOf = (id: string) =>
		chatModificationToAppPatch({ star: { messages: [{ id, fromMe: false }], star: true } }, CHAT)

	it('encodes both mutations in one patch that decodes with valid MACs', async () => {
		const { patch, state } = await encodeSyncdPatch([starOf('S1'), starOf('S2')], KEY_ID, newLTHashState(), getKey)
		expect(patch.mutations).toHaveLength(2)
		expect(state.version).toBe(1)

		const { state: decoded, mutationMap } = await decodePatches(
			'regular_high',
			[{ ...patch, version: { version: state.version } }],
			newLTHashState(),
			getKey,
			{}
		)
		expect(Object.values(mutationMap).map(mutation => mutation.index[2])).toEqual(['S1', 'S2'])
		expect(Buffer.from(decoded.hash).equals(Buffer.from(state.hash))).toBe(true)
	})

	it('keeps a single mutation as before and refuses mixing collections', async () => {
		const one = await encodeSyncdPatch(starOf('S1'), KEY_ID, newLTHashState(), getKey)
		expect(one.patch.mutations).toHaveLength(1)
		const pin = chatModificationToAppPatch({ pin: true }, CHAT)
		await expect(encodeSyncdPatch([starOf('S1'), pin], KEY_ID, newLTHashState(), getKey)).rejects.toThrow(
			'single collection'
		)
	})
})
