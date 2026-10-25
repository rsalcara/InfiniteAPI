/**
 * Regression: REVOKE and event-response used to be dropped (or, for REVOKE,
 * fired uselessly with nothing to update) when their target/parent message
 * hadn't been seen locally yet — a real out-of-order scenario during history
 * sync / offline catch-up. Confirmed against WhatsApp's own "orphan" holding
 * pen pattern (message_orphan/status_orphan on Android; message-orphans/
 * orphan-revoke on Web — see the wa-14-databases-parity investigation).
 *
 * Fix: queue the dependent via OrphanQueue when getMessage() can't find the
 * parent, and replay it once the parent is actually processed.
 */
import { jest } from '@jest/globals'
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
	WAMessage,
	WAMessageKey
} from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import { OrphanQueue } from '../../Utils/orphan-queue'
import processMessage, {
	cleanMessage,
	ensureNormalizedRevokeTargetKey,
	normalizeRevokeTargetKey
} from '../../Utils/process-message'

const silent = P({ level: 'silent' })

type ProcessContext = Parameters<typeof processMessage>[1]

// Generated once: initAuthCreds() derives key pairs, most of a case's cost; processMessage never mutates creds.
const BASE_CREDS = initAuthCreds()
const credsWithMe = (): AuthenticationCreds => ({
	...BASE_CREDS,
	me: { id: 'me@s.whatsapp.net' } as Contact
})

const makeContext = (getMessage: ProcessContext['getMessage']) => {
	const events = new EventEmitter() as unknown as BaileysEventEmitter
	const updates: BaileysEventMap['messages.update'][] = []
	events.on('messages.update', upd => updates.push(upd))

	const ctx: ProcessContext = {
		shouldProcessHistoryMsg: false,
		placeholderResendCache: undefined,
		ev: events,
		creds: credsWithMe(),
		keyStore: {} as unknown as SignalKeyStoreWithTransaction,
		signalRepository: {
			lidMapping: { getPNForLID: async (jid: string) => jid }
		} as unknown as SignalRepositoryWithLIDStore,
		logger: silent,
		options: {},
		getMessage
	}
	return {
		updates,
		orphanQueue: new OrphanQueue(silent),
		ctx
	}
}

const inbound = (id: string, message: proto.IMessage): WAMessage => ({
	key: { remoteJid: 'chat@s.whatsapp.net', fromMe: false, id, participant: 'sender@s.whatsapp.net' },
	message,
	messageTimestamp: 1770000000
})

describe('processMessage — orphan queue (REVOKE)', () => {
	it('does NOT emit messages.update when the revoke target is not found, and queues it instead', async () => {
		const { ctx, updates, orphanQueue } = makeContext(async () => undefined)
		const targetKey = { id: 'target-1', remoteJid: 'chat@s.whatsapp.net', fromMe: false }
		const revokeMsg = inbound('revoke-1', {
			protocolMessage: {
				type: proto.Message.ProtocolMessage.Type.REVOKE,
				key: { id: targetKey.id, remoteJid: 'me@s.whatsapp.net', fromMe: true }
			}
		})

		await processMessage(revokeMsg, { ...ctx, orphanQueue })

		expect(updates).toHaveLength(0)
		expect(orphanQueue.drain(targetKey)).toHaveLength(1)
	})

	it('replays the queued revoke once the target message is processed', async () => {
		const { ctx, updates, orphanQueue } = makeContext(async () => undefined)
		const targetKey = { id: 'target-2', remoteJid: 'chat@s.whatsapp.net', fromMe: false }
		const revokeMsg = inbound('revoke-2', {
			protocolMessage: {
				type: proto.Message.ProtocolMessage.Type.REVOKE,
				key: { id: targetKey.id, remoteJid: 'me@s.whatsapp.net', fromMe: true }
			}
		})

		// 1) revoke arrives first — target unknown, gets queued
		await processMessage(revokeMsg, { ...ctx, orphanQueue })
		expect(updates).toHaveLength(0)

		// 2) the target message itself arrives afterward (real content, matches key.id)
		const targetMsg: WAMessage = {
			key: targetKey,
			message: { conversation: 'the original message' },
			messageTimestamp: 1770000001
		}
		await processMessage(targetMsg, { ...ctx, orphanQueue })

		// the queued revoke is replayed against the now-known target
		expect(updates).toHaveLength(1)
		expect(updates[0]?.[0]?.key.id).toBe('target-2')
		expect(updates[0]?.[0]?.update.messageStubType).toBeDefined()
		expect(updates[0]?.[0]?.update.message).toBeNull()

		// and it's gone from the queue — a third unrelated real message doesn't replay it again
		expect(orphanQueue.drain(targetKey)).toHaveLength(0)
	})

	it('emits immediately (no queueing) when the revoke target is already known', async () => {
		const { ctx, updates, orphanQueue } = makeContext(async () => ({ conversation: 'known' }))
		const targetKey = { id: 'target-3', remoteJid: 'chat@s.whatsapp.net', fromMe: false }
		const revokeMsg = inbound('revoke-3', {
			protocolMessage: {
				type: proto.Message.ProtocolMessage.Type.REVOKE,
				key: { id: targetKey.id, remoteJid: 'me@s.whatsapp.net', fromMe: true }
			}
		})

		await processMessage(revokeMsg, { ...ctx, orphanQueue })

		expect(updates).toHaveLength(1)
		expect(orphanQueue.drain(targetKey)).toHaveLength(0) // nothing was ever queued
	})

	it("without an orphanQueue configured, falls back to dropping (today's pre-fix behavior)", async () => {
		const { ctx, updates } = makeContext(async () => undefined)
		const targetKey = { id: 'target-4', remoteJid: 'chat@s.whatsapp.net', fromMe: false }
		const revokeMsg = inbound('revoke-4', {
			protocolMessage: {
				type: proto.Message.ProtocolMessage.Type.REVOKE,
				key: { id: targetKey.id, remoteJid: 'me@s.whatsapp.net', fromMe: true }
			}
		})

		await processMessage(revokeMsg, { ...ctx, orphanQueue: undefined })

		expect(updates).toHaveLength(0)
	})
})

const ME = '5511000000000@s.whatsapp.net'
const ME_LID = '100000000000001@lid'
const PEER = '5511222222222@s.whatsapp.net'
const THIRD = '5511333333333@s.whatsapp.net'
const GROUP = '120363000000001@g.us'

type RevokeCase = { name: string; stanza: WAMessageKey; wire: WAMessageKey; expected: WAMessageKey }
const revokeCases: RevokeCase[] = [
	{
		name: 'peer revokes own DM',
		stanza: { remoteJid: PEER },
		wire: { remoteJid: ME, fromMe: true },
		expected: { remoteJid: PEER, fromMe: false }
	},
	{
		name: 'peer DM false with no participant refers to me',
		stanza: { remoteJid: PEER },
		wire: { remoteJid: ME, fromMe: false },
		expected: { remoteJid: PEER, fromMe: true }
	},
	{
		name: 'group peer own',
		stanza: { remoteJid: GROUP, participant: PEER },
		wire: { remoteJid: GROUP, fromMe: true },
		expected: { remoteJid: GROUP, fromMe: false, participant: PEER }
	},
	{
		name: 'group peer own preserves wire user',
		stanza: { remoteJid: GROUP, participant: PEER },
		wire: { fromMe: true, participant: THIRD },
		expected: { remoteJid: GROUP, fromMe: false, participant: THIRD }
	},
	{
		name: 'group invalid participant falls back to sender',
		stanza: { remoteJid: GROUP, participant: PEER },
		wire: { fromMe: true, participant: GROUP },
		expected: { remoteJid: GROUP, fromMe: false, participant: PEER }
	},
	{
		name: 'admin on me PN device alias',
		stanza: { remoteJid: GROUP, participant: PEER },
		wire: { fromMe: false, participant: '5511000000000:7@s.whatsapp.net' },
		expected: { remoteJid: GROUP, fromMe: true }
	},
	{
		name: 'admin on me LID device alias',
		stanza: { remoteJid: GROUP, participant: PEER },
		wire: { fromMe: false, participant: '100000000000001:9@lid' },
		expected: { remoteJid: GROUP, fromMe: true }
	},
	{
		name: 'admin on third party',
		stanza: { remoteJid: GROUP, participant: PEER },
		wire: { fromMe: false, participant: THIRD },
		expected: { remoteJid: GROUP, fromMe: false, participant: THIRD }
	},
	{
		name: 'missing group participant is not own',
		stanza: { remoteJid: GROUP, participant: PEER },
		wire: { fromMe: false },
		expected: { remoteJid: GROUP, fromMe: false }
	},
	{
		name: 'same numeric user in wrong domain is not my LID',
		stanza: { remoteJid: GROUP, participant: PEER },
		wire: { fromMe: false, participant: '5511000000000@lid' },
		expected: { remoteJid: GROUP, fromMe: false, participant: '5511000000000@lid' }
	},
	{
		name: 'own companion DM',
		stanza: { remoteJid: PEER, fromMe: true },
		wire: { remoteJid: ME, fromMe: true },
		expected: { remoteJid: PEER, fromMe: true }
	},
	{
		name: 'own companion admin on third',
		stanza: { remoteJid: GROUP, fromMe: true, participant: ME },
		wire: { fromMe: false, participant: THIRD },
		expected: { remoteJid: GROUP, fromMe: false, participant: THIRD }
	},
	{
		name: 'status override prefers sender',
		stanza: { remoteJid: PEER, participant: PEER },
		wire: { remoteJid: 'status@broadcast', fromMe: true, participant: THIRD },
		expected: { remoteJid: 'status@broadcast', fromMe: false, participant: PEER }
	},
	{
		name: 'status override falls back to wire author',
		stanza: { remoteJid: PEER },
		wire: { remoteJid: 'status@broadcast', fromMe: true, participant: THIRD },
		expected: { remoteJid: 'status@broadcast', fromMe: false, participant: THIRD }
	},
	{
		name: 'incoming status false on my LID',
		stanza: { remoteJid: 'status@broadcast', participant: PEER },
		wire: { fromMe: false, participant: ME_LID },
		expected: { remoteJid: 'status@broadcast', fromMe: true }
	},
	{
		name: 'incoming status third party',
		stanza: { remoteJid: 'status@broadcast', participant: PEER },
		wire: { fromMe: false, participant: THIRD },
		expected: { remoteJid: 'status@broadcast', fromMe: false, participant: THIRD }
	},
	{
		name: 'companion status override',
		stanza: { remoteJid: PEER, fromMe: true },
		wire: { remoteJid: 'status@broadcast', fromMe: true, participant: ME_LID },
		expected: { remoteJid: 'status@broadcast', fromMe: true, participant: ME_LID }
	},
	{
		name: 'broadcast list is not a multi-author chat',
		stanza: { remoteJid: '123@broadcast', participant: PEER },
		wire: { fromMe: false, participant: THIRD },
		expected: { remoteJid: '123@broadcast', fromMe: true }
	},
	{
		name: 'hosted own alias',
		stanza: { remoteJid: GROUP, participant: PEER },
		wire: { fromMe: false, participant: '5511000000000:5@hosted' },
		expected: { remoteJid: GROUP, fromMe: true }
	}
]

// Exact app 921a6e9: 0D8.A0m/A0i plus 2kH/2kG/2J8 type constants; R13-R3-02: interop.g.us
// resolves like a group (the admin-revoke decoder's 0D8.A0n, see normalizeRevokeTargetKey).
for (const [chat, multiAuthor] of [
	[GROUP, true],
	['12345-67890@temp', true],
	['status@broadcast', true],
	['123@broadcast', false],
	['location@broadcast', false],
	['123@interop.g.us', true],
	[PEER, false]
] as const) {
	for (const fromMe of [false, true]) {
		for (const participant of [undefined, THIRD, ME, ME_LID, GROUP]) {
			const own = participant === ME || participant === ME_LID
			const validParticipant = participant === GROUP ? undefined : participant
			const targetParticipant = fromMe
				? chat === 'status@broadcast'
					? PEER
					: multiAuthor
						? validParticipant || PEER
						: undefined
				: multiAuthor && !own
					? validParticipant
					: undefined
			revokeCases.push({
				name: `chat matrix ${chat}, wire fromMe=${fromMe}, participant=${participant ?? 'absent'}`,
				stanza: { remoteJid: chat, participant: PEER },
				wire: { remoteJid: chat, fromMe, ...(participant ? { participant } : {}) },
				expected: {
					remoteJid: chat,
					fromMe: !fromMe && (own || !multiAuthor),
					...(targetParticipant ? { participant: targetParticipant } : {})
				}
			})
		}
	}
}

// Preserve the engine's PN/LID AD_JID and hosted alias normalization.
for (const [alias, user] of [
	['5511000000000:0@s.whatsapp.net', ME],
	['5511000000000_0:7@s.whatsapp.net', ME],
	['5511000000000:5@hosted', ME],
	['100000000000001:0@lid', ME_LID],
	['100000000000001_1:9@lid', ME_LID],
	['100000000000001:9@hosted.lid', ME_LID],
	['5511333333333:5@hosted', THIRD],
	['100000000000003:9@hosted.lid', '100000000000003@lid']
] as const) {
	for (const fromMe of [false, true]) {
		revokeCases.push({
			name: `hosted/device matrix ${alias}, wire fromMe=${fromMe}`,
			stanza: { remoteJid: GROUP, participant: PEER },
			wire: { fromMe, participant: alias },
			expected: {
				remoteJid: GROUP,
				fromMe: !fromMe && (user === ME || user === ME_LID),
				...(fromMe || (user !== ME && user !== ME_LID) ? { participant: user } : {})
			}
		})
	}
}

// 0D5.A02 -> 0Cz/0D0: 1Gz bot (1-20 nonzero-leading digits),
// 9PN interop (1-3 char Java integer integrator; 1-15 nonzero-leading account digits).
const extraUserJids = [
	'1@bot',
	'12345678901234567890@bot',
	'1-1@interop',
	'999-123456789012345@interop',
	'+1-1@interop',
	'-1-1@interop'
]
const invalidUserJids = [
	'@bot',
	'0@bot',
	'01@bot',
	'abc@bot',
	'123456789012345678901@bot',
	'1:0@bot',
	'1:5@bot',
	'1_1@bot',
	'123@interop',
	'-1@interop',
	'1-@interop',
	'0-1@interop',
	'01-1@interop',
	'1000-1@interop',
	'abc-1@interop',
	'1-0@interop',
	'1-01@interop',
	'1-1234567890123456@interop',
	'1-abc@interop',
	'1-1:0@interop',
	'1-1:5@interop',
	'123@newsletter',
	'123@interop.g.us',
	'123@broadcast',
	'12345-67890@temp'
]
for (const author of [...extraUserJids, ...invalidUserJids]) {
	const valid = extraUserJids.includes(author)
	for (const fromMe of [false, true]) {
		revokeCases.push({
			name: `UserJid matrix ${author}, wire fromMe=${fromMe}`,
			stanza: { remoteJid: GROUP, participant: PEER },
			wire: { fromMe, participant: author },
			expected: {
				remoteJid: GROUP,
				fromMe: false,
				...(valid ? { participant: author } : fromMe ? { participant: PEER } : {})
			}
		})
	}
}

for (const author of extraUserJids) {
	revokeCases.push(
		{
			name: `valid bot/interop stanza author fallback ${author}`,
			stanza: { remoteJid: GROUP, participant: author },
			wire: { fromMe: true, participant: GROUP },
			expected: { remoteJid: GROUP, fromMe: false, participant: author }
		},
		{
			name: `valid bot/interop status sender preference ${author}`,
			stanza: { remoteJid: PEER, participant: author },
			wire: { remoteJid: 'status@broadcast', fromMe: true, participant: THIRD },
			expected: { remoteJid: 'status@broadcast', fromMe: false, participant: author }
		},
		{
			name: `companion retains valid bot/interop target ${author}`,
			stanza: { remoteJid: GROUP, fromMe: true, participant: ME },
			wire: { fromMe: false, participant: author },
			expected: { remoteJid: GROUP, fromMe: false, participant: author }
		}
	)
}

/**
 * R11-R3-03, round 11 extras and R13-R3-01: the resolution above is identity
 * resolution and stays as it is, but a revoke by another author is refused when
 * it resolves to a message of ours (none of these stanzas carries edit="8", so
 * none is an admin revoke) and, outside a 1:1 chat, when the author its target
 * names is not the revoke's author (no participant, or someone else). The app
 * takes the target's direction from the revoke stanza, never from the wire key
 * (consumer 2.26.42.2 `C31314Ds5.java:29-35`, `C252819r.java:261-266`), requires
 * the target's sender to be the revoke's sender (`:353`) and builds an admin
 * revoke only from edit="8" in a group (`C31315Ds6.java:40-47`). The stores here
 * hold no row, so the author the target key names is what is checked. These
 * cases assert that nothing is looked up, emitted, queued or mirrored.
 */
const identity = (jid: string | null | undefined) =>
	(jid ?? '')
		.replace(/(_\d+)?(:\d+)?@hosted\.lid$/, '@lid')
		.replace(/(_\d+)?(:\d+)?@hosted$/, '@s.whatsapp.net')
		.replace(/(_\d+)?(:\d+)?@/, '@')
/** R15-R3-01: a bot user on the wire (AbstractC19950u6.A03); these matrices hold no PN bot-range user. */
const isWireBot = (jid: string | null | undefined) => /^[1-9]\d{0,19}@bot$/.test(jid ?? '')
const refusedRevoke = (stanza: WAMessageKey, wire: WAMessageKey, expected: WAMessageKey) => {
	if (stanza.fromMe) return false
	if (expected.fromMe) return true
	if (/@(s\.whatsapp\.net|lid|bot|interop)$/.test(expected.remoteJid ?? '')) return false
	const revoker = identity(stanza.participant || stanza.remoteJid)
	const claim = expected.participant ?? (wire.fromMe ? revoker : undefined)
	// R15-R3-01: a key whose wire participant is a bot user, and is the author the target names, needs no sender check.
	if (claim && isWireBot(wire.participant) && identity(wire.participant) === identity(claim)) return false
	return !claim || identity(claim) !== revoker
}

describe('REVOKE raw wire normalization (M36 BtS.2 A00)', () => {
	it('refuses exactly the revokes of our messages by another author and, outside 1:1, those whose target names another author', () => {
		const matrix = (chat: string, fromMe: boolean, participants: string[]) =>
			participants.map(participant => `chat matrix ${chat}, wire fromMe=${fromMe}, participant=${participant}`)
		const every = ['absent', THIRD, ME, ME_LID, GROUP]
		const group = (chat: string) => [...matrix(chat, false, every), ...matrix(chat, true, [THIRD, ME, ME_LID])]
		const hostedAliases = [
			'5511000000000:0@s.whatsapp.net',
			'5511000000000_0:7@s.whatsapp.net',
			'5511000000000:5@hosted',
			'100000000000001:0@lid',
			'100000000000001_1:9@lid',
			'100000000000001:9@hosted.lid',
			'5511333333333:5@hosted',
			'100000000000003:9@hosted.lid'
		]
		expect(
			revokeCases.filter(({ stanza, wire, expected }) => refusedRevoke(stanza, wire, expected)).map(({ name }) => name)
		).toEqual([
			'peer DM false with no participant refers to me',
			'group peer own preserves wire user',
			'admin on me PN device alias',
			'admin on me LID device alias',
			'admin on third party',
			'missing group participant is not own',
			'same numeric user in wrong domain is not my LID',
			'status override falls back to wire author',
			'incoming status false on my LID',
			'incoming status third party',
			'broadcast list is not a multi-author chat',
			'hosted own alias',
			...group(GROUP),
			...group('12345-67890@temp'),
			...matrix('status@broadcast', false, every),
			...matrix('123@broadcast', false, every),
			...matrix('location@broadcast', false, every),
			...group('123@interop.g.us'),
			...matrix(PEER, false, every),
			// Our identities on the wire with fromMe=false (no admin revoke without edit="8"), a third party, and
			// with fromMe=true a wire author that is not the revoke's author.
			...hostedAliases.flatMap(alias => [
				`hosted/device matrix ${alias}, wire fromMe=false`,
				`hosted/device matrix ${alias}, wire fromMe=true`
			]),
			// A valid wire author other than the revoke's author (R15-R3-01: a bot user is not checked); an invalid
			// one with fromMe=false names no author.
			...extraUserJids
				.filter(author => !isWireBot(author))
				.flatMap(author => [
					`UserJid matrix ${author}, wire fromMe=false`,
					`UserJid matrix ${author}, wire fromMe=true`
				]),
			...invalidUserJids.map(author => `UserJid matrix ${author}, wire fromMe=false`)
		])
	})

	it.each(revokeCases)('$name: pure resolver and live lookup/emission agree', async ({ stanza, wire, expected }) => {
		const raw = { ...wire, id: 'RAW-TARGET' }
		const stanzaKey = { fromMe: false, ...stanza, id: 'RAW-REVOKE' }
		const normalized = { ...expected, id: raw.id }
		expect(normalizeRevokeTargetKey(stanzaKey, raw, ME, ME_LID)).toEqual(normalized)
		const getMessage = jest.fn<ProcessContext['getMessage']>().mockResolvedValue({ conversation: 'known' })
		const { ctx, updates } = makeContext(getMessage)
		const store = { getMessageByKeyId: jest.fn(() => null), recordRevoke: jest.fn() }
		ctx.messageStoreBackend = store as unknown as ProcessContext['messageStoreBackend']
		ctx.creds.me = { id: ME, lid: ME_LID }
		const message: WAMessage = {
			key: stanzaKey,
			message: { protocolMessage: { type: proto.Message.ProtocolMessage.Type.REVOKE, key: raw } },
			messageTimestamp: 1770000000
		}
		await processMessage(message, ctx)
		if (refusedRevoke(stanza, wire, expected)) {
			expect(message.normalizedRevokeTargetKey).toEqual(normalized)
			expect(getMessage).not.toHaveBeenCalled()
			expect(store.getMessageByKeyId).not.toHaveBeenCalled()
			expect(store.recordRevoke).not.toHaveBeenCalled()
			expect(updates).toHaveLength(0)
			expect(message.message?.protocolMessage?.key).toEqual(raw)
			return
		}

		expect(getMessage).toHaveBeenCalledWith(normalized)
		// R15-R3-04: the mirror records someone else's broadcast-list message under its sender (getChatId),
		// so the target of a list revoke by someone else is looked up and revoked in the revoke author's
		// chat; every other target in its own chat.
		const recordChat =
			expected.remoteJid?.endsWith('@broadcast') &&
			expected.remoteJid !== 'status@broadcast' &&
			!expected.fromMe &&
			!stanza.fromMe
				? stanza.participant
				: expected.remoteJid
		expect(store.getMessageByKeyId).toHaveBeenCalledWith(recordChat, expected.fromMe, raw.id)
		// R18: the mirror also gets the target's sender selection and the app's drop
		// rules (message-store-revoke-r18.test.ts); none of these stanzas is an admin revoke.
		expect(store.recordRevoke).toHaveBeenCalledWith(
			expect.objectContaining({
				chatJid: recordChat,
				fromMe: expected.fromMe,
				revokedKeyId: raw.id,
				revokeTimestamp: 1770000000,
				dropOldOrTerminal: !expected.fromMe && !(expected.remoteJid === 'status@broadcast' && !!stanza.fromMe)
			})
		)
		expect(updates[0]?.[0]?.key).toBe(message.normalizedRevokeTargetKey)
		expect(updates[0]?.[0]?.key).toEqual(normalized)
		expect(message.message?.protocolMessage?.key).toEqual(raw)
	})

	it.each(revokeCases)(
		'$name: orphan replay reuses precisely the normalized lookup key',
		async ({ stanza, wire, expected }) => {
			const getMessage = jest.fn<ProcessContext['getMessage']>().mockResolvedValue(undefined)
			const { ctx, updates, orphanQueue } = makeContext(getMessage)
			ctx.creds.me = { id: ME, lid: ME_LID }
			const message: WAMessage = {
				key: { fromMe: false, ...stanza, id: 'RAW-REVOKE' },
				message: {
					protocolMessage: { type: proto.Message.ProtocolMessage.Type.REVOKE, key: { ...wire, id: 'RAW-TARGET' } }
				},
				messageTimestamp: 1770000000
			}
			await processMessage(message, { ...ctx, orphanQueue })
			const resolved = message.normalizedRevokeTargetKey
			expect(updates).toHaveLength(0)
			// A real incoming broadcast stanza still needs its transport sender,
			// even though the resolved revoke key is not a multi-author key.
			const targetKey = { ...expected, id: 'RAW-TARGET' }
			if (
				targetKey.remoteJid?.endsWith('@broadcast') &&
				targetKey.remoteJid !== 'status@broadcast' &&
				!targetKey.fromMe
			) {
				targetKey.participant = PEER
			}

			await processMessage({ key: targetKey, message: { conversation: 'late target' } }, { ...ctx, orphanQueue })
			if (refusedRevoke(stanza, wire, expected)) {
				// Never queued, so the late message of ours is not revoked.
				expect(resolved).toEqual(targetKey)
				expect(updates).toHaveLength(0)
				expect(getMessage).not.toHaveBeenCalled()
				return
			}

			expect(updates).toHaveLength(1)
			expect(updates[0]?.[0]?.key).toBe(resolved)
			expect(getMessage).toHaveBeenCalledTimes(1)
		}
	)

	it.each(revokeCases)('$name: normalized prehook survives cleaning and JSON replay', ({ stanza, wire, expected }) => {
		const raw = { ...wire, id: 'RAW-TARGET' }
		const message: WAMessage = {
			key: { fromMe: false, ...stanza, id: 'RAW-REVOKE' },
			message: { protocolMessage: { type: proto.Message.ProtocolMessage.Type.REVOKE, key: raw } }
		}
		const resolved = ensureNormalizedRevokeTargetKey(message, ME, ME_LID)
		cleanMessage(message, ME, ME_LID)
		expect(ensureNormalizedRevokeTargetKey(message, ME, ME_LID)).toBe(resolved)
		const snapshot = JSON.parse(JSON.stringify(message)) as WAMessage
		expect(ensureNormalizedRevokeTargetKey(snapshot, ME, ME_LID)).toBe(snapshot.normalizedRevokeTargetKey)
		expect(snapshot.normalizedRevokeTargetKey).toEqual({ ...expected, id: raw.id })
		expect(snapshot.message?.protocolMessage?.key).toEqual(raw)
	})

	it('preserves normalized field through cleaning and JSON replay without double inversion', async () => {
		const message: WAMessage = {
			key: { remoteJid: PEER, fromMe: false, id: 'REVOKE' },
			message: {
				protocolMessage: {
					type: proto.Message.ProtocolMessage.Type.REVOKE,
					key: { remoteJid: ME, fromMe: true, id: 'TARGET' }
				}
			}
		}
		const resolved = ensureNormalizedRevokeTargetKey(message, ME, ME_LID)
		cleanMessage(message, ME, ME_LID)
		expect(ensureNormalizedRevokeTargetKey(message, ME, ME_LID)).toBe(resolved)
		const snapshot = JSON.parse(JSON.stringify(message)) as WAMessage
		const { ctx, updates } = makeContext(async () => ({ conversation: 'known' }))
		ctx.creds.me = { id: ME, lid: ME_LID }
		await processMessage(snapshot, ctx)
		expect(updates[0]?.[0]?.key).toEqual({ remoteJid: PEER, fromMe: false, id: 'TARGET' })
		expect(snapshot.message?.protocolMessage?.key).toEqual({ remoteJid: ME, fromMe: true, id: 'TARGET' })
	})
})

describe('processMessage — orphan queue (event-response)', () => {
	it('queues an event-response when the event-creation message is not found yet', async () => {
		const { ctx, updates, orphanQueue } = makeContext(async () => undefined)
		const creationKey = { id: 'event-1', remoteJid: 'chat@s.whatsapp.net', fromMe: false }
		const responseMsg = inbound('resp-1', {
			encEventResponseMessage: {
				eventCreationMessageKey: creationKey,
				encPayload: Buffer.from('x'),
				encIv: Buffer.from('x')
			}
		})

		await processMessage(responseMsg, { ...ctx, orphanQueue })

		expect(updates).toHaveLength(0)
		const drained = orphanQueue.drain(creationKey)
		expect(drained).toHaveLength(1)
		expect(drained[0]!.kind).toBe('event-response')
	})

	it('attempts replay once the event-creation message is processed (no longer silently dropped)', async () => {
		const { ctx, orphanQueue } = makeContext(async () => undefined)
		const creationKey = { id: 'event-2', remoteJid: 'chat@s.whatsapp.net', fromMe: false }
		const responseMsg = inbound('resp-2', {
			encEventResponseMessage: {
				eventCreationMessageKey: creationKey,
				encPayload: Buffer.from('x'),
				encIv: Buffer.from('x')
			}
		})

		await processMessage(responseMsg, { ...ctx, orphanQueue })
		expect(orphanQueue.drain(creationKey)).toHaveLength(1) // queued by the call above; drain() also removes it
		orphanQueue.enqueue(creationKey, 'event-response', responseMsg) // put it back to exercise the replay path below

		const warnSpy = jest.spyOn(ctx.logger!, 'warn')
		const creationMsg: WAMessage = {
			key: creationKey,
			message: {
				conversation: 'the event',
				messageContextInfo: { messageSecret: Buffer.from('secret-32-bytes-padding-abcdefg') }
			},
			messageTimestamp: 1770000002
		}
		await processMessage(creationMsg, { ...ctx, orphanQueue })

		// Replay was attempted (decryption fails on this fabricated ciphertext, which
		// is expected — the point is it's no longer silently dropped as "not found").
		expect(warnSpy).not.toHaveBeenCalledWith(
			expect.objectContaining({ creationMsgKey: creationKey }),
			'event creation message not found, cannot decrypt response'
		)
		expect(orphanQueue.drain(creationKey)).toHaveLength(0)
	})
})
