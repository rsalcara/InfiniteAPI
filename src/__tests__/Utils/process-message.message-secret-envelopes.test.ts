import { jest } from '@jest/globals'
import { randomBytes } from 'crypto'
import { EventEmitter } from 'events'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import type {
	AuthenticationCreds,
	BaileysEventEmitter,
	BaileysEventMap,
	CacheStore,
	Contact,
	SignalKeyStoreWithTransaction,
	SignalRepositoryWithLIDStore,
	WAMessage,
	WAMessageKey
} from '../../Types'
import { initAuthCreds } from '../../Utils/auth-utils'
import { aesDecryptGCM, aesEncryptGCM } from '../../Utils/crypto'
import { decryptEncComment, decryptEncReaction, deriveMessageSecretKey } from '../../Utils/message-secret-envelope'
import type { MessageStoreBackend } from '../../Utils/multi-db-sqlite/message-store-backend'
import { OrphanQueue } from '../../Utils/orphan-queue'
import processMessage from '../../Utils/process-message'

const silent = P({ level: 'silent' })
const chat = '120363400000000000@g.us'
const sender = '5511900000000@s.whatsapp.net'
const targetAuthor = '5511800000000@s.whatsapp.net'
const targetMessageKey: WAMessageKey = {
	remoteJid: chat,
	id: 'PARENT-1',
	fromMe: false,
	participant: targetAuthor
}
const parentSecret = randomBytes(32)

type ProcessContext = Parameters<typeof processMessage>[1]
type GetMessage = ProcessContext['getMessage']

const credsWithMe = (): AuthenticationCreds => ({
	...initAuthCreds(),
	me: { id: 'me@s.whatsapp.net' } as Contact
})

const makeContext = (getMessage: GetMessage) => {
	const events = new EventEmitter() as unknown as BaileysEventEmitter
	const upserts: WAMessage[][] = []
	const reactions: BaileysEventMap['messages.reaction'][] = []
	events.on('messages.upsert', upsert => upserts.push(upsert.messages))
	events.on('messages.reaction', reaction => reactions.push(reaction))

	const orphanQueue = new OrphanQueue(silent)
	const ctx: ProcessContext = {
		orphanQueue,
		shouldProcessHistoryMsg: false,
		placeholderResendCache: undefined,
		ev: events,
		creds: credsWithMe(),
		keyStore: {} as unknown as SignalKeyStoreWithTransaction,
		signalRepository: {
			lidMapping: {
				getPNForLID: async (jid: string) => jid,
				getLIDForPN: async (jid: string) => jid,
				getKnownLIDForPN: async (jid: string) => jid
			}
		} as unknown as SignalRepositoryWithLIDStore,
		logger: silent,
		options: {},
		getMessage
	}
	return {
		upserts,
		reactions,
		orphanQueue,
		ctx
	}
}

const inbound = (id: string, message: proto.IMessage): WAMessage => ({
	key: { remoteJid: chat, fromMe: false, id, participant: sender },
	message,
	messageTimestamp: 1770000000
})

const parentMessage = (): WAMessage => ({
	key: targetMessageKey,
	message: {
		conversation: 'the post',
		messageContextInfo: { messageSecret: parentSecret }
	},
	messageTimestamp: 1769999000
})

const encryptedCommentEnvelope = (): proto.Message.IEncCommentMessage => {
	const commentKey = deriveMessageSecretKey(parentSecret, 'Enc Comment', {
		targetAuthorRaw: '5511800000000',
		senderRaw: '5511900000000',
		targetMessageId: 'PARENT-1'
	})
	const commentPlaintext = proto.Message.encode(
		proto.Message.create({
			commentMessage: proto.Message.CommentMessage.create({
				message: proto.Message.create({ conversation: 'Recovered post comment' }),
				targetMessageKey
			})
		})
	).finish()
	return proto.Message.EncCommentMessage.create({
		targetMessageKey,
		...encrypt(commentPlaintext, commentKey)
	})
}

const pdoMessageWithRecoveredChild = (child: proto.Message.IEncCommentMessage): WAMessage => {
	const controller = inbound('pdo-controller', {
		protocolMessage: {
			type: proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE,
			peerDataOperationRequestResponseMessage: {
				peerDataOperationResult: [
					{
						placeholderMessageResendResponse: {
							webMessageInfoBytes: proto.WebMessageInfo.encode({
								key: { remoteJid: chat, fromMe: false, id: 'comment-recovered', participant: sender },
								message: { encCommentMessage: child },
								messageTimestamp: 1770000001
							}).finish()
						}
					}
				]
			}
		}
	})
	// PDO responses are self-only protocol traffic.
	controller.key.fromMe = true
	controller.key.participant = undefined
	return controller
}

const pdoMessageWithRecoveredContent = (
	id: string,
	participant: string | undefined,
	content: proto.IMessage
): WAMessage => {
	const controller = inbound('pdo-controller', {
		protocolMessage: {
			type: proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE,
			peerDataOperationRequestResponseMessage: {
				stanzaId: 'PDO-REQUEST-1',
				peerDataOperationResult: [
					{
						placeholderMessageResendResponse: {
							webMessageInfoBytes: proto.WebMessageInfo.encode({
								key: { remoteJid: chat, fromMe: false, id, participant },
								message: content,
								messageTimestamp: 1770000001
							}).finish()
						}
					}
				]
			}
		}
	})
	// PDO responses are self-only protocol traffic.
	controller.key.fromMe = true
	controller.key.participant = undefined
	return controller
}

describe('processMessage — encrypted CAG comments and reactions', () => {
	it('queues an encrypted comment when the parent post has not arrived, then uses the arriving parent to replay', async () => {
		const getMessage = jest.fn<GetMessage>()
		getMessage.mockResolvedValueOnce(undefined).mockResolvedValueOnce(parentMessage().message!)
		const { ctx, upserts, orphanQueue } = makeContext(getMessage)

		const commentKey = deriveMessageSecretKey(parentSecret, 'Enc Comment', {
			targetAuthorRaw: '5511800000000',
			senderRaw: '5511900000000',
			targetMessageId: 'PARENT-1'
		})
		const commentPlaintext = proto.Message.encode(
			proto.Message.create({
				commentMessage: proto.Message.CommentMessage.create({
					message: proto.Message.create({ conversation: 'Great post!' }),
					targetMessageKey
				})
			})
		).finish()
		const encCommentMessage = proto.Message.EncCommentMessage.create({
			targetMessageKey,
			...encrypt(commentPlaintext, commentKey)
		})

		const comment = inbound('comment-1', { encCommentMessage })
		await processMessage(comment, { ...ctx })
		expect(upserts).toHaveLength(0)
		expect(orphanQueue.drain(targetMessageKey)).toHaveLength(1)

		// Restore the queue entry and process the post that arrived late.
		orphanQueue.enqueue(targetMessageKey, 'comment', comment)
		const post = parentMessage()
		post.key = { ...post.key, id: 'PARENT-1' }
		await processMessage(post, { ...ctx })

		expect(upserts).toHaveLength(1)
		// The arriving parent's message content must be passed to replay; a normal
		// consumer-backed getMessage() may not observe it until processing returns.
		expect(getMessage).toHaveBeenCalledTimes(1)
		const child = upserts[0]?.[0]
		expect(child?.key.id).toBe('comment-1')
		expect(child?.message?.encCommentMessage).toBeNull()
		expect(child?.message?.commentMessage?.message?.conversation).toBe('Great post!')
		expect(orphanQueue.drain(targetMessageKey)).toHaveLength(0)
	})

	it('decrypts an encrypted reaction immediately when the parent post is known', async () => {
		const getMessage = jest.fn<GetMessage>()
		getMessage.mockResolvedValue(parentMessage().message!)
		const { ctx, reactions } = makeContext(getMessage)

		const key = deriveMessageSecretKey(parentSecret, 'Enc Reaction', {
			targetAuthorRaw: '5511800000000',
			senderRaw: '5511900000000',
			targetMessageId: 'PARENT-1'
		})
		const plaintext = proto.Message.ReactionMessage.encode(
			proto.Message.ReactionMessage.create({ text: '🔥' })
		).finish()
		const encReactionMessage = proto.Message.EncReactionMessage.create({
			targetMessageKey,
			...encrypt(plaintext, key)
		})

		await processMessage(inbound('reaction-1', { encReactionMessage }), { ...ctx })

		expect(reactions).toHaveLength(1)
		expect(reactions[0]?.[0]?.reaction.text).toBe('🔥')
		expect(reactions[0]?.[0]?.key.id).toBe('PARENT-1')
	})

	it('hydrates an encrypted CAG comment recovered through PDO before emitting it', async () => {
		const getMessage = jest.fn<GetMessage>()
		getMessage.mockResolvedValue(parentMessage().message!)
		const { ctx, upserts } = makeContext(getMessage)

		await processMessage(pdoMessageWithRecoveredChild(encryptedCommentEnvelope()), { ...ctx })

		expect(upserts).toHaveLength(1)
		expect(upserts[0]?.[0]?.key.id).toBe('comment-recovered')
		expect(upserts[0]?.[0]?.message?.encCommentMessage).toBeNull()
		expect(upserts[0]?.[0]?.message?.commentMessage?.message?.conversation).toBe('Recovered post comment')
	})

	it('does not emit ciphertext when PDO recovers a CAG child before its parent', async () => {
		const getMessage = jest.fn<GetMessage>()
		getMessage.mockResolvedValue(undefined)
		const { ctx, upserts, orphanQueue } = makeContext(getMessage)

		await processMessage(pdoMessageWithRecoveredChild(encryptedCommentEnvelope()), { ...ctx })

		expect(upserts).toHaveLength(0)
		expect(orphanQueue.drain(targetMessageKey)).toHaveLength(1)
	})

	it('does not apply PDO request metadata when the response names another sender', async () => {
		const getMessage = jest.fn<GetMessage>()
		getMessage.mockResolvedValue(undefined)
		const { ctx, upserts } = makeContext(getMessage)
		const cached = new Map<string, unknown>([
			[
				'PDO-REQUEST-1',
				{
					key: { ...targetMessageKey, id: 'same-client-id', participant: sender },
					pushName: 'wrong request'
				}
			]
		])
		ctx.placeholderResendCache = {
			get: async (key: string) => cached.get(key),
			set: async (key: string, value: unknown) => {
				cached.set(key, value)
			},
			del: async (key: string) => {
				cached.delete(key)
			}
		} as unknown as CacheStore

		await processMessage(
			pdoMessageWithRecoveredContent('same-client-id', undefined, { conversation: 'from another sender' }),
			{ ...ctx }
		)

		expect(upserts).toHaveLength(1)
		expect(upserts[0]?.[0]?.key.participant).toBeNull()
		expect(upserts[0]?.[0]?.pushName).toBeNull()
		expect(upserts[0]?.[0]?.message?.conversation).toBe('from another sender')
	})

	it('persists a decrypted CAG comment own outer message secret in the message mirror', async () => {
		const ownSecret = randomBytes(32)
		const getMessage = jest.fn<GetMessage>()
		getMessage.mockResolvedValue(parentMessage().message!)
		const { ctx } = makeContext(getMessage)
		const recordMessage = jest.fn<MessageStoreBackend['recordMessage']>(() => 42)
		ctx.messageStoreBackend = { recordMessage } as unknown as MessageStoreBackend

		const message = inbound('comment-own-secret', { encCommentMessage: encryptedCommentEnvelope() })
		message.messageSecret = ownSecret
		await processMessage(message, { ...ctx })

		expect(recordMessage).toHaveBeenCalledTimes(1)
		expect(recordMessage.mock.calls[0]?.[0]?.messageSecret).toEqual(ownSecret)
	})

	it('normalizes a decrypted reaction key even when the wire target is sparse', async () => {
		const getMessage = jest.fn<GetMessage>()
		getMessage.mockResolvedValue(parentMessage().message!)
		const { ctx, reactions } = makeContext(getMessage)

		const key = deriveMessageSecretKey(parentSecret, 'Enc Reaction', {
			targetAuthorRaw: '5511800000000',
			senderRaw: '5511900000000',
			targetMessageId: 'PARENT-1'
		})
		const plaintext = proto.Message.ReactionMessage.encode(
			proto.Message.ReactionMessage.create({ text: '🔥' })
		).finish()
		const encReactionMessage = proto.Message.EncReactionMessage.create({
			targetMessageKey: { id: 'PARENT-1', participant: targetAuthor },
			...encrypt(plaintext, key)
		})

		await processMessage(inbound('reaction-2', { encReactionMessage }), { ...ctx })

		expect(reactions[0]?.[0]?.key).toEqual(
			expect.objectContaining({ remoteJid: chat, id: 'PARENT-1', participant: targetAuthor, fromMe: false })
		)
	})

	it('isolates identity-resolution failures without disrupting processing', async () => {
		const getMessage = jest.fn<GetMessage>()
		getMessage.mockResolvedValue(parentMessage().message!)
		const { ctx, upserts } = makeContext(getMessage)
		ctx.signalRepository.lidMapping.getPNForLID = jest.fn(async () => {
			throw new Error('mapping unavailable')
		})

		const key = deriveMessageSecretKey(parentSecret, 'Enc Comment', {
			targetAuthorRaw: '5511800000000',
			senderRaw: '5511900000000',
			targetMessageId: 'PARENT-1'
		})
		const commentBytes = proto.Message.encode(
			proto.Message.create({
				commentMessage: proto.Message.CommentMessage.create({
					message: proto.Message.create({ conversation: 'Great post!' }),
					targetMessageKey
				})
			})
		).finish()
		const envelope = proto.Message.EncCommentMessage.create({
			targetMessageKey,
			...encrypt(commentBytes, key)
		})
		const message = inbound('comment-3', {
			encCommentMessage: envelope
		})
		message.key.participant = '5511900000000@lid'

		await expect(processMessage(message, { ...ctx })).resolves.toBeUndefined()
		expect(upserts).toHaveLength(0)
	})
})

describe('message-secret-envelope framing', () => {
	it('keeps comments as E2E.Message and reactions as bare ReactionMessage', () => {
		const key = deriveMessageSecretKey(parentSecret, 'Enc Comment', {
			targetAuthorRaw: '5511800000000',
			senderRaw: '5511900000000',
			targetMessageId: 'PARENT-1'
		})
		const iv = randomBytes(12)
		const commentBytes = proto.Message.encode(
			proto.Message.create({
				commentMessage: proto.Message.CommentMessage.create({
					message: proto.Message.create({ conversation: 'hi' }),
					targetMessageKey
				})
			})
		).finish()
		const comment = decryptEncComment(
			proto.Message.EncCommentMessage.create({ ...encrypt(commentBytes, key, iv) }),
			key
		)
		expect(comment.message?.conversation).toBe('hi')

		const reactionBytes = proto.Message.ReactionMessage.encode(
			proto.Message.ReactionMessage.create({ text: '👍' })
		).finish()
		const reaction = decryptEncReaction(
			proto.Message.EncReactionMessage.create({ ...encrypt(reactionBytes, key, randomBytes(12)) }),
			key
		)
		expect(reaction.text).toBe('👍')
		expect(aesDecryptGCM).toBeDefined()
	})
})

function encrypt(plaintext: Uint8Array, key: Uint8Array, iv = randomBytes(12)) {
	return { encPayload: aesEncryptGCM(plaintext, key, iv, new Uint8Array(0)), encIv: iv }
}
