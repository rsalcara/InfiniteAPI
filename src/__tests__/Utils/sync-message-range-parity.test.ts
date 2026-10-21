import { jest } from '@jest/globals'
import { proto } from '../../../WAProto/index.js'
import type { BaileysEventEmitter, BaileysEventMap, ChatMutation, Contact, WAMessageUpdate } from '../../Types'
import { parseSyncdMessageRange, processSyncAction } from '../../Utils/chat-utils'
import { makeEventBuffer } from '../../Utils/event-buffer'
import type { ILogger } from '../../Utils/logger'

// W4B 2.26.27.83 SyncdMessageRange (F0D.java:67-130), clear-chat handler
// (C30467DNx.java:15-33, index from DO0.java:20-28) and delete-chat handler
// (C30468DNy.java:15-43, index from C30469DNz.java:14-20).

const CHAT = '5511988887777@s.whatsapp.net'
const GROUP = '120363000000000002@g.us'
const ME: Contact = { id: '5511999999999@s.whatsapp.net', name: 'me' }

const makeEmitter = () => {
	const emitted: Array<{ event: string; data: unknown }> = []
	const ev = {
		emit: jest.fn((event: string, data: unknown) => {
			emitted.push({ event, data })
			return true
		}),
		on: jest.fn(),
		off: jest.fn(),
		removeAllListeners: jest.fn()
	} as unknown as BaileysEventEmitter
	return { ev, emitted }
}

const makeLogger = () =>
	({
		level: 'silent',
		child() {
			return this
		},
		trace: jest.fn(),
		debug: jest.fn(),
		info: jest.fn(),
		warn: jest.fn(),
		error: jest.fn(),
		fatal: jest.fn()
	}) as unknown as ILogger & { warn: jest.Mock }

const mutation = (value: proto.ISyncActionValue, index: string[]): ChatMutation => ({
	syncAction: { value },
	index
})

const range = (
	overrides: Partial<proto.SyncActionValue.ISyncActionMessageRange> = {}
): proto.SyncActionValue.ISyncActionMessageRange => ({
	lastMessageTimestamp: 1_700_000_100,
	messages: [{ key: { remoteJid: CHAT, fromMe: false, id: 'MSG-1' }, timestamp: 1_700_000_050 }],
	...overrides
})

const rangeEvents = (emitted: Array<{ event: string; data: unknown }>) =>
	emitted.filter(entry => entry.event === 'messages.range-delete').map(entry => entry.data)

describe('parseSyncdMessageRange (F0D.A02)', () => {
	it('rejects a missing range', () => {
		expect(parseSyncdMessageRange(undefined)).toEqual({ rejected: 'missing-range' })
	})

	it('rejects lastSystemMessageTimestamp <= lastMessageTimestamp when both are set', () => {
		expect(parseSyncdMessageRange(range({ lastSystemMessageTimestamp: 1_700_000_100 }))).toEqual({
			rejected: 'system-not-after-last'
		})
		expect(parseSyncdMessageRange(range({ lastSystemMessageTimestamp: 1_700_000_000 }))).toEqual({
			rejected: 'system-not-after-last'
		})
	})

	it('accepts lastSystemMessageTimestamp alone or after lastMessageTimestamp', () => {
		expect(
			parseSyncdMessageRange(range({ lastMessageTimestamp: null, lastSystemMessageTimestamp: 5, messages: [] }))
		).toEqual({ range: { lastSystemMessageTimestamp: 5, messages: [] } })
		expect(parseSyncdMessageRange(range({ lastSystemMessageTimestamp: 1_700_000_200 }))).toEqual({
			range: {
				lastMessageTimestamp: 1_700_000_100,
				lastSystemMessageTimestamp: 1_700_000_200,
				messages: [{ key: { remoteJid: CHAT, fromMe: false, id: 'MSG-1' }, timestamp: 1_700_000_050 }]
			}
		})
	})

	it.each([
		[{ key: null }, 'message-without-key'],
		[{ key: { remoteJid: CHAT, id: 'X' } }, 'key-without-from-me'],
		[{ key: { remoteJid: CHAT, fromMe: true } }, 'key-without-id'],
		[{ key: { fromMe: true, id: 'X' } }, 'key-without-remote-jid'],
		[{ key: { remoteJid: 'not-a-jid', fromMe: true, id: 'X' } }, 'key-invalid-remote-jid'],
		[{ key: { remoteJid: GROUP, fromMe: false, id: 'X' } }, 'group-key-without-participant']
	] as const)('rejects a malformed key %#', (entry, reason) => {
		expect(parseSyncdMessageRange(range({ messages: [entry as proto.SyncActionValue.ISyncActionMessage] }))).toEqual({
			rejected: reason
		})
	})

	it('keeps keys without a timestamp apart from the 1000-key limit', () => {
		const timestamped = Array.from({ length: 1000 }, (_, index) => ({
			key: { remoteJid: CHAT, fromMe: true, id: `T-${index}` },
			timestamp: 1_700_000_000
		}))
		const untimed = { key: { remoteJid: GROUP, fromMe: false, id: 'U-1', participant: CHAT }, timestamp: 0 }

		const accepted = parseSyncdMessageRange(range({ messages: [...timestamped, untimed] }))
		expect('range' in accepted && accepted.range.messages.at(-1)).toEqual({
			key: { remoteJid: GROUP, fromMe: false, id: 'U-1', participant: CHAT },
			timestamp: 0
		})

		expect(
			parseSyncdMessageRange(
				range({ messages: [...timestamped, { key: { remoteJid: CHAT, fromMe: true, id: 'T-1000' }, timestamp: 1 }] })
			)
		).toEqual({ rejected: 'too-many-messages' })
	})
})

describe('processSyncAction: clearChat / deleteChat range', () => {
	it('emits the clearChat range, which was previously dropped', () => {
		const { ev, emitted } = makeEmitter()
		processSyncAction(
			mutation({ timestamp: 1_700_000_200_000, clearChatAction: { messageRange: range() } }, [
				'clearChat',
				CHAT,
				'0',
				'1'
			]),
			ev,
			ME,
			undefined,
			makeLogger()
		)

		expect(rangeEvents(emitted)).toEqual([
			[
				{
					action: 'clearChat',
					jid: CHAT,
					range: {
						lastMessageTimestamp: 1_700_000_100,
						messages: [{ key: { remoteJid: CHAT, fromMe: false, id: 'MSG-1' }, timestamp: 1_700_000_050 }]
					},
					watermarkTimestamp: 1_700_000_100,
					deleteStarred: false,
					deleteMedia: true,
					mutationTimestamp: 1_700_000_200_000,
					isInitialSync: false
				}
			]
		])
		expect(emitted.map(entry => entry.event)).toEqual(['messages.range-delete'])
	})

	it('reads deleteStarred from clearChat index[2]', () => {
		const { ev, emitted } = makeEmitter()
		processSyncAction(
			mutation({ clearChatAction: { messageRange: range() } }, ['clearChat', CHAT, '1', '0']),
			ev,
			ME,
			undefined,
			makeLogger()
		)

		expect(rangeEvents(emitted)).toEqual([[expect.objectContaining({ deleteStarred: true, deleteMedia: false })]])
	})

	it('keeps chats.delete unchanged and adds the deleteChat range', () => {
		const { ev, emitted } = makeEmitter()
		processSyncAction(
			mutation({ deleteChatAction: { messageRange: range({ lastSystemMessageTimestamp: 1_700_000_300 }) } }, [
				'deleteChat',
				CHAT,
				'1'
			]),
			ev,
			ME,
			undefined,
			makeLogger()
		)

		expect(emitted[0]).toEqual({ event: 'chats.delete', data: [CHAT] })
		expect(rangeEvents(emitted)).toEqual([
			[
				expect.objectContaining({
					action: 'deleteChat',
					jid: CHAT,
					watermarkTimestamp: 1_700_000_300,
					deleteStarred: true,
					deleteMedia: true,
					isInitialSync: false
				})
			]
		])
	})

	it('emits the range on initial sync, flagged, while chats.delete stays suppressed', () => {
		const { ev, emitted } = makeEmitter()
		processSyncAction(
			mutation({ deleteChatAction: { messageRange: range() } }, ['deleteChat', CHAT, '0']),
			ev,
			ME,
			{ accountSettings: { unarchiveChats: false } },
			makeLogger()
		)

		expect(emitted.map(entry => entry.event)).toEqual(['messages.range-delete'])
		expect(rangeEvents(emitted)).toEqual([[expect.objectContaining({ isInitialSync: true, deleteMedia: false })]])
	})

	it('drops a range the app would reject and logs why', () => {
		const { ev, emitted } = makeEmitter()
		const logger = makeLogger()
		processSyncAction(
			mutation({ deleteChatAction: { messageRange: range({ lastSystemMessageTimestamp: 1_700_000_100 }) } }, [
				'deleteChat',
				CHAT,
				'1'
			]),
			ev,
			ME,
			undefined,
			logger
		)

		expect(emitted.map(entry => entry.event)).toEqual(['chats.delete'])
		expect(logger.warn).toHaveBeenCalledWith(
			{ jid: CHAT, action: 'deleteChat', reason: 'system-not-after-last' },
			'ignoring invalid sync message range'
		)
	})
})

describe('event buffer: messages.range-delete', () => {
	it('flushes the range after the messages buffered before it', () => {
		const ev = makeEventBuffer(makeLogger())
		const flushed: Array<Partial<BaileysEventMap>> = []
		ev.process(events => {
			flushed.push(events)
		})

		ev.buffer()
		ev.emit('messages.upsert', {
			type: 'append',
			messages: [{ key: { remoteJid: CHAT, fromMe: false, id: 'MSG-1' }, messageTimestamp: 1_700_000_050 }]
		})
		const rangeDelete: BaileysEventMap['messages.range-delete'][number] = {
			action: 'clearChat',
			jid: CHAT,
			range: { lastMessageTimestamp: 1_700_000_100, messages: [] },
			watermarkTimestamp: 1_700_000_100,
			deleteStarred: false,
			deleteMedia: false,
			isInitialSync: false
		}
		ev.emit('messages.range-delete', [rangeDelete])
		expect(flushed).toHaveLength(0)
		ev.flush()

		const keys = flushed.flatMap(events => Object.keys(events))
		expect(keys.indexOf('messages.range-delete')).toBeGreaterThan(keys.indexOf('messages.upsert'))
		expect(flushed.flatMap(events => events['messages.range-delete'] ?? [])).toEqual([rangeDelete])
		ev.destroy()
	})
})

describe('parseSyncdMessageRange: jids as the app parses them (M36 X/C02860Cz.java:42-200)', () => {
	const key = (remoteJid: string, participant?: string, fromMe = false) => ({
		key: { remoteJid, fromMe, id: 'K-1', ...(participant !== undefined ? { participant } : {}) },
		timestamp: 1_700_000_050
	})

	it.each(['@s.whatsapp.net', '123@', '123@@lid', '123@example.com'])('rejects remoteJid %j', remoteJid => {
		expect(parseSyncdMessageRange(range({ messages: [key(remoteJid)] }))).toEqual({
			rejected: 'key-invalid-remote-jid'
		})
	})

	it.each(['not-a-jid', '@s.whatsapp.net', GROUP, '5511988887777:3@s.whatsapp.net'])(
		'rejects a group key from someone else whose participant is not a user jid (%j)',
		participant => {
			expect(parseSyncdMessageRange(range({ messages: [key(GROUP, participant)] }))).toEqual({
				rejected: 'group-key-without-participant'
			})
		}
	)

	it('treats temp chats as groups (AbstractC05850Cs.java:412-418)', () => {
		expect(parseSyncdMessageRange(range({ messages: [key('12345-67890@temp')] }))).toEqual({
			rejected: 'group-key-without-participant'
		})
	})

	it('drops a participant that is not a user jid where none is required, like UserJid.Companion.A02', () => {
		expect(parseSyncdMessageRange(range({ messages: [key(CHAT, 'not-a-jid')] }))).toEqual({
			range: {
				lastMessageTimestamp: 1_700_000_100,
				messages: [{ key: { remoteJid: CHAT, fromMe: false, id: 'K-1' }, timestamp: 1_700_000_050 }]
			}
		})
	})

	it('accepts lid, hosted and bot participants', () => {
		for (const participant of ['207421150646274@lid', '5511988887777@hosted', '123@hosted.lid', '1313555@bot']) {
			expect(parseSyncdMessageRange(range({ messages: [key(GROUP, participant)] }))).toHaveProperty('range')
		}
	})
})

describe('parseSyncdMessageRange: repeated keys (M36 X/C29349Ctm.java:79-126, X/C28708Chu.java:16-27)', () => {
	const entry = (timestamp: number, id = 'DUP') => ({ key: { remoteJid: CHAT, fromMe: true, id }, timestamp })

	it('keeps the first entry of a key repeated with other timestamps', () => {
		const parsed = parseSyncdMessageRange(
			range({ messages: Array.from({ length: 1001 }, (_, index) => entry(1_700_000_000 + index)) })
		)
		expect(parsed).toEqual({
			range: {
				lastMessageTimestamp: 1_700_000_100,
				messages: [{ key: { remoteJid: CHAT, fromMe: true, id: 'DUP' }, timestamp: 1_700_000_000 }]
			}
		})
	})

	it('keeps the same key once with and once without timestamp, as two sets', () => {
		const parsed = parseSyncdMessageRange(range({ messages: [entry(5), entry(0), entry(7), entry(0)] }))
		expect('range' in parsed && parsed.range.messages.map(message => message.timestamp)).toEqual([5, 0])
	})

	it('still rejects 1001 distinct timestamped keys', () => {
		const parsed = parseSyncdMessageRange(
			range({ messages: Array.from({ length: 1001 }, (_, index) => entry(1, `DISTINCT-${index}`)) })
		)
		expect(parsed).toEqual({ rejected: 'too-many-messages' })
	})
})

describe('processSyncAction: invalid mutation chat jid', () => {
	it('drops the range when index[1] is not a jid and keeps chats.delete as before', () => {
		const { ev, emitted } = makeEmitter()
		const logger = makeLogger()
		processSyncAction(
			mutation({ deleteChatAction: { messageRange: range() } }, ['deleteChat', '123@', '1']),
			ev,
			ME,
			undefined,
			logger
		)

		expect(emitted.map(entry => entry.event)).toEqual(['chats.delete'])
		expect(logger.warn).toHaveBeenCalledWith(
			{ jid: '123@', action: 'deleteChat', reason: 'invalid-chat-jid' },
			'ignoring invalid sync message range'
		)
	})
})

describe('event buffer: edit and revoke inside one flush', () => {
	const ORIGINAL = { remoteJid: CHAT, fromMe: false, id: 'ORIGINAL-1' }
	const edit = (ms: number, text: string): WAMessageUpdate => ({
		key: ORIGINAL,
		update: {
			message: { editedMessage: { message: { conversation: text } } },
			messageTimestamp: Math.floor(ms / 1000),
			editSenderTimestampMs: ms,
			editMessageTimestamp: 1_700_000_900
		}
	})
	const revoke: WAMessageUpdate = {
		key: ORIGINAL,
		update: {
			message: null,
			messageStubType: proto.WebMessageInfo.StubType.REVOKE,
			key: { ...ORIGINAL, id: 'REVOKE-STANZA-1' },
			revokeMessageTimestamp: 1_700_000_950,
			revokeTimestampMs: 1_700_000_950_000
		}
	}
	const original = { key: ORIGINAL, messageTimestamp: 1_700_000_000, message: { conversation: 'original' } }

	const flushOf = (emit: (ev: ReturnType<typeof makeEventBuffer>) => void) => {
		const ev = makeEventBuffer(makeLogger())
		const flushed: Array<Partial<BaileysEventMap>> = []
		ev.process(events => {
			flushed.push(events)
		})
		ev.buffer()
		emit(ev)
		ev.flush()
		ev.destroy()
		return {
			upserts: flushed.flatMap(events => events['messages.upsert']?.messages ?? []),
			updates: flushed.flatMap(events => events['messages.update'] ?? [])
		}
	}

	it('keeps the newer edit when an older one arrives later (C24710xC.java:173-182)', () => {
		const { updates } = flushOf(ev => {
			ev.emit('messages.update', [edit(1_700_000_123_900, 'new')])
			ev.emit('messages.update', [edit(1_700_000_123_100, 'old')])
		})
		expect(updates).toHaveLength(1)
		expect(updates[0]!.update.editSenderTimestampMs).toBe(1_700_000_123_900)
		expect(updates[0]!.update.message?.editedMessage?.message?.conversation).toBe('new')
	})

	it('lets an edit with the same sender_timestamp replace the pending one', () => {
		const { updates } = flushOf(ev => {
			ev.emit('messages.update', [edit(1_700_000_123_500, 'first')])
			ev.emit('messages.update', [edit(1_700_000_123_500, 'second')])
		})
		expect(updates[0]!.update.message?.editedMessage?.message?.conversation).toBe('second')
	})

	it('does not apply a late edit over a revoke (C24710xC.java:886-889)', () => {
		const { updates } = flushOf(ev => {
			ev.emit('messages.update', [revoke])
			ev.emit('messages.update', [edit(1_700_000_123_100, 'late')])
		})
		expect(updates).toHaveLength(1)
		expect(updates[0]!.update).toEqual(revoke.update)
	})

	it('clears the pending edit when a revoke follows it', () => {
		const { updates } = flushOf(ev => {
			ev.emit('messages.update', [edit(1_700_000_123_100, 'edited')])
			ev.emit('messages.update', [revoke])
		})
		expect(updates[0]!.update).toEqual(revoke.update)
	})

	it.each([
		['upsert first', true],
		['revoke first', false]
	])('keeps the original and the revoke as separate events (%s)', (_label, upsertFirst) => {
		const { upserts, updates } = flushOf(ev => {
			if (upsertFirst) ev.emit('messages.upsert', { type: 'notify', messages: [{ ...original }] })
			ev.emit('messages.update', [revoke])
			if (!upsertFirst) ev.emit('messages.upsert', { type: 'notify', messages: [{ ...original }] })
		})
		expect(upserts).toEqual([expect.objectContaining({ key: ORIGINAL, message: { conversation: 'original' } })])
		expect(updates).toEqual([{ key: ORIGINAL, update: revoke.update }])
	})

	it('still folds a status update into the buffered upsert', () => {
		const { upserts, updates } = flushOf(ev => {
			ev.emit('messages.upsert', { type: 'notify', messages: [{ ...original }] })
			ev.emit('messages.update', [{ key: ORIGINAL, update: { status: proto.WebMessageInfo.Status.READ } }])
		})
		expect(upserts[0]!.status).toBe(proto.WebMessageInfo.Status.READ)
		expect(updates).toHaveLength(0)
	})
})
