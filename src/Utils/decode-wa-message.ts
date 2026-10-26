import { Boom } from '@hapi/boom'
import { proto } from '../../WAProto/index.js'
import type { MetaAiPromptRequest, WAMessage, WAMessageKey } from '../Types'
import type { SignalRepositoryWithLIDStore } from '../Types/Signal'
import {
	areJidsSameUser,
	type BinaryNode,
	encodeBinaryNode,
	getBinaryNodeChild,
	isHostedLidUser,
	isHostedPnUser,
	isJidBot,
	isJidBroadcast,
	isJidGroup,
	isJidMetaAI,
	isJidNewsletter,
	isJidStatusBroadcast,
	isLidUser,
	isPnUser,
	jidWithoutExplicitZeroDevice
	//	transferDevice
} from '../WABinary'
import { AuthKeysClearedError, InboundDecryptDurabilityError } from './auth-utils'
import { compactError } from './error-log-utils'
import { unpadRandomMax16 } from './generics'
import {
	type InboundDecryptJournal,
	type InboundDecryptJournalEntry,
	InboundDecryptJournalError,
	inboundDecryptJournalKey,
	InboundDecryptJournalWriteError,
	inboundJournalSourceChat
} from './inbound-decrypt-journal'
import type { ILogger } from './logger'
import { rememberMessageEcho } from './message-echo-cache'
import {
	cacheMessageSecretIfPresent,
	decryptMsmsgBotMessage,
	extractMsmsgStanzaInfo,
	type MsmsgSecretCache,
	OrphanMsmsgError
} from './meta-ai-msmsg'
import { retry, RetryExhaustedError, type RetryOptions } from './retry-utils'
import { LibsignalDecryptError } from './suppress-libsignal-logs'
import { rememberUsername } from './username-map'

/**
 * Re-used sentinel for the msgBuffer initializer when the e2e type is `msmsg`
 * (which decodes via decryptMsmsgBotMessage and bypasses the generic
 * `proto.Message.decode(msgBuffer)` path entirely). Avoids `noUnusedLocals` /
 * `used-before-assignment` warnings without paying a per-call alloc.
 */
const EMPTY_UINT8_ARRAY = new Uint8Array(0)

const SELF_SYNC_FIX_LOG_PREFIX = '[InfiniteAPI:SELF-SYNC-FIX]'

export type UnavailableFanoutType =
	| 'bot_unavailable_fanout'
	| 'hosted_unavailable_fanout'
	| 'view_once_unavailable_fanout'

/**
 * Classify a stanza whose content is an `<unavailable>` placeholder.
 *
 * This mirrors WA Web's fanout precedence: bot > hosted > view-once. All three
 * are unrecoverable by PDO; a plain fanout remains recoverable.
 */
export const classifyUnavailableFanout = (stanza: BinaryNode): UnavailableFanoutType | undefined => {
	const content = Array.isArray(stanza.content) ? stanza.content : []
	const unavailable = content.find(child => child.tag === 'unavailable')
	if (!unavailable) return undefined

	const hostedValue = unavailable.attrs.hosted
	const hosted = hostedValue === 'true' || hostedValue === '1'
	if (content.some(child => child.tag === 'bot')) return 'bot_unavailable_fanout'
	if (hosted) return 'hosted_unavailable_fanout'
	if (unavailable.attrs.type === 'view_once') return 'view_once_unavailable_fanout'

	return undefined
}

const getEncType = (stanza: BinaryNode) => {
	if (!Array.isArray(stanza.content)) return undefined

	return stanza.content.find(child => child.tag === 'enc')?.attrs?.type
}

/**
 * Self-sync: the main phone sends a message to a LID-addressed peer.
 * The linked device receives the echo with `from` = own LID,
 * `recipient` = peer LID and `peer_recipient_pn` = that same peer's PN.
 * The official parser exposes this pair as `recipientLid`/`recipientPn`
 * (`F0H.java` -> `C34298F0j.java`, W4B 2.26.35.2), and `C12N.java` stores the
 * recipient mapping on fromMe messages. `EWH.java` adds the PN on send.
 */
export const isRecoverableLidSelfSyncStanza = (stanza: BinaryNode, meId: string, meLid: string) => {
	const { from, recipient, peer_recipient_pn: peerRecipientPn } = stanza.attrs
	const encType = getEncType(stanza)

	return !!(
		from &&
		recipient &&
		peerRecipientPn &&
		isLidUser(from) &&
		isLidUser(recipient) &&
		isPnUser(peerRecipientPn) &&
		areJidsSameUser(from, meId) === false &&
		areJidsSameUser(from, meLid) &&
		areJidsSameUser(recipient, meId) === false &&
		areJidsSameUser(recipient, meLid) === false &&
		(encType === 'msg' || encType === 'pkmsg')
	)
}

export const getSelfSyncChatJid = (stanza: BinaryNode, meId: string, meLid: string) =>
	isRecoverableLidSelfSyncStanza(stanza, meId, meLid) ? stanza.attrs.peer_recipient_pn : undefined

/**
 * Unwrap a `deviceSentMessage` envelope while preserving fields from the OUTER
 * `Message` that the inner payload would otherwise lose. WhatsApp ships some
 * fields — most importantly `messageContextInfo.messageSecret` — on the OUTER
 * `Message` and an empty / partial `messageContextInfo` on the inner. The
 * previous unwrap `msg = msg.deviceSentMessage?.message || msg` silently
 * dropped those outer fields.
 *
 * Why this matters operationally:
 *   - Encrypted edit envelopes (upstream PR #2554) need the original
 *     `messageContextInfo.messageSecret` to derive the edit key. If the
 *     upsert dropped the secret on the fromMe-via-linked-device delivery,
 *     `getMessage` later returns the cached message WITHOUT the secret and
 *     the edit decrypt fails.
 *   - Our Meta AI / FBID bot msmsg cache (`cacheMessageSecretIfPresent`,
 *     called immediately after this unwrap) needs the secret to land
 *     against the outgoing message's id so subsequent bot replies can
 *     decrypt. Without preserving the outer context info, single-device
 *     and linked-device flows both miss the cache for the very first
 *     reply (the audit gap codex flagged on PR #518).
 *
 * Why a per-field merge instead of a generic `{...outer, ...inner}` spread
 * (upstream PR #2566's approach): upstream's spread lets the inner message's
 * `messageContextInfo` ENTIRELY override the outer's. If the inner ships a
 * partial `messageContextInfo` (e.g. just `threadId`), the outer's
 * `messageSecret` is lost. WA Web's `WAWebDeviceSentMessageProtoUtils.l(e)`
 * (extracted via CDP, validated against live captures) merges field-by-field:
 * inner is preferred when present, otherwise outer is used. Each field that
 * matters for downstream decoders is named explicitly. The fall-through
 * `...inner.messageContextInfo` preserves any other future fields whichever
 * side carried them.
 *
 * Returns the input unchanged when there is no `deviceSentMessage` envelope.
 */
export const unwrapDeviceSentMessage = (msg: proto.IMessage): proto.IMessage => {
	const inner = msg.deviceSentMessage?.message
	if (!inner) return msg

	const innerCtx = inner.messageContextInfo
	const outerCtx = msg.messageContextInfo

	// Inner-preferred merge for every messageContextInfo field that
	// WhatsApp Web's `l(e)` handles explicitly. Inner takes precedence so
	// message-local context (the explicit intent of the inner sender) is not
	// overwritten by an outer envelope value — except `limitSharingV2` which
	// WA Web sources from the OUTER only (the message-local inner has no
	// say in the policy attached to the linked-device fanout).
	const messageContextInfo: proto.IMessageContextInfo = {
		...innerCtx,
		messageSecret: innerCtx?.messageSecret ?? outerCtx?.messageSecret,
		messageAssociation: innerCtx?.messageAssociation ?? outerCtx?.messageAssociation,
		limitSharingV2: outerCtx?.limitSharingV2,
		// `threadId` is a `repeated` field in the proto, which `protobufjs`
		// decodes as `[]` (empty array) when absent on the wire — NOT
		// `undefined`. A plain `innerCtx.threadId ?? outerCtx.threadId` would
		// therefore never fall through to the outer side, silently dropping
		// any thread context the outer envelope carried. Treat an empty
		// inner array as "inner didn't set it" so the outer wins. Spec-pinned
		// against `WAWebDeviceSentMessageProtoUtils.l(e)` whose JS source has
		// the same length-check semantics (chatgpt + cubic audit P2).
		threadId: (innerCtx?.threadId?.length ? innerCtx.threadId : null) ?? outerCtx?.threadId ?? [],
		botMetadata: innerCtx?.botMetadata ?? outerCtx?.botMetadata
	}

	return { ...inner, messageContextInfo }
}

/**
 * Extracted to keep the inline e2e-type switch under the `max-depth: 4` lint
 * rule. The msmsg branch otherwise needs an extra `if (e2eType === 'msmsg')`
 * level inside the existing `try { switch { case '...' } }` block, pushing the
 * sender-key-distribution `if/try` further down to depth 5.
 *
 * Note on `lidToPn`: WAWebLidMigrationUtils.toPn is sync in WA Web (looks up
 * an in-memory map). Our LIDMappingStore.getPNForLID is async, so we can't
 * call it from this sync block without restructuring the wider decrypt flow.
 * Empirically the Meta AI "oi" capture is 1:1 (no participant in the cache
 * key) — group bot chats are the only case that needs LID→PN, and they fall
 * back to using the raw LID as the participant component. If group bot
 * support is needed later, pass a pre-resolved sync mapper here.
 */
const decodeIncomingMsmsg = (args: {
	content: Uint8Array
	msmsgCache: MsmsgSecretCache | undefined
	msmsgInfo: ReturnType<typeof extractMsmsgStanzaInfo>
	fullMessage: WAMessage
	stanza: BinaryNode
	author: string
	sender: string
	meLid: string
	meId: string
	logger: ILogger
}): proto.IMessage => {
	const { content, msmsgCache, msmsgInfo, fullMessage, stanza, author, sender, meLid, meId, logger } = args
	if (!msmsgCache) {
		throw new Error('Meta AI msmsg received but no MsmsgSecretCache was wired into decryptMessageNode')
	}

	if (!msmsgInfo) {
		throw new Error('msmsg enc without companion <meta target_id> node')
	}

	return decryptMsmsgBotMessage({
		ciphertext: content,
		stanzaInfo: msmsgInfo,
		stanzaId: fullMessage.key.id || stanza.attrs.id || '',
		authorJid: author,
		chatJid: sender,
		isGroup: isJidGroup(sender) ?? false,
		isFbidBot: isJidMetaAI(author) ?? false,
		meLid,
		meId,
		cache: msmsgCache,
		logger
	})
}

/**
 * Resolves the Signal address a received stanza must be decrypted with.
 *
 * Receive path: local lookup only (audit R8, same rule as R-02 in the
 * messages-recv hybrid guard). The app learns LID<->PN from the stanza itself
 * and never issues a USync IQ while receiving. A local miss is safe: every
 * `migrateSession` caller persists the mapping before moving the sessions to
 * the LID, so without a known mapping no session for this sender can live
 * under the LID and the PN is the correct address.
 */
export const getDecryptionJid = async (sender: string, repository: SignalRepositoryWithLIDStore): Promise<string> => {
	if (isLidUser(sender) || isHostedLidUser(sender)) {
		return sender
	}

	const mapped = await repository.lidMapping.getKnownLIDForPN(sender)
	return mapped || sender
}

const storeMappingFromEnvelope = async (
	stanza: BinaryNode,
	sender: string,
	repository: SignalRepositoryWithLIDStore,
	decryptionJid: string,
	logger: ILogger,
	meId: string,
	meLid: string
): Promise<void> => {
	// TODO: Handle hosted IDs
	const senderAlt = authorLidHint(stanza)

	if (
		senderAlt &&
		isLidUser(senderAlt) &&
		isPnUser(sender) &&
		decryptionJid === sender &&
		!mixesOwnIdentity(sender, senderAlt, meId, meLid)
	) {
		try {
			await repository.lidMapping.storeLIDPNMappings([{ lid: senderAlt, pn: sender }])
			await repository.migrateSession(sender, senderAlt)
			logger.debug({ sender, senderAlt }, 'Stored LID mapping from envelope')
		} catch (error) {
			logger.warn({ sender, senderAlt, error }, 'Failed to store LID mapping')
		}
	}
}

export const NO_MESSAGE_FOUND_ERROR_TEXT = 'Message absent from node'
export const MISSING_KEYS_ERROR_TEXT = 'Key used already or never filled'
export const BAD_MAC_ERROR_TEXT = 'Bad MAC'
/** Texto exibido como messageStub quando o servidor restringe envios.
 *  Port de upstream `4dbbba2891` (PR #2442). */
export const ACCOUNT_RESTRICTED_TEXT = 'Your account has been restricted'

// Single source of truth for decryption retry tuning. Previously the cap
// "3" was hardcoded in three independent places (DECRYPTION_RETRY_CONFIG.
// maxRetries, DECRYPTION_RETRY_OPTIONS.maxAttempts, and the `attempt < 3`
// check inside `shouldRetry`); changing one without the others created
// silent off-by-one mismatches.
const SESSION_RECORD_MAX_ATTEMPTS = 3
const UNKNOWN_ERROR_MAX_ATTEMPTS = 2

// Retry configuration for failed decryption
export const DECRYPTION_RETRY_CONFIG = {
	maxRetries: SESSION_RECORD_MAX_ATTEMPTS,
	baseDelayMs: 100,
	sessionRecordErrors: ['No session record', 'SessionError: No session record'],
	// Audit RETRY-A1 — `'old counter'` e `'Over 2000 messages into the future'`
	// vêm de `Group/group_cipher.ts:86/90` quando a sender-key local está
	// dessincronizada (counter avançou no remetente mas não no receptor).
	// Antes caíam no fallthrough `attempt < UNKNOWN_ERROR_MAX_ATTEMPTS` (2)
	// e disparavam 3 micro-retries inúteis por entrega — a chain já passou
	// daquele counter, nenhum retry recupera. Marcar como corrupted faz o
	// shouldRetry retornar false na primeira tentativa.
	corruptedSessionErrors: [
		'Bad MAC',
		'MessageCounterError',
		MISSING_KEYS_ERROR_TEXT,
		'old counter',
		'Over 2000 messages into the future'
	]
}

/**
 * Retry options for decryption operations
 * Uses exponential backoff with jitter to handle transient failures
 */
export const DECRYPTION_RETRY_OPTIONS: RetryOptions = {
	maxAttempts: SESSION_RECORD_MAX_ATTEMPTS,
	baseDelay: 200, // 200ms base delay
	maxDelay: 2000, // 2s max delay
	backoffStrategy: 'exponential',
	backoffMultiplier: 2,
	jitter: 0.2, // 20% jitter
	collectMetrics: false, // No Prometheus metrics
	operationName: 'message_decryption',
	shouldRetry: (error: Error, attempt: number) => {
		// The auth connection refuses every atomic journal commit the same way, so a
		// second decrypt would only repeat it. decryptWithJournal reports it as a
		// key-commit InboundDecryptJournalError: the stanza stays unconfirmed (NACK).
		// A decrypt refused because the auth keys were cleared after it began is the
		// same: a retry would only decrypt against the cleared store, under the new
		// generation, and replace the clear with a missing-session error.
		if (error instanceof InboundDecryptDurabilityError || error instanceof AuthKeysClearedError) return false

		const errorMsg = error?.message || ''

		// Always retry on session record errors (session might be syncing)
		if (DECRYPTION_RETRY_CONFIG.sessionRecordErrors.some(err => errorMsg.includes(err))) {
			return attempt < SESSION_RECORD_MAX_ATTEMPTS
		}

		// Don't retry on corrupted session errors (need cleanup first)
		if (DECRYPTION_RETRY_CONFIG.corruptedSessionErrors.some(err => errorMsg.includes(err))) {
			return false
		}

		// Retry other transient errors (tighter cap — unknown failures are
		// less likely to be transient than a still-syncing session)
		return attempt < UNKNOWN_ERROR_MAX_ATTEMPTS
	}
}

export const NACK_REASONS = {
	ParsingError: 487,
	UnrecognizedStanza: 488,
	UnrecognizedStanzaClass: 489,
	UnrecognizedStanzaType: 490,
	InvalidProtobuf: 491,
	InvalidHostedCompanionStanza: 493,
	MissingMessageSecret: 495,
	SignalErrorOldCounter: 496,
	MessageDeletedOnPeer: 499,
	UnhandledError: 500,
	UnsupportedAdminRevoke: 550,
	UnsupportedLIDGroup: 551,
	DBOperationFailed: 552,
	CorruptedSession: 553
}

export const SERVER_ERROR_CODES = {
	/**
	 * @deprecated Use `MessageAccountRestriction` (mesma código `'463'`).
	 * Mantido como alias pra preservar compat com consumers externos que
	 * importam este símbolo. Port de upstream `0b159bfefc`.
	 */
	MissingTcToken: '463',
	/**
	 * Message rejected by the account/reachout restriction policy. The numeric
	 * ACK alone does not prove a missing privacy token, and issuing our token is
	 * not a peer-token fetch, so callers must not automatically retry on 463.
	 * Port de upstream `0b159bfefc`.
	 */
	MessageAccountRestriction: '463',
	SmaxInvalid: '479',
	StaleGroupAddressingMode: '421',
	NewChatMessagesCapped: '475'
}

type MessageType =
	| 'chat'
	| 'peer_broadcast'
	| 'other_broadcast'
	| 'group'
	| 'direct_peer_status'
	| 'other_status'
	| 'newsletter'

/** `<meta sender_account_kind="guest">` — see the guest note in extractAddressingContext. */
// W4B LidMessageStanzaParser (X/C220369mv.java:10-39) reads every PN/LID hint as
// a TYPED jid (`A0A(C05760Ci.class, …)` = PhoneUserJid, `C22730ts` = LidUserJid),
// so a hint of the wrong kind is null, never a pair. It also discards `sender_pn`
// when `"guest".equalsIgnoreCase(<meta sender_account_kind>)` (:26): a guest
// sender's number is not exposed and must not become a LID↔PN pair.
const isGuestSender = (stanza: BinaryNode): boolean => {
	const kind = getBinaryNodeChild(stanza, 'meta')?.attrs?.sender_account_kind
	return typeof kind === 'string' && kind.toLowerCase() === 'guest'
}

const pnHint = (stanza: BinaryNode, attr: string): string | undefined => {
	const value = stanza.attrs[attr]
	return value && (isPnUser(value) || isHostedPnUser(value)) ? value : undefined
}

const lidHint = (stanza: BinaryNode, attr: string): string | undefined => {
	const value = stanza.attrs[attr]
	return value && (isLidUser(value) || isHostedLidUser(value)) ? value : undefined
}

export const extractAddressingContext = (stanza: BinaryNode) => {
	let senderAlt: string | undefined
	let recipientAlt: string | undefined

	const sender = stanza.attrs.participant || stanza.attrs.from
	// W4B: the mode is "pn" only when the attribute equalsIgnoreCase "pn", any
	// other value is "lid" (C220369mv.java:17-24). Absent, infer from the sender.
	const rawMode = stanza.attrs.addressing_mode?.toLowerCase()
	const addressingMode = rawMode ? (rawMode === 'pn' ? 'pn' : 'lid') : sender?.endsWith('lid') ? 'lid' : 'pn'

	if (addressingMode === 'lid') {
		// Message is LID-addressed: sender is LID, extract corresponding PN
		// without device data.
		const senderPn = isGuestSender(stanza) ? undefined : pnHint(stanza, 'sender_pn')
		senderAlt = pnHint(stanza, 'participant_pn') || senderPn || pnHint(stanza, 'peer_recipient_pn')
		recipientAlt = pnHint(stanza, 'recipient_pn')
		// with device data
		//if (sender && senderAlt) senderAlt = transferDevice(sender, senderAlt)
	} else {
		// Message is PN-addressed: sender is PN, extract corresponding LID
		// without device data
		senderAlt =
			lidHint(stanza, 'participant_lid') || lidHint(stanza, 'sender_lid') || lidHint(stanza, 'peer_recipient_lid')
		recipientAlt = lidHint(stanza, 'recipient_lid')

		//with device data
		//if (sender && senderAlt) senderAlt = transferDevice(sender, senderAlt)
	}

	return {
		addressingMode,
		senderAlt,
		recipientAlt
	}
}

/**
 * True when exactly one of the two JIDs is the account itself (its PN or LID).
 * Such a pair is never a LID<->PN alias: a self-sync copy names us as sender
 * (`from`, `sender_pn`/`sender_lid`) and its peer in `recipient` and the
 * `peer_recipient_*` hints, fields the app parses separately
 * (LidMessageStanzaParser, `X/DI6.java:38-47`, 2.26.36.72).
 */
export const mixesOwnIdentity = (a: string, b: string, meId: string, meLid: string): boolean => {
	const isOwn = (jid: string) => areJidsSameUser(jid, meId) || (!!meLid && areJidsSameUser(jid, meLid))
	return isOwn(a) !== isOwn(b)
}

/**
 * Alias of the chat of a copy we sent from another device: only the
 * recipient's own hints, in the other addressing domain. `sender_pn` and
 * `sender_lid` describe us; when the recipient's hints are missing (the app
 * logs "missing peer_recipient_pn / peer_recipient_username", `DI6.java:54-56`)
 * the copy has no alias.
 */
const selfSyncRecipientAlt = (stanza: BinaryNode, recipient: string): string | undefined =>
	isLidUser(recipient) || isHostedLidUser(recipient)
		? pnHint(stanza, 'peer_recipient_pn') || pnHint(stanza, 'recipient_pn')
		: isPnUser(recipient) || isHostedPnUser(recipient)
			? lidHint(stanza, 'peer_recipient_lid') || lidHint(stanza, 'recipient_lid')
			: undefined

/**
 * Alias the stanza declares for its Signal author only: the participant/sender
 * hints, never the `peer_recipient_*` fallback `extractAddressingContext` uses
 * for the chat of a self-sync copy.
 */
const authorLidHint = (stanza: BinaryNode): string | undefined =>
	extractAddressingContext(stanza).addressingMode === 'pn'
		? lidHint(stanza, 'participant_lid') || lidHint(stanza, 'sender_lid')
		: undefined

/**
 * Decode the received node as a message.
 * @note this will only parse the message, not decrypt it
 */
export function decodeMessageNode(stanza: BinaryNode, meId: string, meLid: string, logger?: ILogger) {
	let msgType: MessageType
	let chatId: string
	let author: string
	let fromMe = false

	const msgId = stanza.attrs.id
	const from = stanza.attrs.from
	if (!msgId) {
		throw new Boom('Invalid message stanza: missing id attribute', { data: stanza })
	}

	if (!from) {
		throw new Boom('Missing from attribute in message', { data: stanza })
	}

	const participant: string | undefined = stanza.attrs.participant
	const recipient: string | undefined = stanza.attrs.recipient

	const addressingContext = extractAddressingContext(stanza)

	const isMe = (jid: string) => areJidsSameUser(jid, meId)
	const isMeLid = (jid: string) => areJidsSameUser(jid, meLid)
	const selfSyncChatJid = getSelfSyncChatJid(stanza, meId, meLid)

	if (isPnUser(from) || isLidUser(from) || isHostedLidUser(from) || isHostedPnUser(from)) {
		if (recipient && !isJidMetaAI(recipient)) {
			if (!isMe(from) && !isMeLid(from)) {
				throw new Boom('receipient present, but msg not from me', { data: stanza })
			}

			if (isMe(from) || isMeLid(from)) {
				fromMe = true
			}

			if (selfSyncChatJid) {
				chatId = selfSyncChatJid
				// Preserve the LID in remoteJidAlt: extractAddressingContext
				// already resolved peer_recipient_pn as senderAlt, which maps to
				// key.remoteJidAlt. Without this override, both remoteJid and
				// remoteJidAlt carry the same PN and the LID disappears from
				// the key. Moving the LID here preserves the LID↔PN pair.
				addressingContext.senderAlt = recipient
				logger?.info(
					{
						id: msgId,
						from,
						recipient,
						peerRecipientPn: stanza.attrs.peer_recipient_pn,
						encType: getEncType(stanza),
						fromMe,
						chatId
					},
					`${SELF_SYNC_FIX_LOG_PREFIX} self_sync_detected`
				)
			} else {
				chatId = recipient
				addressingContext.senderAlt = selfSyncRecipientAlt(stanza, recipient)
			}
		} else {
			// Peer-routed self stanzas (history sync, app-state sync, LID
			// migration, PDO responses) arrive com `from === me` mas SEM
			// atributo `recipient`. Sem `fromMe = true` aqui, o self-only
			// protocolMessage guard descarta esses stanzas — quebrando
			// messaging-history.set pra INITIAL_BOOTSTRAP, INITIAL_STATUS_V3,
			// RECENT e ON_DEMAND. Espelha o branch acima (recipient-present).
			// Port de upstream `5ddc231fe3`.
			if (isMe(from) || isMeLid(from)) {
				fromMe = true
			}

			chatId = from
		}

		msgType = 'chat'
		author = from
	} else if (isJidGroup(from)) {
		if (!participant) {
			throw new Boom('No participant in group message')
		}

		if (isMe(participant) || isMeLid(participant)) {
			fromMe = true
		}

		msgType = 'group'
		author = participant
		chatId = from
	} else if (isJidBroadcast(from)) {
		if (!participant) {
			throw new Boom('No participant in group message')
		}

		const isParticipantMe = isMe(participant)
		if (isJidStatusBroadcast(from)) {
			msgType = isParticipantMe ? 'direct_peer_status' : 'other_status'
		} else {
			msgType = isParticipantMe ? 'peer_broadcast' : 'other_broadcast'
		}

		fromMe = isParticipantMe
		chatId = from
		author = participant
	} else if (isJidNewsletter(from)) {
		msgType = 'newsletter'
		chatId = from
		author = from

		if (isMe(from) || isMeLid(from)) {
			fromMe = true
		}
	} else if (isJidMetaAI(from) || isJidBot(from)) {
		// Bot replies are direct conversations where the bot JID is both the
		// chat and the author. Without this branch, `from=...@bot` falls into
		// the generic "Unknown message type" error before the msmsg decoder
		// can see the stanza.
		msgType = 'chat'
		chatId = from
		author = from
	} else {
		throw new Boom('Unknown message type', { data: stanza })
	}

	const pushname = stanza?.attrs?.notify
	// Envelope metadata from the captured W4B inbound: `sts` is the server µs
	// timestamp receipts must echo verbatim (A00), and `<reporting><reporting_tag>`
	// carries a raw byte blob the reporting pipeline consumes (`C1VN.java` reads
	// `node.A01` byte[] and persists it as a BLOB). Never base64-decode it: the
	// dumper renders raw bytes as base64 text, which is a display artifact, not
	// the wire format. Both live only on the stanza — the key strips them — so
	// they ride on WAMessage and, for the receipt echo, in the per-id message-echo
	// cache.
	const sts = stanza.attrs.sts
	const reportingNode = getBinaryNodeChild(stanza, 'reporting')
	const reportingTagNode = reportingNode ? getBinaryNodeChild(reportingNode, 'reporting_tag') : undefined
	const reportingTagContent = reportingTagNode?.content
	const reportingTag =
		reportingTagContent instanceof Uint8Array
			? reportingTagContent
			: typeof reportingTagContent === 'string'
				? new Uint8Array(Buffer.from(reportingTagContent, 'utf8'))
				: undefined
	const publicChatId = jidWithoutExplicitZeroDevice(chatId)!
	const publicParticipant = jidWithoutExplicitZeroDevice(participant)
	// The alias belongs to the participant when there is one (group, broadcast,
	// status), otherwise to the chat; it never pairs our identity with another.
	const altOwner = publicParticipant || publicChatId
	const declaredAlt = jidWithoutExplicitZeroDevice(addressingContext.senderAlt)
	const keyAlt = declaredAlt && mixesOwnIdentity(altOwner, declaredAlt, meId, meLid) ? undefined : declaredAlt

	// Direct chats only (msgType === 'chat'): on broadcast/newsletter the remoteJid is not a
	// user, and `stanza.attrs.username` there is participant-level data, not the chat identity.
	const remoteJidUsername =
		msgType === 'chat'
			? stanza.attrs.peer_recipient_username || stanza.attrs.recipient_username || stanza.attrs.username
			: undefined
	const participantUsername = stanza.attrs.participant
		? stanza.attrs.participant_username || stanza.attrs.username
		: undefined
	// Feed the peer username map A07 stamps `peer_recipient_username` from.
	rememberUsername(publicChatId, remoteJidUsername)
	rememberUsername(publicParticipant, participantUsername)

	const key: WAMessageKey = {
		remoteJid: publicChatId,
		remoteJidAlt: !isJidGroup(publicChatId) ? keyAlt : undefined,
		remoteJidUsername,
		fromMe,
		id: msgId,
		participant: publicParticipant,
		participantAlt: isJidGroup(publicChatId) ? keyAlt : undefined,
		participantUsername,
		addressingMode: addressingContext.addressingMode,
		...(msgType === 'newsletter' && stanza.attrs.server_id ? { server_id: stanza.attrs.server_id } : {})
	}

	const fullMessage: WAMessage = {
		key,
		category: stanza.attrs.category,
		messageTimestamp: +(stanza.attrs.t ?? 0),
		pushName: pushname,
		broadcast: isJidBroadcast(from),
		sts,
		reportingTag,
		// The app tells an admin revoke from a sender revoke by this attribute
		// only (parsed as `C32827Edo.A00`; edit="8" goes to the admin-revoke
		// decoder, any other value to the sender-revoke one: consumer 2.26.42.2
		// `C31315Ds6.java:22`, `C31314Ds5.java:22`).
		...(stanza.attrs.edit ? { stanzaEdit: stanza.attrs.edit } : {})
	}

	// Receipts echo `sts` and address the sending device (A00/A06); `readMessages`
	// only receives keys, so stash both here — the last place with the raw stanza.
	// Scoped by `meId` so sessions never share entries across accounts.
	rememberMessageEcho(meId, msgId, {
		sts,
		senderDeviceJid: participant || from
	})

	if (key.fromMe) {
		fullMessage.status = proto.WebMessageInfo.Status.SERVER_ACK
	}

	return {
		fullMessage,
		author,
		sender: msgType === 'chat' ? author : chatId
	}
}

/**
 * Shape of the optional `SocketConfig.onMessageQuarantine` hook,
 * duplicated structurally here (not imported from `Types/Socket`) to avoid a
 * circular import; TypeScript structural typing makes the two interchangeable
 * at the `messages-recv.ts` call site.
 */
export type MessageQuarantineHook = (record: {
	chatJid: string
	keyId: string
	fromMe: boolean
	senderJid?: string
	originalProtobuf?: Uint8Array
	serializedStanza?: Uint8Array
	failureReason?: string
}) => void

export const decryptMessageNode = (
	stanza: BinaryNode,
	meId: string,
	meLid: string,
	repository: SignalRepositoryWithLIDStore,
	logger: ILogger,
	/**
	 * Optional per-socket cache of (cacheKey → messageSecret) used to decrypt
	 * `<enc type="msmsg">` (Meta AI / FBID bot replies). Caller (Socket layer)
	 * supplies one instance per connection. When absent and an msmsg stanza
	 * does arrive, `decodeIncomingMsmsg` throws a dedicated `Error('Meta AI
	 * msmsg received but no MsmsgSecretCache was wired into decryptMessageNode')`
	 * — not the generic "Unknown e2e type" path — so misconfiguration surfaces
	 * with a precise message rather than being silently NACKed.
	 */
	msmsgCache?: MsmsgSecretCache,
	/**
	 * Optional hook — see `SocketConfig.onMessageQuarantine`.
	 * Invoked only for confirmed Bad MAC / corrupted-session failures after
	 * all retries are exhausted (the same condition that today only produces
	 * a `logger.warn` and a `CIPHERTEXT` stub). Omitted by default; when
	 * absent this function's behavior is byte-for-byte identical to before
	 * this parameter existed.
	 */
	onQuarantine?: MessageQuarantineHook,
	/**
	 * Optional plaintext journal (A51-01). When set, every Signal decrypt stores
	 * its plaintext before the key advance commits, and a decrypt that fails is
	 * answered from the journal when the same ciphertext was decrypted before.
	 */
	decryptJournal?: InboundDecryptJournal,
	stageInboundDecrypt?: (entry: InboundDecryptJournalEntry) => void,
	/**
	 * The account the journal rows are written and read for
	 * (`inboundJournalAccountKey`), `null` when it is unknown: a row another
	 * account wrote is never answered (see `InboundDecryptJournal.get`).
	 */
	journalAccountKey?: string | null
) => {
	const { fullMessage, author, sender } = decodeMessageNode(stanza, meId, meLid, logger)
	/** Journal entries written or read for this stanza; the caller deletes them once it is confirmed. */
	const decryptJournalKeys: string[] = []

	// Pre-scan for msmsg metadata children (<meta target_id>, <bot edit>, etc.).
	// extractMsmsgStanzaInfo returns null unless an enc child with type=msmsg
	// is present, so this is a no-op for ordinary pkmsg/skmsg stanzas.
	const msmsgInfo = extractMsmsgStanzaInfo(stanza)

	/**
	 * Runs one Signal decrypt with the journal around it. The plaintext is stored
	 * from inside the key-store transaction (`onDecrypted`), so it is durable
	 * before the ratchet advance commits. If the decrypt fails and this exact
	 * ciphertext was decrypted before (the advance committed, the stanza was not
	 * confirmed), the stored plaintext is used instead of a CIPHERTEXT stub.
	 */
	const decryptWithJournal = async (
		e2eType: 'pkmsg' | 'msg' | 'skmsg',
		ciphertext: Uint8Array,
		run: (onDecrypted?: (plaintext: Uint8Array) => Promise<void>) => Promise<Uint8Array>
	): Promise<{ plaintext: Uint8Array; isJournalReplay: boolean }> => {
		if (!decryptJournal || !stanza.attrs.id) return { plaintext: await run(), isJournalReplay: false }
		const key = inboundDecryptJournalKey(stanza.attrs.id, ciphertext)
		// Only the adapter-owned atomic journal proves the key advance committed.
		if (stageInboundDecrypt) {
			try {
				const stored = await decryptJournal.getCommitted?.(key, journalAccountKey)
				if (stored) {
					decryptJournalKeys.push(key)
					return { plaintext: stored, isJournalReplay: true }
				}
			} catch (err) {
				throw new InboundDecryptJournalError('read', err)
			}
		}

		let plaintextProduced = false
		try {
			const plaintext = await run(async plaintext => {
				plaintextProduced = true
				try {
					const entry: InboundDecryptJournalEntry = {
						key,
						stanzaId: stanza.attrs.id!,
						// The conversation, not the Signal sender: a self-sync row names its peer,
						// so it still holds the right chat if its envelope is ever unreadable.
						chatJid: inboundJournalSourceChat(stanza.attrs, sender),
						senderJid: author,
						e2eType,
						plaintext,
						stanza,
						...(journalAccountKey ? { accountKey: journalAccountKey } : {})
					}
					if (stageInboundDecrypt) stageInboundDecrypt(entry)
					else await decryptJournal.put(entry)
				} catch (err) {
					throw new InboundDecryptJournalWriteError(err)
				}
			})
			decryptJournalKeys.push(key)
			return { plaintext, isJournalReplay: false }
		} catch (err) {
			const original = err instanceof RetryExhaustedError ? err.originalError : err
			if (original instanceof InboundDecryptJournalError) throw original
			// A plaintext produced in this invocation means the cipher succeeded:
			// do not turn its failed key commit into an admitted journal replay.
			if (plaintextProduced) throw new InboundDecryptJournalError('key-commit', original)
			let journaled: Uint8Array | undefined
			try {
				journaled = await decryptJournal.get(key, journalAccountKey)
			} catch (readError) {
				throw new InboundDecryptJournalError('read', readError)
			}

			if (!journaled) throw err
			decryptJournalKeys.push(key)
			logger.info(
				{ key: fullMessage.key, e2eType, err: compactError(original) },
				'decrypt failed for an already-decrypted ciphertext; using the journaled plaintext'
			)
			return { plaintext: journaled, isJournalReplay: true }
		}
	}

	return {
		fullMessage,
		category: stanza.attrs.category,
		author,
		decryptJournalKeys,
		async decrypt() {
			let decryptables = 0
			if (Array.isArray(stanza.content)) {
				for (const { tag, attrs, content } of stanza.content) {
					if (tag === 'verified_name' && content instanceof Uint8Array) {
						const cert = proto.VerifiedNameCertificate.decode(content)
						if (cert.details) {
							const details = proto.VerifiedNameCertificate.Details.decode(cert.details)
							fullMessage.verifiedBizName = details.verifiedName
						}
					}

					if (tag === 'unavailable' && attrs.type === 'view_once') {
						fullMessage.key.isViewOnce = true // TODO: remove from here and add a STUB TYPE
					}

					if (attrs.count && tag === 'enc') {
						fullMessage.retryCount = Number(attrs.count)
					}

					// Live-location duration is transport metadata on the encrypted
					// child, not a field of LiveLocationMessage. This mirrors the
					// official IncomingLiveLocationHandler, which reads
					// `<enc duration="…">` and places it on WebMessageInfo.
					if (tag === 'enc' && attrs.duration !== undefined) {
						const duration = Number(attrs.duration)
						if (Number.isSafeInteger(duration) && duration >= 0) {
							fullMessage.duration = duration
						}
					}

					if (tag !== 'enc' && tag !== 'plaintext') {
						continue
					}

					if (!(content instanceof Uint8Array)) {
						continue
					}

					decryptables += 1

					// Initialized for skmsg/pkmsg/msg/plaintext paths. The msmsg path
					// short-circuits the generic decode by setting msg directly below,
					// so msgBuffer stays at this sentinel-empty value.
					let msgBuffer: Uint8Array = EMPTY_UINT8_ARRAY
					let isJournalReplay = false

					const decryptionJid = await getDecryptionJid(author, repository)

					if (tag !== 'plaintext') {
						// TODO: Handle hosted devices
						await storeMappingFromEnvelope(stanza, author, repository, decryptionJid, logger, meId, meLid)
					}

					try {
						const e2eType = tag === 'plaintext' ? 'plaintext' : attrs.type

						// Wrap decryption in retry logic for transient failures
						switch (e2eType) {
							case 'skmsg':
								;({ plaintext: msgBuffer, isJournalReplay } = await decryptWithJournal('skmsg', content, onDecrypted =>
									retry(
										() =>
											repository.decryptGroupMessage({
												group: sender,
												authorJid: author,
												msg: content,
												onDecrypted
											}),
										{
											...DECRYPTION_RETRY_OPTIONS,
											onRetry: (error, attempt, delay) => {
												logger.debug(
													{ error: error.message, attempt, delay, group: sender, author },
													'Retrying group message decryption'
												)
											}
										}
									)
								))
								break
							case 'pkmsg':
							case 'msg':
								;({ plaintext: msgBuffer, isJournalReplay } = await decryptWithJournal(e2eType, content, onDecrypted =>
									retry(
										() =>
											repository.decryptMessage({
												jid: decryptionJid,
												type: e2eType,
												ciphertext: content,
												onDecrypted
											}),
										{
											...DECRYPTION_RETRY_OPTIONS,
											onRetry: (error, attempt, delay) => {
												logger.debug(
													{ error: error.message, attempt, delay, jid: decryptionJid, type: e2eType },
													'Retrying message decryption'
												)
											}
										}
									)
								))
								break
							case 'plaintext':
								msgBuffer = content
								break
							case 'msmsg':
								// msmsg is decoded INSIDE decryptMsmsgBotMessage (it returns an
								// already-decoded IMessage), so leave msgBuffer alone and short-
								// circuit the generic decode path below.
								break
							default:
								throw new Error(`Unknown e2e type: ${e2eType}`)
						}

						let msg: proto.IMessage =
							e2eType === 'msmsg'
								? decodeIncomingMsmsg({
										content,
										msmsgCache,
										msmsgInfo,
										fullMessage,
										stanza,
										author,
										sender,
										meLid,
										meId,
										logger
									})
								: proto.Message.decode(e2eType !== 'plaintext' ? unpadRandomMax16(msgBuffer) : msgBuffer)
						msg = unwrapDeviceSentMessage(msg)

						if (e2eType === 'msmsg' && msmsgInfo) {
							fullMessage.metaAi = {
								botJid: author,
								type: msmsgInfo.type as MetaAiPromptRequest['type'],
								edit: msmsgInfo.botEditType,
								editTargetId: msmsgInfo.botEditTargetId,
								clientThreadId: msmsgInfo.clientThreadId,
								targetId: msmsgInfo.targetId,
								targetSenderJid: msmsgInfo.targetSenderJid
							}
						}

						// Cache `messageContextInfo.messageSecret` so subsequent msmsg replies
						// referencing this message's id can find the decryption secret. Mirrors
						// WA Web's flow where every decoded msg has its secret stashed in
						// `WAWebMsmsgMsgSecretCache`.
						cacheMessageSecretIfPresent(msmsgCache, msg, fullMessage.key, logger)

						if (msg.senderKeyDistributionMessage) {
							//eslint-disable-next-line max-depth
							try {
								await repository.processSenderKeyDistributionMessage({
									authorJid: author,
									item: msg.senderKeyDistributionMessage,
									isJournalReplay
								})
							} catch (err) {
								logger.error({ key: fullMessage.key, err }, 'failed to process sender key distribution message')
							}
						}

						if (fullMessage.message) {
							Object.assign(fullMessage.message, msg)
						} else {
							fullMessage.message = msg
						}
					} catch (err) {
						// Storage failures are not Signal failures: leave the stanza unconfirmed
						// and preserve its journal instead of spending the peer retry budget.
						if (err instanceof InboundDecryptJournalError) throw err

						// Check if this is a final failure after all retries exhausted
						const isRetryExhausted = err instanceof RetryExhaustedError
						const originalError = isRetryExhausted ? err.originalError : err

						const isCorrupted = isCorruptedSessionError(originalError)
						const isSessionRecord = isSessionRecordError(originalError)
						const isOrphanMsmsg = originalError instanceof OrphanMsmsgError

						// Compact context for the COMMON case (corrupted-session +
						// no-session-record). Keeps a one-liner per failure instead of the
						// pino-serialized error object that pulls in the full stack — the
						// stack is always rooted in `libsignal/session_cipher.js` or
						// `group_cipher.ts` for these patterns and adds no information.
						// Unknown errors keep the raw error object (stack matters there).
						const compactContext = {
							key: fullMessage.key,
							err: compactError(originalError),
							messageType: tag === 'plaintext' ? 'plaintext' : attrs.type,
							sender,
							author,
							decryptionJid,
							isSessionRecordError: isSessionRecord,
							isCorruptedSession: isCorrupted,
							isOrphanMsmsg,
							...(originalError instanceof LibsignalDecryptError && {
								signalFailureKinds: [...new Set(originalError.diagnostics.map(item => item.kind))]
							}),
							...(isRetryExhausted && { retriesExhausted: true, attempts: err.attempts })
						}

						// Smart logging based on error type. Note: `isRetryExhausted` is
						// always true inside the corrupted/session-record branches —
						// DECRYPTION_RETRY_OPTIONS.shouldRetry returns false immediately
						// for corruptedSessionErrors (so retry-utils throws
						// RetryExhaustedError on attempt 1), and intermediate session-record
						// retries are absorbed by the internal retry loop via onRetry. By
						// the time the outer catch fires, the operation has given up.
						if (isCorrupted) {
							// Corrupted-session failures are expected operationally: WhatsApp
							// rotates keys, sends out-of-order group messages, and replays
							// pkmsg under flaky networks. The retry+pkmsg flow recovers
							// automatically. Logging these as `error` (level 50) triggers
							// alerting on something operators can't act on, so emit at warn
							// — still surfaced if it happens at high frequency for one JID,
							// but doesn't pollute the error dashboard.
							logger.warn(compactContext, 'session stale, auto-recovering via retry+pkmsg')

							// Session cleanup is deferred to retry exhaustion (safety net).
							// The Signal Protocol handles recovery naturally via retry+pkmsg:
							// Bad MAC -> retry receipt -> sender re-sends as pkmsg -> new session.
							// Deleting sessions here (hot path) causes cascading failures when
							// multiple messages from the same contact arrive simultaneously.
							// See: messages-recv.ts sendRetryRequest() for deferred cleanup.

							// Mirror WhatsApp Android's own behavior: a Bad MAC /
							// corrupted-session stanza that exhausted retries is quarantined
							// (`msgstore.message_quarantine` on real WA) instead of vanishing
							// once the CIPHERTEXT stub is written. Scoped to `isCorrupted` only
							// — this is specifically the Bad MAC / counter-error / key-reuse
							// family (`isCorruptedSessionError`), not session-record-missing or
							// the unrelated msmsg-orphan case. Never allowed to affect the
							// decrypt flow: `onQuarantine` is a best-effort side channel, so any
							// throw (e.g. a busy SQLite writer) is swallowed and logged, not
							// propagated.
							// eslint-disable-next-line max-depth
							if (onQuarantine) {
								// eslint-disable-next-line max-depth
								try {
									onQuarantine({
										chatJid: fullMessage.key.remoteJid!,
										keyId: fullMessage.key.id!,
										fromMe: !!fullMessage.key.fromMe,
										senderJid: fullMessage.key.participant ?? undefined,
										originalProtobuf: content,
										serializedStanza: encodeBinaryNode(stanza),
										failureReason: compactError(originalError)
									})
								} catch (quarantineErr) {
									logger.warn({ key: fullMessage.key, err: quarantineErr }, 'failed to record Bad MAC quarantine')
								}
							}
						} else if (isSessionRecord) {
							// Session record errors are transient and the internal retry
							// loop already exhausted its retries before reaching here.
							logger.warn(
								compactContext,
								`no session record after ${(err as RetryExhaustedError).attempts} attempts, will resync`
							)
						} else if (isOrphanMsmsg) {
							// Meta AI / FBID bot reply arrived but we never saw the outgoing
							// message that carried `messageContextInfo.messageSecret`. Common
							// when sending the prompt single-device (no deviceSentMessage
							// echo to feed the cache) — emit at debug since the user will
							// retry the prompt naturally and the next reply will succeed if
							// the cache catches the outgoing secret. NOT an `error` because
							// it's operationally expected; NOT a `warn` either because at
							// high message rates this can flood the log with noise that
							// operators can't act on without the deferred send-side caching
							// landing first.
							logger.debug(
								{
									...compactContext,
									targetCacheKey: originalError.targetCacheKey
								},
								'msmsg orphan — outgoing message secret not in cache yet'
							)
						} else {
							// Unknown/unexpected errors (protobuf, parsing, etc.) — these
							// don't go through retry and the stack is actually useful here,
							// so swap the compact `err` string back for the raw object.
							logger.error(
								{ ...compactContext, err: originalError },
								isRetryExhausted
									? `Failed to decrypt message after ${err.attempts} attempts`
									: 'Failed to decrypt message'
							)
						}

						fullMessage.messageStubType = proto.WebMessageInfo.StubType.CIPHERTEXT
						// Safe coercion handling edge cases where message might be undefined
						fullMessage.messageStubParameters = [
							String((originalError as Error | null | undefined)?.message ?? originalError)
						]
					}
				}
			}

			// If nothing was found to decrypt, preserve unavailable view-once as
			// an explicit non-ciphertext placeholder. CIPHERTEXT would incorrectly
			// route it through PDO/retry even though linked devices cannot retrieve
			// media that was already consumed. Bot/hosted fanouts use the same
			// unrecoverable marker contract already consumed by the recovery path.
			if (!decryptables) {
				const unavailableFanout = classifyUnavailableFanout(stanza)
				// Keep view-once's existing compact marker: it is already suppressed by
				// `isUnavailableViewOnceMessage` and has never been PDO-recoverable.
				if (unavailableFanout && unavailableFanout !== 'view_once_unavailable_fanout') {
					fullMessage.messageStubType = proto.WebMessageInfo.StubType.CIPHERTEXT
					fullMessage.messageStubParameters = [NO_MESSAGE_FOUND_ERROR_TEXT, 'unavailable', unavailableFanout]
				} else if (fullMessage.key?.isViewOnce) {
					fullMessage.messageStubParameters = ['view_once_unavailable']
				} else {
					fullMessage.messageStubType = proto.WebMessageInfo.StubType.CIPHERTEXT
					fullMessage.messageStubParameters = [NO_MESSAGE_FOUND_ERROR_TEXT]
				}
			}
		}
	}
}

/** `error.message`, falling back to `error.toString()`, for pattern matching */
const getErrorText = (error: unknown): string => {
	const err = error as { message?: string; toString(): string } | null | undefined
	return err?.message || err?.toString() || ''
}

/**
 * Utility function to check if an error is related to missing session record
 */
function isSessionRecordError(error: unknown): boolean {
	const errorMessage = getErrorText(error)
	return DECRYPTION_RETRY_CONFIG.sessionRecordErrors.some(errorPattern => errorMessage.includes(errorPattern))
}

/**
 * Utility function to check if an error indicates a corrupted session
 * (Bad MAC, MessageCounterError, Key already used)
 */
export function isCorruptedSessionError(error: unknown): boolean {
	const errorMessage = getErrorText(error)
	return DECRYPTION_RETRY_CONFIG.corruptedSessionErrors.some(errorPattern => errorMessage.includes(errorPattern))
}

/**
 * Clean up corrupted session for a specific device JID.
 * WABA behavior: DELETE sessions WHERE recipient_id=? AND device_id=?
 * Only deletes the exact device that was corrupted, not all devices.
 *
 * NOTE: This should NOT be called on every Bad MAC error (hot path).
 * Instead, let the retry+pkmsg flow handle recovery naturally (like WhatsApp does).
 * Only call this as a safety net when retries are exhausted.
 */
export async function cleanupCorruptedSession(
	jid: string,
	repository: SignalRepositoryWithLIDStore,
	logger: ILogger
): Promise<number> {
	await repository.deleteSession([jid])
	logger.info({ jid }, 'Cleaned up corrupted session for specific device')
	return 1
}
