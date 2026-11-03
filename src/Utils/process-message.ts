/* eslint-disable @typescript-eslint/no-unused-vars */
import { Boom } from '@hapi/boom'
import Long from 'long'
import { proto } from '../../WAProto/index.js'
import type { LIDMappingStore } from '../Signal/lid-mapping'
import type {
	AuthenticationCreds,
	BaileysEventEmitter,
	CacheStore,
	Chat,
	GroupMetadata,
	GroupParticipant,
	LIDMapping,
	MessageAdmissionInfo,
	ParticipantAction,
	PlaceholderMessageData,
	RequestJoinAction,
	RequestJoinMethod,
	RevokeAuthorization,
	SignalKeyStoreWithTransaction,
	SignalRepositoryWithLIDStore,
	SocketConfig,
	WAMessage,
	WAMessageKey
} from '../Types'
import { WAMessageStubType } from '../Types'
import { getContentType, normalizeMessageContent } from '../Utils/messages'
import {
	areJidsSameUser,
	isAnyLidUser,
	isAnyPnUser,
	isHostedLidUser,
	isHostedPnUser,
	isJidBroadcast,
	isJidGroup,
	isJidMetaAI,
	isJidNewsletter,
	isJidStatusBroadcast,
	isLidUser,
	jidDecode,
	jidEncode,
	jidNormalizedUser
} from '../WABinary'
import { endLocationSharesThroughQueue } from './multi-db-sqlite/location-backend'
import { hostedChatCounterpart, MessageKeptDeletedError } from './multi-db-sqlite/message-store-backend'
import { deliverPeerNonce, parsePeerNonceFetchResult } from './canonical-credentials'
import { CONTACT_MUTATION_COLLECTION } from './companion-contact-auto-healer'
import {
	CONTACT_REFRESH_MAX_COVERED_IDS,
	extractContactRefreshReply,
	reconcileContactRefresh,
	replyFactsForPending
} from './contact-refresh'
import { aesDecryptGCM, hmacSign, sha256 } from './crypto'
import { getKeyAuthor, toNumber } from './generics'
import { downloadAndProcessHistorySyncNotification } from './history'
import {
	AdaptiveHistoryBatchController,
	type DurableHistorySyncCoordinator,
	type ProcessedHistorySync
} from './history-sync-coordinator'
import type { ILogger } from './logger'
import {
	decryptEncComment,
	decryptEncReaction,
	deriveMessageSecretKey,
	requireRawUser
} from './message-secret-envelope'
import { classifyMessageWithoutAuthorDevice } from './message-sender-source'
import {
	ANDROID_MESSAGE_TYPE,
	ANDROID_VIEW_ONCE_STATE,
	type AppStateBackend,
	type ContactRefreshBackend,
	isAndroidViewOnceMessageType,
	LOCATION_OPEN_ENDED_EXPIRES_MS,
	type LocationBackend,
	mapMessageToAndroidType,
	mapWebMessageStatusToAndroid,
	type MessageAddOnBackend,
	type MessageMediaBackend,
	type MessageStoreBackend,
	PEER_MESSAGE_TYPE_APP_STATE_SYNC_KEY_SHARE,
	type ReceiptBackend,
	type RecordMessageInput,
	type RecordRevokeInput,
	type RecordRevokeResult,
	type StatusBackend,
	UI_ELEMENT_TYPE
} from './multi-db-sqlite'
import { isNativeBotUserJid } from './native-group-recipient-count'
import { type OrphanEntry, OrphanQueue } from './orphan-queue'
import { isSamePlaceholderRecovery } from './pdo-recovery'
import { metrics, recordHistorySyncMessages } from './prometheus-metrics.js'
import { restoreTcTokensFromHistory } from './tc-token-utils'

type ProcessMessageContext = {
	shouldProcessHistoryMsg: boolean
	placeholderResendCache?: CacheStore
	creds: AuthenticationCreds
	keyStore: SignalKeyStoreWithTransaction
	ev: BaileysEventEmitter
	logger?: ILogger
	options: RequestInit
	signalRepository: SignalRepositoryWithLIDStore
	getMessage: SocketConfig['getMessage']
	/** Consumer admission hook; replayed message-secret children are admitted
	 * (phase `ready`) before they are emitted. */
	admitMessage?: SocketConfig['admitMessage']
	/** Optional — holding pen for REVOKE/event-response whose parent message
	 * hasn't arrived yet. Omitting it keeps today's behavior (no queueing);
	 * `chats.ts` wires a real instance in production. */
	orphanQueue?: OrphanQueue
	/** Optional sync.db mirror (collection_versions/syncd_mutations/peer_messages). */
	appStateBackend?: AppStateBackend
	/** Optional wa.db contact-refresh mirror (pending requests + patch log). */
	contactRefreshBackend?: ContactRefreshBackend
	/** Optional location.db mirror (location_cache/location_sharer). */
	locationBackend?: LocationBackend
	/** Optional status.db mirror (status/status_info). */
	statusBackend?: StatusBackend
	/** Optional msgstore.db mirror — real message store (message/chat/revoke). */
	messageStoreBackend?: MessageStoreBackend
	/** Optional msgstore.db receipt holding-pen replayer. */
	receiptBackend?: ReceiptBackend
	/** Optional msgstore.db mirror — media metadata (message_media/message_thumbnail/audio_data). */
	mediaBackend?: MessageMediaBackend
	/** Optional msgstore.db mirror — reactions/polls/locations/vcards attached to a message. */
	addOnBackend?: MessageAddOnBackend
	/** Durable admission path. Enqueue returns after persistence; processing runs off the live-message path. */
	historySyncCoordinator?: Pick<DurableHistorySyncCoordinator, 'enqueue'>
	/** Marks compatibility-path completion after synchronous history apply succeeds. */
	onHistorySyncCommitted?: (notification: proto.Message.IHistorySyncNotification) => void
	/** Official durable App State syncd-key request/share lifecycle. */
	onAppStateSyncKeyRequest?: (senderJid: string, request: proto.Message.IAppStateSyncKeyRequest) => Promise<void>
	onAppStateSyncKeyShare?: (
		senderJid: string,
		share: proto.Message.IAppStateSyncKeyShare
	) => Promise<string | undefined>
}

// The public message key is normalized before it reaches processMessage, which
// deliberately removes device suffixes. App State peer authorization needs the
// exact stanza author, so retain it out-of-band without leaking an internal
// transport field through messages.upsert.
const rawProtocolSenders = new WeakMap<WAMessage, string>()

export const rememberRawProtocolSender = (message: WAMessage, senderJid: string): void => {
	if (senderJid) rawProtocolSenders.set(message, senderJid)
}

// The group fan-out in messages-send knows the participant list; by the time
// the sent message echoes through processMessage that context is gone. Carry
// the app's add-msg recipient_count (participants including me − 1, X/A7L.java)
// on the relayed content object — the same out-of-band pattern as
// rawProtocolSenders. A missed lookup leaves recipient_count NULL, which just
// disables aggregate promotion for that message (R6).
const relayedRecipientCounts = new WeakMap<proto.IMessage, number>()

export const rememberRelayedRecipientCount = (content: proto.IMessage, recipientCount: number): void => {
	relayedRecipientCounts.set(content, recipientCount)
}

export const takeRelayedRecipientCount = (content: proto.IMessage | null | undefined): number | null =>
	(content && relayedRecipientCounts.get(content)) ?? null

/**
 * Persist history-sync messages into the same typed message/chat tables used
 * by live traffic. History events remain available to consumers, but the
 * relational store no longer stays nearly empty after a successful bootstrap.
 */
const HISTORY_MIRROR_BATCH_SIZE = 50

const yieldHistoryMirror = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

const assertHistoryApplyActive = (signal?: AbortSignal): void => {
	if (signal?.aborted) throw new Error('history sync apply interrupted by socket teardown')
}

/** Admission context of a child queued as `pending-envelope`, reused when its
 * parent arrives and the plaintext replay is admitted as `ready`. In memory,
 * like the orphan queue that holds the child itself. */
const pendingEnvelopeAdmissions = new WeakMap<WAMessage, MessageAdmissionInfo>()

export const rememberPendingEnvelopeAdmission = (message: WAMessage, info: MessageAdmissionInfo): void => {
	pendingEnvelopeAdmissions.set(message, info)
}

export type MessageSecretEnvelopeOutcome =
	/** not a message-secret envelope */
	| 'none'
	/** decrypted in place; ready for normal processing */
	| 'hydrated'
	/** parent missing; the child waits in the orphan queue */
	| 'queued'
	/** malformed, undecryptable or unqueueable; never emitted */
	| 'dropped'

export type MessageSecretEnvelopeProcessContext = Pick<
	ProcessMessageContext,
	'creds' | 'logger' | 'signalRepository' | 'getMessage' | 'orphanQueue'
>

/**
 * CAG comments and reactions arrive in a message-secret envelope. Resolve the
 * parent and decrypt in place before the caller exposes `messages.upsert`, so
 * consumers receive the official plaintext child (`commentMessage` or
 * `reactionMessage`) instead of opaque ciphertext. Missing parents are queued,
 * never dropped.
 *
 * Returns true when the caller must suppress normal processing (missing parent,
 * malformed envelope, or an isolated decryption failure); false when the message
 * is either not an envelope or has been hydrated and is ready for normal
 * processing. `parentCandidate` lets the arriving parent replay its own queued
 * children even when a consumer-backed `getMessage` cannot yet observe it.
 */
export const hydrateMessageSecretEnvelope = async (
	targetMessage: WAMessage,
	processContext: MessageSecretEnvelopeProcessContext,
	parentCandidate?: proto.IMessage
): Promise<boolean> => {
	const outcome = await hydrateMessageSecretEnvelopeOutcome(targetMessage, processContext, parentCandidate)
	return outcome === 'queued' || outcome === 'dropped'
}

/** Same as `hydrateMessageSecretEnvelope`, telling a queued child apart from a dropped one. */
export const hydrateMessageSecretEnvelopeOutcome = async (
	targetMessage: WAMessage,
	processContext: MessageSecretEnvelopeProcessContext,
	parentCandidate?: proto.IMessage
): Promise<MessageSecretEnvelopeOutcome> => {
	const { creds, logger, signalRepository, getMessage, orphanQueue } = processContext
	const rawContent = targetMessage.message
	const encComment = rawContent?.encCommentMessage
	const encReaction = rawContent?.encReactionMessage
	if (!encComment && !encReaction) return 'none'

	const meUser = creds.me
	if (!meUser) {
		logger?.warn({ messageKey: targetMessage.key }, 'processMessage: creds.me not set, skipping encrypted envelope')
		return 'dropped'
	}

	try {
		const envelope = encComment || encReaction
		const target = envelope?.targetMessageKey
		if (!target?.id) {
			logger?.warn(
				{ messageKey: targetMessage.key },
				'processMessage: encrypted message-secret envelope has no target key'
			)
			return 'dropped'
		}

		const chatJid = jidNormalizedUser(targetMessage.key.remoteJid!)
		const parentParticipant = target.participant || targetMessage.key.participant
		const parentFromMe =
			areJidsSameUser(parentParticipant || chatJid, meUser.id) ||
			(!!meUser.lid && areJidsSameUser(parentParticipant || chatJid, meUser.lid))
		const parentKey: WAMessageKey = {
			...target,
			remoteJid: chatJid,
			participant: parentParticipant,
			fromMe: parentFromMe
		}
		const parent = parentCandidate || (await getMessage(parentKey))
		const parentSecret = parent?.messageContextInfo?.messageSecret
		if (!parent || !parentSecret) {
			if (orphanQueue) {
				orphanQueue.enqueue(parentKey, encComment ? 'comment' : 'reaction', targetMessage)
				logger?.debug(
					{ parentKey },
					'processMessage: encrypted comment/reaction parent not found yet, queued as orphan'
				)
				return 'queued'
			}

			logger?.warn({ parentKey }, 'encrypted comment/reaction parent not found and no orphan queue configured')
			return 'dropped'
		}

		const resolveCryptoJid = async (jid: string | null | undefined, fallback: string): Promise<string> => {
			const selectedInput = jid || fallback
			if (!selectedInput) throw new Boom('Could not resolve message-secret identity')
			const normalized = jidNormalizedUser(selectedInput)
			if (!isAnyLidUser(normalized)) return normalized
			const pn = await signalRepository.lidMapping.getPNForLID(normalized)
			const selected = pn || normalized
			if (!selected) throw new Boom('Could not resolve message-secret identity')
			return jidNormalizedUser(selected)
		}

		const targetAuthorJid = await resolveCryptoJid(
			parentFromMe ? meUser.id : parentKey.participant || undefined,
			parentFromMe ? meUser.id : targetMessage.key.participant || chatJid
		)
		const senderJid = await resolveCryptoJid(
			targetMessage.key.fromMe ? meUser.id : targetMessage.key.participant || undefined,
			meUser.id
		)
		const targetMessageId = target.id
		if (!targetMessageId) throw new Boom('Encrypted envelope has no target message ID')
		const key = deriveMessageSecretKey(parentSecret, encComment ? 'Enc Comment' : 'Enc Reaction', {
			targetAuthorRaw: requireRawUser(targetAuthorJid),
			senderRaw: requireRawUser(senderJid),
			targetMessageId
		})

		if (encComment) {
			const commentMessage = decryptEncComment(encComment, key)
			targetMessage.message = proto.Message.create({ commentMessage })
		} else if (encReaction) {
			const reactionMessage = decryptEncReaction(encReaction, key)
			// Android clears ReactionMessage.key on the wire and carries the target
			// once on the envelope. Downstream reaction handling needs the complete,
			// normalized key, not the sparse wire key.
			reactionMessage.key = parentKey
			targetMessage.message = proto.Message.create({ reactionMessage })
		}

		return 'hydrated'
	} catch (err) {
		logger?.warn({ err, messageKey: targetMessage.key }, 'failed to hydrate encrypted CAG envelope')
		return 'dropped'
	}
}

export const isUnavailableViewOnceMessage = (message: WAMessage): boolean => {
	if (getContentType(normalizeMessageContent(message.message))) return false

	const hasSerializedPlaceholder =
		Array.isArray(message.messageStubParameters) && message.messageStubParameters.includes('view_once_unavailable')
	return !!message.key?.isViewOnce || hasSerializedPlaceholder
}

/**
 * Resolve the secret that must survive in a message mirror.
 *
 * Most messages carry `messageContextInfo` inside their regular content. CAG
 * comments are the exception: after `hydrateMessageSecretEnvelope` unwraps
 * `encCommentMessage`, the comment's *own* secret remains on the outer
 * `WebMessageInfo.messageSecret`. Prefer the content-local secret, but fall
 * back to that outer value so a future encrypted reaction is decryptable.
 */
export const getMessageSecretForStorage = (message: WAMessage, content: proto.IMessage | undefined): Buffer | null => {
	const secret = content?.messageContextInfo?.messageSecret ?? message.messageSecret

	return secret ? Buffer.from(secret) : null
}

const mapStickerPackToMirror = (
	pack: proto.Message.IStickerPackMessage | null | undefined
): NonNullable<RecordMessageInput['stickerPack']> | null => {
	if (!pack) return null

	return {
		// Generated protobuf strings default to empty in the official client.
		// The three matching Android columns are NOT NULL, so preserve that
		// behavior instead of dropping a structurally valid pack.
		stickerPackId: pack.stickerPackId ?? '',
		trayIconFileName: pack.trayIconFileName ?? '',
		packName: pack.name ?? '',
		packDescription: pack.packDescription ?? '',
		publisher: pack.publisher ?? '',
		imageDataHash: pack.imageDataHash ?? '',
		stickerPackSize:
			pack.stickerPackSize === null || pack.stickerPackSize === undefined ? null : toNumber(pack.stickerPackSize),
		stickerPackOrigin: pack.stickerPackOrigin ?? 0,
		fileLength: pack.fileLength === null || pack.fileLength === undefined ? null : toNumber(pack.fileLength),
		mediaKey: pack.mediaKey ? Buffer.from(pack.mediaKey) : null,
		// Android's FMessage mapper converts the protobuf seconds value to
		// milliseconds before message_media persistence.
		mediaKeyTimestamp:
			pack.mediaKeyTimestamp === null || pack.mediaKeyTimestamp === undefined
				? null
				: toNumber(pack.mediaKeyTimestamp) * 1000,
		directPath: pack.directPath ?? null,
		fileSha256: pack.fileSha256 ? Buffer.from(pack.fileSha256) : null,
		fileEncSha256: pack.fileEncSha256 ? Buffer.from(pack.fileEncSha256) : null,
		stickers: (pack.stickers ?? []).map(sticker => ({
			fileName: sticker.fileName ?? '',
			isAnimated: !!sticker.isAnimated,
			// Official mapper joins the repeated protobuf field with ", ".
			emojis: (sticker.emojis ?? []).join(', '),
			accessibilityLabel: sticker.accessibilityLabel ?? '',
			isLottie: !!sticker.isLottie,
			mimetype: sticker.mimetype ?? ''
		}))
	}
}

export const mirrorHistoryMessagesToStore = async (
	messages: WAMessage[],
	messageStoreBackend: MessageStoreBackend,
	logger?: ILogger,
	batchController = new AdaptiveHistoryBatchController(HISTORY_MIRROR_BATCH_SIZE),
	signal?: AbortSignal
): Promise<{ stored: number; failed: number; keptDeleted: number }> => {
	let stored = 0
	let failed = 0
	// Inputs the mirror deliberately keeps deleted (explicit delete tombstone or
	// revoked row): neither stored nor failed, but counted so the skip is visible.
	let keptDeleted = 0
	const inputs: RecordMessageInput[] = []

	for (const message of messages) {
		const remoteJid = message.key?.remoteJid
		const keyId = message.key?.id
		const content = normalizeMessageContent(message.message)
		const isUnavailableViewOnce = isUnavailableViewOnceMessage(message)
		if (!remoteJid || !keyId || (!content && !isUnavailableViewOnce)) continue

		try {
			const timestamp = toNumber(message.messageTimestamp ?? 0)
			const senderJid = message.key.fromMe
				? null
				: jidNormalizedUser(message.key.participant || message.key.remoteJid || '')
			const androidMessageType = mapMessageToAndroidType(message.message)
			const isViewOnce = isUnavailableViewOnce || isAndroidViewOnceMessageType(androidMessageType)
			// The app's history parser leaves an own message without a server clock
			// (its range clock is then the timestamp), except a poll-add-option
			// message at SERVER_ACK or later, which takes the primary's
			// messageC2STimestamp (consumer 2.26.42.2 C30292Dad.java:84-106; the
			// generic parse hook is empty, smali_classes8/X/EtA.2.smali:241-246).
			const c2sMs =
				message.key.fromMe &&
				content?.pollAddOptionMessage &&
				(message.status ?? proto.WebMessageInfo.Status.PENDING) >= proto.WebMessageInfo.Status.SERVER_ACK
					? toNumber(message.messageC2STimestamp ?? 0) * 1000
					: 0
			inputs.push({
				chatJid: jidNormalizedUser(getChatId(message.key)),
				fromMe: !!message.key.fromMe,
				keyId,
				senderJid,
				// Web ERROR=0 has no lossless Android status equivalent. Preserve
				// NULL instead of silently upgrading a failed own message to ACK=4.
				status:
					message.status === proto.WebMessageInfo.Status.ERROR
						? null
						: (mapWebMessageStatusToAndroid(message.status) ?? (message.key.fromMe ? 4 : 0)),
				timestamp,
				nativeTimestampMs: timestamp * 1000,
				// The companion history counter, in the chunk's order (the app inserts
				// a chunk's messages in their listed order, C32874EeZ.java:174-214).
				nativeSortProducer: 'companion-history',
				...(c2sMs > 0 ? { receiptServerTimestampMs: c2sMs } : {}),
				...(message.starred !== null && message.starred !== undefined ? { starred: message.starred } : {}),
				receivedTimestamp: timestamp > 0 ? timestamp * 1000 : null,
				messageType: androidMessageType,
				textData: content?.extendedTextMessage?.text ?? content?.conversation ?? null,
				viewMode: isViewOnce ? 0 : null,
				viewOnceState: isViewOnce ? ANDROID_VIEW_ONCE_STATE.UNOPENED : null,
				authorDeviceJid: senderJid,
				messageSecret: getMessageSecretForStorage(message, content),
				album: content?.albumMessage
					? {
							expectedImageCount: content.albumMessage.expectedImageCount ?? 0,
							expectedVideoCount: content.albumMessage.expectedVideoCount ?? 0
						}
					: null,
				stickerPack: mapStickerPackToMirror(content?.stickerPackMessage),
				incrementUnread: false
			})
		} catch (err) {
			failed++
			logger?.warn({ err, messageId: keyId, chatJid: remoteJid }, 'multi-db-sqlite: history message mirror failed')
		}
	}

	const persistBatch = async (batch: readonly RecordMessageInput[]): Promise<void> => {
		try {
			const rowIds = messageStoreBackend.recordMessages(batch)
			const recorded = rowIds.filter(rowId => rowId !== null).length
			stored += recorded
			keptDeleted += rowIds.length - recorded
		} catch (err) {
			// A batch is atomic. Split only the failed batch until the malformed
			// row is isolated, preserving best-effort history import without
			// reverting successfully validated neighbouring rows.
			if (batch.length > 1) {
				const midpoint = Math.ceil(batch.length / 2)
				await persistBatch(batch.slice(0, midpoint))
				await persistBatch(batch.slice(midpoint))
				return
			}

			failed++
			const input = batch[0]
			logger?.warn(
				{ err, messageId: input?.keyId, chatJid: input?.chatJid },
				'multi-db-sqlite: history message mirror failed'
			)
		}
	}

	for (let offset = 0; offset < inputs.length; ) {
		assertHistoryApplyActive(signal)
		const batchSize = batchController.current()
		const startedAt = Date.now()
		await persistBatch(inputs.slice(offset, offset + batchSize))
		batchController.record(Date.now() - startedAt)
		offset += batchSize
		// The official Android client executes history chunks in background
		// workers. Node has one event loop, so yield between bounded commits to
		// keep Noise frames, keepalive and close callbacks responsive.
		await yieldHistoryMirror()
	}

	assertHistoryApplyActive(signal)

	return { stored, failed, keptDeleted }
}

/** Applies one decoded chunk. The durable coordinator checkpoints only after this resolves. */
export const applyProcessedHistorySync = async (
	data: ProcessedHistorySync,
	context: Pick<ProcessMessageContext, 'signalRepository' | 'keyStore' | 'logger' | 'messageStoreBackend'>,
	batchController?: AdaptiveHistoryBatchController,
	strictPersistence = true,
	signal?: AbortSignal
): Promise<void> => {
	const { keyStore, messageStoreBackend, signalRepository, logger } = context
	assertHistoryApplyActive(signal)
	if (data.lidPnMappings?.length) {
		let result: Awaited<ReturnType<typeof signalRepository.lidMapping.storeLIDPNMappings>> | undefined
		try {
			result = await signalRepository.lidMapping.storeLIDPNMappings(data.lidPnMappings)
		} catch (error) {
			if (strictPersistence) throw error
			logger?.warn({ error }, 'Failed to store LID-PN mappings from history sync')
		}

		if (result) {
			logger?.debug(
				{ stored: result.stored, skipped: result.skipped, errors: result.errors },
				'stored LID-PN mappings from history sync'
			)
			if (strictPersistence && result.errors > 0) {
				throw new Error(`history sync LID mapping persistence failed for ${result.errors} row(s)`)
			}

			if (result.stored > 0) {
				logger?.info({ stored: result.stored }, 'fallback LID mappings are now available from history sync')
			}
		}
	}

	assertHistoryApplyActive(signal)
	if (data.tcTokens?.length) {
		try {
			const result = await restoreTcTokensFromHistory({
				entries: data.tcTokens,
				keys: keyStore,
				resolvers: {
					// Local lookup only (audit R8): the history's own LID-PN mappings
					// were committed just above. An unknown pair keeps the token under
					// its PN, which readers still find via the (LID, PN) alias set.
					getLIDForPN: signalRepository.lidMapping.getKnownLIDForPN.bind(signalRepository.lidMapping),
					getPNForLID: signalRepository.lidMapping.getPNForLID.bind(signalRepository.lidMapping)
				}
			})
			logger?.debug(result, 'restored trusted-contact token state from history sync')
		} catch (error) {
			if (strictPersistence) throw error
			logger?.warn({ error }, 'history sync TcToken restore failed; continuing best-effort for custom auth')
		}
	}

	assertHistoryApplyActive(signal)
	if (messageStoreBackend && data.messages?.length) {
		const result = await mirrorHistoryMessagesToStore(
			data.messages,
			messageStoreBackend,
			logger,
			batchController,
			signal
		)
		logger?.info(
			{ input: data.messages.length, stored: result.stored, failed: result.failed, keptDeleted: result.keptDeleted },
			'multi-db-sqlite: history messages mirrored'
		)
		if (strictPersistence && result.failed > 0) {
			throw new Error(`history sync message persistence failed for ${result.failed} row(s)`)
		}
	}

	assertHistoryApplyActive(signal)
	// Runs after the msgstore mirror so the local store keeps the wire keys.
	if (data.messages?.length) {
		await normalizeHistoryMessageJids(data.messages, signalRepository, logger, signal)
	}

	await fillHistoryIdentityAliases(data, signalRepository, logger)
	assertHistoryApplyActive(signal)
}

/**
 * Gives the chunk's chats and contacts the PN of a LID-only identity, from the
 * pairs committed above, WITHOUT changing their `id` (the wire identity):
 * `Conversation.pnJid`/`lidJid` and `Contact.phoneNumber` are the proto's own
 * alias fields. A LID with no known pair is left untouched.
 */
export const fillHistoryIdentityAliases = async (
	data: ProcessedHistorySync,
	signalRepository: SignalRepositoryWithLIDStore,
	logger?: ILogger
): Promise<void> => {
	const resolve = async (jid: string | null | undefined) => {
		if (!jid || !isAnyLidUser(jid)) return undefined
		try {
			const pn = await signalRepository.lidMapping.getPNForLID(jid)
			return pn ? jidNormalizedUser(pn) || undefined : undefined
		} catch (error) {
			logger?.debug({ error, jid }, 'history alias lookup failed; leaving the LID')
			return undefined
		}
	}

	for (const chat of data.chats ?? []) {
		const chatId = chat.id ?? undefined
		if (chat.pnJid || !chatId || !isAnyLidUser(chatId)) continue
		const pn = await resolve(chatId)
		if (pn) {
			chat.pnJid = pn
			chat.lidJid ??= jidNormalizedUser(chatId)
		}
	}

	for (const contact of data.contacts ?? []) {
		if (contact.phoneNumber) continue
		const pn = await resolve(contact.lid ?? contact.id)
		if (pn) contact.phoneNumber = pn
	}
}

/**
 * History adapter: rewrites LID-addressed history keys to PN and keeps the LID
 * in the matching *Alt field (one chat, both identities, like W4B's
 * chat.jid_row_id (PN) + account_jid_row_id (LID)). W4B applies
 * `phoneNumberToLidMappings` before importing a chunk's messages
 * (X/C209309Mn.java:317 → C17810lJ.A0C), so the chunk's own pairs are already
 * committed when this runs. An unresolved LID is kept.
 *
 * The LIVE path does not share this alias contract: normalizeMessageJids may
 * leave remoteJid/remoteJidAlt both PN, and several readers (getKeyAuthor,
 * pdo-recovery) take the alt first, so changing it is a separate, versioned
 * decision. Live pairs reach consumers through `lid-mapping.committed`.
 */
export const normalizeHistoryMessageJids = async (
	messages: WAMessage[],
	signalRepository: SignalRepositoryWithLIDStore,
	logger?: ILogger,
	signal?: AbortSignal
): Promise<void> => {
	const lidOf = (...jids: Array<string | null | undefined>) => jids.find(jid => !!jid && isAnyLidUser(jid)) || undefined
	for (let index = 0; index < messages.length; index++) {
		const key = messages[index]!.key
		// Capture the LID from either orientation BEFORE normalizing: a key that is
		// LID + PN alt would otherwise end PN/PN, and a replay of an already
		// normalized group key (participantAlt = LID) would resolve that alt to PN
		// too. Restoring it afterwards makes normalize(normalize(x)) = normalize(x).
		const lidRemoteJid = lidOf(key.remoteJid, key.remoteJidAlt)
		const lidParticipant = lidOf(key.participant, key.participantAlt)
		try {
			await normalizeMessageJids(messages[index]!, signalRepository, logger)
		} catch (error) {
			logger?.warn({ error, id: key.id }, 'history message JID normalization failed; keeping wire key')
			continue
		}

		if (lidRemoteJid && key.remoteJid && isAnyPnUser(key.remoteJid)) key.remoteJidAlt = lidRemoteJid
		if (lidParticipant && key.participant && isAnyPnUser(key.participant)) key.participantAlt = lidParticipant
		// Large bootstrap chunks: keep the socket decoding frames between lookups.
		if (index % 250 === 249) {
			assertHistoryApplyActive(signal)
			await new Promise<void>(resolve => setImmediate(resolve))
		}
	}
}

/** Emits unchanged consumer events after local apply; a failed checkpoint is replayed at least once. */
export const emitProcessedHistorySync = (
	data: ProcessedHistorySync,
	ev: BaileysEventEmitter,
	metadata: {
		isLatest: boolean
		chunkOrder?: number | null
		peerDataRequestSessionId?: string | null
	}
): void => {
	for (const message of data.messages ?? []) {
		message.senderSource ??= classifyMessageWithoutAuthorDevice()
	}

	// The NCT salt is account credential state, not history for the consumer.
	const { nctSalt, ...history } = data
	if (nctSalt) ev.emit('creds.update', { nctSalt })
	if (history.lidPnMappings?.length) ev.emit('lid-mapping.update', history.lidPnMappings)
	ev.emit('messaging-history.set', {
		...history,
		isLatest: data.syncType !== proto.HistorySync.HistorySyncType.ON_DEMAND ? metadata.isLatest : undefined,
		chunkOrder: metadata.chunkOrder,
		peerDataRequestSessionId: metadata.peerDataRequestSessionId
	})

	if (data.messages?.length) recordHistorySyncMessages(data.messages.length)
}

const REAL_MSG_STUB_TYPES = new Set([
	WAMessageStubType.CALL_MISSED_GROUP_VIDEO,
	WAMessageStubType.CALL_MISSED_GROUP_VOICE,
	WAMessageStubType.CALL_MISSED_VIDEO,
	WAMessageStubType.CALL_MISSED_VOICE
])

const REAL_MSG_REQ_ME_STUB_TYPES = new Set([WAMessageStubType.GROUP_PARTICIPANT_ADD])

// Self-only protocol types must originate from our own device; an attacker could otherwise spoof
// one from a third party to manipulate local state (history sync, app-state keys, LID migration,
// PDO responses). Cross-user types (REVOKE / EDIT / EPHEMERAL_SETTING / EPHEMERAL_SYNC_RESPONSE /
// member label) are NOT in this set — they legitimately arrive from others. (upstream
// #2557/whatsmeow). Module-level so it isn't reallocated on every processed protocol message.
const SELF_ONLY_PROTOCOL_TYPES = new Set<proto.Message.ProtocolMessage.Type>([
	proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION,
	proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_REQUEST,
	proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_SHARE,
	proto.Message.ProtocolMessage.Type.LID_MIGRATION_MAPPING_SYNC,
	proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE
])

// The app reads an ephemeral setting timestamp below this as seconds, above it as ms
// (X/C175677oW.java:93-100).
const EPHEMERAL_SETTING_TIMESTAMP_MS_FROM = Date.UTC(2010, 1, 1)

/** Cleans a received message to further processing */
export const cleanMessage = (message: WAMessage, meId: string, meLid: string) => {
	// ensure remoteJid and participant doesn't have device or agent in it
	if (isHostedPnUser(message.key.remoteJid!) || isHostedLidUser(message.key.remoteJid!)) {
		message.key.remoteJid = jidEncode(
			jidDecode(message.key?.remoteJid!)?.user!,
			isHostedPnUser(message.key.remoteJid!) ? 's.whatsapp.net' : 'lid'
		)
	} else {
		message.key.remoteJid = jidNormalizedUser(message.key.remoteJid!)
	}

	if (isHostedPnUser(message.key.participant!) || isHostedLidUser(message.key.participant!)) {
		message.key.participant = jidEncode(
			jidDecode(message.key.participant!)?.user!,
			isHostedPnUser(message.key.participant!) ? 's.whatsapp.net' : 'lid'
		)
	} else {
		message.key.participant = jidNormalizedUser(message.key.participant!)
	}

	const content = normalizeMessageContent(message.message)
	// if the message has a reaction, ensure fromMe & remoteJid are from our perspective
	if (content?.reactionMessage) {
		const reactionKey = content.reactionMessage.key
		if (reactionKey) {
			normaliseKey(reactionKey)
		}
	}

	if (content?.pollUpdateMessage) {
		const pollCreationKey = content.pollUpdateMessage.pollCreationMessageKey
		if (pollCreationKey) {
			normaliseKey(pollCreationKey)
		}
	}

	// a pin names its target from the sender's side too: the app resolves it with
	// X/DJI.A00 (X/AbstractC175517oG.java:257, both flags off; the smali, not the jadx)
	if (content?.pinInChatMessage) {
		const pinKey = content.pinInChatMessage.key
		if (pinKey) {
			if (message.key.fromMe) {
				normaliseKey(pinKey)
			} else {
				resolveReceivedPinKey(pinKey)
			}
		}
	}

	/**
	 * The target of a pin from someone else is in the pin's chat. In a group or
	 * broadcast the inner participant says whose it is (ours: no participant); in
	 * a 1:1 chat a target that is not the sender's is ours, whatever jid it names.
	 */
	function resolveReceivedPinKey(pinKey: WAMessageKey) {
		const chat = message.key.remoteJid!
		const multiParty = isJidGroup(chat) || isJidBroadcast(chat)
		const participant = pinKey.participant ? jidNormalizedUser(pinKey.participant) : undefined
		const ours = !!participant && (areJidsSameUser(participant, meId) || areJidsSameUser(participant, meLid))
		pinKey.remoteJid = chat
		if (pinKey.fromMe) {
			// the sender's own message: its author is the participant, or the sender
			pinKey.fromMe = false
			const author = multiParty ? participant || message.key.participant : undefined
			if (author) {
				pinKey.participant = author
			} else {
				delete pinKey.participant
			}
		} else if (ours || !multiParty) {
			pinKey.fromMe = true
			delete pinKey.participant
		} else {
			pinKey.fromMe = false
			if (participant) {
				pinKey.participant = participant
			} else {
				delete pinKey.participant
			}
		}
	}

	function normaliseKey(msgKey: WAMessageKey) {
		// if the reaction is from another user
		// we've to correctly map the key to this user's perspective
		if (!message.key.fromMe) {
			// if the sender believed the message being reacted to is not from them
			// we've to correct the key to be from them, or some other participant
			msgKey.fromMe = !msgKey.fromMe
				? areJidsSameUser(msgKey.participant || msgKey.remoteJid!, meId) ||
					areJidsSameUser(msgKey.participant || msgKey.remoteJid!, meLid)
				: // if the message being reacted to, was from them
					// fromMe automatically becomes false
					false
			// set the remoteJid to being the same as the chat the message came from
			// TODO: investigate inconsistencies
			msgKey.remoteJid = message.key.remoteJid
			// set participant of the message
			msgKey.participant = msgKey.participant || message.key.participant
		} else {
			// fromMe reactions/polls: normalise remoteJid to match the chat JID
			// ensures DM reaction keys are consistent with group behavior
			msgKey.remoteJid = message.key.remoteJid
			// in groups, normalise participant for own messages too
			if (message.key.participant) {
				msgKey.participant = msgKey.participant || message.key.participant
			}
		}
	}
}

/**
 * Resolve a RAW sender-perspective REVOKE key to this account's perspective.
 * Mirrors Messenger 2.26.36.72 BtS.2.A00's standard false/false flag path,
 * not its incorrectly decompiled Java. Never pass an already normalized key.
 * The engine has no verified input mapping for app flags p4/p5; their true
 * branches are intentionally not inferred or exposed here.
 * This is identity resolution, not proof of an administrator's role.
 */
export const normalizeRevokeTargetKey = (
	stanzaKey: WAMessageKey,
	protocolKey: WAMessageKey,
	meId: string,
	meLid?: string
): WAMessageKey => {
	const normalizeJid = (jid: string | null | undefined): string | undefined => {
		if (!jid) return undefined
		const decoded = jidDecode(jid)
		if (!decoded?.user) return undefined
		const server = isHostedPnUser(jid) ? 's.whatsapp.net' : isHostedLidUser(jid) ? 'lid' : decoded.server
		return jidNormalizedUser(jidEncode(decoded.user, server))
	}

	const userJid = (jid: string | null | undefined): string | undefined => {
		const normalized = normalizeJid(jid)
		if (normalized && (isAnyPnUser(normalized) || isAnyLidUser(normalized))) return normalized
		// M36 0D5/0D0 -> 1Gz and 9PN: UserJid constructors, not a domain allowlist.
		// Keep PN/LID device aliases above; bot/interop DeviceJids fail the app's UserJid cast.
		if (!normalized || jid !== normalized) return undefined
		if (/^[1-9]\d{0,19}@bot$/.test(normalized)) return normalized
		const integrator = normalized.match(/^([+-]?\d{1,3})-[1-9]\d{0,14}@interop$/)?.[1]
		return integrator && integrator.length <= 3 && !integrator.startsWith('0') ? normalized : undefined
	}

	const participant = userJid(protocolKey.participant)
	const sender = userJid(stanzaKey.participant)
	const statusTarget = isJidStatusBroadcast(protocolKey.remoteJid ?? '')
	const remoteJid = statusTarget ? 'status@broadcast' : normalizeJid(stanzaKey.remoteJid)
	let fromMe: boolean
	let targetParticipant: string | undefined
	if (stanzaKey.fromMe) {
		fromMe = !!protocolKey.fromMe
		targetParticipant = participant
	} else {
		// M36 0D8.A0m (types 1/2) || A0i (type 5), plus interop.g.us (type 28):
		// the admin-revoke decoder accepts the three group kinds and builds the
		// target with fromMe = isMe(wire participant) (consumer 2.26.42.2
		// `C31315Ds6.java:40-47`, `C0DS.A0m` = types 1/2 or 28, `C0DS.java:418-425`),
		// and the revoke store checks a sender revoke against the target's sender in
		// every chat (`C252819r.java:353`), so an interop group resolves like a group
		// here (authorizeRevoke treats it as one). M36's 0D8.A0m leaves type 28 out.
		// Broadcast lists (type 3) are not grouped.
		const chat = normalizeJid(stanzaKey.remoteJid)
		const multiAuthorChat =
			isJidGroup(chat) ||
			!!chat?.endsWith('@temp') ||
			!!chat?.endsWith('@interop.g.us') ||
			isJidStatusBroadcast(chat ?? '')
		if (protocolKey.fromMe) {
			fromMe = false
			// Status prefers the stanza author; groups prefer a valid wire UserJid.
			targetParticipant = statusTarget
				? sender || participant
				: multiAuthorChat && sender
					? participant || sender
					: undefined
		} else if (participant && (participant === userJid(meId) || participant === userJid(meLid))) {
			fromMe = true
		} else if (multiAuthorChat) {
			fromMe = false
			targetParticipant = participant
		} else {
			// A peer's fromMe=false DM key refers to our message, even with no participant.
			fromMe = true
		}
	}

	return { remoteJid, id: protocolKey.id, fromMe, ...(targetParticipant ? { participant: targetParticipant } : {}) }
}

/** Attach once, preserving protocolMessage.key as raw wire evidence for replay. */
export const ensureNormalizedRevokeTargetKey = (message: WAMessage, meId: string, meLid?: string) => {
	const protocol = normalizeMessageContent(message.message)?.protocolMessage
	if (protocol?.type !== proto.Message.ProtocolMessage.Type.REVOKE || !protocol.key?.id) return undefined
	return (message.normalizedRevokeTargetKey ??= normalizeRevokeTargetKey(message.key, protocol.key, meId, meLid))
}

/** Stanza `edit` value of an admin revoke (consumer 2.26.42.2 `C31315Ds6.java:22`, the parsed `C32827Edo.A00`). */
export const ADMIN_REVOKE_EDIT = '8'

/** Server-aware user identity: a PN and a LID that share digits are different identities. */
const revokeIdentity = (jid: string | null | undefined): string | undefined => {
	const decoded = jidDecode(jid ?? undefined)
	if (!decoded?.user) return undefined
	const server = isHostedPnUser(jid!) ? 's.whatsapp.net' : isHostedLidUser(jid!) ? 'lid' : decoded.server
	return jidNormalizedUser(jidEncode(decoded.user, server))
}

/** A user chat (PN, LID, hosted, bot or interop user), whose only authors are us and the peer. */
const isOneToOneRevokeChat = (jid: string): boolean =>
	/@(s\.whatsapp\.net|c\.us|lid|hosted|hosted\.lid|bot|interop)$/.test(jid)

/** g.us, temp and interop.g.us: the chats the app's admin-revoke decoder accepts (2.26.42.2 `C0DS.A0m`). */
const isAdminRevokeChat = (jid: string): boolean =>
	isJidGroup(jid) || jid.endsWith('@temp') || jid.endsWith('@interop.g.us')

/**
 * Stanza `edit` of a REVOKE this socket sends for `targetKey`: `'8'` (admin revoke)
 * for someone else's message in a chat {@link isAdminRevokeChat} accepts, the only
 * form the receiving decoder takes as an admin revoke (2.26.42.2 `C31315Ds6.java:22,40`);
 * `'7'` (sender revoke) otherwise.
 */
export const getRevokeStanzaEdit = (targetKey: WAMessageKey): '7' | typeof ADMIN_REVOKE_EDIT =>
	!targetKey.fromMe && isAdminRevokeChat(targetKey.remoteJid ?? '') ? ADMIN_REVOKE_EDIT : '7'

/**
 * A bot user (`AbstractC19950u6.A03`, 2.26.42.2 `AbstractC19950u6.java:81-121`:
 * a bot user jid, or a PN user in a PN bot range), on the jid's own server: a LID
 * or hosted form of a bot number is no PhoneUserJid and no bot.
 */
const isRevokeBotAuthor = (jid: string | null | undefined): boolean =>
	!!jid && isNativeBotUserJid(jidNormalizedUser(jid))

/**
 * The chats the mirror may hold the target of a REVOKE under, in lookup order.
 * The app looks the target up in the revoke's own chat (2.26.42.2
 * `C252819r.java:261-266`), which is where the original is keyed too: a stanza
 * of someone else from a broadcast list (any non-status broadcast) is keyed under
 * its sender, the list jid only for our own list stanza (`AbstractC32795EdI.java:83-89`,
 * `C32572EZd.java:61-84`), and processMessage records it the same way (getChatId).
 * The target key keeps the list jid, so a list revoke by someone else is looked
 * up in its author's chat (getChatId of the revoke stanza); our own device's list
 * revoke in the list chat. A PN/LID user chat is followed by its hosted form:
 * normalizeRevokeTargetKey and cleanMessage resolve a hosted chat to its PN/LID
 * form, while a row recorded from a key that never went through cleanMessage
 * (history sync, a direct processMessage call) keeps the hosted chat.
 */
export const revokeTargetRecordChats = (revokeKey: WAMessageKey, targetKey: WAMessageKey): string[] => {
	const remoteJid = targetKey.remoteJid ?? ''
	const listSender =
		isJidBroadcast(remoteJid) && !isJidStatusBroadcast(remoteJid) && !targetKey.fromMe && !revokeKey.fromMe
			? revokeKey.participant
			: undefined
	const chat = jidNormalizedUser(listSender || remoteJid)
	if (!chat) return []
	const hosted = hostedChatCounterpart(chat)
	return hosted ? [chat, hosted] : [chat]
}

/** What a caller knows about the authors, beyond the keys (see {@link authorizeRevoke}). */
export type RevokeAuthorship = {
	/** `edit` attribute of the revoke stanza (`WAMessage.stanzaEdit`). */
	edit?: string | null
	/**
	 * Identities of the target's author: the sender the mirror recorded for the
	 * target, or the arriving target's own author at orphan replay. Absent when
	 * the target is not known; the author the target key names is checked then.
	 */
	targetAuthors?: readonly (string | null | undefined)[]
	/**
	 * Identities of the revoke's author (its PN and LID forms by known mapping).
	 * Defaults to the stanza key's author and the alias the stanza declared for it.
	 */
	revokeAuthors?: readonly (string | null | undefined)[]
}

/** Whether {@link authorizeRevoke} compares the target's author with the revoke's author for these keys. */
export const revokeNeedsTargetAuthor = (
	revokeKey: WAMessageKey,
	targetKey: WAMessageKey,
	meId: string,
	meLid?: string,
	edit?: string | null
): boolean => {
	const chat = targetKey.remoteJid ?? ''
	const author = revokeIdentity(getKeyAuthor(revokeKey, meId))
	const own = !!author && (author === revokeIdentity(meId) || author === revokeIdentity(meLid))
	return (
		!revokeKey.fromMe &&
		!own &&
		!isJidNewsletter(chat) &&
		edit !== ADMIN_REVOKE_EDIT &&
		!targetKey.fromMe &&
		!isOneToOneRevokeChat(chat)
	)
}

/**
 * The verdict on a REVOKE stanza whose normalized target is `targetKey`, as the
 * app's revoke store decides it (consumer 2.26.42.2):
 *
 * - One of our own identities (self-sync included) may revoke anything.
 * - A newsletter target keeps the resolution of {@link normalizeRevokeTargetKey}
 *   (the app looks it up in either direction, 2.26.42.2 `C252819r.java:274,298`).
 * - An admin revoke is a stanza with `edit="8"` (`C31315Ds6.java:22`; any other
 *   value goes to the sender-revoke decoder, `C31314Ds5.java:22`). The decoder
 *   accepts it only with a wire key whose remoteJid is the chat (`:34`), whose
 *   fromMe is false in a g.us, temp or interop.g.us group (`:40`, `C0DS.A0m`,
 *   `C0DS.java:418-425`, jid types 1, 2 and 28) and which names a participant
 *   (`:44-46`); anything else is a decoding error (`:59`, error 27) and is
 *   refused here. An admin revoke (type 64, `C252819r.java:276`) needs no sender
 *   check (`:353`).
 * - Any other revoke by someone else: the store looks the target up as (chat,
 *   wire id, the revoke stanza's own fromMe) (`C252819r.java:261-266`), so it
 *   never reaches a message of ours, and requires the target's sender to be the
 *   revoke's sender, a PN and a LID being equal through the jid map
 *   (`C252819r.java:353`, `C08630ah.A0c`, `C08630ah.java:1108-1120`). In a 1:1 chat
 *   the peer is the only other author, so the peer's own message passes. In any
 *   other chat the target's author is `authorship.targetAuthors` when known;
 *   without it (no mirror row, or a target not stored yet) the author the target
 *   key names (its participant, or the revoke's author when the wire key says
 *   fromMe=true and names none) must be the revoke's author, and a key naming
 *   none is refused. That is the closest check possible without the target
 *   (`claimed-author`, which only the consumer holding the original can confirm);
 *   an orphan replay decides again against the arriving target's author.
 * - A bot's message needs no sender check (`C252819r.java:353`, `||
 *   AbstractC19950u6.A03(original.B5L())`, smali `19r.1.smali:2399-2428`; Business
 *   2.26.40.73 `C250118a.java:390`, `AbstractC13030hv.java:112-120`): accepted as
 *   `bot-target` when the target's known author (`authorship.targetAuthors[0]`, the
 *   recorded sender or the arriving target's author) is a bot user; without the
 *   target, as `claimed-author` when the wire key's participant is a bot user and
 *   is the author the target key names (the sender decoder reads the same wire
 *   participant as the bot, `C31314Ds5.java:40-43`).
 */
export const authorizeRevoke = (
	revokeKey: WAMessageKey,
	wireKey: WAMessageKey | null | undefined,
	targetKey: WAMessageKey,
	meId: string,
	meLid?: string,
	authorship: RevokeAuthorship = {}
): RevokeAuthorization => {
	const chat = targetKey.remoteJid ?? ''
	const edit = authorship.edit ?? undefined
	const author = getKeyAuthor(revokeKey, meId)
	const adminForm =
		edit === ADMIN_REVOKE_EDIT &&
		isAdminRevokeChat(chat) &&
		!wireKey?.fromMe &&
		revokeIdentity(wireKey?.remoteJid) === revokeIdentity(chat) &&
		isOneToOneRevokeChat(revokeIdentity(wireKey?.participant) ?? '')
	const ownAuthor = revokeIdentity(author)
	if (revokeKey.fromMe || (!!ownAuthor && (ownAuthor === revokeIdentity(meId) || ownAuthor === revokeIdentity(meLid))))
		return { authorized: true, admin: adminForm, basis: 'own-identity' }
	if (isJidNewsletter(chat)) return { authorized: true, admin: false, basis: 'newsletter' }
	if (edit === ADMIN_REVOKE_EDIT)
		return adminForm
			? { authorized: true, admin: true, basis: 'admin' }
			: { authorized: false, reason: 'invalid-admin-revoke' }
	if (targetKey.fromMe) return { authorized: false, reason: 'own-target-other-author' }
	if (isOneToOneRevokeChat(chat)) return { authorized: true, admin: false, basis: 'one-to-one' }
	const revokers = new Set(
		(authorship.revokeAuthors ?? [author, revokeKey.participantAlt ?? revokeKey.remoteJidAlt])
			.map(revokeIdentity)
			.filter(identity => !!identity)
	)
	const known = (authorship.targetAuthors ?? []).map(revokeIdentity).filter(identity => !!identity)
	if (known.length) {
		if (known.some(identity => revokers.has(identity)))
			return { authorized: true, admin: false, basis: 'target-sender' }
		return isRevokeBotAuthor(authorship.targetAuthors?.[0])
			? { authorized: true, admin: false, basis: 'bot-target' }
			: { authorized: false, reason: 'not-target-author' }
	}

	const claimed = revokeIdentity(targetKey.participant ?? (wireKey?.fromMe ? author : undefined))
	if (!claimed) return { authorized: false, reason: 'unknown-target-author' }
	return revokers.has(claimed) ||
		(isRevokeBotAuthor(wireKey?.participant) && revokeIdentity(wireKey?.participant) === claimed)
		? { authorized: true, admin: false, basis: 'claimed-author' }
		: { authorized: false, reason: 'not-target-author' }
}

/** {@link authorizeRevoke}`.authorized`. */
export const isRevokeAuthorizedForTarget = (
	revokeKey: WAMessageKey,
	wireKey: WAMessageKey | null | undefined,
	targetKey: WAMessageKey,
	meId: string,
	meLid?: string,
	authorship?: RevokeAuthorship
): boolean => authorizeRevoke(revokeKey, wireKey, targetKey, meId, meLid, authorship).authorized

/** What {@link attachRevokeAuthorization} reads; every source is optional. */
export type RevokeAuthorizationContext = {
	meId: string
	meLid?: string
	/** The mirror: the target's recorded senders and the jid_map alias forms. */
	messageStoreBackend?: Pick<MessageStoreBackend, 'getMessageSenderJids' | 'aliasForms'>
	/** Known PN/LID pairs only; never a lookup that queries the server. */
	lidMapping?: Partial<Pick<LIDMappingStore, 'getPNForLID' | 'getKnownLIDForPN'>>
	logger?: ILogger
}

/**
 * The user identities of `jids` plus their other PN/LID form by known mapping:
 * the mirror's jid_map pairs and the LID mapping store (getPNForLID and
 * getKnownLIDForPN, which never query the server). Best-effort: a failed
 * lookup only leaves that form out.
 */
export const revokeIdentityForms = async (
	ctx: Pick<RevokeAuthorizationContext, 'messageStoreBackend' | 'lidMapping' | 'logger'>,
	jids: readonly (string | null | undefined)[]
): Promise<string[]> => {
	const forms = new Set<string>()
	for (const jid of jids) {
		const identity = revokeIdentity(jid)
		if (!identity) continue
		forms.add(identity)
		try {
			for (const alias of ctx.messageStoreBackend?.aliasForms(identity) ?? []) forms.add(alias)
		} catch (err) {
			ctx.logger?.debug({ err, jid: identity }, 'revoke authorship: jid_map alias lookup failed')
		}

		try {
			const other = isAnyLidUser(identity)
				? await ctx.lidMapping?.getPNForLID?.(identity)
				: isAnyPnUser(identity)
					? await ctx.lidMapping?.getKnownLIDForPN?.(identity)
					: undefined
			const otherIdentity = revokeIdentity(other)
			if (otherIdentity) forms.add(otherIdentity)
		} catch (err) {
			ctx.logger?.debug({ err, jid: identity }, 'revoke authorship: LID mapping lookup failed')
		}
	}

	return [...forms]
}

/**
 * The sender the mirror recorded for a REVOKE's target (a message of someone
 * else) among the rows of its key under {@link revokeTargetRecordChats}, which
 * may belong to different senders: one of the revoke author's identities
 * (`revokeAuthors`) first, then a bot user, then any other. `undefined` when no
 * row of the key carries a user sender (none stored, or none recorded).
 */
const recordedRevokeTargetSender = (
	store: Pick<MessageStoreBackend, 'getMessageSenderJids'>,
	revokeKey: WAMessageKey,
	targetKey: WAMessageKey,
	revokeAuthors: readonly string[]
): string | undefined => {
	const senders = revokeTargetRecordChats(revokeKey, targetKey)
		.flatMap(chat => store.getMessageSenderJids(chat, false, targetKey.id ?? ''))
		.filter((sender): sender is string => !!revokeIdentity(sender))
	return (
		senders.find(sender => revokeAuthors.includes(revokeIdentity(sender)!)) ??
		senders.find(isRevokeBotAuthor) ??
		senders[0]
	)
}

/**
 * Computes the {@link authorizeRevoke} verdict of a REVOKE with what is known
 * now and attaches it as `message.revokeAuthorization` (normalizedRevokeTargetKey
 * too, when absent). The authors are read only when the verdict needs them
 * ({@link revokeNeedsTargetAuthor}): the revoke author's PN/LID forms
 * ({@link revokeIdentityForms}) and the target's author, from `arrivedTarget`
 * (the target being processed, at orphan replay) or else from the senders the
 * mirror recorded for the target's key under {@link revokeTargetRecordChats}
 * (the revoke author's own row among them first, see recordedRevokeTargetSender).
 * Returns undefined for any other message; `targetAuthors` is what the verdict
 * read as the target's author.
 */
export const attachRevokeAuthorization = async (
	message: WAMessage,
	ctx: RevokeAuthorizationContext,
	arrivedTarget?: WAMessage
): Promise<
	| { verdict: RevokeAuthorization; revokeAuthors?: string[]; targetAuthors?: readonly (string | null | undefined)[] }
	| undefined
> => {
	const targetKey = ensureNormalizedRevokeTargetKey(message, ctx.meId, ctx.meLid)
	if (!targetKey) return undefined
	const wireKey = normalizeMessageContent(message.message)?.protocolMessage?.key
	const authorship: RevokeAuthorship = { edit: message.stanzaEdit }
	let revokeAuthors: string[] | undefined
	if (revokeNeedsTargetAuthor(message.key, targetKey, ctx.meId, ctx.meLid, message.stanzaEdit)) {
		revokeAuthors = await revokeIdentityForms(ctx, [
			getKeyAuthor(message.key, ctx.meId),
			message.key.participantAlt ?? message.key.remoteJidAlt
		])
		authorship.revokeAuthors = revokeAuthors
		if (arrivedTarget) {
			authorship.targetAuthors = arrivedTarget.key.fromMe
				? [ctx.meId]
				: [
						getKeyAuthor(arrivedTarget.key, ctx.meId),
						arrivedTarget.key.participantAlt ?? arrivedTarget.key.remoteJidAlt
					]
		} else if (ctx.messageStoreBackend && targetKey.id) {
			try {
				const sender = recordedRevokeTargetSender(ctx.messageStoreBackend, message.key, targetKey, revokeAuthors)
				if (sender) authorship.targetAuthors = [sender]
			} catch (err) {
				ctx.logger?.warn({ err, targetKey }, 'revoke authorship: target sender lookup failed, using the target key')
			}
		}
	}

	const verdict = authorizeRevoke(message.key, wireKey, targetKey, ctx.meId, ctx.meLid, authorship)
	message.revokeAuthorization = verdict
	return {
		verdict,
		...(revokeAuthors ? { revokeAuthors } : {}),
		...(authorship.targetAuthors ? { targetAuthors: authorship.targetAuthors } : {})
	}
}

/** {@link attachRevokeAuthorization}'s result for an authorized REVOKE. */
type AuthorizedRevokeDecision = {
	verdict: Extract<RevokeAuthorization, { authorized: true }>
	revokeAuthors?: string[]
	targetAuthors?: readonly (string | null | undefined)[]
}

/**
 * Whether the app's revoke drop rules decide a REVOKE of `targetKey` (Business
 * 2.26.40.73 smali `X/18a.1.smali:1761-1803`, consumer 2.26.42.2
 * `X/19r.1.smali:2824-2897`; the jadx of both, `C250118a.java:451`,
 * `C252819r.java:386`, reads `key.fromMe ||` where the smali enters the rules on
 * `!key.fromMe`): someone else's message, or ours under an admin revoke (type 64)
 * whose admin is not us (`!isMe(admin)`, Business `C08Y.Bfa`) or that reached us
 * from another of our devices (Business `A11`, consumer `A0z`, which the stanza
 * decoder sets for a fromMe key, Business `DJT.java:62-64`, consumer
 * `C30561Dez.java:68-70`; this socket never sends `edit="8"` for its own
 * message, see getRevokeStanzaEdit). Never in a newsletter (`:1803`, `:2897`).
 * Our own device's revoke of someone else's status is handled before the rules
 * (`:1533-1547`, `:2429-2456`) and never reaches them.
 */
const revokeDropRulesApply = (
	revokeKey: WAMessageKey,
	targetKey: WAMessageKey,
	verdict: AuthorizedRevokeDecision['verdict']
): boolean => {
	const chat = targetKey.remoteJid ?? ''
	if (isJidNewsletter(chat)) return false
	if (isJidStatusBroadcast(chat) && !targetKey.fromMe && revokeKey.fromMe) return false
	return !targetKey.fromMe || verdict.admin
}

/**
 * Whether every stored row of a REVOKE's key is the one message the key names:
 * our own message, a 1:1 chat (only the peer writes there) or a newsletter, as
 * {@link revokeMirrorTarget} decides. Anywhere else rows of different senders
 * may share the key id.
 */
const revokeTargetIsWholeKey = (targetKey: WAMessageKey): boolean => {
	const chat = targetKey.remoteJid ?? ''
	return !!targetKey.fromMe || isOneToOneRevokeChat(chat) || !!isJidNewsletter(chat)
}

/**
 * The senders whose location.db share of a REVOKE's key its verdict names
 * (`remote_resource` values), for a key the mirror holds no row of: the revoke's
 * author when it was accepted on its author (`target-sender`, `claimed-author`),
 * the bot whose message it is (`bot-target`, or a `claimed-author` whose key
 * names a bot participant); undefined, every sender's share, for an admin
 * revoke, our own revoke, a 1:1 chat and a newsletter.
 */
const revokeVerdictShareResources = (
	targetKey: WAMessageKey,
	decision: AuthorizedRevokeDecision
): string[] | undefined => {
	const { verdict } = decision
	const revokeAuthors = decision.revokeAuthors ?? []
	const botParticipant =
		verdict.basis === 'claimed-author' && !!targetKey.participant && !revokeAuthors.includes(targetKey.participant)
	return verdict.basis === 'bot-target'
		? [jidNormalizedUser(decision.targetAuthors?.[0] ?? '')]
		: botParticipant
			? [targetKey.participant!]
			: verdict.basis === 'target-sender' || verdict.basis === 'claimed-author'
				? revokeAuthors
				: undefined
}

/**
 * The `remote_resource` forms of a share of `jids`: each user identity and its
 * other PN/LID form ({@link revokeIdentityForms}: the mirror's jid_map pair and
 * the known LID mapping), the jid as recorded, and the hosted form of each (a
 * share keeps the participant its message carried).
 */
const revokeShareResourceForms = async (
	ctx: Pick<RevokeAuthorizationContext, 'messageStoreBackend' | 'lidMapping' | 'logger'>,
	jids: readonly (string | null | undefined)[]
): Promise<string[]> => {
	const forms = new Set(await revokeIdentityForms(ctx, jids))
	for (const jid of jids) if (jid) forms.add(jidNormalizedUser(jid))
	for (const form of [...forms]) {
		const hosted = hostedChatCounterpart(form)
		if (hosted) forms.add(hosted)
	}

	forms.delete('')
	return [...forms]
}

/**
 * How the mirror applies an authorized REVOKE to the stored rows of its key
 * (MessageStoreBackend.recordRevoke). Our own message, a 1:1 chat and a
 * newsletter: every row of the key. Anywhere else rows of different senders may
 * share a key id, and only the rows whose recorded sender is one of the PN/LID
 * forms ({@link revokeIdentityForms}) of the target's author are revoked. That
 * author is the one the verdict checked (`target-sender`, `bot-target`: the
 * recorded sender it read, or the arriving target's author at orphan replay),
 * the one the target key claims (`claimed-author`), or the participant the
 * target key names (`admin` and `own-identity`, which need no author; when no
 * row is that participant's, the rows of the key if they all have one sender,
 * see soleSenderFallback). A row recorded without a sender is therefore revoked
 * by an admin or our own revoke through that last case only, never by a revoke
 * accepted on its author. The app's drop rules apply as
 * {@link revokeDropRulesApply} says.
 */
const revokeMirrorTarget = async (
	ctx: RevokeAuthorizationContext,
	revokeKey: WAMessageKey,
	targetKey: WAMessageKey,
	decision: AuthorizedRevokeDecision
): Promise<Pick<RecordRevokeInput, 'isTargetSender' | 'soleSenderFallback' | 'dropOldOrTerminal'>> => {
	const { verdict } = decision
	const dropOldOrTerminal = revokeDropRulesApply(revokeKey, targetKey, verdict)
	if (revokeTargetIsWholeKey(targetKey)) return { dropOldOrTerminal }
	const authors =
		verdict.basis === 'target-sender' || verdict.basis === 'bot-target'
			? (decision.targetAuthors ?? [])
			: verdict.basis === 'claimed-author'
				? [targetKey.participant ?? getKeyAuthor(revokeKey, ctx.meId)]
				: [targetKey.participant]
	const forms = new Set(await revokeIdentityForms(ctx, authors))
	return {
		isTargetSender: sender => forms.has(revokeIdentity(sender) ?? ''),
		soleSenderFallback: verdict.basis === 'admin' || verdict.basis === 'own-identity',
		dropOldOrTerminal
	}
}

/**
 * Resolves a LID JID to its PN equivalent using the LID mapping store.
 * Returns the original JID if it's not a LID or if no mapping is found.
 * Safe to call with any JID type (group, newsletter, PN, etc.).
 */
export const resolveLidToPn = async (
	jid: string | undefined | null,
	lidMapping: LIDMappingStore,
	logger?: ILogger
): Promise<string | undefined> => {
	if (!jid) {
		return undefined
	}

	if (isAnyLidUser(jid)) {
		const pn = await lidMapping.getPNForLID(jid)
		if (pn) {
			logger?.debug({ lid: jid, pn }, 'Resolved LID to PN')
		}

		return pn || jid
	}

	return jid
}

/**
 * Normalizes a WAMessageKey by resolving LID→PN for remoteJid and participant.
 */
export const normalizeKeyLidToPn = async (
	key: WAMessageKey,
	lidMapping: LIDMappingStore,
	logger?: ILogger
): Promise<void> => {
	const [resolvedRemoteJid, resolvedParticipant] = await Promise.all([
		resolveLidToPn(key.remoteJid, lidMapping, logger),
		resolveLidToPn(key.participant, lidMapping, logger)
	])
	if (resolvedRemoteJid) {
		key.remoteJid = resolvedRemoteJid
	}

	if (resolvedParticipant) {
		key.participant = resolvedParticipant
	}
}

export const normalizeMessageJids = async (
	message: WAMessage,
	signalRepository: SignalRepositoryWithLIDStore,
	logger?: ILogger
): Promise<void> => {
	const lidMapping = signalRepository.lidMapping
	const key = message.key

	// FAST PATH: Use alt JIDs directly when available (avoids LIDMappingStore race condition).
	// The stanza always carries both formats (LID + PN) in the attributes.
	// When addressing_mode=lid, remoteJid is LID and remoteJidAlt is PN.
	// When addressing_mode=pn, remoteJid is already PN (no conversion needed).
	if (key.remoteJid && isAnyLidUser(key.remoteJid) && key.remoteJidAlt && isAnyPnUser(key.remoteJidAlt)) {
		logger?.debug({ lid: key.remoteJid, pn: key.remoteJidAlt }, 'Resolved remoteJid LID→PN via alt (fast path)')
		key.remoteJid = key.remoteJidAlt
	}

	if (key.participant && isAnyLidUser(key.participant) && key.participantAlt && isAnyPnUser(key.participantAlt)) {
		logger?.debug({ lid: key.participant, pn: key.participantAlt }, 'Resolved participant LID→PN via alt (fast path)')
		key.participant = key.participantAlt
	}

	// SLOW PATH: Resolve any remaining LIDs via LIDMappingStore lookup
	await normalizeKeyLidToPn(key, lidMapping, logger)

	// Also normalize participantAlt (the alternative JID format — can be LID when addressing_mode=pn)
	if (key.participantAlt && isAnyLidUser(key.participantAlt)) {
		const resolved = await resolveLidToPn(key.participantAlt, lidMapping, logger)
		if (resolved) {
			key.participantAlt = resolved
		}
	}

	// Normalize nested message keys (reaction, poll) that may contain LID JIDs
	const content = normalizeMessageContent(message.message)
	if (content?.reactionMessage?.key) {
		await normalizeKeyLidToPn(content.reactionMessage.key, lidMapping, logger)
	}

	if (content?.pollUpdateMessage?.pollCreationMessageKey) {
		await normalizeKeyLidToPn(content.pollUpdateMessage.pollCreationMessageKey, lidMapping, logger)
	}
}

// TODO: target:audit AUDIT THIS FUNCTION AGAIN
export const isRealMessage = (message: WAMessage) => {
	if (isUnavailableViewOnceMessage(message)) return true
	const normalizedContent = normalizeMessageContent(message.message)
	const hasSomeContent = !!getContentType(normalizedContent)
	const stubType = message.messageStubType ?? 0
	return (
		(!!normalizedContent || REAL_MSG_STUB_TYPES.has(stubType) || REAL_MSG_REQ_ME_STUB_TYPES.has(stubType)) &&
		hasSomeContent &&
		!normalizedContent?.protocolMessage &&
		!normalizedContent?.reactionMessage &&
		!normalizedContent?.pollUpdateMessage
	)
}

export const shouldIncrementChatUnread = (message: WAMessage) => !message.key.fromMe && !message.messageStubType

/**
 * Get the ID of the chat from the given key.
 * Typically -- that'll be the remoteJid, but for broadcasts, it'll be the participant
 */
export const getChatId = ({ remoteJid, participant, fromMe }: WAMessageKey): string => {
	if (!remoteJid) {
		throw new Boom('Cannot derive chat id: message key is missing remoteJid', {
			data: { remoteJid, participant, fromMe }
		})
	}

	if (isJidBroadcast(remoteJid) && !isJidStatusBroadcast(remoteJid) && !fromMe) {
		if (!participant) {
			throw new Boom('Cannot derive chat id: broadcast message key is missing participant', {
				data: { remoteJid, fromMe }
			})
		}

		return participant
	}

	return remoteJid
}

type PollContext = {
	/** normalised jid of the person that created the poll */
	pollCreatorJid: string
	/** ID of the poll creation message */
	pollMsgId: string
	/** poll creation message enc key */
	pollEncKey: Uint8Array
	/** jid of the person that voted */
	voterJid: string
}

const getKeyAddressingCandidates = (key: WAMessageKey): string[] =>
	[key.participant, key.remoteJid, key.participantAlt, key.remoteJidAlt].filter(
		(jid, index, all): jid is string => !!jid && all.indexOf(jid) === index
	)

/**
 * Resolves the exact identity domain used by the sender when deriving poll
 * vote encryption keys. Storage normalisation may turn the primary LID into a
 * PN, but the cryptographic transcript must continue to follow
 * `addressing_mode`; PN and LID strings are not interchangeable in its HMAC/AAD.
 *
 * Runs while processing a received vote, so the PN->LID fallback is a local
 * lookup only (audit R8): no USync IQ is fired from the receive path.
 */
export const resolvePollCryptoAuthor = async (
	key: WAMessageKey,
	addressingMode: string | undefined,
	meId: string,
	meLid: string | undefined,
	lidMapping: LIDMappingStore
): Promise<string> => {
	const mode = key.addressingMode || addressingMode
	const candidates = getKeyAddressingCandidates(key)

	if (key.fromMe) {
		if (mode === 'lid') {
			return (
				(meLid && jidNormalizedUser(meLid)) ||
				(await lidMapping.getKnownLIDForPN(jidNormalizedUser(meId))) ||
				jidNormalizedUser(meId)
			)
		}

		return jidNormalizedUser(meId)
	}

	if (mode === 'lid') {
		const lid = candidates.find(isAnyLidUser)
		if (lid) return jidNormalizedUser(lid)

		const pn = candidates.find(isAnyPnUser)
		if (pn) {
			const mapped = await lidMapping.getKnownLIDForPN(jidNormalizedUser(pn))
			if (mapped) return jidNormalizedUser(mapped)
		}
	} else {
		const pn = candidates.find(isAnyPnUser)
		if (pn) return jidNormalizedUser(pn)

		const lid = candidates.find(isAnyLidUser)
		if (lid) {
			const mapped = await lidMapping.getPNForLID(jidNormalizedUser(lid))
			if (mapped) return jidNormalizedUser(mapped)
		}
	}

	return jidNormalizedUser(getKeyAuthor(key, jidNormalizedUser(meId)))
}

type EventContext = {
	/** normalised jid of the person that created the event */
	eventCreatorJid: string
	/** ID of the event creation message */
	eventMsgId: string
	/** event creation message enc key */
	eventEncKey: Uint8Array
	/** jid of the person that responded */
	responderJid: string
}

/**
 * Decrypt a poll vote
 * @param vote encrypted vote
 * @param ctx additional info about the poll required for decryption
 * @returns list of SHA256 options
 */
export function decryptPollVote(
	{ encPayload, encIv }: proto.Message.IPollEncValue,
	{ pollCreatorJid, pollMsgId, pollEncKey, voterJid }: PollContext
) {
	const sign = Buffer.concat([
		toBinary(pollMsgId),
		toBinary(pollCreatorJid),
		toBinary(voterJid),
		toBinary('Poll Vote'),
		new Uint8Array([1])
	])

	const key0 = hmacSign(pollEncKey, new Uint8Array(32), 'sha256')
	const decKey = hmacSign(sign, key0, 'sha256')
	const aad = toBinary(`${pollMsgId}\u0000${voterJid}`)

	if (!encPayload || !encIv) {
		throw new Error('Missing encPayload or encIv for poll vote decryption')
	}

	const decrypted = aesDecryptGCM(encPayload, decKey, encIv, aad)
	return proto.Message.PollVoteMessage.decode(decrypted)

	function toBinary(txt: string) {
		return Buffer.from(txt)
	}
}

/**
 * Decrypt an event response
 * @param response encrypted event response
 * @param ctx additional info about the event required for decryption
 * @returns event response message
 */
export function decryptEventResponse(
	{ encPayload, encIv }: proto.Message.IPollEncValue,
	{ eventCreatorJid, eventMsgId, eventEncKey, responderJid }: EventContext
) {
	const sign = Buffer.concat([
		toBinary(eventMsgId),
		toBinary(eventCreatorJid),
		toBinary(responderJid),
		toBinary('Event Response'),
		new Uint8Array([1])
	])

	const key0 = hmacSign(eventEncKey, new Uint8Array(32), 'sha256')
	const decKey = hmacSign(sign, key0, 'sha256')
	const aad = toBinary(`${eventMsgId}\u0000${responderJid}`)

	if (!encPayload || !encIv) {
		throw new Error('Missing encPayload or encIv for event response decryption')
	}

	const decrypted = aesDecryptGCM(encPayload, decKey, encIv, aad)
	return proto.Message.EventResponseMessage.decode(decrypted)

	function toBinary(txt: string) {
		return Buffer.from(txt)
	}
}

type UiElement = Omit<import('./multi-db-sqlite').RecordUiElementWithContextInput, 'messageRowId'>

type MessageMirrorOperation =
	| 'message_record'
	| 'media_record'
	| 'media_thumbnail'
	| 'media_mms_thumbnail'
	| 'media_audio_data'
	| 'media_streaming_sidecar'
	| 'poll_record'
	| 'poll_option_record'
	| 'vcard_record'
	| 'ui_elements_replace'

const MESSAGE_MIRROR_TABLE: Record<MessageMirrorOperation, string> = {
	message_record: 'message,chat',
	media_record: 'message_media',
	media_thumbnail: 'message_thumbnail',
	media_mms_thumbnail: 'mms_thumbnail_metadata',
	media_audio_data: 'audio_data',
	media_streaming_sidecar: 'message_streaming_sidecar',
	poll_record: 'message_poll',
	poll_option_record: 'message_poll_option',
	vcard_record: 'message_vcard,message_vcard_jid',
	ui_elements_replace: 'message_ui_elements,message_ui_element_context'
}

const classifyMessageMirrorFailure = (operation: MessageMirrorOperation, err: unknown) => {
	const errorMessage = err instanceof Error ? err.message : String(err)
	const sqliteCode =
		typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string' ? err.code : undefined
	const prefix = `MESSAGE_MIRROR_${operation.toUpperCase()}`
	let suffix = 'WRITE_FAILED'
	if (/no such (table|column)/i.test(errorMessage)) suffix = 'SCHEMA_MISMATCH'
	else if (sqliteCode?.startsWith('SQLITE_BUSY') || sqliteCode?.startsWith('SQLITE_LOCKED')) suffix = 'DB_LOCKED'
	else if (sqliteCode?.startsWith('SQLITE_CORRUPT') || sqliteCode?.startsWith('SQLITE_NOTADB')) suffix = 'DB_CORRUPT'
	else if (sqliteCode?.startsWith('SQLITE_READONLY')) suffix = 'DB_READ_ONLY'
	else if (
		sqliteCode?.startsWith('SQLITE_IOERR') ||
		sqliteCode?.startsWith('SQLITE_FULL') ||
		sqliteCode?.startsWith('SQLITE_CANTOPEN')
	)
		suffix = 'DB_IO_FAILURE'
	else if (sqliteCode?.startsWith('SQLITE_CONSTRAINT')) suffix = 'DB_CONSTRAINT'

	return { reason: `${prefix}_${suffix}`, sqliteCode, errorMessage }
}

/**
 * Runs one optional message mirror without allowing its failure to suppress
 * later, unrelated mirrors or the legacy message-processing path.
 */
const runOptionalMessageMirror = (
	logger: ILogger | undefined,
	operation: Exclude<MessageMirrorOperation, 'message_record'>,
	messageId: string,
	action: () => void
): void => {
	try {
		action()
	} catch (err) {
		logger?.warn(
			{
				err,
				...classifyMessageMirrorFailure(operation, err),
				operation,
				table: MESSAGE_MIRROR_TABLE[operation],
				messageId,
				primary: 'multi_db_sqlite',
				fallback: 'legacy_message_proto'
			},
			'multi-db-sqlite: message mirror fallback'
		)
	}
}

const nativeFlowButtonLabel = (buttonParamsJson: string | null | undefined): string | null => {
	if (!buttonParamsJson) return null
	try {
		const params = JSON.parse(buttonParamsJson) as Record<string, unknown>
		const label = params.display_text ?? params.displayText ?? params.title
		return typeof label === 'string' && label.trim() ? label : null
	} catch {
		// The raw payload and action name are still preserved. A future primary
		// consumer can detect the missing label and fall back to the legacy proto.
		return null
	}
}

/**
 * Extracts renderable UI elements (quick-reply buttons, list rows, template
 * buttons, native-flow CTAs) from an interactive message's content. Returns
 * an empty array for non-interactive messages. Pure — the message proto stays
 * the source of truth; this is just a derived render-mirror.
 */
const extractUiElements = (content: proto.IMessage | undefined | null): UiElement[] => {
	if (!content) return []
	const out: UiElement[] = []

	const bm = content.buttonsMessage
	if (bm) {
		const description = bm.contentText ?? bm.text ?? null
		for (const btn of bm.buttons ?? []) {
			out.push({
				elementType: UI_ELEMENT_TYPE.QUICK_REPLY,
				buttonText: btn.buttonText?.displayText ?? null,
				elementContent: btn.buttonId ?? null,
				footerText: bm.footerText ?? null,
				description
			})
		}
	}

	const lm = content.listMessage
	if (lm) {
		for (const section of lm.sections ?? []) {
			for (const row of section.rows ?? []) {
				out.push({
					elementType: UI_ELEMENT_TYPE.LIST,
					buttonText: row.title ?? lm.buttonText ?? null,
					elementContent: row.rowId ?? null,
					description: row.description ?? row.title ?? null,
					footerText: lm.footerText ?? null
				})
			}
		}
	}

	const tm = content.templateMessage
	const hydrated = tm?.hydratedTemplate ?? tm?.hydratedFourRowTemplate
	if (tm && hydrated) {
		for (const btn of hydrated.hydratedButtons ?? []) {
			const label =
				btn.quickReplyButton?.displayText ?? btn.urlButton?.displayText ?? btn.callButton?.displayText ?? null
			const value = btn.quickReplyButton?.id ?? btn.urlButton?.url ?? btn.callButton?.phoneNumber ?? null
			out.push({
				elementType: UI_ELEMENT_TYPE.TEMPLATE,
				templateId: tm.templateId ?? null,
				buttonText: label,
				elementContent: value,
				footerText: hydrated.hydratedFooterText ?? null,
				description: hydrated.hydratedContentText ?? null
			})
		}
	}

	for (const im of [content.interactiveMessage, tm?.interactiveMessageTemplate]) {
		if (!im) continue
		const nativeFlow = im.nativeFlowMessage
		if (nativeFlow) {
			for (const btn of nativeFlow.buttons ?? []) {
				out.push({
					elementType: UI_ELEMENT_TYPE.NATIVE_FLOW,
					buttonText: nativeFlowButtonLabel(btn.buttonParamsJson),
					elementContent: btn.buttonParamsJson ?? null,
					footerText: im.footer?.text ?? null,
					description: im.body?.text ?? null,
					nativeFlowName: btn.name ?? null
				})
			}
		} else if (im.carouselMessage) {
			for (const [cardIndex, card] of (im.carouselMessage.cards ?? []).entries()) {
				for (const [buttonIndex, btn] of (card.nativeFlowMessage?.buttons ?? []).entries()) {
					out.push({
						elementType: UI_ELEMENT_TYPE.NATIVE_FLOW,
						buttonText: nativeFlowButtonLabel(btn.buttonParamsJson),
						elementContent: btn.buttonParamsJson ?? null,
						footerText: card.footer?.text ?? im.footer?.text ?? null,
						description: card.body?.text ?? im.body?.text ?? null,
						nativeFlowName: btn.name ?? null,
						context: { containerType: 'carousel', cardIndex, buttonIndex }
					})
				}
			}
		}
	}

	return out
}

const processMessage = async (message: WAMessage, processContext: ProcessMessageContext) => {
	const {
		shouldProcessHistoryMsg,
		placeholderResendCache,
		ev,
		creds,
		signalRepository,
		keyStore,
		logger,
		options,
		getMessage,
		orphanQueue,
		appStateBackend,
		contactRefreshBackend,
		locationBackend,
		statusBackend,
		messageStoreBackend,
		receiptBackend,
		mediaBackend,
		addOnBackend,
		historySyncCoordinator,
		onHistorySyncCommitted,
		onAppStateSyncKeyRequest,
		onAppStateSyncKeyShare
	} = processContext
	const meUser = creds.me
	if (!meUser) {
		logger?.warn({ messageKey: message.key }, 'processMessage: creds.me not set, skipping message')
		return
	}

	const meId = meUser.id
	const { accountSettings } = creds
	// What a REVOKE verdict reads (attachRevokeAuthorization): the mirror and the known LID mapping.
	const revokeAuthorizationContext: RevokeAuthorizationContext = {
		meId,
		meLid: meUser.lid,
		messageStoreBackend,
		lidMapping: signalRepository?.lidMapping,
		logger
	}

	const replayMessageSecretOrphan = async (entry: OrphanEntry): Promise<void> => {
		try {
			// The current parent is authoritative: consumer-backed getMessage()
			// implementations cannot generally observe the message that is still
			// being processed by this invocation.
			const hydrated = await hydrateMessageSecretEnvelope(entry.message, processContext, message.message ?? undefined)
			if (!hydrated) {
				// The live child was admitted as `pending-envelope`; admit the plaintext
				// it became before anything is emitted. A rejection skips the emission
				// (caught below); the consumer still holds the pending envelope.
				const admission = pendingEnvelopeAdmissions.get(entry.message)
				if (admission && processContext.admitMessage) {
					pendingEnvelopeAdmissions.delete(entry.message)
					await attachRevokeAuthorization(entry.message, revokeAuthorizationContext)
					await processContext.admitMessage(entry.message, { ...admission, type: 'notify', phase: 'ready' })
				}

				// The child is now ordinary plaintext protocol traffic. Run it through
				// the same processMessage path as a live child so side effects remain
				// identical. processMessage deliberately does not own the normal
				// messages.upsert emission, so replay emits the standard envelope here.
				await processMessage(entry.message, processContext)
				ev.emit('messages.upsert', { messages: [entry.message], type: 'notify' })
			}
		} catch (err) {
			// A malformed dependent must not prevent delivery of the parent or the
			// remaining queued children. The live envelope is never emitted as
			// opaque ciphertext.
			logger?.warn(
				{ err, orphanKind: entry.kind, messageKey: entry.message.key },
				'failed to replay encrypted CAG orphan'
			)
		}
	}

	if (await hydrateMessageSecretEnvelope(message, processContext)) return
	ensureNormalizedRevokeTargetKey(message, meId, meUser.lid)

	/**
	 * Whether a disappearing setting is the chat's current one. Best-effort like the other
	 * msgstore writes here: without a store, or on its failure, the setting still applies.
	 */
	const applyChatEphemeralSetting = (
		chatJid: string,
		protocol: proto.Message.IProtocolMessage,
		settingTimestampMs: number
	): boolean => {
		if (!messageStoreBackend) return true
		try {
			return messageStoreBackend.applyChatEphemeralSetting({
				chatJid,
				expiration: protocol.ephemeralExpiration || 0,
				afterReadDuration: protocol.afterReadDuration || 0,
				settingTimestampMs
			})
		} catch (err) {
			logger?.warn({ err, chatJid }, 'multi-db-sqlite: chat disappearing setting not stored')
			return true
		}
	}

	const chat: Partial<Chat> = { id: jidNormalizedUser(getChatId(message.key)) }
	const isUnavailableViewOnce = isUnavailableViewOnceMessage(message)
	const isRealMsg = isRealMessage(message)

	if (isRealMsg) {
		chat.messages = [{ message }]
		chat.conversationTimestamp = toNumber(message.messageTimestamp)
		// only increment unread count if not CIPHERTEXT and from another person
		if (shouldIncrementChatUnread(message)) {
			chat.unreadCount = (chat.unreadCount || 0) + 1
		}
	}

	/**
	 * Ends the location.db shares of a REVOKE's target, as the app's live-location
	 * observer does for each original its revoke store deleted (the original it
	 * selected, consumer 2.26.42.2 `C252819r.java:576`, notified at :701): it
	 * stops the share of that message's own sender only, and only when the share
	 * is that message's (`AJJ.java:95-143`: sender `B5L()` at :134, key check at
	 * :137, `C13W.A0A` at :138, `C13W.java:662-699`; Business 2.26.40.73
	 * `A8O.java:81-129`, `C239313q.java:659`). `outcome` is what the mirror did
	 * with the rows of the key:
	 * - rows revoked (`revokedTargets`): for our own message, a 1:1 chat or a
	 *   newsletter every share of the key; anywhere else the shares of each
	 *   revoked row's recorded sender and of the target author the verdict names
	 *   (the revoke's author when accepted on its author, the bot, or the
	 *   participant an admin or our own revoke names), in their PN/LID and hosted
	 *   forms (revokeShareResourceForms); every share of the key only when a
	 *   revoked row has no recorded sender and the verdict names no author;
	 * - rows of the key, none revoked (not the target's, or kept by the drop
	 *   rules): nothing ends, as the app deletes no original;
	 * - no row of the key, or no outcome (no mirror, a mirror failure, a target
	 *   not stored yet, a revoke queued or dropped): the shares the verdict names
	 *   end at once (revokeVerdictShareResources).
	 * Queued in msgstore.db first (endLocationSharesThroughQueue): a location.db
	 * failure leaves the cleanup queued for the next drain, and ending an ended
	 * share again ends nothing. Never throws.
	 */
	const endRevokeLocationShares = async (
		targetKey: WAMessageKey,
		decision: AuthorizedRevokeDecision,
		outcome?: RecordRevokeResult
	): Promise<void> => {
		if (!locationBackend || !targetKey.id) return
		try {
			let remoteResources: string[] | undefined
			// (A backend that counts revoked rows without naming them is read as no outcome.)
			if (!outcome || (!outcome.revoked && !outcome.kept) || outcome.revokedTargets.length < outcome.revoked) {
				remoteResources = revokeVerdictShareResources(targetKey, decision)
			} else if (!outcome.revokedTargets.length) {
				return
			} else if (!revokeTargetIsWholeKey(targetKey)) {
				const named =
					revokeVerdictShareResources(targetKey, decision) ?? (targetKey.participant ? [targetKey.participant] : [])
				const senders = outcome.revokedTargets.map(target => target.senderJid)
				remoteResources =
					senders.some(sender => !sender) && !named.length
						? undefined
						: await revokeShareResourceForms(revokeAuthorizationContext, [...senders, ...named])
			}

			const chatForms = await revokeIdentityForms(revokeAuthorizationContext, [targetKey.remoteJid])
			endLocationSharesThroughQueue(messageStoreBackend, locationBackend, {
				chatJid: jidNormalizedUser(targetKey.remoteJid ?? ''),
				chatForms: [...new Set(chatForms.flatMap(form => [form, hostedChatCounterpart(form) ?? form]))],
				fromMe: !!targetKey.fromMe,
				keyId: targetKey.id,
				...(remoteResources ? { remoteResources } : {})
			})
		} catch (err) {
			logger?.warn({ err, targetKey }, 'failed to end the location.db share of a revoked message')
		}
	}

	/**
	 * Durably records an authorized REVOKE of the whole key (our own message, a
	 * 1:1 chat) whose target the mirror holds under none of `recordChats`, under
	 * each of them (MessageStoreBackend.recordUnmatchedRevoke: only for a PN, LID
	 * or hosted user chat whose PN/LID pair is not known yet), as the app keeps a
	 * revoke without its original as an orphaned edit (consumer 2.26.42.2
	 * `C252819r.java:2243-2262`) whatever its caller knows: emitRevokeUpdate calls
	 * it when the consumer's getMessage had the original, the live path when
	 * neither the consumer nor the mirror had it (the revoke then waits in the
	 * orphan queue, or is dropped without one). The record is the revoke stanza's
	 * own key; a redelivered stanza keeps its first record. Never throws.
	 */
	const recordUnmatchedRevokes = (
		revokeStanza: WAMessage,
		targetKey: WAMessageKey,
		decision: AuthorizedRevokeDecision,
		recordChats: readonly string[]
	): void => {
		if (!messageStoreBackend || !targetKey.id || !revokeStanza.key.id || !revokeTargetIsWholeKey(targetKey)) return
		const { verdict } = decision
		const adminJid = verdict.admin ? jidNormalizedUser(getKeyAuthor(revokeStanza.key, meId)) : undefined
		for (const chatJid of recordChats) {
			try {
				messageStoreBackend.recordUnmatchedRevoke({
					chatJid,
					fromMe: !!targetKey.fromMe,
					revokedKeyId: targetKey.id,
					revokeTimestamp: toNumber(revokeStanza.messageTimestamp ?? 0),
					...(adminJid ? { adminJid } : {}),
					dropOldOrTerminal: revokeDropRulesApply(revokeStanza.key, targetKey, verdict),
					revokeKey: { id: revokeStanza.key.id, fromMe: !!revokeStanza.key.fromMe }
				})
			} catch (err) {
				logger?.warn({ err }, 'failed to record an unmatched revoke')
			}
		}
	}

	/** Emits the REVOKE update once the target message is confirmed to exist —
	 * shared by the live path (case REVOKE below) and orphan replay. Only for an
	 * authorized verdict; an admin revoke records its author as admin_jid, as the
	 * app's revoke store writes admin_jid_row_id for the admin revoke class only
	 * (consumer 2.26.42.2 `AnonymousClass844.java:27`; the admin is the revoke's
	 * author, `C31315Ds6.java:48-50`). The target's rows (revokeMirrorTarget) are
	 * revoked under every chat of `recordChats` that holds them (see
	 * revokeTargetRecordChats), unless the app's drop rules keep them; the update
	 * is emitted either way. A revoke of the whole key that finds no row is
	 * recorded durably (recordUnmatchedRevokes). The location.db shares then end
	 * as those rows say (endRevokeLocationShares), on the live path and at orphan
	 * replay alike.
	 * Returns what the mirror did with the rows of the key. */
	const emitRevokeUpdate = async (
		revokeStanza: WAMessage,
		targetKey: WAMessageKey,
		decision: AuthorizedRevokeDecision,
		recordChats: readonly string[]
	): Promise<RecordRevokeResult> => {
		const { verdict } = decision
		// revokeMessageTimestamp (WebMessageInfo field 52) carries the revoke stanza's
		// own time, in seconds like messageTimestamp, so a consumer can apply the
		// app's `revoke-drop-old` rule (revoke.ts - original.ts > 72 h, C24720xD.java:422;
		// the jadx condition drops a negation, smali 0xD.2.smali:1722-1760).
		// revokeAuthorization is the verdict applied here, so a consumer tells a
		// revoke checked against the target (every basis but claimed-author) from
		// one only the target key alleges (claimed-author). Added to the update; the
		// fields that were already there are unchanged.
		ev.emit('messages.update', [
			{
				key: targetKey,
				update: {
					message: null,
					messageStubType: WAMessageStubType.REVOKE,
					key: revokeStanza.key,
					revokeAuthorization: verdict,
					...(revokeStanza.messageTimestamp
						? {
								revokeMessageTimestamp: revokeStanza.messageTimestamp,
								// Same instant in ms, the unit the app compares in.
								revokeTimestampMs: toNumber(revokeStanza.messageTimestamp) * 1000
							}
						: {})
				}
			}
		])

		const outcome: RecordRevokeResult = { revoked: 0, kept: 0, revokedTargets: [] }
		let mirrorFailed = false
		if (messageStoreBackend && targetKey.id) {
			const adminJid = verdict.admin ? jidNormalizedUser(getKeyAuthor(revokeStanza.key, meId)) : undefined
			const target = await revokeMirrorTarget(revokeAuthorizationContext, revokeStanza.key, targetKey, decision)
			for (const chatJid of recordChats) {
				try {
					const result = messageStoreBackend.recordRevoke({
						chatJid,
						fromMe: !!targetKey.fromMe,
						revokedKeyId: targetKey.id,
						revokeTimestamp: toNumber(revokeStanza.messageTimestamp ?? 0),
						...(adminJid ? { adminJid } : {}),
						...target
					})
					outcome.revoked += result?.revoked ?? 0
					outcome.kept += result?.kept ?? 0
					outcome.revokedTargets.push(...(result?.revokedTargets ?? []))
				} catch (err) {
					mirrorFailed = true
					logger?.warn({ err }, 'failed to record message_revoked row')
				}
			}

			// No row of the whole key under any chat the target was looked up in: the
			// mirror may hold it under the 1:1 chat's other PN/LID form, which jid_map
			// does not link yet. The late-pair pass applies the record once it does.
			if (!mirrorFailed && !outcome.revoked && !outcome.kept)
				recordUnmatchedRevokes(revokeStanza, targetKey, decision, recordChats)
		}

		// A mirror that failed cannot say which rows it revoked: the verdict decides.
		await endRevokeLocationShares(targetKey, decision, mirrorFailed ? undefined : outcome)
		return outcome
	}

	/** Decrypts + emits an event-response once the event-creation message is known
	 * — shared by the live path (encEventResponseMessage branch below) and orphan
	 * replay. `eventMsg` is the creation message's decrypted content (either fetched
	 * via getMessage on the live path, or — on replay — the just-arrived message's
	 * own `content`, since replay only runs once that message is being processed). */
	const decryptAndEmitEventResponse = async (
		responseStanza: WAMessage,
		encEventResponse: proto.Message.IEncEventResponseMessage,
		creationMsgKey: WAMessageKey,
		eventMsg: proto.IMessage
	): Promise<void> => {
		try {
			const meIdNormalised = jidNormalizedUser(meId)
			const meLidNormalised = meUser.lid ? jidNormalizedUser(meUser.lid) : undefined
			// The sender pairs creator and responder in one addressing: phone numbers
			// in 1:1 chats, while in a LID group it encrypts with its own LID and the
			// creator's LID (ELF.A03). Android's receiver (ELF.A04) tries the pair it
			// got and then the other addressing; so does this, phone numbers first.
			// Only mappings already known are used: receiving never triggers a USync.
			const forms = async (...jids: Array<string | null | undefined>): Promise<string[]> => {
				const all = new Set<string>()
				for (const jid of jids) {
					if (!jid) continue
					const normalized = jidNormalizedUser(jid)
					all.add(normalized)
					const pair = isLidUser(normalized)
						? await signalRepository.lidMapping.getPNForLID(normalized)
						: await signalRepository.lidMapping.getKnownLIDForPN(normalized)
					if (pair) all.add(jidNormalizedUser(pair))
				}

				return [...all].sort((left, right) => Number(isLidUser(left)) - Number(isLidUser(right)))
			}

			const own = [meIdNormalised, meLidNormalised].filter((value): value is string => !!value)
			const responders = responseStanza.key.fromMe
				? own
				: await forms(
						getKeyAuthor(responseStanza.key, meIdNormalised),
						responseStanza.key.participantAlt || responseStanza.key.remoteJidAlt
					)
			// The creation key is written from the responder's side: fromMe=true there is
			// the responder's own event; otherwise its author is participant/chat (maybe us).
			const eventCreatorKey = creationMsgKey.participant || creationMsgKey.remoteJid!
			const creators = creationMsgKey.fromMe
				? responseStanza.key.fromMe
					? own
					: responders
				: own.some(jid => areJidsSameUser(jid, eventCreatorKey))
					? own
					: await forms(eventCreatorKey)

			// Checked after the identity lookups, as before: a replay keeps awaiting them.
			const eventEncKey = eventMsg?.messageContextInfo?.messageSecret
			if (!eventEncKey) {
				logger?.warn({ creationMsgKey }, 'event response: missing messageSecret for decryption')
				return
			}

			let responseMsg: proto.Message.EventResponseMessage | undefined
			let err: unknown
			for (const eventCreatorJid of creators) {
				for (const responderJid of responders) {
					try {
						responseMsg = decryptEventResponse(encEventResponse, {
							eventEncKey,
							eventCreatorJid,
							eventMsgId: creationMsgKey.id!,
							responderJid
						})
						break
					} catch (error) {
						// another addressing pair: AES-GCM authentication rejects a wrong one
						err = error
					}
				}

				if (responseMsg) break
			}

			if (!responseMsg) {
				logger?.warn({ err, creationMsgKey, creators, responders }, 'failed to decrypt event response')
				return
			}

			const eventResponse = {
				eventResponseMessageKey: responseStanza.key,
				senderTimestampMs: responseMsg.timestampMs!,
				response: responseMsg
			}

			// Normalize creationMsgKey JIDs for the emitted event
			const normalizedCreationKey = { ...creationMsgKey }
			await normalizeKeyLidToPn(normalizedCreationKey, signalRepository.lidMapping, logger)

			ev.emit('messages.update', [
				{
					key: normalizedCreationKey,
					update: {
						eventResponses: [eventResponse]
					}
				}
			])
		} catch (err) {
			logger?.warn({ err, creationMsgKey }, 'failed to decrypt event response')
		}
	}

	const content = normalizeMessageContent(message.message)

	// unarchive chat if it's a real message, or someone reacted to our message
	// and we've the unarchive chats setting on
	if ((isRealMsg || content?.reactionMessage?.key?.fromMe) && accountSettings?.unarchiveChats) {
		chat.archived = false
		chat.readOnly = false
	}

	// Mirrors real messages into msgstore.db's message/chat tables when
	// configured. Never allowed to affect message processing: best-effort
	// side channel, same rule as the other optional multi-db-sqlite mirrors
	// in this file. Also mirrors media metadata and poll-creation options
	// via the same messageRowId, since both hang off the message row.
	let canReplayOrphans = !messageStoreBackend
	// The record outcome of this call, read by the message_location mirror below.
	let recordedMessageRowId: number | undefined
	let recordKeptDeleted = false
	if (messageStoreBackend && isRealMsg && message.key.id) {
		let messageRowId: number | undefined
		try {
			const senderJid = getKeyAuthor(message.key, meId)
			const authorDeviceJid = rawProtocolSenders.get(message) || senderJid
			const androidMessageType = mapMessageToAndroidType(message.message)
			const isViewOnce = isUnavailableViewOnce || isAndroidViewOnceMessageType(androidMessageType)
			if (androidMessageType === null && !isUnavailableViewOnce) {
				logger?.warn(
					{
						messageId: message.key.id,
						chatJid: chat.id,
						fromMe: !!message.key.fromMe,
						contentKeys: Object.keys(content ?? message.message ?? {})
					},
					'multi-db-sqlite: real message has no confirmed Android message_type mapping'
				)
			}

			messageRowId = messageStoreBackend.recordMessage({
				chatJid: chat.id!,
				fromMe: !!message.key.fromMe,
				keyId: message.key.id,
				senderJid: message.key.fromMe ? null : jidNormalizedUser(senderJid),
				// Web ERROR=0 has no lossless Android status equivalent. Match
				// history-sync mirroring and preserve NULL instead of fabricating
				// Android PENDING=0 for a terminally failed message.
				status:
					message.status === proto.WebMessageInfo.Status.ERROR
						? null
						: (mapWebMessageStatusToAndroid(message.status) ?? 0),
				timestamp: toNumber(message.messageTimestamp ?? 0),
				nativeTimestampMs: toNumber(message.messageTimestamp ?? 0) * 1000,
				// A live row inserted here takes its own row id as sort id, as the app's insert does.
				nativeSortProducer: 'live',
				...(message.starred !== null && message.starred !== undefined ? { starred: message.starred } : {}),
				receivedTimestamp: Date.now(),
				messageType: androidMessageType,
				textData: content?.extendedTextMessage?.text ?? content?.conversation ?? null,
				viewMode: isViewOnce ? 0 : null,
				viewOnceState: isViewOnce ? ANDROID_VIEW_ONCE_STATE.UNOPENED : null,
				recipientCount: takeRelayedRecipientCount(message.message),
				authorDeviceJid,
				messageSecret: getMessageSecretForStorage(message, content),
				album: content?.albumMessage
					? {
							expectedImageCount: content.albumMessage.expectedImageCount ?? 0,
							expectedVideoCount: content.albumMessage.expectedVideoCount ?? 0
						}
					: null,
				stickerPack: mapStickerPackToMirror(content?.stickerPackMessage),
				incrementUnread: shouldIncrementChatUnread(message)
			})
			recordedMessageRowId = messageRowId
			canReplayOrphans = true
		} catch (err) {
			if (err instanceof MessageKeptDeletedError) {
				recordKeptDeleted = true
				// The mirror deliberately keeps this deleted key deleted (explicit
				// delete tombstone or revoked row). Nothing will re-materialize it, so
				// queued dependents follow the same public path as without a mirror.
				// This includes an own send that reuses a tombstoned id: a WhatsApp
				// key identifies one message, and the mirror cannot tell such a send
				// from a self-sync re-delivery of the deleted one. Info level, so the
				// skip is observable.
				canReplayOrphans = true
				logger?.info(
					{
						messageId: message.key.id,
						chatJid: chat.id,
						fromMe: !!message.key.fromMe,
						table: MESSAGE_MIRROR_TABLE.message_record,
						reason: err.reason
					},
					'multi-db-sqlite: message kept deleted in the mirror'
				)
			} else {
				logger?.warn(
					{
						err,
						...classifyMessageMirrorFailure('message_record', err),
						operation: 'message_record',
						table: MESSAGE_MIRROR_TABLE.message_record,
						messageId: message.key.id,
						primary: 'multi_db_sqlite',
						fallback: 'legacy_message_proto'
					},
					'multi-db-sqlite: message mirror fallback'
				)
			}
		}

		if (messageRowId !== undefined) {
			try {
				receiptBackend?.replayOrphaned(chat.id!, !!message.key.fromMe, message.key.id)
			} catch (err) {
				logger?.warn(
					{ err, messageId: message.key.id, table: 'receipt_orphaned', fallback: 'live_receipt_events' },
					'multi-db-sqlite: failed to replay orphaned receipts; message processing continues'
				)
			}

			// NOTE: message_send_count is intentionally NOT written here. The
			// real msgstore.db capture keeps it at 0 rows — the mobile client
			// uses send_count transiently during send retries and clears it on
			// success, so persisting a count at the (successful) echo would
			// DIVERGE from the device. `MessageStoreBackend.recordSendAttempt`
			// stays available for a consumer that tracks its own retries.

			/* eslint-disable max-depth -- nested optional proto fields are traversed without changing the interactive payload */
			if (mediaBackend) {
				const media =
					content?.imageMessage ||
					content?.videoMessage ||
					content?.audioMessage ||
					content?.documentMessage ||
					content?.stickerMessage
				if (media) {
					runOptionalMessageMirror(logger, 'media_record', message.key.id, () =>
						mediaBackend.recordMedia({
							messageRowId,
							mimeType: media.mimetype ?? null,
							fileLength: media.fileLength ? toNumber(media.fileLength) : null,
							mediaKey: media.mediaKey ? Buffer.from(media.mediaKey) : null,
							directPath: media.directPath ?? null,
							fileSha256: media.fileSha256 ? Buffer.from(media.fileSha256) : null,
							fileEncSha256: media.fileEncSha256 ? Buffer.from(media.fileEncSha256) : null,
							width: 'width' in media ? (media.width ?? null) : null,
							height: 'height' in media ? (media.height ?? null) : null,
							mediaDurationSeconds: 'seconds' in media ? (media.seconds ?? null) : null,
							caption: 'caption' in media ? (media.caption ?? null) : null,
							mediaName: 'fileName' in media ? (media.fileName ?? null) : null
						})
					)

					const thumbnail = content?.imageMessage?.jpegThumbnail || content?.videoMessage?.jpegThumbnail
					if (thumbnail) {
						runOptionalMessageMirror(logger, 'media_thumbnail', message.key.id, () =>
							mediaBackend.recordThumbnail({ messageRowId, thumbnail: Buffer.from(thumbnail) })
						)
					}

					// Pre-download thumbnail metadata (direct_path/mediaKey/hashes) —
					// only image/video carry the dedicated thumbnail fields.
					const thumbSource = content?.imageMessage || content?.videoMessage
					if (thumbSource?.thumbnailDirectPath || thumbnail) {
						runOptionalMessageMirror(logger, 'media_mms_thumbnail', message.key.id, () =>
							mediaBackend.recordMmsThumbnail({
								messageRowId,
								directPath: thumbSource?.thumbnailDirectPath ?? null,
								mediaKey: thumbSource?.mediaKey ? Buffer.from(thumbSource.mediaKey) : null,
								mediaKeyTimestamp: thumbSource?.mediaKeyTimestamp ? toNumber(thumbSource.mediaKeyTimestamp) : null,
								thumbSha256: thumbSource?.thumbnailSha256 ? Buffer.from(thumbSource.thumbnailSha256) : null,
								thumbEncSha256: thumbSource?.thumbnailEncSha256 ? Buffer.from(thumbSource.thumbnailEncSha256) : null,
								microThumbnail: thumbnail ? Buffer.from(thumbnail) : null,
								insertTimestamp: toNumber(message.messageTimestamp ?? 0)
							})
						)
					}

					if (content?.audioMessage?.waveform) {
						runOptionalMessageMirror(logger, 'media_audio_data', message.key.id, () =>
							mediaBackend.recordAudioData({ messageRowId, waveform: Buffer.from(content.audioMessage!.waveform!) })
						)
					}

					const streamingSidecar = content?.videoMessage?.streamingSidecar || content?.audioMessage?.streamingSidecar
					if (streamingSidecar) {
						runOptionalMessageMirror(logger, 'media_streaming_sidecar', message.key.id, () =>
							mediaBackend.recordStreamingSidecar({
								messageRowId,
								sidecar: Buffer.from(streamingSidecar),
								timestamp: toNumber(message.messageTimestamp ?? 0)
							})
						)
					}
				}
			}

			if (addOnBackend) {
				const poll = content?.pollCreationMessage || content?.pollCreationMessageV2 || content?.pollCreationMessageV3
				if (poll) {
					runOptionalMessageMirror(logger, 'poll_record', message.key.id, () =>
						addOnBackend.recordPoll({
							messageRowId,
							encKey: poll.encKey ? Buffer.from(poll.encKey) : null,
							selectableOptionsCount: poll.selectableOptionsCount ?? null
						})
					)
					for (const option of poll.options ?? []) {
						const optionName = option.optionName
						if (!optionName) continue
						runOptionalMessageMirror(logger, 'poll_option_record', message.key.id, () =>
							addOnBackend.recordPollOption({
								messageRowId,
								optionSha256: sha256(Buffer.from(optionName)).toString('base64'),
								optionName
							})
						)
					}
				}

				if (content?.contactMessage?.vcard) {
					runOptionalMessageMirror(logger, 'vcard_record', message.key.id, () =>
						addOnBackend.recordVcard({ messageRowId, vcard: content.contactMessage!.vcard! })
					)
				}

				// A contactsArrayMessage carries several vcards on one message —
				// each is recorded (and deduped) under the same message_row_id.
				for (const contact of content?.contactsArrayMessage?.contacts ?? []) {
					if (contact.vcard) {
						runOptionalMessageMirror(logger, 'vcard_record', message.key.id, () =>
							addOnBackend.recordVcard({ messageRowId, vcard: contact.vcard! })
						)
					}
				}
			}
			/* eslint-enable max-depth */

			// UI rendering data keeps its own failure boundary. The extractor and
			// interactive payload are unchanged, including carousel card order.
			const isInteractive =
				content?.buttonsMessage || content?.listMessage || content?.templateMessage || content?.interactiveMessage
			if (addOnBackend && isInteractive) {
				runOptionalMessageMirror(logger, 'ui_elements_replace', message.key.id, () =>
					addOnBackend.recordUiElements(messageRowId, extractUiElements(content))
				)
			}
		}
	}

	// Replay only after the parent message has had a chance to reach msgstore.db.
	// A queued revoke must never be consumed before recordRevoke can resolve its
	// target row; otherwise the queue entry is lost and the persisted message is
	// left unrevoked.
	if (isRealMsg && orphanQueue && canReplayOrphans) {
		const drained = orphanQueue.drain(message.key)
		for (const entry of drained) {
			const entryContent = normalizeMessageContent(entry.message.message)
			if (entry.kind === 'revoke' && entryContent?.protocolMessage) {
				// Decided again now that the target is here: a revoke queued on the
				// author its target key named must come from this target's author.
				const decision = await attachRevokeAuthorization(entry.message, revokeAuthorizationContext, message)
				const targetKey = entry.message.normalizedRevokeTargetKey
				if (targetKey && decision?.verdict.authorized) {
					// The arrived target was just recorded under this message's chat.
					await emitRevokeUpdate(entry.message, targetKey, { ...decision, verdict: decision.verdict }, [
						...new Set([chat.id!, ...revokeTargetRecordChats(entry.message.key, targetKey)])
					])
				} else {
					logger?.info(
						{ revokeKey: entry.message.key, targetKey, verdict: decision?.verdict },
						'processMessage: queued REVOKE refused against the arrived target, dropping'
					)
				}
			} else if (entry.kind === 'event-response' && entryContent?.encEventResponseMessage) {
				const encEventResponse = entryContent.encEventResponseMessage
				const creationMsgKey = encEventResponse.eventCreationMessageKey
				if (creationMsgKey) {
					await decryptAndEmitEventResponse(entry.message, encEventResponse, creationMsgKey, content!)
				}
			} else if ((entry.kind === 'comment' || entry.kind === 'reaction') && entryContent) {
				await replayMessageSecretOrphan(entry)
			}
		}
	}

	// Poll vote mirror (message_add_on_poll_vote + selected options). Decrypted
	// in-house using the poll creation message's own messageSecret — which we
	// already persisted (message_secret) — so no consumer getMessage is needed.
	// This ONLY populates the typed mirror; the decrypted vote is deliberately
	// NOT re-emitted as a messages.update (event delivery stays a consumer
	// responsibility, per the upstream decision). Best-effort, never throws.
	// The poll is looked up under the chat's PN and LID forms (getMessageByKeyId).
	// A revoked poll gets no vote, as the app's add-on store refuses an add-on
	// for a revoked parent (consumer 2.26.42.2 `C08770ax.java:587,6557-6559`).
	if (addOnBackend && messageStoreBackend && content?.pollUpdateMessage?.vote && message.key.id) {
		try {
			const pollKey = content.pollUpdateMessage.pollCreationMessageKey
			const chatJid = jidNormalizedUser(message.key.remoteJid ?? '')
			const pollRow = pollKey?.id ? messageStoreBackend.getMessageByKeyId(chatJid, !!pollKey.fromMe, pollKey.id) : null
			const pollEncKey = pollRow ? messageStoreBackend.getMessageSecret(pollRow._id) : null
			if (pollRow && pollRow.message_type !== ANDROID_MESSAGE_TYPE.REVOKED && pollEncKey && pollKey?.id) {
				const meIdNorm = jidNormalizedUser(meId)
				const addressingMode = message.key.addressingMode
				const voterJid = await resolvePollCryptoAuthor(
					message.key,
					addressingMode,
					meIdNorm,
					meUser.lid,
					signalRepository.lidMapping
				)
				const pollCreatorJid = await resolvePollCryptoAuthor(
					pollKey,
					addressingMode,
					meIdNorm,
					meUser.lid,
					signalRepository.lidMapping
				)
				const voteMsg = decryptPollVote(content.pollUpdateMessage.vote, {
					pollEncKey,
					pollCreatorJid,
					pollMsgId: pollKey.id,
					voterJid
				})

				const selectedOptionRowIds: number[] = []
				for (const opt of voteMsg.selectedOptions ?? []) {
					const optRowId = addOnBackend.resolvePollOptionRowId(pollRow._id, Buffer.from(opt).toString('base64'))
					if (optRowId !== null) selectedOptionRowIds.push(optRowId)
				}

				addOnBackend.recordPollVote({
					chatJid,
					fromMe: !!message.key.fromMe,
					keyId: message.key.id,
					senderJid: message.key.fromMe ? null : voterJid,
					parentMessageRowId: pollRow._id,
					timestamp: toNumber(message.messageTimestamp ?? 0),
					senderTimestamp: content.pollUpdateMessage.senderTimestampMs
						? toNumber(content.pollUpdateMessage.senderTimestampMs)
						: toNumber(message.messageTimestamp ?? 0),
					selectedOptionRowIds
				})
			}
		} catch (err) {
			const vote = content.pollUpdateMessage.vote
			logger?.warn(
				{
					err,
					addressingMode: message.key.addressingMode,
					pollMsgId: content.pollUpdateMessage.pollCreationMessageKey?.id,
					voteMsgId: message.key.id,
					encPayloadLength: vote.encPayload?.length ?? 0,
					encIvLength: vote.encIv?.length ?? 0
				},
				'failed to record poll vote mirror'
			)
		}
	}

	// Mirror static/live location into location.db when configured.
	// Never allowed to affect message processing: best-effort side channel,
	// same rule as the other optional multi-db-sqlite mirrors in this file.
	if (
		(locationBackend || addOnBackend) &&
		(content?.locationMessage || content?.liveLocationMessage || message.finalLiveLocation)
	) {
		try {
			const liveLocation = content?.liveLocationMessage
			const finalLiveLocation = message.finalLiveLocation
			const loc = content?.locationMessage || liveLocation || finalLiveLocation
			const senderJid = getKeyAuthor(message.key, meId)
			const rawTimestamp = toNumber(message.messageTimestamp ?? 0)
			const messageTimestampMs =
				rawTimestamp >= 1_000_000_000_000 ? rawTimestamp : rawTimestamp > 0 ? rawTimestamp * 1000 : Date.now()
			// What the mirror holds for this message. A record the mirror kept deleted
			// (a revoked or tombstoned key, under either PN/LID form), or a stored row
			// that is revoked (also by an orphan revoke replayed above, in this same
			// call), is deleted content: it writes neither location.db state nor a
			// message_location row, so a revoked message never regains a location
			// and its ended share is not recreated. The message_location row is the
			// one this call recorded; without a record in this call (no real content,
			// or a failed record) it is the stored row found by key. Read here, in the
			// turn that writes location.db below with no await in between: a
			// delete-for-me or a clear committed while this call awaited (replaying
			// queued dependents above) has left a tombstone, or removed the row this
			// call recorded, and its location.db cleanup already ran or is queued.
			// Rows of different senders may share a key id outside our own message, a
			// 1:1 chat and a newsletter (revokeTargetIsWholeKey): there the message is
			// this sender's own row (the one recorded, else the stored row of its
			// sender), and only a revoked row that may be this sender's deletes it
			// (MessageStoreBackend.isMessageDeleted, the record gate's rule), while an
			// explicit-key delete tombstone deletes the key whatever its sender.
			const recordedSender = message.key.fromMe ? null : jidNormalizedUser(senderJid)
			const senderScoped = !revokeTargetIsWholeKey({ remoteJid: chat.id, fromMe: !!message.key.fromMe })
			const locationTarget = ((): { rowId?: number; deleted: boolean } => {
				if (!messageStoreBackend || !message.key.id) return { deleted: false }
				if (recordKeptDeleted) return { deleted: true }
				if (senderScoped) {
					const recorded =
						recordedMessageRowId !== undefined ? messageStoreBackend.getMessageByRowId(recordedMessageRowId) : null
					if (recordedMessageRowId !== undefined && !recorded) return { deleted: true }
					if (messageStoreBackend.isMessageDeleted(chat.id!, false, message.key.id, recordedSender)) {
						return { deleted: true }
					}

					const stored =
						recorded ?? messageStoreBackend.findMessageOfSender(chat.id!, false, message.key.id, recordedSender)
					return { rowId: stored?._id, deleted: false }
				}

				const row = messageStoreBackend.getMessageByKeyId(chat.id!, !!message.key.fromMe, message.key.id)
				if (row?.message_type === ANDROID_MESSAGE_TYPE.REVOKED) return { deleted: true }
				if (recordedMessageRowId !== undefined && !row) return { deleted: true }
				if (messageStoreBackend.isMessageKeyDeleted(chat.id!, !!message.key.fromMe, message.key.id)) {
					return { deleted: true }
				}

				return { rowId: recordedMessageRowId ?? row?._id, deleted: false }
			})()
			// A deleted live location ends a share of it still in location.db: a share
			// written after its deletion was reported (our own revoke queued before
			// this record, the paused send then writing the share; a delete-for-me
			// committed while a send awaited) is otherwise left active until it
			// expires. Where rows of several senders may share the key, only this
			// sender's share ends (its PN/LID form by the jid_map pair, and the hosted
			// form of each), as the app stops the share of the deleted message's own
			// sender (consumer 2.26.42.2 `AJJ.java:134-138`); elsewhere every share of
			// the key.
			if (locationBackend && messageStoreBackend && locationTarget.deleted && liveLocation && message.key.id) {
				try {
					const ownShare = senderScoped
						? [message.key.participant, senderJid]
								.map(jid => (jid ? jidNormalizedUser(jid) : ''))
								.filter(jid => !!jid)
								.flatMap(jid => [jid, hostedChatCounterpart(jid) ?? jid])
								.flatMap(jid => messageStoreBackend.aliasForms(jid))
								.flatMap(form => [form, hostedChatCounterpart(form) ?? form])
						: undefined
					endLocationSharesThroughQueue(messageStoreBackend, locationBackend, {
						chatJid: chat.id!,
						chatForms: [
							...new Set(
								messageStoreBackend.aliasForms(chat.id!).flatMap(form => [form, hostedChatCounterpart(form) ?? form])
							)
						],
						fromMe: !!message.key.fromMe,
						keyId: message.key.id,
						...(ownShare ? { remoteResources: [...new Set(ownShare)] } : {})
					})
				} catch (err) {
					logger?.warn({ err, key: message.key }, 'failed to end the location.db share of a deleted live location')
				}
			}

			if (
				locationBackend &&
				!locationTarget.deleted &&
				loc?.degreesLatitude !== undefined &&
				loc?.degreesLatitude !== null &&
				loc?.degreesLongitude !== undefined &&
				loc?.degreesLongitude !== null
			) {
				locationBackend.upsertLocationCache({
					jid: jidNormalizedUser(senderJid),
					latitude: loc.degreesLatitude,
					longitude: loc.degreesLongitude,
					accuracy: loc.accuracyInMeters ?? 0,
					speed: loc.speedInMps ?? 0,
					bearing: loc.degreesClockwiseFromMagneticNorth ?? 0,
					locationTs:
						finalLiveLocation?.timeOffset !== undefined && finalLiveLocation.timeOffset !== null
							? messageTimestampMs + finalLiveLocation.timeOffset * 1000
							: messageTimestampMs
				})
			}

			if (locationBackend && !locationTarget.deleted && liveLocation && message.key.id) {
				const durationSecs =
					typeof message.duration === 'number' && Number.isSafeInteger(message.duration) && message.duration >= 0
						? message.duration
						: 0
				const remoteJid = jidNormalizedUser(message.key.remoteJid ?? '')
				const fromMe = message.key.fromMe ? 1 : 0
				const remoteResource = jidNormalizedUser(
					message.key.fromMe
						? message.key.participant || (isJidGroup(remoteJid) ? '' : remoteJid)
						: message.key.participant || senderJid
				)
				const expires = durationSecs > 0 ? messageTimestampMs + durationSecs * 1000 : LOCATION_OPEN_ENDED_EXPIRES_MS

				if (remoteJid && remoteResource) {
					locationBackend.upsertLocationSharer({
						remoteJid,
						fromMe,
						remoteResource,
						expires,
						messageId: message.key.id
					})
				}
			}

			// Also mirrors the per-message location row (msgstore.db's
			// message_location — a different concern than location.db above:
			// this is the location DATA attached to this specific message,
			// not the jid-level live-share state).
			if (addOnBackend && messageStoreBackend && message.key.id && (content?.locationMessage || liveLocation)) {
				const rowId = locationTarget.rowId
				if (
					rowId !== undefined &&
					loc?.degreesLatitude !== undefined &&
					loc?.degreesLatitude !== null &&
					loc?.degreesLongitude !== undefined &&
					loc?.degreesLongitude !== null
				) {
					const finalTimestampMs =
						finalLiveLocation?.timeOffset !== undefined && finalLiveLocation.timeOffset !== null
							? messageTimestampMs + finalLiveLocation.timeOffset * 1000
							: finalLiveLocation
								? messageTimestampMs
								: null
					addOnBackend.recordLocation({
						messageRowId: rowId,
						chatJid: chat.id!,
						latitude: loc.degreesLatitude,
						longitude: loc.degreesLongitude,
						placeName: content?.locationMessage?.name ?? null,
						placeAddress: content?.locationMessage?.address ?? null,
						url: content?.locationMessage?.url ?? null,
						liveLocationShareDurationSecs: liveLocation ? (message.duration ?? 0) : null,
						liveLocationSequenceNumber: liveLocation?.sequenceNumber ? toNumber(liveLocation.sequenceNumber) : null,
						liveLocationFinalLatitude: finalLiveLocation?.degreesLatitude ?? null,
						liveLocationFinalLongitude: finalLiveLocation?.degreesLongitude ?? null,
						liveLocationFinalTimestampMs: finalTimestampMs,
						mapDownloadStatus: 0
					})
				}
			}

			if (finalLiveLocation && message.key.id) {
				if (addOnBackend && messageStoreBackend) {
					const rowId = locationTarget.rowId
					if (
						rowId !== undefined &&
						finalLiveLocation.degreesLatitude !== undefined &&
						finalLiveLocation.degreesLatitude !== null &&
						finalLiveLocation.degreesLongitude !== undefined &&
						finalLiveLocation.degreesLongitude !== null
					) {
						addOnBackend.recordFinalLiveLocation({
							messageRowId: rowId,
							latitude: finalLiveLocation.degreesLatitude,
							longitude: finalLiveLocation.degreesLongitude,
							timestampMs:
								finalLiveLocation.timeOffset !== undefined && finalLiveLocation.timeOffset !== null
									? messageTimestampMs + finalLiveLocation.timeOffset * 1000
									: messageTimestampMs
						})
					}
				}

				locationBackend?.endLocationSharersForMessage(
					jidNormalizedUser(message.key.remoteJid ?? ''),
					message.key.fromMe ? 1 : 0,
					message.key.id
				)
			}
		} catch (err) {
			logger?.warn({ err }, 'failed to record location.db row')
		}
	}

	// Mirror received status/story updates into status.db when
	// configured. Never allowed to affect message processing. `isRealMsg`
	// excludes protocolMessage/reactionMessage/pollUpdateMessage (see its
	// own doc) — without this guard, a REVOKE or reaction addressed to
	// status@broadcast was recorded as if it were new status content
	// (confirmed real bug).
	if (statusBackend && isRealMsg && isJidStatusBroadcast(message.key.remoteJid ?? '') && message.key.id) {
		try {
			const senderJid = getKeyAuthor(message.key, meId)
			statusBackend.recordReceivedStatus({
				senderUserJid: jidNormalizedUser(senderJid),
				uuid: message.key.id,
				timestamp: toNumber(message.messageTimestamp ?? 0),
				textData: content?.extendedTextMessage?.text ?? content?.conversation ?? null
			})
		} catch (err) {
			logger?.warn({ err }, 'failed to record status.db row')
		}
	}

	const protocolMsg = content?.protocolMessage
	if (protocolMsg) {
		// Self-only protocol messages legitimately arrive from OUR OWN account on any device — the
		// primary phone (no device suffix) routinely sends APP_STATE_SYNC_KEY_SHARE / HISTORY_SYNC
		// to its linked companions without `fromMe` being set, and may address us via PN or LID.
		// Compare by user (same WhatsApp account, any device) instead of strict fromMe — otherwise
		// we drop the keys the phone is trying to share and app state sync hangs on "missing key
		// from v0, parking after 2 attempts".
		const fromJid = rawProtocolSenders.get(message) || message.key.participant || message.key.remoteJid || ''
		const isFromOwnAccount =
			message.key.fromMe ||
			areJidsSameUser(fromJid, meId) ||
			(meUser.lid ? areJidsSameUser(fromJid, meUser.lid) : false)
		if (
			protocolMsg.type !== null &&
			protocolMsg.type !== undefined &&
			SELF_ONLY_PROTOCOL_TYPES.has(protocolMsg.type) &&
			!isFromOwnAccount
		) {
			logger?.warn(
				{ msgId: message.key.id, type: protocolMsg.type, from: message.key.participant || message.key.remoteJid },
				'dropping spoofed self-only protocolMessage from non-self origin'
			)
			return
		}

		switch (protocolMsg.type) {
			case proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION:
				const histNotification = protocolMsg.historySyncNotification
				if (!histNotification) {
					break
				}

				const process = shouldProcessHistoryMsg
				const isLatest = !creds.processedHistoryMessages?.length

				logger?.info(
					{
						syncType: histNotification.syncType,
						chunkOrder: histNotification.chunkOrder,
						progress: histNotification.progress,
						fileLength: histNotification.fileLength ? toNumber(histNotification.fileLength) : 0,
						hasInlinePayload: Boolean(histNotification.initialHistBootstrapInlinePayload?.length),
						process,
						id: message.key.id,
						isLatest
					},
					'got history notification'
				)

				if (process) {
					if (historySyncCoordinator) {
						await historySyncCoordinator.enqueue(message.key, message.messageTimestamp, histNotification)
						logger?.debug(
							{ id: message.key.id, syncType: histNotification.syncType, chunkOrder: histNotification.chunkOrder },
							'history sync notification admitted to durable queue'
						)
					} else {
						// Compatibility path for custom AuthenticationState implementations
						// that do not expose the optional durable queue capability.
						const data = await downloadAndProcessHistorySyncNotification(histNotification, options, logger)
						await applyProcessedHistorySync(
							data,
							{ signalRepository, keyStore, logger, messageStoreBackend },
							undefined,
							false
						)
						emitProcessedHistorySync(data, ev, {
							isLatest,
							chunkOrder: histNotification.chunkOrder,
							peerDataRequestSessionId: histNotification.peerDataRequestSessionId
						})
						if (histNotification.syncType !== proto.HistorySync.HistorySyncType.ON_DEMAND) {
							ev.emit('creds.update', {
								processedHistoryMessages: [
									...(creds.processedHistoryMessages || []),
									{ key: message.key, messageTimestamp: message.messageTimestamp }
								]
							})
						}

						onHistorySyncCommitted?.(histNotification)
					}
				}

				break
			case proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_REQUEST: {
				const request = protocolMsg.appStateSyncKeyRequest
				if (request && onAppStateSyncKeyRequest) {
					await onAppStateSyncKeyRequest(fromJid, request)
				} else if (request) {
					logger?.debug(
						{ keyCount: request.keyIds?.length ?? 0 },
						'app-state key request ignored without lifecycle capability'
					)
				}

				break
			}

			case proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_SHARE: {
				const keys = protocolMsg.appStateSyncKeyShare?.keys
				if (protocolMsg.appStateSyncKeyShare && onAppStateSyncKeyShare) {
					const newAppStateSyncKeyId = await onAppStateSyncKeyShare(fromJid, protocolMsg.appStateSyncKeyShare)
					if (newAppStateSyncKeyId) ev.emit('creds.update', { myAppStateKeyId: newAppStateSyncKeyId })
					break
				}

				if (keys?.length) {
					let newAppStateSyncKeyId = ''
					let isNewlyGeneratedKey = false
					await keyStore.transaction(async () => {
						const newKeys: string[] = []
						for (const { keyData, keyId } of keys) {
							const keyIdValue = keyId?.keyId
							if (!keyIdValue) {
								continue
							}

							const strKeyId = Buffer.from(keyIdValue).toString('base64')
							newKeys.push(strKeyId)

							if (keyData) {
								// "isNewlyGeneratedKey" — confirmed real field in
								// sync.db.peer_messages' JSON payload (live Frida capture), but
								// neither the server nor this protocolMessage transmit it as a
								// flag — it's a local determination. Inferred here as "was this
								// key ID absent from our store before this share", which matches
								// the field name's own meaning. A share can carry more than one
								// key, but only one peer_messages row is recorded for the whole
								// batch (below, after this loop) — OR the per-key results together
								// so the flag means "at least one key in this share was new"
								// instead of silently keeping only the last key's result.
								if (appStateBackend) {
									const existing = await keyStore.get('app-state-sync-key', [strKeyId])
									isNewlyGeneratedKey = isNewlyGeneratedKey || !existing[strKeyId]
								}

								await keyStore.set({ 'app-state-sync-key': { [strKeyId]: keyData } })
							}

							newAppStateSyncKeyId = strKeyId
						}

						logger?.info({ newAppStateSyncKeyId, newKeys }, 'injecting new app state sync keys')
					}, meId)

					if (appStateBackend && protocolMsg.appStateSyncKeyShare) {
						try {
							const peerMsgId = appStateBackend.recordPeerMessage({
								messageType: PEER_MESSAGE_TYPE_APP_STATE_SYNC_KEY_SHARE,
								keyRemoteJid: message.key.remoteJid ?? '',
								keyFromMe: message.key.fromMe ? 1 : 0,
								keyId: message.key.id ?? '',
								deviceId: meId,
								timestamp: toNumber(message.messageTimestamp ?? 0),
								data: JSON.stringify({
									appStateSyncKeyShareProtoString: Buffer.from(
										proto.Message.AppStateSyncKeyShare.encode(protocolMsg.appStateSyncKeyShare).finish()
									).toString('base64'),
									isNewlyGeneratedKey
								}),
								acked: 0
							})
							appStateBackend.ackPeerMessage(peerMsgId)
						} catch (err) {
							logger?.warn({ err }, 'failed to record peer_messages row for app-state-sync-key-share')
						}
					}

					ev.emit('creds.update', { myAppStateKeyId: newAppStateSyncKeyId })
				} else {
					logger?.info({ protocolMsg }, 'recv app state sync with 0 keys')
				}

				break
			}

			case proto.Message.ProtocolMessage.Type.REVOKE: {
				if (!protocolMsg.key?.id) {
					logger?.debug({ protocolMsg }, 'processMessage: REVOKE with no target id, dropping')
					break
				}

				const targetKey = message.normalizedRevokeTargetKey!
				// authorizeRevoke: our own identities revoke anything, an admin revoke
				// needs edit="8" in a group, and any other revoke must come from the
				// target's sender (or target a bot's message) and never reaches a
				// message of ours. A refused revoke gets no target lookup, no REVOKE
				// update, no orphan entry and no mirror write.
				const decision = await attachRevokeAuthorization(message, revokeAuthorizationContext)
				const verdict = decision?.verdict
				if (!verdict?.authorized) {
					logger?.info(
						{ revokeKey: message.key, targetKey, verdict },
						'processMessage: REVOKE not authorized for its target, dropping'
					)
					break
				}

				let original: proto.IMessage | undefined
				try {
					original = await getMessage(targetKey)
				} catch (err) {
					logger?.warn(
						{ err, targetKey },
						'processMessage: consumer message lookup failed, continuing with store/orphan fallback'
					)
				}

				// The consumer's `getMessage` defaults to `() => undefined`, so a
				// caller that doesn't maintain its own message cache would never
				// record the revoke — even though the multi-db message store DOES
				// have the target. Treat the store as an independent "target known"
				// source: if either the consumer or our own store has the original,
				// process the revoke now instead of queueing it as an orphan.
				//
				// Wrapped in try/catch so a store read error (closed handle,
				// transient I/O) can NEVER reject REVOKE processing — the same
				// "the mirror must never affect message handling" invariant every
				// other multi-db write in this file follows. On failure we fall
				// back to `knownToStore = false` (relies on getMessage / orphan
				// queue), never breaking the delete-for-everyone core path.
				// getMessageByKeyId also reads the chat's other PN/LID form (jid_map
				// pairs only): the target key is normalized to PN while a history row
				// keeps its wire LID key, and recordRevoke revokes the target's rows of
				// the key in both forms (revokeMirrorTarget).
				// The chats are those the row can be recorded under (revokeTargetRecordChats:
				// a broadcast-list message under its sender, a hosted chat's own form).
				// A `claimed-author` verdict stays what it is when only the consumer's
				// getMessage has the original: the update carries it, and the consumer
				// that holds the original is the one that can compare its author.
				const recordChats = revokeTargetRecordChats(message.key, targetKey)
				let knownToStore = false
				try {
					knownToStore =
						!!messageStoreBackend &&
						!!targetKey.id &&
						recordChats.some(
							chat => messageStoreBackend.getMessageByKeyId(chat, !!targetKey.fromMe, targetKey.id!) !== null
						)
				} catch (err) {
					logger?.warn({ err, targetKey }, 'processMessage: REVOKE store lookup failed, treating target as unknown')
				}

				// Neither the consumer nor the mirror holds the target: the mirror may hold
				// it under the 1:1 chat's other PN/LID form, which jid_map does not link
				// yet, so the revoke is kept durably for the late-pair pass too, with or
				// without an orphan queue.
				if (!original && !knownToStore)
					recordUnmatchedRevokes(message, targetKey, { ...decision, verdict }, recordChats)

				// A revoked live location ends its share in location.db, as the app does
				// when it deletes the original (endRevokeLocationShares): emitRevokeUpdate
				// ends the shares of the rows the mirror revoked, and nothing when the
				// mirror holds rows of the key and revoked none (not the target's, or kept
				// by the app's drop rules). A revoke whose target the mirror does not hold
				// (queued for a target not stored yet, or dropped) ends at once the shares
				// its verdict names, also one recorded without a message row.
				if (original || knownToStore) {
					await emitRevokeUpdate(message, targetKey, { ...decision, verdict }, recordChats)
				} else if (orphanQueue) {
					// Out-of-order arrival (common during history sync / offline catch-up):
					// the revoke target isn't in the consumer's store yet. Queue it instead
					// of firing a "delete a message I don't have" no-op — replayed by the
					// drain block near the top of this function, on the future invocation
					// of processMessage() that handles the target message once it arrives.
					orphanQueue.enqueue(targetKey, 'revoke', message)
					logger?.debug({ targetKey }, 'processMessage: REVOKE target not found yet, queued as orphan')
				} else {
					logger?.debug({ targetKey }, 'processMessage: REVOKE target not found, dropping (no orphan queue configured)')
				}

				if (!original && !knownToStore) await endRevokeLocationShares(targetKey, { ...decision, verdict })

				break
			}

			case proto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING:
				Object.assign(chat, {
					ephemeralSettingTimestamp: toNumber(message.messageTimestamp),
					ephemeralExpiration: protocolMsg.ephemeralExpiration || null,
					afterReadDuration: protocolMsg.afterReadDuration || null
				})
				// Kept so a late sync response cannot undo this change. An older setting still
				// goes out as before: only the sync response has the app's ordering rule here.
				applyChatEphemeralSetting(chat.id!, protocolMsg, toNumber(message.messageTimestamp) * 1000)
				break
			case proto.Message.ProtocolMessage.Type.EPHEMERAL_SYNC_RESPONSE: {
				// A contact replies with its chat timer when a message of ours carried an old or
				// missing setting. The app takes it only from the contact, in 1:1, never dated
				// after the envelope and at least as new as its own setting
				// (X/C12I.java:5476, X/AnonymousClass197.java:69-90, in ms). Without a usable time
				// there is nothing to order by, and applying it would overwrite any timer.
				const { remoteJid } = message.key
				const isOneToOne = isAnyPnUser(remoteJid!) || isAnyLidUser(remoteJid!) || isJidMetaAI(remoteJid!)
				const settingTimestamp = toNumber(protocolMsg.ephemeralSettingTimestamp)
				const settingTimestampMs =
					settingTimestamp < EPHEMERAL_SETTING_TIMESTAMP_MS_FROM ? settingTimestamp * 1000 : settingTimestamp
				if (
					isFromOwnAccount ||
					!isOneToOne ||
					settingTimestampMs <= 0 ||
					settingTimestampMs > toNumber(message.messageTimestamp) * 1000
				) {
					logger?.debug(
						{ msgId: message.key.id, remoteJid, settingTimestamp },
						'ignoring EPHEMERAL_SYNC_RESPONSE that does not apply'
					)
					break
				}

				if (!applyChatEphemeralSetting(chat.id!, protocolMsg, settingTimestampMs)) {
					logger?.debug(
						{ msgId: message.key.id, remoteJid, settingTimestamp },
						'ignoring EPHEMERAL_SYNC_RESPONSE older than the setting the chat holds'
					)
					break
				}

				Object.assign(chat, {
					ephemeralSettingTimestamp: Math.floor(settingTimestampMs / 1000),
					ephemeralExpiration: protocolMsg.ephemeralExpiration || null,
					afterReadDuration: protocolMsg.afterReadDuration || null
				})
				break
			}

			case proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE:
				const response = protocolMsg.peerDataOperationRequestResponseMessage
				if (response) {
					// Contact refresh (type 14) reply: facts only — contact data
					// arrives later as syncd contact mutations. Capture the facts
					// on every covered request id, then reconcile pending requests
					// against local syncd state (1:1 with the app's reply handler:
					// settle + wam_companion_contact_refresh facts + patch-log
					// prune once the local collection reaches the target version).
					// Never allowed to affect message processing: best-effort side
					// channel, same rule as the other optional multi-db-sqlite
					// mirrors in this file — a transient store error must not skip
					// the placeholderResendCache cleanup below nor bubble out of
					// processMessage.
					try {
						const contactRefreshReply = extractContactRefreshReply(response)
						if (contactRefreshReply && contactRefreshBackend) {
							const facts = replyFactsForPending(contactRefreshReply)
							// Defensive ceiling on the covered-id loop: a hostile or
							// buggy reply must not turn into unbounded DB writes
							// inside the receive path. The app coalesces only a
							// handful of request ids per reply.
							const coveredIds = contactRefreshReply.coveredRequestIds.slice(0, CONTACT_REFRESH_MAX_COVERED_IDS)
							for (const coveredId of coveredIds) {
								contactRefreshBackend.captureReplyFacts(coveredId, facts)
							}

							const outcome = reconcileContactRefresh(contactRefreshBackend.listPending(), {
								getCollectionVersion: () =>
									appStateBackend?.getCollectionVersion(CONTACT_MUTATION_COLLECTION)?.version ?? null,
								hasPatchAtOrAbove: version => contactRefreshBackend.hasPatchAtOrAbove(version),
								deletePending: refreshId => contactRefreshBackend.deletePending(refreshId),
								deletePatchesAtOrBelow: version => contactRefreshBackend.deletePatchesAtOrBelow(version)
							})
							if (outcome.settled.length > 0) {
								// The settled entries ARE the wam_companion_contact_refresh
								// facts (event id 8586 in the app). Logged until the engine
								// registers the event in its WAM schema.
								logger?.info(
									{ settled: outcome.settled, stillWaiting: outcome.waiting },
									'contact refresh settled (wam_companion_contact_refresh)'
								)
							}
						}
					} catch (err) {
						logger?.warn({ err }, 'failed to process contact refresh reply (wam_companion_contact_refresh)')
					}

					// Retrieve cached metadata BEFORE deletion
					// This preserves original message details that the phone might not send
					const cachedData = response.stanzaId
						? await placeholderResendCache?.get<PlaceholderMessageData | boolean>(response.stanzaId)
						: undefined

					// Clean up cache after retrieving data
					if (response.stanzaId) {
						await placeholderResendCache?.del(response.stanzaId)
					}

					// TODO: IMPLEMENT HISTORY SYNC ETC (sticker uploads etc.).
					const { peerDataOperationResult } = response
					if (!peerDataOperationResult) {
						break
					}

					let recoveredCount = 0
					for (const result of peerDataOperationResult) {
						// XMPP peer-data nonce fallback (482/484 path): the
						// primary device answers our type-9 nonce request with
						// companionCanonicalUserNonceFetchRequestResponse{nonce,
						// waFbid, forceRefresh} — hand it to the waiter feeding
						// the canonical-credential ladder (or the late handler).
						const peerNonce = parsePeerNonceFetchResult(result, response.peerDataOperationRequestType)
						if (peerNonce) {
							deliverPeerNonce(peerNonce)
							continue
						}

						const { placeholderMessageResendResponse: retryResponse } = result

						if (retryResponse) {
							if (!retryResponse.webMessageInfoBytes) {
								continue
							}

							const webMessageInfo = proto.WebMessageInfo.decode(retryResponse.webMessageInfoBytes)

							// Merge cached metadata with decoded message
							// This ensures we don't lose critical information like pushName and LID mappings
							//
							// Message IDs are chosen by the sending client. Before trusting the
							// request-side metadata, verify the response names the same chat,
							// ID and sender (including LID/PN aliases when mapped).
							const requestMatchesResponse =
								!cachedData ||
								typeof cachedData !== 'object' ||
								(await isSamePlaceholderRecovery(cachedData.key, webMessageInfo.key as WAMessageKey, async jid => {
									const normalized = jidNormalizedUser(jid)
									if (!normalized) return []

									if (isAnyLidUser(normalized)) {
										const pn = await signalRepository.lidMapping.getPNForLID(normalized)
										return [normalized, pn ? jidNormalizedUser(pn) : '']
									}

									if (isAnyPnUser(normalized)) {
										// Local lookup only (audit R8): an unknown pair makes the
										// match fail closed (response identity kept as-is).
										const lid = await signalRepository.lidMapping.getKnownLIDForPN(normalized)
										return [normalized, lid ? jidNormalizedUser(lid) : '']
									}

									return [normalized]
								}))

							if (!requestMatchesResponse) {
								logger?.warn(
									{
										requestId: response.stanzaId,
										requestKey: cachedData.key,
										responseKey: webMessageInfo.key
									},
									'PDO response sender does not match request; preserving response identity only'
								)
							} else if (cachedData && typeof cachedData === 'object') {
								// Preserve pushName if not present in PDO response

								if (cachedData.pushName && !webMessageInfo.pushName) {
									webMessageInfo.pushName = cachedData.pushName
									logger?.debug({ msgId: webMessageInfo.key?.id }, 'CTWA: Restored pushName from cached metadata')
								}

								// Preserve participantAlt (LID) if not present in PDO response
								// This is critical for maintaining LID/PN mapping in groups

								if (cachedData.participantAlt && webMessageInfo.key) {
									const msgKey = webMessageInfo.key as WAMessageKey

									if (!msgKey.participantAlt) {
										msgKey.participantAlt = cachedData.participantAlt
										logger?.debug(
											{ msgId: webMessageInfo.key?.id, participantAlt: cachedData.participantAlt },
											'CTWA: Restored participantAlt (LID) from cached metadata'
										)
									}
								}

								// Preserve original participant if not in PDO response

								if (cachedData.participant && webMessageInfo.key && !webMessageInfo.key.participant) {
									webMessageInfo.key.participant = cachedData.participant
									logger?.debug({ msgId: webMessageInfo.key?.id }, 'CTWA: Restored participant from cached metadata')
								}

								// Only use cached timestamp if PDO response doesn't have one
								// PDO response timestamp is more authoritative if present

								if (!webMessageInfo.messageTimestamp && cachedData.messageTimestamp) {
									webMessageInfo.messageTimestamp = cachedData.messageTimestamp
								}
							}

							// Track CTWA message recovery success
							recoveredCount++
							logger?.info(
								{
									msgId: webMessageInfo.key?.id,
									remoteJid: webMessageInfo.key?.remoteJid,
									requestId: response.stanzaId,
									hasMetadata: !!cachedData && typeof cachedData === 'object'
								},
								'CTWA: Successfully recovered message via placeholder resend'
							)

							// Normalize LID→PN in PDO-recovered message key before emitting

							if (webMessageInfo.key && signalRepository) {
								await normalizeKeyLidToPn(webMessageInfo.key as WAMessageKey, signalRepository.lidMapping, logger)
							}

							// PDO recovery is a third `messages.upsert` producer and bypasses
							// `upsertMessage`. Hydrate encrypted CAG envelopes here too so a
							// recovered dependent can never expose ciphertext to consumers.
							if (
								await hydrateMessageSecretEnvelope(webMessageInfo as WAMessage, {
									creds,
									logger,
									signalRepository,
									getMessage,
									orphanQueue
								})
							) {
								continue
							}

							await attachRevokeAuthorization(webMessageInfo as WAMessage, revokeAuthorizationContext)
							// wait till another upsert event is available, don't want it to be part of the PDO response message
							// TODO: parse through proper message handling utilities (to add relevant key fields)
							ev.emit('messages.upsert', {
								messages: [webMessageInfo as WAMessage],
								type: 'notify',
								requestId: response.stanzaId!
							})
						}
					}

					// Update metrics for recovered messages
					if (recoveredCount > 0) {
						metrics.ctwaMessagesRecovered.inc(recoveredCount)
						metrics.ctwaRecoveryRequests.inc({ status: 'success' })
						logger?.debug(
							{ recoveredCount, requestId: response.stanzaId },
							'CTWA: Placeholder resend response processed'
						)
					}
				}

				break
			case proto.Message.ProtocolMessage.Type.MESSAGE_EDIT:
				ev.emit('messages.update', [
					{
						// flip the sender / fromMe properties because they're in the perspective of the sender
						key: { ...message.key, id: protocolMsg.key?.id },
						update: {
							message: {
								editedMessage: {
									message: protocolMsg.editedMessage
								}
							},
							messageTimestamp: protocolMsg.timestampMs
								? Math.floor(toNumber(protocolMsg.timestampMs) / 1000)
								: message.messageTimestamp,
							// The app stores two times per edit (C25340yE.java:59-61):
							// sender_timestamp = ProtocolMessage.timestampMs in ms
							// (C217699iY.java:163), which orders edits (C24710xC.java:172-182)
							// and which the field above truncates to seconds; and
							// edited_timestamp = the edit message's own time, which the edit
							// window compares with the original (C24710xC.java:942-948).
							...(protocolMsg.timestampMs ? { editSenderTimestampMs: toNumber(protocolMsg.timestampMs) } : {}),
							...(message.messageTimestamp ? { editMessageTimestamp: toNumber(message.messageTimestamp) } : {})
						}
					}
				])
				break
			case proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE:
				// Port of upstream WhiskeySockets/Baileys#2609 (`fix: emit member tag
				// removal updates`). Member-tag removal arrives as a `memberLabel`
				// patch with NO populated label, so the previous guard
				// `labelAssociationMsg?.label` silently swallowed the removal event.
				// Mirror WA Web's `WAWebHandleMemberLabelChange` which coerces a
				// missing label to "":
				//   `var f = (n = a.label) != null ? n : "";`
				// followed by `createOrUpdateMemberLabel({ ..., label: f })` —
				// i.e. an empty label IS a valid update, the removal channel.
				const labelAssociationMsg = protocolMsg.memberLabel
				if (labelAssociationMsg) {
					ev.emit('group.member-tag.update', {
						groupId: chat.id!,
						label: labelAssociationMsg.label || '',
						participant: message.key.participant!,
						participantAlt: message.key.participantAlt!,
						messageTimestamp: Number(message.messageTimestamp)
					})
				}

				break
			case proto.Message.ProtocolMessage.Type.LID_MIGRATION_MAPPING_SYNC:
				const encodedPayload = protocolMsg.lidMigrationMappingSyncMessage?.encodedMappingPayload
				if (!encodedPayload) {
					break
				}

				const { pnToLidMappings, chatDbMigrationTimestamp } =
					proto.LIDMigrationMappingSyncPayload.decode(encodedPayload)
				logger?.debug({ pnToLidMappings, chatDbMigrationTimestamp }, 'got lid mappings and chat db migration timestamp')
				const pairs = []
				for (const { pn, latestLid, assignedLid } of pnToLidMappings) {
					const lid = latestLid || assignedLid
					pairs.push({ lid: `${lid}@lid`, pn: `${pn}@s.whatsapp.net` })
				}

				await signalRepository.lidMapping.storeLIDPNMappings(pairs)
				if (pairs.length) {
					for (const { pn, lid } of pairs) {
						await signalRepository.migrateSession(pn, lid)
					}
				}
		}
	} else if (content?.reactionMessage) {
		const reactionKey = content.reactionMessage.key
		if (!reactionKey) {
			logger?.warn({ messageKey: message.key }, 'processMessage: reactionMessage.key missing, skipping')
			return
		}

		const reaction: proto.IReaction = {
			...content.reactionMessage,
			key: message.key
		}
		ev.emit('messages.reaction', [
			{
				reaction,
				key: reactionKey
			}
		])

		// Mirrors the reaction into msgstore.db's message_add_on(+_reaction)
		// tables when configured. The parent is looked up under the chat's PN and
		// LID forms (getMessageByKeyId), so a live reaction meets a history row
		// stored under its wire LID key. No-ops (does not throw) when the
		// reacted-to message isn't locally known — same best-effort convention as
		// MessageStoreBackend.recordRevoke. A revoked parent gets no add-on, as the
		// app's add-on store refuses one (consumer 2.26.42.2 `C08770ax.java:587`,
		// `C1W0.A1E` = message types 15/64 at `C1W0.java:640-643`, refusal at
		// `C08770ax.java:6557-6559`); the public messages.reaction above is kept.
		if (addOnBackend && messageStoreBackend && message.key.id && reactionKey.remoteJid && reactionKey.id) {
			try {
				const parent = messageStoreBackend.getMessageByKeyId(
					jidNormalizedUser(reactionKey.remoteJid),
					!!reactionKey.fromMe,
					reactionKey.id
				)
				if (parent && parent.message_type !== ANDROID_MESSAGE_TYPE.REVOKED) {
					const senderJid = getKeyAuthor(message.key, meId)
					addOnBackend.recordReaction({
						chatJid: jidNormalizedUser(message.key.remoteJid ?? ''),
						fromMe: !!message.key.fromMe,
						keyId: message.key.id,
						senderJid: message.key.fromMe ? null : jidNormalizedUser(senderJid),
						parentMessageRowId: parent._id,
						timestamp: toNumber(message.messageTimestamp ?? 0),
						reaction: content.reactionMessage.text ?? '',
						senderTimestamp: toNumber(content.reactionMessage.senderTimestampMs ?? 0)
					})
				}
			} catch (err) {
				logger?.warn({ err }, 'failed to record message_add_on_reaction row')
			}
		}
	} else if (content?.encEventResponseMessage) {
		const encEventResponse = content.encEventResponseMessage
		const creationMsgKey = encEventResponse.eventCreationMessageKey
		if (!creationMsgKey) {
			logger?.warn({ messageKey: message.key }, 'processMessage: eventCreationMessageKey missing, skipping')
			return
		}

		// we need to fetch the event creation message to get the event enc key
		const eventMsg = await getMessage(creationMsgKey)
		if (eventMsg) {
			await decryptAndEmitEventResponse(message, encEventResponse, creationMsgKey, eventMsg)
		} else if (orphanQueue) {
			// Out-of-order arrival: the event-creation message isn't in the
			// consumer's store yet. Queue it instead of dropping the response —
			// replayed by the drain block near the top of this function, on the
			// future invocation of processMessage() that handles the creation
			// message once it arrives.
			orphanQueue.enqueue(creationMsgKey, 'event-response', message)
			logger?.debug({ creationMsgKey }, 'processMessage: event creation message not found yet, queued as orphan')
		} else {
			logger?.warn({ creationMsgKey }, 'event creation message not found, cannot decrypt response')
		}
	} else if (message.messageStubType) {
		const jid = message.key?.remoteJid!
		//let actor = whatsappID (message.participant)
		let participants: GroupParticipant[]
		const emitParticipantsUpdate = (action: ParticipantAction) =>
			ev.emit('group-participants.update', {
				id: jid,
				author: message.key.participant!,
				authorPn: message.key.participantAlt!,
				authorUsername: message.key.participantUsername!,
				participants,
				action
			})
		const emitGroupUpdate = (update: Partial<GroupMetadata>) => {
			ev.emit('groups.update', [
				{
					id: jid,
					...update,
					author: message.key.participant ?? undefined,
					authorPn: message.key.participantAlt,
					authorUsername: message.key.participantUsername
				}
			])
		}

		const emitGroupRequestJoin = (participant: LIDMapping, action: RequestJoinAction, method: RequestJoinMethod) => {
			ev.emit('group.join-request', {
				id: jid,
				author: message.key.participant!,
				authorPn: message.key.participantAlt!,
				authorUsername: message.key.participantUsername!,
				participant: participant.lid,
				participantPn: participant.pn,
				action,
				method: method!
			})
		}

		const participantsIncludesMe = () =>
			participants.find(p => areJidsSameUser(meId, p.id) || areJidsSameUser(meId, p.phoneNumber))

		switch (message.messageStubType) {
			case WAMessageStubType.GROUP_PARTICIPANT_CHANGE_NUMBER:
				participants = message.messageStubParameters!.map((a: string) => JSON.parse(a)) || []
				emitParticipantsUpdate('modify')
				break
			case WAMessageStubType.GROUP_PARTICIPANT_LEAVE:
			case WAMessageStubType.GROUP_PARTICIPANT_REMOVE:
				participants = message.messageStubParameters!.map((a: string) => JSON.parse(a)) || []
				emitParticipantsUpdate('remove')
				// mark the chat read only if you left the group
				if (participantsIncludesMe()) {
					chat.readOnly = true
				}

				break
			case WAMessageStubType.GROUP_PARTICIPANT_ADD:
			case WAMessageStubType.GROUP_PARTICIPANT_INVITE:
			case WAMessageStubType.GROUP_PARTICIPANT_ADD_REQUEST_JOIN:
				participants = message.messageStubParameters!.map((a: string) => JSON.parse(a)) || []
				if (participantsIncludesMe()) {
					chat.readOnly = false
				}

				emitParticipantsUpdate('add')
				break
			case WAMessageStubType.GROUP_PARTICIPANT_DEMOTE:
				participants = message.messageStubParameters!.map((a: string) => JSON.parse(a)) || []
				emitParticipantsUpdate('demote')
				break
			case WAMessageStubType.GROUP_PARTICIPANT_PROMOTE:
				participants = message.messageStubParameters!.map((a: string) => JSON.parse(a)) || []
				emitParticipantsUpdate('promote')
				break
			case WAMessageStubType.GROUP_CHANGE_ANNOUNCE:
				const announceValue = message.messageStubParameters?.[0]
				emitGroupUpdate({ announce: announceValue === 'true' || announceValue === 'on' })
				break
			case WAMessageStubType.GROUP_CHANGE_RESTRICT:
				const restrictValue = message.messageStubParameters?.[0]
				emitGroupUpdate({ restrict: restrictValue === 'true' || restrictValue === 'on' })
				break
			case WAMessageStubType.GROUP_CHANGE_SUBJECT:
				const name = message.messageStubParameters?.[0]
				chat.name = name
				emitGroupUpdate({ subject: name })
				break
			case WAMessageStubType.GROUP_CHANGE_DESCRIPTION:
				const description = message.messageStubParameters?.[0]
				chat.description = description
				emitGroupUpdate({ desc: description })
				break
			case WAMessageStubType.GROUP_CHANGE_INVITE_LINK:
				const code = message.messageStubParameters?.[0]
				emitGroupUpdate({ inviteCode: code })
				break
			case WAMessageStubType.GROUP_MEMBER_ADD_MODE:
				const memberAddValue = message.messageStubParameters?.[0]
				emitGroupUpdate({ memberAddMode: memberAddValue === 'all_member_add' })
				break
			case WAMessageStubType.GROUP_MEMBERSHIP_JOIN_APPROVAL_MODE:
				const approvalMode = message.messageStubParameters?.[0]
				emitGroupUpdate({ joinApprovalMode: approvalMode === 'on' })
				break
			case WAMessageStubType.GROUP_MEMBERSHIP_JOIN_APPROVAL_REQUEST_NON_ADMIN_ADD: // TODO: Add other events
				const participant = JSON.parse(message.messageStubParameters?.[0] as string) as LIDMapping
				const action = message.messageStubParameters?.[1] as RequestJoinAction
				const method = message.messageStubParameters?.[2] as RequestJoinMethod
				emitGroupRequestJoin(participant, action, method)
				break
		}
	} /*  else if(content?.pollUpdateMessage) {
		const creationMsgKey = content.pollUpdateMessage.pollCreationMessageKey!
		// we need to fetch the poll creation message to get the poll enc key
		// TODO: make standalone, remove getMessage reference
		// TODO: Remove entirely
		const pollMsg = await getMessage(creationMsgKey)
		if(pollMsg) {
			const meIdNormalised = jidNormalizedUser(meId)
			const pollCreatorJid = getKeyAuthor(creationMsgKey, meIdNormalised)
			const voterJid = getKeyAuthor(message.key, meIdNormalised)
			const pollEncKey = pollMsg.messageContextInfo?.messageSecret!

			try {
				const voteMsg = decryptPollVote(
					content.pollUpdateMessage.vote!,
					{
						pollEncKey,
						pollCreatorJid,
						pollMsgId: creationMsgKey.id!,
						voterJid,
					}
				)
				ev.emit('messages.update', [
					{
						key: creationMsgKey,
						update: {
							pollUpdates: [
								{
									pollUpdateMessageKey: message.key,
									vote: voteMsg,
									senderTimestampMs: (content.pollUpdateMessage.senderTimestampMs! as Long).toNumber(),
								}
							]
						}
					}
				])
			} catch(err) {
				logger?.warn(
					{ err, creationMsgKey },
					'failed to decrypt poll vote'
				)
			}
		} else {
			logger?.warn(
				{ creationMsgKey },
				'poll creation message not found, cannot decrypt update'
			)
		}
		} */

	if (Object.keys(chat).length > 1) {
		ev.emit('chats.update', [chat])
	}
}

export default processMessage
