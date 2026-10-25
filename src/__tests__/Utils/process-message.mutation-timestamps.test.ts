/**
 * Additive timestamps on edit and revoke updates.
 *
 * - Revoke: the app drops a revoke older than 72 h relative to the original
 *   (`revoke-drop-old`, W4B 2.26.27.83 C24720xD.java:415-433), so a consumer
 *   needs the revoke stanza's own time, now in `revokeMessageTimestamp`.
 * - Edit: the app orders edits by sender_timestamp in ms (C24710xC.java:172-182);
 *   `messageTimestamp` floors it to seconds, now kept intact in
 *   `editSenderTimestampMs`. The edit stanza's own time (edited_timestamp, used by
 *   the edit window, C24710xC.java:942-948) is `editMessageTimestamp`.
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
import { OrphanQueue } from '../../Utils/orphan-queue'
import processMessage from '../../Utils/process-message'

const silent = P({ level: 'silent' })

type ProcessContext = Parameters<typeof processMessage>[1]

const makeContext = (getMessage: ProcessContext['getMessage']) => {
	const events = new EventEmitter() as unknown as BaileysEventEmitter
	const updates: BaileysEventMap['messages.update'][] = []
	events.on('messages.update', upd => updates.push(upd))

	const creds: AuthenticationCreds = { ...initAuthCreds(), me: { id: 'me@s.whatsapp.net' } as Contact }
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
		getMessage
	}
	return { ctx, updates }
}

const inbound = (id: string, message: proto.IMessage, messageTimestamp: number): WAMessage => ({
	key: { remoteJid: 'chat@s.whatsapp.net', fromMe: false, id, participant: 'sender@s.whatsapp.net' },
	message,
	messageTimestamp
})

describe('revoke update carries the revoke stanza timestamp', () => {
	const targetKey = { id: 'target-1', remoteJid: 'chat@s.whatsapp.net', fromMe: false }

	it('adds revokeMessageTimestamp next to the fields that were already emitted', async () => {
		const { ctx, updates } = makeContext(async () => ({ conversation: 'original' }))
		const revoke = inbound(
			'revoke-1',
			{
				protocolMessage: {
					type: proto.Message.ProtocolMessage.Type.REVOKE,
					key: { id: targetKey.id, remoteJid: 'me@s.whatsapp.net', fromMe: true }
				}
			},
			1_770_259_300
		)

		await processMessage(revoke, ctx)

		expect(updates).toHaveLength(1)
		expect(updates[0]![0]!.update).toEqual({
			message: null,
			messageStubType: proto.WebMessageInfo.StubType.REVOKE,
			key: revoke.key,
			// R15-R3-02: the verdict the REVOKE was emitted on (a peer's own message in a 1:1 chat).
			revokeAuthorization: { authorized: true, admin: false, basis: 'one-to-one' },
			revokeMessageTimestamp: 1_770_259_300,
			revokeTimestampMs: 1_770_259_300_000
		})
	})

	it('keeps the revoke time when the revoke is replayed from the orphan queue', async () => {
		const { ctx, updates } = makeContext(async () => undefined)
		const orphanQueue = new OrphanQueue(silent)
		const revoke = inbound(
			'revoke-2',
			{
				protocolMessage: {
					type: proto.Message.ProtocolMessage.Type.REVOKE,
					key: { id: targetKey.id, remoteJid: 'me@s.whatsapp.net', fromMe: true }
				}
			},
			1_770_000_500
		)

		await processMessage(revoke, { ...ctx, orphanQueue })
		expect(updates).toHaveLength(0)

		await processMessage(
			{ key: targetKey, message: { conversation: 'late original' }, messageTimestamp: 1_770_000_001 },
			{ ...ctx, orphanQueue }
		)

		expect(updates).toHaveLength(1)
		expect(updates[0]![0]!.update.revokeMessageTimestamp).toBe(1_770_000_500)
		expect(updates[0]![0]!.update.revokeTimestampMs).toBe(1_770_000_500_000)
	})
})

describe('edit update carries sender_timestamp in ms', () => {
	const edit = (timestampMs?: number) =>
		inbound(
			'edit-stanza-1',
			{
				protocolMessage: {
					type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
					key: { id: 'original-1', remoteJid: 'chat@s.whatsapp.net', fromMe: false },
					editedMessage: { conversation: 'edited' },
					...(timestampMs !== undefined ? { timestampMs } : {})
				}
			},
			1_770_000_900
		)

	it('exposes the untruncated ms value and keeps messageTimestamp in seconds', async () => {
		const { ctx, updates } = makeContext(async () => undefined)

		await processMessage(edit(1_770_000_123_456), ctx)

		const update = updates[0]![0]!.update
		expect(update.messageTimestamp).toBe(1_770_000_123)
		expect(update.editSenderTimestampMs).toBe(1_770_000_123_456)
		// edited_timestamp: the edit stanza's own time, used by the edit window.
		expect(update.editMessageTimestamp).toBe(1_770_000_900)
		expect(update.message).toEqual({ editedMessage: { message: { conversation: 'edited' } } })
	})

	it('distinguishes two edits sent within the same second', async () => {
		const { ctx, updates } = makeContext(async () => undefined)

		await processMessage(edit(1_770_000_123_100), ctx)
		await processMessage(edit(1_770_000_123_900), ctx)

		const [first, second] = updates.map(batch => batch[0]!.update)
		expect(first!.messageTimestamp).toBe(second!.messageTimestamp)
		expect(second!.editSenderTimestampMs! - first!.editSenderTimestampMs!).toBe(800)
	})

	it('leaves the field out when the edit has no timestampMs', async () => {
		const { ctx, updates } = makeContext(async () => undefined)

		await processMessage(edit(), ctx)

		const update = updates[0]![0]!.update
		expect(update.messageTimestamp).toBe(1_770_000_900)
		expect('editSenderTimestampMs' in update).toBe(false)
	})
})
