/**
 * Typed message-store storage backed by `msgstore.db`'s `message`/`chat`
 * tables (plus the `message_details`/`message_secret`/`message_revoked`/
 * `message_send_count` satellites).
 *
 * Real Android capture (Frida, WhatsApp 2.26.22.8, 2026-07-09) confirms the
 * natural key for `message` is `(chat_row_id, from_me, key_id,
 * sender_jid_row_id)` — this backend upserts on that key so a retried
 * decrypt/decode never creates a duplicate row.
 *
 * `chat_row_id` and `sender_jid_row_id` are resolved via `JidMapBackend`
 * (shared with the LID↔PN mapping use case — same `jid` table, same row
 * for the same contact). `chat` rows are created lazily on first message
 * (matches the "lazy creation" pattern already established for
 * `ChatSettingsBackend`'s `settings` table).
 *
 * `message_type` is Android's own numeric content-type enum. The values
 * below are the ones directly observed in the capture; anything not in
 * this list is left `null` rather than guessed:
 *   0 = text, 1 = image, 2 = audio, 3 = video, 4 = vcard/contact,
 *   5 = location, 9 = document, 15 = revoked, 16 = live location,
 *   20 = sticker, 66 = poll, 81 = PTV and 99 = album root.
 * Values are added only after the protobuf shape has been correlated with
 * the official Android row or a type-specific satellite table.
 *
 * `message_revoked`: real Android DELETEs the original row and re-INSERTs
 * a tombstone at the SAME `_id`. This backend achieves the same
 * observable end state for the message — `message_type=15`, `text_data=null`
 * on the existing row, no content satellites, linked via
 * `message_revoked.revoked_key_id` — without literally replaying the
 * delete-then-reinsert sequence, which is an Android-internal `_id`-reuse
 * detail with no externally observable difference for a gateway that
 * doesn't render a UI (see recordRevoke for what the row keeps).
 */
import type { proto } from '../../../WAProto/index.js'
import type { BaileysEventEmitter, SyncdMessageRangeDelete, WAMessageKey } from '../../Types'
import {
	compareSyncdRanges,
	mergeSyncdRanges,
	type NativeRangeMessage,
	type NativeRangeSelection,
	selectNativeRange
} from '../syncd-range-selector'
import type { SqliteDbLike, SqliteStatementLike } from './types'

/**
 * Android msgstore `message.message_type` values confirmed by joining real
 * WhatsApp Business rows to their typed satellite tables, or by correlating
 * the exact captured protobuf shape with the resulting row. Add-on payloads
 * (reactions, poll votes and keep-in-chat) deliberately are not listed here:
 * Android persists them in `message_add_on*`, not as a new base-message type.
 */
export const ANDROID_MESSAGE_TYPE = {
	TEXT: 0,
	IMAGE: 1,
	AUDIO: 2,
	VIDEO: 3,
	CONTACT: 4,
	LOCATION: 5,
	DOCUMENT: 9,
	GIF: 13,
	LIVE_LOCATION: 16,
	REVOKED: 15,
	STICKER: 20,
	PRODUCT: 23,
	TEMPLATE_IMAGE: 25,
	TEMPLATE_DOCUMENT: 26,
	TEMPLATE_TEXT: 27,
	BUTTON_REPLY: 32,
	VIEW_ONCE_IMAGE: 42,
	VIEW_ONCE_VIDEO: 43,
	BUTTONS: 45,
	LIST: 46,
	INTERACTIVE_RESPONSE: 49,
	INTERACTIVE: 55,
	INTERACTIVE_IMAGE: 57,
	INTERACTIVE_DOCUMENT: 63,
	POLL: 66,
	PTV: 81,
	VIEW_ONCE_AUDIO: 82,
	EVENT: 92,
	NEWSLETTER_ADMIN_INVITE: 94,
	ALBUM: 99,
	STICKER_PACK: 105,
	NEWSLETTER_FOLLOWER_INVITE: 124
} as const

/** State 0 is selected by the official Android client as an unopened
 * view-once message. Later values remain opaque until their semantics are
 * proven, but duplicate delivery must never reset them to 0. */
export const ANDROID_VIEW_ONCE_STATE = {
	UNOPENED: 0
} as const

const VIEW_ONCE_MESSAGE_TYPES = new Set<number>([
	ANDROID_MESSAGE_TYPE.VIEW_ONCE_IMAGE,
	ANDROID_MESSAGE_TYPE.VIEW_ONCE_VIDEO,
	ANDROID_MESSAGE_TYPE.VIEW_ONCE_AUDIO
])

export const isAndroidViewOnceMessageType = (messageType: number | null | undefined): boolean =>
	messageType !== null && messageType !== undefined && VIEW_ONCE_MESSAGE_TYPES.has(messageType)

/**
 * Android msgstore status values confirmed against the official app:
 *   0 pending/new, 4 server ack, 5 delivered, 13 read, 8 played, and the
 *   receipt-only 15 inactive, 17 read-self, 18 played-self.
 *
 * These are not numerically identical to WebMessageInfo.Status after PENDING,
 * so storing the protobuf enum directly would corrupt msgstore semantics.
 */
export const ANDROID_MESSAGE_STATUS = {
	PENDING: 0,
	SERVER_ACK: 4,
	DELIVERY_ACK: 5,
	READ: 13,
	PLAYED: 8,
	// Receipt-only states (ReceiptStanzaHelper.A00, X/C29301Csr.java:337-378).
	INACTIVE: 15,
	READ_SELF: 17,
	PLAYED_SELF: 18
} as const

/**
 * Android msgstore status for a receipt type, exactly as the app computes it
 * in ReceiptStanzaHelper.A00 (X/C29301Csr.java:337-378) and carries it as
 * ReceiptProcessingJob.status (com/whatsapp/xmpp/jobqueue/job/
 * ReceiptProcessingJob.java:45). A receipt without `type` is a delivery
 * receipt. Unknown types return null: the app rejects them ("invalid type").
 *
 * This is the msgstore mirror only. Consumer events keep the
 * WebMessageInfo.Status contract of getStatusFromReceiptType (audit R-09).
 */
export const androidStatusFromReceiptType = (type: string | undefined): number | null => {
	switch (type ?? 'delivery') {
		case 'sender':
		case 'delivery':
			return ANDROID_MESSAGE_STATUS.DELIVERY_ACK
		case 'read':
			return ANDROID_MESSAGE_STATUS.READ
		case 'read-self':
			return ANDROID_MESSAGE_STATUS.READ_SELF
		case 'played':
			return ANDROID_MESSAGE_STATUS.PLAYED
		case 'played-self':
			return ANDROID_MESSAGE_STATUS.PLAYED_SELF
		case 'inactive':
			return ANDROID_MESSAGE_STATUS.INACTIVE
		default:
			return null
	}
}

export const mapWebMessageStatusToAndroid = (status: number | null | undefined): number | null => {
	switch (status) {
		case 1:
			return ANDROID_MESSAGE_STATUS.PENDING
		case 2:
			return ANDROID_MESSAGE_STATUS.SERVER_ACK
		case 3:
			return ANDROID_MESSAGE_STATUS.DELIVERY_ACK
		case 4:
			return ANDROID_MESSAGE_STATUS.READ
		case 5:
			return ANDROID_MESSAGE_STATUS.PLAYED
		default:
			// Web ERROR=0 does not identify which Android terminal failure
			// state applies, so do not fabricate one.
			return null
	}
}

/**
 * Complete ordering used by WhatsApp Android 2.26.27.83. Numeric comparison is
 * invalid (READ=13 precedes PLAYED=8), so every status promotion must use this
 * sequence. Keeping the full order also prevents ordinary receipts from
 * overwriting a later retry/error/system state that the mirror did not create.
 */
export const ANDROID_MESSAGE_STATUS_ORDER = [
	14, 0, 1, 2, 20, 21, 3, 4, 15, 5, 11, 12, 13, 8, 18, 17, 16, 9, 10, 7, 6, 22
] as const

export const shouldAdvanceAndroidMessageStatus = (currentStatus: number | null, nextStatus: number): boolean => {
	const currentOrder = currentStatus === null ? -1 : ANDROID_MESSAGE_STATUS_ORDER.indexOf(currentStatus as never)
	const nextOrder = ANDROID_MESSAGE_STATUS_ORDER.indexOf(nextStatus as never)
	return nextOrder >= 0 && (currentStatus === null || currentOrder >= 0) && currentOrder < nextOrder
}

/**
 * Maps Baileys' own content-type key (from `getContentType`) to the
 * confirmed Android `message_type` int. Returns `null` for anything not
 * directly confirmed against the capture (see class doc) rather than
 * guessing.
 */
export const mapContentTypeToMessageType = (contentType: string | undefined): number | null => {
	switch (contentType) {
		case 'conversation':
		case 'extendedTextMessage':
			return ANDROID_MESSAGE_TYPE.TEXT
		case 'imageMessage':
			return ANDROID_MESSAGE_TYPE.IMAGE
		case 'audioMessage':
			return ANDROID_MESSAGE_TYPE.AUDIO
		case 'videoMessage':
			return ANDROID_MESSAGE_TYPE.VIDEO
		case 'stickerMessage':
			return ANDROID_MESSAGE_TYPE.STICKER
		case 'productMessage':
			return ANDROID_MESSAGE_TYPE.PRODUCT
		case 'buttonsMessage':
			return ANDROID_MESSAGE_TYPE.BUTTONS
		case 'listMessage':
			return ANDROID_MESSAGE_TYPE.LIST
		case 'interactiveMessage':
			return ANDROID_MESSAGE_TYPE.INTERACTIVE
		case 'templateButtonReplyMessage':
		case 'buttonsResponseMessage':
			return ANDROID_MESSAGE_TYPE.BUTTON_REPLY
		case 'interactiveResponseMessage':
			return ANDROID_MESSAGE_TYPE.INTERACTIVE_RESPONSE
		case 'pollCreationMessage':
		case 'pollCreationMessageV2':
		case 'pollCreationMessageV3':
		case 'pollCreationMessageV5':
		case 'pollCreationMessageV6':
			return ANDROID_MESSAGE_TYPE.POLL
		case 'eventMessage':
			return ANDROID_MESSAGE_TYPE.EVENT
		case 'albumMessage':
			return ANDROID_MESSAGE_TYPE.ALBUM
		case 'ptvMessage':
			return ANDROID_MESSAGE_TYPE.PTV
		case 'stickerPackMessage':
			return ANDROID_MESSAGE_TYPE.STICKER_PACK
		case 'newsletterAdminInviteMessage':
			return ANDROID_MESSAGE_TYPE.NEWSLETTER_ADMIN_INVITE
		case 'newsletterFollowerInviteMessageV2':
			return ANDROID_MESSAGE_TYPE.NEWSLETTER_FOLLOWER_INVITE
		case 'contactMessage':
		case 'contactsArrayMessage':
			return ANDROID_MESSAGE_TYPE.CONTACT
		case 'locationMessage':
			return ANDROID_MESSAGE_TYPE.LOCATION
		case 'documentMessage':
			return ANDROID_MESSAGE_TYPE.DOCUMENT
		case 'liveLocationMessage':
			return ANDROID_MESSAGE_TYPE.LIVE_LOCATION
		default:
			return null
	}
}

/**
 * Shape-aware Android message type mapping. This preserves distinctions that
 * getContentType alone cannot express (GIF/video, view-once media, template
 * header type and interactive media header).
 */
export const mapMessageToAndroidType = (message: proto.IMessage | null | undefined): number | null => {
	if (!message) return null

	let content = message
	let viewOnce = false
	for (let depth = 0; depth < 5; depth++) {
		const wrapped =
			content.ephemeralMessage ||
			content.documentWithCaptionMessage ||
			content.editedMessage ||
			content.associatedChildMessage ||
			content.groupStatusMessage ||
			content.groupStatusMessageV2 ||
			content.lottieStickerMessage ||
			content.pollCreationMessageV4
		const viewOnceWrapped = content.viewOnceMessage || content.viewOnceMessageV2 || content.viewOnceMessageV2Extension
		if (viewOnceWrapped) {
			viewOnce = true
			content = viewOnceWrapped.message || {}
			continue
		}

		if (!wrapped) break
		content = wrapped.message || {}
	}

	if (content.imageMessage) {
		return viewOnce || content.imageMessage.viewOnce ? ANDROID_MESSAGE_TYPE.VIEW_ONCE_IMAGE : ANDROID_MESSAGE_TYPE.IMAGE
	}

	if (content.audioMessage) {
		return viewOnce || content.audioMessage.viewOnce ? ANDROID_MESSAGE_TYPE.VIEW_ONCE_AUDIO : ANDROID_MESSAGE_TYPE.AUDIO
	}

	if (content.ptvMessage) return ANDROID_MESSAGE_TYPE.PTV
	if (content.videoMessage) {
		if (viewOnce || content.videoMessage.viewOnce) return ANDROID_MESSAGE_TYPE.VIEW_ONCE_VIDEO
		if (content.videoMessage.gifPlayback) return ANDROID_MESSAGE_TYPE.GIF
		return ANDROID_MESSAGE_TYPE.VIDEO
	}

	if (content.templateMessage) {
		const template =
			content.templateMessage.hydratedFourRowTemplate ||
			content.templateMessage.hydratedTemplate ||
			content.templateMessage.fourRowTemplate
		if (template?.imageMessage) return ANDROID_MESSAGE_TYPE.TEMPLATE_IMAGE
		if (template?.documentMessage) return ANDROID_MESSAGE_TYPE.TEMPLATE_DOCUMENT
		return ANDROID_MESSAGE_TYPE.TEMPLATE_TEXT
	}

	if (content.interactiveMessage) {
		const header = content.interactiveMessage.header
		if (header?.imageMessage) return ANDROID_MESSAGE_TYPE.INTERACTIVE_IMAGE
		if (header?.documentMessage) return ANDROID_MESSAGE_TYPE.INTERACTIVE_DOCUMENT
		return ANDROID_MESSAGE_TYPE.INTERACTIVE
	}

	const contentType = Object.keys(content).find(
		key => (key === 'conversation' || key.includes('Message')) && key !== 'senderKeyDistributionMessage'
	)
	return mapContentTypeToMessageType(contentType)
}

export type RecordMessageInput = {
	chatJid: string
	fromMe: boolean
	keyId: string
	senderJid?: string | null
	status?: number | null
	/** Legacy protobuf seconds; retained for public compatibility. */
	timestamp?: number | null
	/** Explicit native range provenance. No units are inferred from magnitude. */
	nativeTimestampMs?: number
	nativeSortId?: number
	/**
	 * Produces the native sort id, as the app assigns it, for a row this call
	 * inserts (with `nativeTimestampMs`, without `nativeSortId`); an existing row
	 * keeps its provenance, or its absence, as the app never rewrites a stored
	 * row's sort id. `'live'`: the new row's `_id` (`UPDATE ... sort_id = _id`
	 * after the insert, consumer 2.26.42.2 `C12X.java:394-411`), except in a
	 * newsletter, whose rows the app does not order by row id. `'companion-history'`:
	 * the `props` counter `next_sort_id_for_companion_history_sync` (from -2,
	 * down by one per inserted row, in the insert's transaction; consumer
	 * 2.26.42.2 `C32874EeZ.java:192-198`). A key already stored under the
	 * conversation's other PN/LID form is the app's one row of that key: the new
	 * copy takes that row's sort id (none if it has none) and consumes nothing.
	 * A produced row's ACK proof is its captured ACK clock, else 0: the app
	 * inserts it with no server clock (`receipt_server_timestamp` -1), which its
	 * range clock reads as the message timestamp.
	 */
	nativeSortProducer?: 'live' | 'companion-history'
	receiptServerTimestampMs?: number
	systemStubType?: number
	expireTimestampMs?: number | null
	keepInChat?: boolean
	starred?: boolean
	receivedTimestamp?: number | null
	/** Inbound envelope `sts` (server µs timestamp) → `message.server_sts`. */
	serverSts?: number | null
	messageType?: number | null
	textData?: string | null
	viewMode?: number | null
	viewOnceState?: number | null
	/** `message.recipient_count` — the aggregate-status audience the app
	 * computes at add-msg time (BotUtilPreprocessor, X/A7L.java — 2.26.38.10):
	 * group = participants including me − 1. Drives the group receipt
	 * aggregate (MessageStatusStore.A02); NULL when the fan-out count is
	 * unknown (history-synced sends), which disables aggregation for that
	 * message exactly like an unreadable participant list would. */
	recipientCount?: number | null
	authorDeviceJid?: string | null
	messageSecret?: Buffer | null
	album?: {
		expectedImageCount: number
		expectedVideoCount: number
	} | null
	stickerPack?: {
		stickerPackId: string
		trayIconFileName: string
		packName: string
		packDescription: string | null
		publisher: string | null
		imageDataHash: string | null
		stickerPackSize: number | null
		stickerPackOrigin: number | null
		fileLength: number | null
		mediaKey: Buffer | null
		mediaKeyTimestamp: number | null
		directPath: string | null
		fileSha256: Buffer | null
		fileEncSha256: Buffer | null
		stickers: Array<{
			fileName: string
			isAnimated: boolean
			emojis: string
			accessibilityLabel: string | null
			isLottie: boolean
			mimetype: string | null
		}>
	} | null
	/** When true, `chat.unseen_message_count` is incremented (the app's own
	 * increment for a new inbound message, consumer 2.26.42.2
	 * `C225469yt.java:624-633`). Callers pass this only for genuinely new,
	 * unread inbound messages — never on upsert-retry of an already-seen
	 * message. The column is an insertion counter, not the app's unread count
	 * (see the note on `upsertChatStub`). */
	incrementUnread?: boolean
}

export type MessageRow = {
	_id: number
	chat_row_id: number
	from_me: number
	key_id: string
	sender_jid_row_id: number | null
	status: number | null
	timestamp: number | null
	received_timestamp: number | null
	message_type: number | null
	text_data: string | null
	view_mode: number | null
	sort_id: number
}

export type RecordRevokeInput = {
	chatJid: string
	fromMe: boolean
	revokedKeyId: string
	/** The revoke's own time, in seconds like `message.timestamp`; 0 when unknown. */
	revokeTimestamp: number
	/** The author of an admin revoke (`message_revoked.admin_jid_row_id`); absent for any other revoke. */
	adminJid?: string | null
	/**
	 * Selects the target by the sender recorded on each stored row of the key
	 * (`null` for a row recorded without one): only the rows it accepts are
	 * revoked. Absent, every row of the key is the target.
	 */
	isTargetSender?: (senderJid: string | null) => boolean
	/**
	 * With {@link isTargetSender}: when it accepts no row, the rows of the key are
	 * the target if they all carry the same recorded sender (the single message
	 * the key names), and none is otherwise.
	 */
	soleSenderFallback?: boolean
	/**
	 * Applies the app's drop rules to each target row: a row already revoked
	 * (`revoke-drop-terminal`) or whose `timestamp` is more than 72 h before
	 * `revokeTimestamp` (`revoke-drop-old`, only when both times are known) is
	 * kept as it is.
	 */
	dropOldOrTerminal?: boolean
}

/** A stored message row {@link MessageStoreBackend.recordRevoke} revoked. */
export type RevokedTarget = {
	rowId: number
	/** The chat form the row is stored under. */
	chatJid: string
	fromMe: boolean
	keyId: string
	/** The sender recorded on the row (`null`: none recorded, as for our own message). */
	senderJid: string | null
}

/** What {@link MessageStoreBackend.recordRevoke} did with the stored rows of the key. */
export type RecordRevokeResult = {
	/** Rows revoked by this call. */
	revoked: number
	/** Rows of the key left as they are: not the target, or kept by the drop rules. */
	kept: number
	/** The rows revoked by this call (`revoked` of them), once their transaction committed. */
	revokedTargets: RevokedTarget[]
}

/** A revoke {@link MessageStoreBackend.recordUnmatchedRevoke} records for the late-pair pass. */
export type UnmatchedRevokeInput = Pick<
	RecordRevokeInput,
	'chatJid' | 'fromMe' | 'revokedKeyId' | 'revokeTimestamp' | 'adminJid' | 'dropOldOrTerminal'
> & {
	/** The revoke stanza's own key: one record per stanza, as the app keys its orphaned edits. */
	revokeKey: { id: string; fromMe: boolean }
}

/** `revoke-drop-old`: revoke time minus original time above 72 h, in ms (Business 2.26.40.73 smali `X/18a.1.smali:1735`). */
const REVOKE_DROP_OLD_MS = 259_200_000

/**
 * Whether `revoke-drop-old` keeps a row: the revoke more than 72 h (strictly)
 * after the row, compared in ms; the mirror keeps both times in seconds, and
 * 0/null is an unknown time, which keeps nothing.
 */
const revokeDropsOld = (revokeTimestamp: number | null, timestamp: number | null): boolean =>
	!!revokeTimestamp &&
	revokeTimestamp > 0 &&
	!!timestamp &&
	timestamp > 0 &&
	revokeTimestamp * 1000 - timestamp * 1000 > REVOKE_DROP_OLD_MS

/** A message key a deletion removed (see `MessageStoreBackend.onMessagesDeleted`). */
export type DeletedMessageKey = {
	chatJid: string
	/** `chatJid` and its other PN/LID form by the current jid_map pair. */
	chatForms: string[]
	fromMe: boolean
	keyId: string
	/**
	 * Only the messages of these senders (their `remote_resource` forms) were
	 * deleted: the rows of the key the late-pair pass revoked, when every one has
	 * a recorded sender. Absent: the key, whatever its sender.
	 */
	remoteResources?: string[]
}

/** The hosted form of a PN or LID user chat, and back (`X@s.whatsapp.net` and `X@hosted`, `X@lid` and `X@hosted.lid`). */
const HOSTED_CHAT_COUNTERPART: Readonly<Record<string, string>> = {
	's.whatsapp.net': 'hosted',
	hosted: 's.whatsapp.net',
	lid: 'hosted.lid',
	'hosted.lid': 'lid'
}
export const hostedChatCounterpart = (jid: string): string | undefined => {
	const match = /^([^:@_]+)@(s\.whatsapp\.net|hosted|lid|hosted\.lid)$/.exec(jid)
	return match ? `${match[1]}@${HOSTED_CHAT_COUNTERPART[match[2]!]}` : undefined
}

/**
 * A location.db cleanup owed for a deleted message key, queued in
 * `engine_pending_location_cleanup` (see `MessageStoreBackend.queueLocationCleanups`).
 */
export type PendingLocationCleanup = {
	chatJid: string
	/** The chat forms under which the key's shares end (`chatJid` and its PN/LID alias). */
	chatForms: string[]
	fromMe: boolean
	keyId: string
	/**
	 * Only these senders' shares end (their revoked rows, or a deleted live
	 * location of theirs); absent: every sender's.
	 */
	remoteResources?: string[]
}

export interface JidResolver {
	resolveJidRowId(jid: string): number
	/** Read-only lookup: the existing `jid` row id, or null — never creates a row. */
	lookupJidRowId(jid: string): number | null
	/**
	 * Optional `jid_map` reads, as {@link JidMapBackend} provides them. When both
	 * are present, app-state facts addressed to the PN or the LID form of a 1:1
	 * chat also meet rows stored under the other form (see `chatAliasForms`).
	 */
	getPnForLid?(lidUser: string): string | null
	getLidForPn?(pnUser: string): string | null
}

/** User servers whose chats have a PN/LID alias form (LIDMappingStore maps users across them). */
const CHAT_ALIAS_SERVER: Readonly<Record<string, { alt: string; lid: boolean }>> = {
	's.whatsapp.net': { alt: 'lid', lid: false },
	hosted: { alt: 'hosted.lid', lid: false },
	lid: { alt: 's.whatsapp.net', lid: true },
	'hosted.lid': { alt: 'hosted', lid: true }
}

type StarFactRow = {
	chat_jid: string
	starred: number
	mutation_timestamp_ms: number | null
	observed_at: number
	parked: number
}

type TombstoneRow = { chat_jid: string; admit_if_starred: number; observed_at: number }

/** The row of a `SELECT MAX(...) AS max` aggregate. */
type Max = { max: number | null }

type PendingLocationCleanupRow = {
	chat_jid: string
	from_me: number
	key_id: string
	chat_forms: string
	remote_resources: string | null
}

const pendingLocationCleanupOf = (row: PendingLocationCleanupRow): PendingLocationCleanup => ({
	chatJid: row.chat_jid,
	chatForms: JSON.parse(row.chat_forms) as string[],
	fromMe: row.from_me === 1,
	keyId: row.key_id,
	...(row.remote_resources !== null ? { remoteResources: JSON.parse(row.remote_resources) as string[] } : {})
})

/** The fact that wins: newest mutation timestamp (untimed last), then latest observation. */
const newestStarFact = (facts: readonly StarFactRow[]): StarFactRow =>
	facts.reduce((best, fact) =>
		(fact.mutation_timestamp_ms ?? -1) > (best.mutation_timestamp_ms ?? -1) ||
		((fact.mutation_timestamp_ms ?? -1) === (best.mutation_timestamp_ms ?? -1) && fact.observed_at > best.observed_at)
			? fact
			: best
	)

/**
 * The syncd index of a clear/delete mutation, which keys its one queued entry:
 * `clearChat` + chat + delete-starred + delete-media, `deleteChat` + chat +
 * delete-media (the app keeps one mutation per index, `syncd_mutations.mutation_index`
 * UNIQUE, consumer 2.26.42.2 `AbstractC16090nE.java:21`, written with INSERT OR
 * REPLACE, `C16310na.java:502`).
 */
const syncdRangeIndex = (event: SyncdMessageRangeDelete): string =>
	JSON.stringify(
		event.action === 'clearChat'
			? ['clearChat', event.jid, event.deleteStarred ? '1' : '0', event.deleteMedia ? '1' : '0']
			: ['deleteChat', event.jid, event.deleteMedia ? '1' : '0']
	)

/**
 * Folds a newer event of one syncd index into the queued one as the app's
 * per-index handlers compare them (consumer 2.26.42.2 `D01.java:4327-4350`
 * deleteChat, `:4378-4400` clearChat; Business 2.26.40.73
 * `AbstractC34734FIc.java:3685-3708`, `:3739-3761`). When the queued range covers
 * the new one (compare 1 or 2), the app does not apply the new one: the queued
 * event stays. Otherwise the result is the union (`mergeSyncdRanges`, the app's
 * `C32823Edk.A01`) with the later mutation timestamp: for compare 3 it is the
 * range the app itself writes; for compare 0 the app applies the new range after
 * having applied the stored one at its arrival, and the union keeps both
 * deletions, as a queued event has not been applied yet.
 */
const combineQueuedRangeEvents = (
	queued: SyncdMessageRangeDelete,
	incoming: SyncdMessageRangeDelete
): SyncdMessageRangeDelete => {
	const relation = compareSyncdRanges(incoming.range, queued.range)
	if (relation === 1 || relation === 2) return queued
	const range = mergeSyncdRanges(incoming.range, queued.range)
	const mutationTimestamps = [queued.mutationTimestamp, incoming.mutationTimestamp].filter(
		(timestamp): timestamp is number => timestamp !== undefined
	)
	return {
		...queued,
		range,
		watermarkTimestamp: Math.max(range.lastMessageTimestamp ?? 0, range.lastSystemMessageTimestamp ?? 0),
		...(mutationTimestamps.length ? { mutationTimestamp: Math.max(...mutationTimestamps) } : {}),
		isInitialSync: incoming.isInitialSync
	}
}

type QueuedRangeEvent = { rowid: number; json: string; createdAt: number; event: SyncdMessageRangeDelete }

type KeyTuple = { chat_jid: string; from_me: number; key_id: string }

/** A stored row of a key a revoke may revoke, with its recorded sender (`null`: none). */
type RevokeCandidateRow = {
	id: number
	message_type: number | null
	timestamp: number | null
	sender: string | null
	/** The chat form the row is stored under (not read by the query). */
	chat_jid: string
}

/** A revoked row of a key (`message_revoked`), with its chat form and recorded sender. */
type RevokedKeyRow = { chat_jid: string; sender: string | null }

/**
 * A recorded sender's user identity, the key {@link MessageStoreBackend} compares
 * senders by: its agent and device dropped, a hosted form (and `c.us`) read as its
 * PN or LID user, as the revoke verdict reads an identity.
 */
const senderIdentityOf = (jid: string): string => {
	const match = /^([^:@_]+)[^@]*@(.+)$/.exec(jid)
	if (!match) return jid
	const server =
		match[2] === 'hosted' || match[2] === 'c.us' ? 's.whatsapp.net' : match[2] === 'hosted.lid' ? 'lid' : match[2]
	return `${match[1]}@${server}`
}

/**
 * Resolves a chat jid to its `chat._id` — NOT the same value as
 * `JidResolver.resolveJidRowId`'s `jid._id` (a separate autoincrement
 * sequence; confirmed real bug in an earlier revision of this file where
 * `ReceiptBackend`/`MessageAddOnBackend` used a bare `jidMap.resolveJidRowId`
 * result as if it were `message.chat_row_id`). Any backend that needs to
 * look up or create rows keyed by `chat_row_id` must go through this, not
 * `JidResolver` directly.
 */
export interface ChatRowResolver {
	resolveChatRowId(jid: string): number
	/**
	 * Optional pure-read key lookup that also reaches the chat's other PN/LID
	 * form ({@link MessageStoreBackend.getMessageByKeyId}). ReceiptBackend uses
	 * it only when the chat's own form holds no row of the key.
	 */
	getMessageByKeyId?(chatJid: string, fromMe: boolean, keyId: string): { _id: number } | null
}

/** `jid._id` is a 1-based autoincrement, so 0 is safe as a "no sender known"
 * sentinel — SQLite's UNIQUE index treats NULL as distinct from every other
 * NULL, so a nullable sender column silently defeats `ON CONFLICT` upserts
 * (confirmed real bug: retried decode of a fromMe/no-sender message inserted
 * a duplicate `message`/`message_add_on` row every time instead of
 * upserting). Same sentinel convention as `quarantine-backend.ts`. */
const NO_SENDER_SENTINEL = 0

/**
 * The msgstore `props` key of the companion history sort-id counter, read with
 * the default -2 and written back one lower per inserted history row (consumer
 * 2.26.42.2 `C32874EeZ.java:192-198`, Business 2.26.40.73 `C32376ENh.java:186-192`,
 * consumer 2.26.36.72 `C29379CuL.java:234-240`).
 */
export const COMPANION_HISTORY_SORT_ID_PROP = 'next_sort_id_for_companion_history_sync'

/**
 * Retention for app-state star facts whose parent row is still absent
 * (`engine_message_star_fact.parked = 1`). No bound depends on in-process
 * counters: age eviction runs, in bounded pages read in order from the parked
 * age index, whenever a backend is constructed (`pruneRetention`) and on
 * explicit `pruneParkedStarFacts` calls; the row cap is enforced on every
 * parked write. There is no timer: until a pass evicts it, a parked fact past
 * this age keeps its precedence (the app never expires parked mutations); an
 * evicted fact only loses precedence: a later parent falls back to its own
 * snapshot star value.
 */
export const STAR_FACT_PARK_RETENTION_MS = 30 * 86_400_000
/**
 * Row cap in insertion (rowid) order: a parked fact is evicted once
 * `STAR_FACT_PARK_MAX_ROWS` newer star-fact rows (parked or attached) exist,
 * which bounds parked rows to this number at constant cost per write.
 */
export const STAR_FACT_PARK_MAX_ROWS = 50_000

/**
 * Retention for explicit-key delete tombstones. A tombstone older than this is
 * ignored (and removed) when a record or star meets it, so the bound does not
 * depend on later writes; storage is reclaimed in bounded pages after every
 * tombstone write and whenever a backend is constructed. After eviction a
 * later history re-import of that key is recorded again (documented residual).
 */
export const DELETE_TOMBSTONE_RETENTION_MS = 90 * 86_400_000
/**
 * Row cap in insertion (rowid) order: tombstones first inserted more than
 * `DELETE_TOMBSTONE_MAX_ROWS` insertions ago are evicted, at constant cost per
 * write. A repeated tombstone refreshes only its age bound.
 */
export const DELETE_TOMBSTONE_MAX_ROWS = 50_000

/**
 * Retention for unmatched revokes (`engine_unmatched_revoke`, see
 * {@link MessageStoreBackend.recordUnmatchedRevoke}): a record older than this
 * is evicted, in bounded pages after every write and whenever a backend is
 * constructed, and its key is then left unrevoked under the chat's other form
 * if the pair is learned later. The app expires its orphaned revokes by age too
 * (`message_orphaned_edit.timestamp`, AB prop 987 days, consumer 2.26.42.2
 * `C33856EuY.java:394-399`, `C252619p.java:296`), with a server value the engine
 * does not track; the mirror uses the tombstone bound.
 */
export const UNMATCHED_REVOKE_RETENTION_MS = DELETE_TOMBSTONE_RETENTION_MS
/** Row cap in insertion (rowid) order, as for the delete tombstones. */
export const UNMATCHED_REVOKE_MAX_ROWS = 50_000

/**
 * Bound of the per-chat eviction records (`engine_pending_range_delete_eviction`,
 * one row per chat text) that earlier revisions wrote when their bounded
 * deferral queue evicted events. This revision evicts no deferred event (one
 * queued entry per syncd index, see applySyncdRangeDelete) and writes no record;
 * the records left are kept readable (`pendingRangeEvictions`) and brought back
 * to this bound by the retention pass of a backend construction: the record of
 * the chat whose latest eviction is the oldest goes first
 * (`engine_pending_range_delete_eviction_age_idx`), skipping every chat that
 * still has queued events, whose record is never evicted.
 */
export const PENDING_RANGE_EVICTION_RECORD_MAX_ROWS = 1024

/**
 * Queued jid rows (`engine_delete_tombstone_alias_queue`) one
 * {@link MessageStoreBackend.reconcileLearnedPairTombstones} call drains in its
 * transaction. Each costs at most eight chat forms of indexed seeks plus the
 * tombstones, revoked rows and unmatched revokes of their other forms.
 */
export const PAIR_RECONCILE_PAGE = 64

/** Rows evicted per bound by the retention pass a backend runs when it is constructed. */
const RETENTION_OPEN_BUDGET = 1024
/** Rows evicted per bound by the row-cap check of a single parked star write. */
const STAR_FACT_CAP_WRITE_BUDGET = 16
/** Rows evicted per bound after a single unmatched-revoke write. */
const UNMATCHED_REVOKE_WRITE_BUDGET = 16

/**
 * Satellites holding a message's own content, which a revoke removes from the
 * row it keeps as the tombstone (see recordRevoke): media and its previews,
 * voice data and transcription, location, contact cards, poll and options,
 * album and sticker-pack manifests, and the message secret (its add-ons and
 * UI elements go too). The app deletes the original row before inserting the
 * tombstone at the same `_id`, and every one of these tables has a
 * `message_bd_for_<table>_trigger` that deletes its rows with the message
 * (consumer 2.26.42.2: `AbstractC04960Mw.java:9`, installed by e.g.
 * `C0TN.java:46` for message_location; see recordRevoke).
 */
const MESSAGE_CONTENT_SATELLITES = [
	'message_secret',
	'message_album',
	'message_sticker_pack',
	'message_sticker_pack_stickers',
	'message_media',
	'message_view_once_media',
	'message_thumbnail',
	'message_poll',
	'message_poll_option',
	'message_location',
	'message_vcard',
	'message_vcard_jid',
	'audio_data',
	'transcription_segment',
	'message_streaming_sidecar',
	'mms_thumbnail_metadata'
] as const

/**
 * The other satellites keyed by `message_row_id`, removed only with the row
 * itself: attribution, the revoke link, the send counter, delivery receipts
 * and the gateway's range provenance.
 */
const MESSAGE_ROW_SATELLITES = [
	'message_details',
	'message_revoked',
	'message_send_count',
	'receipt_user',
	'receipt_device',
	'engine_message_range_state'
] as const

/**
 * Why a record was refused: `delete-tombstone` — an explicit-key delete
 * tombstone keeps the absent key deleted; `revoked` — the stored row is a
 * revoke tombstone whose original content must not be restored.
 */
export type MessageKeptDeletedReason = 'delete-tombstone' | 'revoked'

/**
 * Thrown by {@link MessageStoreBackend.recordMessage}, writing nothing, when the
 * mirror deliberately keeps a deleted message deleted (see
 * {@link MessageKeptDeletedReason}). `recordMessages` returns `null` for such
 * inputs instead.
 */
export class MessageKeptDeletedError extends Error {
	readonly chatJid: string
	readonly fromMe: boolean
	readonly keyId: string
	readonly reason: MessageKeptDeletedReason

	constructor(chatJid: string, fromMe: boolean, keyId: string, reason: MessageKeptDeletedReason) {
		super(
			reason === 'revoked'
				? 'message key was revoked; its original content stays deleted'
				: 'message key is covered by an explicit delete tombstone'
		)
		this.name = 'MessageKeptDeletedError'
		this.chatJid = chatJid
		this.fromMe = fromMe
		this.keyId = keyId
		this.reason = reason
	}
}

export class MessageStoreBackend implements ChatRowResolver {
	private readonly stmts: {
		upsertChatStub: SqliteStatementLike
		getChatRowIdByJidRowId: SqliteStatementLike
		updateChatAggregate: SqliteStatementLike
		getChatEphemeralSettingTime: SqliteStatementLike
		setChatEphemeralSetting: SqliteStatementLike
		upsertMessage: SqliteStatementLike
		getMessageByNaturalKey: SqliteStatementLike
		getMessageByKeyId: SqliteStatementLike
		updateMessageStatusByKey: SqliteStatementLike
		upsertMessageDetails: SqliteStatementLike
		upsertMessageSecret: SqliteStatementLike
		upsertMessageViewOnceState: SqliteStatementLike
		getMessageViewOnceState: SqliteStatementLike
		upsertMessageAlbum: SqliteStatementLike
		upsertMessageStickerPack: SqliteStatementLike
		deleteMessageStickerPackStickers: SqliteStatementLike
		insertMessageStickerPackSticker: SqliteStatementLike
		upsertMessageStickerPackMedia: SqliteStatementLike
		updateMessageForRevoke: SqliteStatementLike
		upsertMessageRevoked: SqliteStatementLike
		getMessageSecret: SqliteStatementLike
		upsertMessageSendCount: SqliteStatementLike
		incrementMessageSendCount: SqliteStatementLike
	}

	private readonly db: SqliteDbLike
	private readonly jidMap: JidResolver
	private readonly rangeStmts = new Map<string, SqliteStatementLike>()
	private readonly deletedMessagesListeners = new Set<(deleted: DeletedMessageKey[]) => void>()

	private rangeStatement(sql: string): SqliteStatementLike {
		let statement = this.rangeStmts.get(sql)
		if (!statement) {
			statement = this.db.prepare(sql)
			this.rangeStmts.set(sql, statement)
		}

		return statement
	}

	constructor(db: SqliteDbLike, jidMap: JidResolver) {
		this.db = db
		this.jidMap = jidMap
		this.stmts = {
			// `unseen_message_count` starts NULL (the real Android schema has no
			// DEFAULT on it either — a real chat row only exists there once WA
			// itself writes a full ~48-column row on first contact, something
			// this gateway's lazy stub can't replicate). Seeded to 0 here so
			// updateChatAggregate's `+= ?` below never hits SQL's
			// NULL + number = NULL trap.
			//
			// The column is a non-authoritative insertion counter (as in develop):
			// it only grows, and no reader in this repository uses it. The app's
			// value also depends on read state (consumer 2.26.42.2): reading the
			// chat sets it to the messages still unseen, 0 for a full read
			// (`C0GR.java:570-587` "ChatManager/setchatseen", from
			// `C26q.java:175,188`); a chat marked unread holds -1 (`C26q.java:60`);
			// a delete-for-me decrements it only for a message after the read
			// pointer (`C233411t.java:2135-2138`, sort_id > last_read sort id;
			// `C12W.java:16-24`); deleting the last or displayed message resets every
			// counter and moves the read pointer (`C233411t.java:510-512` -> `A0H`,
			// `:1933-1942`; `C09960cv.A0K`, `C09960cv.java:153-170`). The mirror
			// tracks no read state (it writes no `last_read_message_*` and applies no
			// read receipt or markChatAsRead to the chat), so deletions leave the
			// counter unchanged instead of applying half of that rule.
			upsertChatStub: this.db.prepare(
				'INSERT INTO chat (jid_row_id, unseen_message_count) VALUES (?, 0) ON CONFLICT(jid_row_id) DO NOTHING'
			),
			getChatRowIdByJidRowId: this.db.prepare('SELECT _id FROM chat WHERE jid_row_id = ?'),
			updateChatAggregate: this.db.prepare(
				'UPDATE chat SET ' +
					'last_message_row_id = CASE WHEN ? >= COALESCE(sort_timestamp, -1) THEN ? ELSE last_message_row_id END, ' +
					'sort_timestamp = MAX(COALESCE(sort_timestamp, 0), ?), ' +
					'last_message_sort_id = CASE WHEN ? >= COALESCE(sort_timestamp, -1) THEN ? ELSE last_message_sort_id END, ' +
					'unseen_message_count = COALESCE(unseen_message_count, 0) + ? WHERE _id = ?'
			),
			getChatEphemeralSettingTime: this.db.prepare('SELECT ephemeral_setting_timestamp AS at FROM chat WHERE _id = ?'),
			setChatEphemeralSetting: this.db.prepare(
				'UPDATE chat SET ephemeral_expiration = ?, ephemeral_after_read_duration = ?, ephemeral_setting_timestamp = ? ' +
					'WHERE _id = ?'
			),
			upsertMessage: this.db.prepare(
				'INSERT INTO message (chat_row_id, from_me, key_id, sender_jid_row_id, status, timestamp, ' +
					'received_timestamp, server_sts, message_type, text_data, view_mode, recipient_count, sort_id) ' +
					'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
					'ON CONFLICT(chat_row_id, from_me, key_id, sender_jid_row_id) DO UPDATE SET ' +
					'status = CASE ' +
					'WHEN excluded.status IS NULL THEN message.status ' +
					'WHEN message.status IS NULL THEN excluded.status ' +
					'WHEN (CASE excluded.status WHEN 0 THEN 0 WHEN 4 THEN 1 WHEN 5 THEN 2 WHEN 13 THEN 3 WHEN 8 THEN 4 ELSE -1 END) ' +
					'>= (CASE message.status WHEN 0 THEN 0 WHEN 4 THEN 1 WHEN 5 THEN 2 WHEN 13 THEN 3 WHEN 8 THEN 4 ELSE 99 END) ' +
					'THEN excluded.status ELSE message.status END, ' +
					'received_timestamp = COALESCE(excluded.received_timestamp, message.received_timestamp), ' +
					'server_sts = COALESCE(excluded.server_sts, message.server_sts), ' +
					'message_type = COALESCE(excluded.message_type, message.message_type), ' +
					'text_data = COALESCE(excluded.text_data, message.text_data), ' +
					'view_mode = COALESCE(excluded.view_mode, message.view_mode), ' +
					// The app fixes recipient_count once, at add-msg; a later
					// re-record of the same key (retry/history) must not clobber a
					// known count with an unknown one.
					'recipient_count = COALESCE(excluded.recipient_count, message.recipient_count)'
			),
			getMessageByNaturalKey: this.db.prepare(
				'SELECT * FROM message WHERE chat_row_id = ? AND from_me = ? AND key_id = ? AND sender_jid_row_id IS ?'
			),
			getMessageByKeyId: this.db.prepare('SELECT * FROM message WHERE chat_row_id = ? AND from_me = ? AND key_id = ?'),
			updateMessageStatusByKey: this.db.prepare(
				'UPDATE message SET status = ? WHERE chat_row_id = ? AND from_me = ? AND key_id = ?'
			),
			upsertMessageDetails: this.db.prepare(
				'INSERT INTO message_details (message_row_id, author_device_jid) VALUES (?, ?) ' +
					'ON CONFLICT(message_row_id) DO UPDATE SET author_device_jid = excluded.author_device_jid'
			),
			upsertMessageSecret: this.db.prepare(
				'INSERT INTO message_secret (message_row_id, message_secret) VALUES (?, ?) ' +
					'ON CONFLICT(message_row_id) DO UPDATE SET message_secret = excluded.message_secret'
			),
			upsertMessageViewOnceState: this.db.prepare(
				'INSERT INTO message_view_once_media (message_row_id, state) VALUES (?, ?) ' +
					'ON CONFLICT(message_row_id) DO UPDATE SET state = CASE ' +
					'WHEN excluded.state > message_view_once_media.state THEN excluded.state ' +
					'ELSE message_view_once_media.state END'
			),
			getMessageViewOnceState: this.db.prepare('SELECT state FROM message_view_once_media WHERE message_row_id = ?'),
			upsertMessageAlbum: this.db.prepare(
				'INSERT INTO message_album ' +
					'(message_row_id, image_count, video_count, expected_image_count, expected_video_count) ' +
					'VALUES (?, 0, 0, ?, ?) ON CONFLICT(message_row_id) DO UPDATE SET ' +
					'expected_image_count = excluded.expected_image_count, ' +
					'expected_video_count = excluded.expected_video_count'
			),
			upsertMessageStickerPack: this.db.prepare(
				'INSERT INTO message_sticker_pack ' +
					'(message_row_id, sticker_pack_id, tray_icon_file_name, pack_name, pack_description, publisher, ' +
					'image_data_hash, sticker_pack_size, sticker_pack_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
					'ON CONFLICT(message_row_id) DO UPDATE SET sticker_pack_id = excluded.sticker_pack_id, ' +
					'tray_icon_file_name = excluded.tray_icon_file_name, pack_name = excluded.pack_name, ' +
					'pack_description = excluded.pack_description, publisher = excluded.publisher, ' +
					'image_data_hash = excluded.image_data_hash, sticker_pack_size = excluded.sticker_pack_size, ' +
					'sticker_pack_origin = excluded.sticker_pack_origin'
			),
			deleteMessageStickerPackStickers: this.db.prepare(
				'DELETE FROM message_sticker_pack_stickers WHERE message_row_id = ?'
			),
			insertMessageStickerPackSticker: this.db.prepare(
				'INSERT INTO message_sticker_pack_stickers ' +
					'(message_row_id, file_name, is_animated, emojis, accessibility_label, is_lottie, mimetype) ' +
					'VALUES (?, ?, ?, ?, ?, ?, ?)'
			),
			upsertMessageStickerPackMedia: this.db.prepare(
				'INSERT INTO message_media ' +
					'(message_row_id, mime_type, file_length, media_key, media_key_timestamp, direct_path, file_hash, enc_file_hash) ' +
					'VALUES (?, NULL, ?, ?, ?, ?, ?, ?) ON CONFLICT(message_row_id) DO UPDATE SET ' +
					'mime_type = NULL, file_length = excluded.file_length, media_key = excluded.media_key, ' +
					'media_key_timestamp = excluded.media_key_timestamp, direct_path = excluded.direct_path, ' +
					'file_hash = excluded.file_hash, enc_file_hash = excluded.enc_file_hash'
			),
			updateMessageForRevoke: this.db.prepare('UPDATE message SET message_type = ?, text_data = NULL WHERE _id = ?'),
			// A revoke of an already revoked row replaces the revoke facts, as the app
			// writes the row with CONFLICT_REPLACE (consumer 2.26.42.2
			// `AnonymousClass844.java:25-29`), except that a revoke naming no admin
			// keeps the admin recorded before (see recordRevoke).
			upsertMessageRevoked: this.db.prepare(
				'INSERT INTO message_revoked (message_row_id, revoked_key_id, admin_jid_row_id, revoke_timestamp) ' +
					'VALUES (?, ?, ?, ?) ON CONFLICT(message_row_id) DO UPDATE SET ' +
					'revoked_key_id = excluded.revoked_key_id, ' +
					'admin_jid_row_id = COALESCE(excluded.admin_jid_row_id, message_revoked.admin_jid_row_id), ' +
					'revoke_timestamp = excluded.revoke_timestamp'
			),
			upsertMessageSendCount: this.db.prepare(
				'INSERT INTO message_send_count (message_row_id, send_count) VALUES (?, 0) ' +
					'ON CONFLICT(message_row_id) DO NOTHING'
			),
			incrementMessageSendCount: this.db.prepare(
				'UPDATE message_send_count SET send_count = send_count + 1 WHERE message_row_id = ?'
			),
			getMessageSecret: this.db.prepare('SELECT message_secret FROM message_secret WHERE message_row_id = ?')
		}

		// Age bounds must not depend on later writes or on an in-process counter
		// that a reconnect resets. Best-effort: a failure here only delays storage
		// reclamation — expired tombstones are ignored at admission anyway and the
		// row caps are enforced on every write.
		try {
			this.pruneRetention()
		} catch {
			// retained rows are pruned by the next successful pass
		}

		try {
			this.sweepRevokedContent()
		} catch {
			// the cursor did not advance: the next open sweeps the same rows
		}
	}

	/**
	 * Removes the content satellites (with add-ons and UI elements) that an
	 * earlier revision left on revoked rows, as recordRevoke now does when it
	 * revokes: a bounded pass in `message_revoked` primary-key order from a
	 * persisted cursor (`engine_revoked_content_sweep`), at most `budget` revoked
	 * rows per call, run when a backend is constructed. Only rows still of
	 * message type 15 lose content; the cursor moves past every scanned row. Once
	 * the backlog is done a call reads only the revoked rows created since. A row
	 * revoked by an earlier revision below the cursor (a downgrade after the
	 * sweep) is not revisited. Returns the number of revoked rows swept.
	 */
	sweepRevokedContent(budget = RETENTION_OPEN_BUDGET): number {
		return this.db.transaction(() => {
			const cursor =
				(
					this.rangeStatement('SELECT last_message_row_id FROM engine_revoked_content_sweep WHERE id = 1').get() as
						| { last_message_row_id: number }
						| undefined
				)?.last_message_row_id ?? 0
			const scanned = this.rangeStatement(
				'SELECT r.message_row_id AS id, m.message_type FROM message_revoked r LEFT JOIN message m ON m._id = r.message_row_id ' +
					'WHERE r.message_row_id > ? ORDER BY r.message_row_id LIMIT ?'
			).all(cursor, budget) as Array<{ id: number; message_type: number | null }>
			if (!scanned.length) return 0
			const revoked = scanned.filter(row => row.message_type === ANDROID_MESSAGE_TYPE.REVOKED).map(row => row.id)
			if (revoked.length) this.deleteMessageSatellites(revoked, MESSAGE_CONTENT_SATELLITES)
			this.rangeStatement(
				'INSERT INTO engine_revoked_content_sweep (id, last_message_row_id) VALUES (1, ?) ' +
					'ON CONFLICT(id) DO UPDATE SET last_message_row_id = excluded.last_message_row_id'
			).run(scanned[scanned.length - 1]!.id)
			return revoked.length
		})()
	}

	/**
	 * Returns the `messageSecret` stored for a message row (e.g. a poll
	 * creation message), or `null` if none. Used by the poll-vote mirror to
	 * decrypt votes in-house, without a consumer `getMessage`.
	 */
	getMessageSecret(messageRowId: number): Buffer | null {
		const row = this.stmts.getMessageSecret.get(messageRowId) as { message_secret: Buffer | null } | undefined
		return row?.message_secret ?? null
	}

	getViewOnceState(messageRowId: number): number | null {
		const row = this.stmts.getMessageViewOnceState.get(messageRowId) as { state: number } | undefined
		return row?.state ?? null
	}

	updateViewOnceState(messageRowId: number, state: number): void {
		if (!Number.isSafeInteger(state) || state < 0) throw new Error(`Invalid Android view-once state: ${state}`)
		this.stmts.upsertMessageViewOnceState.run(messageRowId, state)
	}

	/** Resolves (creating if needed) the `chat._id` for a jid. */
	resolveChatRowId(jid: string): number {
		const jidRowId = this.jidMap.resolveJidRowId(jid)
		return this.db.transaction((rowId: number): number => {
			this.stmts.upsertChatStub.run(rowId)
			const row = this.stmts.getChatRowIdByJidRowId.get(rowId) as { _id: number } | undefined
			if (!row) throw new Error(`MessageStoreBackend: failed to materialize chat row for jid_row_id ${rowId}`)
			return row._id
		})(jidRowId)
	}

	/**
	 * Stores a chat's disappearing setting unless the chat already holds a newer one
	 * in either PN/LID form, and tells whether this setting is the chat's current one.
	 * The app takes a sync response only with a setting time at least as new as its
	 * own (W4B 2.26.40.73 `X/AnonymousClass197.java:83`), kept in ms
	 * (`X/C175677oW.java:97-100`). History sync does not write here yet, so a chat
	 * only known from history holds nothing to compare with.
	 */
	applyChatEphemeralSetting(input: {
		chatJid: string
		expiration: number
		afterReadDuration: number
		settingTimestampMs: number
	}): boolean {
		for (const { id } of this.chatRowsFor(this.chatAliasForms(input.chatJid))) {
			const held = this.stmts.getChatEphemeralSettingTime.get(id) as { at: number | null } | undefined
			if ((held?.at ?? 0) > input.settingTimestampMs) return false
		}

		this.stmts.setChatEphemeralSetting.run(
			input.expiration,
			input.afterReadDuration,
			input.settingTimestampMs,
			this.resolveChatRowId(input.chatJid)
		)
		return true
	}

	/**
	 * Read-only counterpart to `resolveChatRowId` — does NOT create a `chat`
	 * row as a side effect. Used by lookups (`getMessageByKeyId`) that should
	 * behave as pure reads: without this, e.g. `recordRevoke` on an unknown
	 * message materialized a phantom `chat` row for a jid we've never
	 * actually messaged (confirmed real bug).
	 */
	private tryGetChatRowId(jid: string): number | null {
		// `lookupJidRowId` (read-only), NOT `resolveJidRowId` — a pure read like
		// `getMessageByKeyId` must not materialize a phantom `jid` row for an
		// unknown contact (which would mutate msgstore.db on a read and bloat the
		// table). No jid row → no chat row either → null.
		const jidRowId = this.jidMap.lookupJidRowId(jid)
		if (jidRowId === null) return null
		const row = this.stmts.getChatRowIdByJidRowId.get(jidRowId) as { _id: number } | undefined
		return row?._id ?? null
	}

	/**
	 * Records one message, upserting its chat's aggregate counters.
	 * Returns the message's `_id` for satellite-table wiring (media, add-ons).
	 * Throws {@link MessageKeptDeletedError}, writing nothing, when the key must
	 * stay deleted (explicit-key delete tombstone, or a revoked row).
	 */
	recordMessage(input: RecordMessageInput): number {
		const nowMs = Date.now()
		return this.db.transaction((): number => {
			const kept = this.keptDeletedReason(input, nowMs)
			if (kept) throw new MessageKeptDeletedError(input.chatJid, input.fromMe, input.keyId, kept)
			return this.recordMessageInsideTransaction(input)
		})()
	}

	/**
	 * Records a bounded group under one outer transaction. Nested resolver
	 * transactions become SQLite savepoints, so an individual row still keeps
	 * its existing invariants while the batch performs only one durable commit.
	 *
	 * History sync deliberately calls this method in pages and yields between
	 * pages; keeping the transaction bounded prevents both thousands of fsyncs
	 * and one uninterruptibly large write transaction.
	 *
	 * Returns one entry per input, in input order: the recorded row `_id`, or
	 * `null` for an input whose key must stay deleted (the case in which
	 * recordMessage throws {@link MessageKeptDeletedError}); nothing is written
	 * for such an input.
	 */
	recordMessages(inputs: readonly RecordMessageInput[]): Array<number | null> {
		if (inputs.length === 0) return []
		const nowMs = Date.now()
		return this.db.transaction(() =>
			inputs.map(input => (this.keptDeletedReason(input, nowMs) ? null : this.recordMessageInsideTransaction(input)))
		)()
	}

	/**
	 * The chat's own jid plus, when `jid_map` maps its user, the other (PN or
	 * LID) form — the app's two-form lookup: it reads parked mutations with
	 * `syncd_mutations WHERE chat_jid IN (?, ?)` bound to the PN form
	 * (C13300j5.A02 = C1XV case 6, LID→PN through the jid map) and the LID form
	 * (C13300j5.A03 = C1XV case 7, PN→LID), falling back to the jid itself when
	 * no mapping exists (C30108DGs.java:158-174, consumer 2.26.36.72).
	 *
	 * `jid_map` pairs are stored per user, as LIDMappingStore writes them; a
	 * pair written directly through JidMapBackend with full JIDs is honoured
	 * too. For a PN the most recently written LID is used (JidMapBackend's
	 * `getLidForPn`), as the app's map holds one LID per PN. Groups, devices and
	 * other servers have no alias form.
	 */
	private chatAliasForms(chatJid: string): string[] {
		if (!this.isPairableChat(chatJid)) return [chatJid]
		const at = chatJid.indexOf('@')
		const kind = CHAT_ALIAS_SERVER[chatJid.slice(at + 1)]!
		const user = chatJid.slice(0, at)
		const lookup = (key: string) => (kind.lid ? this.jidMap.getPnForLid!(key) : this.jidMap.getLidForPn!(key))
		const mapped = lookup(user) ?? lookup(chatJid)
		if (!mapped) return [chatJid]
		const mappedAt = mapped.indexOf('@')
		const mappedUser = mappedAt < 0 ? mapped : mapped.slice(mappedAt + 1) === kind.alt ? mapped.slice(0, mappedAt) : ''
		if (!mappedUser || /[:.@]/.test(mappedUser)) return [chatJid]
		const alias = `${mappedUser}@${kind.alt}`
		return alias === chatJid ? [chatJid] : [chatJid, alias]
	}

	/** Whether a `jid_map` pair can give `chatJid` another form: a PN or LID user chat (hosted included), see chatAliasForms. */
	private isPairableChat(chatJid: string): boolean {
		const at = chatJid.indexOf('@')
		return (
			at > 0 &&
			!!CHAT_ALIAS_SERVER[chatJid.slice(at + 1)] &&
			!/[:.@]/.test(chatJid.slice(0, at)) &&
			!!this.jidMap.getPnForLid &&
			!!this.jidMap.getLidForPn
		)
	}

	/** Keeps the rows whose chat is `chatJid` or its alias form; resolves the alias only when needed. */
	private rowsForChat<T extends { chat_jid: string }>(rows: T[], chatJid: string, forms?: readonly string[]): T[] {
		if (rows.every(row => row.chat_jid === chatJid)) return rows
		const accepted = forms ?? this.chatAliasForms(chatJid)
		return rows.filter(row => accepted.includes(row.chat_jid))
	}

	/** Every star fact of the key under the chat or its alias form (normally zero or one). */
	private starFactsFor(chatJid: string, fromMe: number, keyId: string, forms?: readonly string[]): StarFactRow[] {
		const rows = this.rangeStatement(
			'SELECT chat_jid, starred, mutation_timestamp_ms, observed_at, parked FROM engine_message_star_fact ' +
				'WHERE key_id = ? AND from_me = ?'
		).all(keyId, fromMe) as StarFactRow[]
		return rows.length ? this.rowsForChat(rows, chatJid, forms) : rows
	}

	/**
	 * Live delete tombstones of the key under the chat or its alias form. A
	 * tombstone older than {@link DELETE_TOMBSTONE_RETENTION_MS} is expired: it
	 * is removed here and never applied, independently of when pruning runs.
	 */
	private liveTombstonesFor(
		chatJid: string,
		fromMe: number,
		keyId: string,
		nowMs: number,
		forms?: readonly string[]
	): TombstoneRow[] {
		const rows = this.rangeStatement(
			'SELECT chat_jid, admit_if_starred, observed_at FROM engine_message_delete_tombstone WHERE key_id = ? AND from_me = ?'
		).all(keyId, fromMe) as TombstoneRow[]
		if (!rows.length) return rows
		const live: TombstoneRow[] = []
		for (const row of this.rowsForChat(rows, chatJid, forms)) {
			if (row.observed_at >= nowMs - DELETE_TOMBSTONE_RETENTION_MS) live.push(row)
			else this.deleteTombstone(row.chat_jid, fromMe, keyId)
		}

		return live
	}

	private deleteTombstone(chatJid: string, fromMe: number, keyId: string): void {
		this.rangeStatement(
			'DELETE FROM engine_message_delete_tombstone WHERE chat_jid = ? AND from_me = ? AND key_id = ?'
		).run(chatJid, fromMe, keyId)
	}

	/** Existing `chat._id` of every alias form, without creating rows. */
	private chatRowsFor(forms: readonly string[]): Array<{ jid: string; id: number }> {
		const chats: Array<{ jid: string; id: number }> = []
		for (const jid of forms) {
			const id = this.tryGetChatRowId(jid)
			if (id !== null) chats.push({ jid, id })
		}

		return chats
	}

	/**
	 * Deleted-content gate, evaluated before any jid/chat row is materialized.
	 * Both checks match the chat's PN and LID forms (see chatAliasForms).
	 *
	 * - `revoked`: a stored row of this key is a revoke tombstone that may be the
	 *   recorded message's own ({@link mayBeSameSender}: the same sender, its other
	 *   PN/LID form, or a sender that is not provably another). The app's
	 *   history importer never rewrites an existing row, so a duplicate or
	 *   re-imported original must not restore its type, text or satellites. Rows
	 *   of different senders may share a key id outside our own messages (the
	 *   sender is part of the natural key, see recordRevoke): the revoked row of
	 *   one sender does not keep the message of another sender deleted.
	 * - `delete-tombstone`: the key is absent from the chat form being recorded
	 *   and a live explicit-key delete tombstone of either form keeps it deleted
	 *   (a row under the other form does not admit a new copy). A keep-starred tombstone
	 *   (`admit_if_starred = 1`, written for every target of a clearChat that
	 *   keeps starred messages) admits the key when there is star evidence: any
	 *   app-state star fact for the key, whatever its value — as the app does not
	 *   drop a message enclosed by such a clear while a star mutation for the key
	 *   is pending (C30108DGs.java:195-213) — or, without a fact, a snapshot
	 *   `starred: true`. Admission removes the tombstone: the key is then
	 *   legitimately present.
	 */
	private keptDeletedReason(input: RecordMessageInput, nowMs: number): MessageKeptDeletedReason | null {
		const fromMe = input.fromMe ? 1 : 0
		if (
			this.revokedRowsOf(input.chatJid, fromMe, input.keyId).some(row =>
				this.mayBeSameSender(row.sender, input.senderJid)
			)
		)
			return 'revoked'

		const tombstones = this.liveTombstonesFor(input.chatJid, fromMe, input.keyId, nowMs)
		// Exact form: a row of the key under this form makes the record an upsert of
		// a present row; a row under the other form does not admit a new copy here.
		if (!tombstones.length || this.messageInChatForm(input.chatJid, input.fromMe, input.keyId)) return null
		if (tombstones.some(tombstone => tombstone.admit_if_starred !== 1)) return 'delete-tombstone'
		const starEvidence = this.starFactsFor(input.chatJid, fromMe, input.keyId).length > 0 || input.starred === true
		if (!starEvidence) return 'delete-tombstone'
		for (const tombstone of tombstones) this.deleteTombstone(tombstone.chat_jid, fromMe, input.keyId)
		return null
	}

	private recordMessageInsideTransaction(input: RecordMessageInput): number {
		const ack = this.rangeStatement(
			'SELECT timestamp_ms FROM engine_message_ack_clock WHERE chat_jid = ? AND from_me = ? AND key_id = ?'
		).get(input.chatJid, input.fromMe ? 1 : 0, input.keyId) as { timestamp_ms: number } | undefined
		if (ack && input.receiptServerTimestampMs === undefined)
			input = { ...input, receiptServerTimestampMs: ack.timestamp_ms }
		const chatRowId = this.resolveChatRowId(input.chatJid)
		// `jid._id` is 1-based, so 0 is a safe "no sender" sentinel — see
		// NO_SENDER_SENTINEL doc. Using `null` here defeated the natural-key
		// ON CONFLICT upsert (confirmed real bug: every retry of a fromMe/
		// no-sender message inserted a fresh duplicate row).
		const senderRowId = input.senderJid ? this.jidMap.resolveJidRowId(input.senderJid) : NO_SENDER_SENTINEL

		// Existence check BEFORE the upsert — `incrementUnread` must only
		// apply the first time this natural key is recorded. Without this,
		// a retried decode of the same message (same key_id) re-ran
		// updateChatAggregate's increment on every call and inflated
		// unseen_message_count on every reprocess (confirmed real bug).
		const existing = this.stmts.getMessageByNaturalKey.get(
			chatRowId,
			input.fromMe ? 1 : 0,
			input.keyId,
			senderRowId
		) as MessageRow | undefined
		const isNewMessage = !existing

		this.stmts.upsertMessage.run(
			chatRowId,
			input.fromMe ? 1 : 0,
			input.keyId,
			senderRowId,
			input.status ?? null,
			input.timestamp ?? null,
			input.receivedTimestamp ?? null,
			input.serverSts ?? null,
			input.messageType ?? null,
			input.textData ?? null,
			input.viewMode ?? null,
			input.recipientCount ?? null,
			input.timestamp ?? 0
		)

		const row = this.stmts.getMessageByNaturalKey.get(chatRowId, input.fromMe ? 1 : 0, input.keyId, senderRowId) as
			| MessageRow
			| undefined
		if (!row) throw new Error(`MessageStoreBackend: failed to materialize message row for key_id ${input.keyId}`)

		this.rangeStatement('DELETE FROM engine_message_ack_orphan WHERE chat_jid = ? AND from_me = ? AND key_id = ?').run(
			input.chatJid,
			input.fromMe ? 1 : 0,
			input.keyId
		)
		// Star precedence: an app-state star fact (with mutation provenance) always
		// wins over a history/live snapshot. Without a fact, a snapshot may only
		// fill an unknown (NULL) state, as the app's history importer never
		// rewrites an existing row (insert-only, duplicate ignored). Facts of the
		// chat's other (PN/LID) form apply too; the newest mutation wins.
		const starFacts = this.starFactsFor(input.chatJid, input.fromMe ? 1 : 0, input.keyId)
		if (starFacts.length) {
			const newest = newestStarFact(starFacts)
			this.rangeStatement('UPDATE message SET starred = ? WHERE _id = ?').run(newest.starred, row._id)
			for (const fact of starFacts) {
				if (fact.parked !== 1) continue
				this.rangeStatement(
					'UPDATE engine_message_star_fact SET parked = 0 WHERE chat_jid = ? AND from_me = ? AND key_id = ? AND parked = 1'
				).run(fact.chat_jid, input.fromMe ? 1 : 0, input.keyId)
			}
		} else if (input.starred !== undefined) {
			this.rangeStatement('UPDATE message SET starred = ? WHERE _id = ? AND starred IS NULL').run(
				input.starred ? 1 : 0,
				row._id
			)
		}

		// The producer runs only for a row this call inserts: the app writes a sort
		// id with the insert and never rewrites a stored row's (see nativeSortProducer).
		const produced =
			isNewMessage &&
			input.nativeSortProducer !== undefined &&
			input.nativeSortId === undefined &&
			input.nativeTimestampMs !== undefined
				? this.produceNativeSortId(input, row._id)
				: undefined
		const nativeSortId = input.nativeSortId ?? produced
		if (input.nativeTimestampMs !== undefined && nativeSortId !== undefined) {
			const sortId = nativeSortId
			// A produced row carries the app's insert-time clock: its captured ACK
			// clock, else none (0, read as the message timestamp). A caller-supplied
			// sort id of an outgoing non-pending row without a proven ACK clock keeps
			// its provenance with the unknown ACK marker (-1), so a later legitimate
			// ACK can repair it instead of the provenance being dropped.
			const ackProof =
				input.receiptServerTimestampMs ?? (produced !== undefined ? 0 : input.fromMe && row.status !== 0 ? -1 : 0)
			if (![input.nativeTimestampMs, sortId, ackProof].every(Number.isSafeInteger)) {
				throw new Error('Invalid native message range clock or sort id')
			}

			this.rangeStatement(
				'INSERT INTO engine_message_range_state ' +
					'(message_row_id, timestamp_ms, receipt_server_timestamp_ms, native_sort_id, system_stub_type, expire_timestamp_ms, keep_in_chat) ' +
					'VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(message_row_id) DO UPDATE SET ' +
					'receipt_server_timestamp_ms = CASE WHEN excluded.receipt_server_timestamp_ms > 0 ' +
					'THEN excluded.receipt_server_timestamp_ms ELSE engine_message_range_state.receipt_server_timestamp_ms END, ' +
					// Availability follows the caller's latest explicit keep-in-chat/expiry.
					'keep_in_chat = COALESCE(?, engine_message_range_state.keep_in_chat), ' +
					'expire_timestamp_ms = CASE WHEN ? = 1 THEN excluded.expire_timestamp_ms ' +
					'ELSE engine_message_range_state.expire_timestamp_ms END'
			).run(
				row._id,
				input.nativeTimestampMs,
				ackProof,
				sortId,
				input.systemStubType ?? null,
				input.expireTimestampMs ?? null,
				input.keepInChat ? 1 : 0,
				input.keepInChat === undefined ? null : input.keepInChat ? 1 : 0,
				input.expireTimestampMs === undefined ? 0 : 1
			)
		}

		// A known ACK clock (caller-supplied or attached from engine_message_ack_clock)
		// repairs a zero/unknown proof, including the -1 the pending-promotion
		// trigger writes when this upsert moved the row out of status 0.
		const ackTimestamp = input.receiptServerTimestampMs
		if (input.fromMe && ackTimestamp !== undefined && Number.isSafeInteger(ackTimestamp) && ackTimestamp > 0) {
			this.rangeStatement(
				'UPDATE engine_message_range_state SET receipt_server_timestamp_ms = ? ' +
					'WHERE message_row_id = ? AND receipt_server_timestamp_ms <= 0'
			).run(ackTimestamp, row._id)
		}

		// An attached ACK clock only serves native range provenance. A parent
		// recorded without it (a row stored before the sort-id producer, or a
		// newsletter row) keeps no clock, so clocks do not accumulate one row per
		// sent message (see recordServerAckTimestamp).
		if (ack && !this.rangeStatement('SELECT 1 FROM engine_message_range_state WHERE message_row_id = ?').get(row._id)) {
			this.rangeStatement('DELETE FROM engine_message_ack_clock WHERE chat_jid = ? AND from_me = ? AND key_id = ?').run(
				input.chatJid,
				input.fromMe ? 1 : 0,
				input.keyId
			)
		}

		if (input.authorDeviceJid) {
			const deviceRowId = this.jidMap.resolveJidRowId(input.authorDeviceJid)
			this.stmts.upsertMessageDetails.run(row._id, deviceRowId)
		}

		if (input.messageSecret) {
			this.stmts.upsertMessageSecret.run(row._id, input.messageSecret)
		}

		if (input.viewOnceState !== null && input.viewOnceState !== undefined) {
			this.updateViewOnceState(row._id, input.viewOnceState)
		}

		if (input.album) {
			this.stmts.upsertMessageAlbum.run(row._id, input.album.expectedImageCount, input.album.expectedVideoCount)
		}

		if (input.stickerPack) {
			const pack = input.stickerPack
			this.stmts.upsertMessageStickerPack.run(
				row._id,
				pack.stickerPackId,
				pack.trayIconFileName,
				pack.packName,
				pack.packDescription,
				pack.publisher,
				pack.imageDataHash,
				pack.stickerPackSize,
				pack.stickerPackOrigin
			)
			this.stmts.upsertMessageStickerPackMedia.run(
				row._id,
				pack.fileLength,
				pack.mediaKey,
				pack.mediaKeyTimestamp,
				pack.directPath,
				pack.fileSha256?.toString('base64') ?? null,
				pack.fileEncSha256?.toString('base64') ?? null
			)
			this.stmts.deleteMessageStickerPackStickers.run(row._id)
			for (const sticker of pack.stickers) {
				this.stmts.insertMessageStickerPackSticker.run(
					row._id,
					sticker.fileName,
					sticker.isAnimated ? 1 : 0,
					sticker.emojis,
					sticker.accessibilityLabel,
					sticker.isLottie ? 1 : 0,
					sticker.mimetype
				)
			}
		}

		this.stmts.updateChatAggregate.run(
			input.timestamp ?? 0,
			row._id,
			input.timestamp ?? 0,
			input.timestamp ?? 0,
			input.timestamp ?? 0,
			isNewMessage && input.incrementUnread ? 1 : 0,
			chatRowId
		)

		return row._id
	}

	/**
	 * The native sort id of the row `rowId` that `input` has just inserted (see
	 * `RecordMessageInput.nativeSortProducer`), or undefined when it gets none.
	 * Runs inside the insert's transaction, so a rolled-back insert consumes no
	 * counter value, as the app's duplicate insert rolls its transaction back
	 * (consumer 2.26.42.2 `C32874EeZ.java:231-232`).
	 */
	private produceNativeSortId(input: RecordMessageInput, rowId: number): number | undefined {
		// The app holds one row per key for both forms of a conversation (it reads
		// them together, C13300j5/C30108DGs): another form's row of the key is that
		// row, and the app's insert of the key again fails instead of consuming.
		for (const form of this.chatAliasForms(input.chatJid)) {
			if (form === input.chatJid) continue
			const twin = this.messageInChatForm(form, input.fromMe, input.keyId)
			if (!twin) continue
			const state = this.rangeStatement(
				'SELECT native_sort_id FROM engine_message_range_state WHERE message_row_id = ?'
			).get(twin._id) as { native_sort_id: number } | undefined
			return state?.native_sort_id
		}

		if (input.nativeSortProducer === 'live') {
			// A newsletter row keeps its own order: the app skips `sort_id = _id` for
			// jid type 21 (consumer 2.26.42.2 smali `12X.smali:3432-3476`, `C0DS.java:248-250`).
			return input.chatJid.endsWith('@newsletter') ? undefined : rowId
		}

		return this.takeCompanionHistorySortId()
	}

	/**
	 * Takes the next companion history sort id: the stored counter (default -2),
	 * written back one lower (consumer 2.26.42.2 `C32874EeZ.java:192-198`; the
	 * app's props write is a REPLACE of the key, `C0MD.java:60`).
	 */
	private takeCompanionHistorySortId(): number {
		const stored = this.rangeStatement('SELECT value FROM props WHERE key = ?').get(COMPANION_HISTORY_SORT_ID_PROP) as
			| { value: string | null }
			| undefined
		const value = stored?.value ?? null
		const sortId = value === null ? -2 : Number(value)
		if (value !== null && (!/^-?\d+$/.test(value) || !Number.isSafeInteger(sortId))) {
			throw new Error(`Invalid ${COMPANION_HISTORY_SORT_ID_PROP} value: ${value}`)
		}

		this.rangeStatement('INSERT OR REPLACE INTO props (key, value) VALUES (?, ?)').run(
			COMPANION_HISTORY_SORT_ID_PROP,
			String(sortId - 1)
		)
		return sortId
	}

	/**
	 * Looks up a message by its natural (chat, direction, key) identity, ignoring
	 * sender. The chat's own form is read first; only when it holds no row of
	 * the key is the other PN/LID form read (see chatAliasForms, `jid_map` pairs
	 * only). History keeps the wire key (often LID) while live traffic is
	 * normalized to PN, so a live revoke, reaction, poll vote or ACK meets the
	 * row of the same conversation stored under the other form, as the app's
	 * two-form lookup does. Pure read — never creates a `jid` or `chat` row.
	 */
	getMessageByKeyId(chatJid: string, fromMe: boolean, keyId: string): MessageRow | null {
		return this.findMessageByKey(chatJid, fromMe, keyId)?.row ?? null
	}

	/**
	 * The sender recorded for the one stored row of a key that
	 * {@link getMessageByKeyId} returns (`sender_jid_row_id`): `undefined` when no
	 * row is stored, `null` when the row has no recorded sender (an own message).
	 * Rows of several senders may share a key id; the REVOKE verdict reads them
	 * all ({@link getMessageSenderJids}). Pure read.
	 */
	getMessageSenderJid(chatJid: string, fromMe: boolean, keyId: string): string | null | undefined {
		const row = this.findMessageByKey(chatJid, fromMe, keyId)?.row
		if (!row) return undefined
		if (row.sender_jid_row_id === null) return null
		const jid = this.rangeStatement('SELECT raw_string FROM jid WHERE _id = ?').get(row.sender_jid_row_id) as
			| { raw_string: string | null }
			| undefined
		return jid?.raw_string ?? null
	}

	/**
	 * The sender recorded (`sender_jid_row_id`) on every stored row of a key
	 * under the chat's PN and LID forms, the rows {@link recordRevoke} reads, in
	 * row order: `null` for a row with no recorded sender (an own message), an
	 * empty list when no row is stored. Rows of different senders may share a
	 * key id (`sender_jid_row_id` is part of the natural key); the REVOKE verdict
	 * looks for the revoke author's own row among them. Pure read.
	 */
	getMessageSenderJids(chatJid: string, fromMe: boolean, keyId: string): Array<string | null> {
		return this.revokeCandidates(chatJid, fromMe ? 1 : 0, keyId).map(row => row.sender)
	}

	/**
	 * Every stored row of the key under the chat's PN and LID forms, with its
	 * recorded sender. A natural-key seek, pinned: without statistics the planner
	 * would otherwise walk the chat's rows through message_chat_row_id_idx; the
	 * sender is a correlated rowid lookup, as in the range selection.
	 */
	private revokeCandidates(chatJid: string, fromMe: number, keyId: string): RevokeCandidateRow[] {
		const rows: RevokeCandidateRow[] = []
		for (const chat of this.chatRowsFor(this.chatAliasForms(chatJid))) {
			const found = this.rangeStatement(
				'SELECT m._id AS id, m.message_type, m.timestamp, ' +
					'(SELECT j.raw_string FROM jid j WHERE j._id = m.sender_jid_row_id) AS sender ' +
					'FROM message m INDEXED BY message_natural_key_idx ' +
					'WHERE m.chat_row_id = ? AND m.from_me = ? AND m.key_id = ? ORDER BY m._id'
			).all(chat.id, fromMe, keyId) as Array<Omit<RevokeCandidateRow, 'chat_jid'>>
			for (const row of found) rows.push({ ...row, chat_jid: chat.jid })
		}

		return rows
	}

	/**
	 * A jid and, for a PN or LID user (hosted forms included), its other form by
	 * the current `jid_map` pair (see chatAliasForms); any other jid alone.
	 */
	aliasForms(jid: string): string[] {
		return this.chatAliasForms(jid)
	}

	/**
	 * Registers a listener of the message rows this backend deletes: a
	 * delete-for-me, an app-state clear/delete range (also one replayed from
	 * the pending queue), a tombstone or a revoke applied across a PN/LID pair
	 * learned later (reconcileLearnedPairTombstones). It runs after the deleting
	 * transaction returns, once per call, with every deleted key (`chatJid` is
	 * the form the row was stored under, `chatForms` that jid and its PN/LID
	 * alias); a delete-for-me also
	 * reports its own key, stored or not, as the key is deleted for this account
	 * from then on. A revoke keeps its row (a tombstone) and recordRevoke reports
	 * nothing (processMessage ends its shares itself); a copy that the late-pair
	 * pass revokes is reported, as the app's revoke store notifies the original
	 * it deletes (consumer 2.26.42.2 `C252819r.java:701`), so location.db ends its
	 * share. This is the engine's counterpart of the app's deleted-messages
	 * notification (consumer 2.26.42.2 `C09350bu.A0V` "notifyMessagesDeleted",
	 * observed by the live-location observer `AJJ.C1x`/`C1w`). The same keys are
	 * queued for their location.db cleanup inside the deleting transaction
	 * ({@link queueLocationCleanups}), so the cleanup does not depend on a
	 * listener running. A listener that throws is ignored. Returns the
	 * unsubscribe function.
	 */
	onMessagesDeleted(listener: (deleted: DeletedMessageKey[]) => void): () => void {
		this.deletedMessagesListeners.add(listener)
		return () => this.deletedMessagesListeners.delete(listener)
	}

	private notifyMessagesDeleted(deleted: DeletedMessageKey[]): void {
		if (!deleted.length) return
		for (const listener of this.deletedMessagesListeners) {
			try {
				listener(deleted)
			} catch {
				// a deletion observer never affects the deletion
			}
		}
	}

	/**
	 * Queues the location.db cleanup of deleted keys in
	 * `engine_pending_location_cleanup`, one row per (chat, direction, key id). A
	 * key queued again keeps its row and its place in the queue, with the union
	 * of the chat forms and of the senders; once any queuing names no sender, the
	 * share of every sender ends. Inside a caller's transaction it is part of it:
	 * the deletions call it in theirs, so the cleanup is owed exactly when the
	 * deletion commits.
	 */
	queueLocationCleanups(entries: readonly PendingLocationCleanup[]): void {
		const queued = entries.filter(entry => entry.chatJid && entry.keyId)
		if (!queued.length) return
		const insert = this.rangeStatement(
			'INSERT INTO engine_pending_location_cleanup (chat_jid, from_me, key_id, chat_forms, remote_resources) ' +
				'VALUES (?, ?, ?, ?, ?) ON CONFLICT(chat_jid, from_me, key_id) DO UPDATE SET ' +
				'chat_forms = (SELECT json_group_array(value) FROM (SELECT value FROM ' +
				'json_each(engine_pending_location_cleanup.chat_forms) UNION SELECT value FROM json_each(excluded.chat_forms))), ' +
				'remote_resources = CASE WHEN engine_pending_location_cleanup.remote_resources IS NULL ' +
				'OR excluded.remote_resources IS NULL THEN NULL ELSE (SELECT json_group_array(value) FROM (SELECT value FROM ' +
				'json_each(engine_pending_location_cleanup.remote_resources) UNION SELECT value FROM ' +
				'json_each(excluded.remote_resources))) END'
		)
		this.db.transaction(() => {
			for (const entry of queued) {
				insert.run(
					entry.chatJid,
					entry.fromMe ? 1 : 0,
					entry.keyId,
					JSON.stringify(entry.chatForms.length ? entry.chatForms : [entry.chatJid]),
					entry.remoteResources ? JSON.stringify(entry.remoteResources) : null
				)
			}
		})()
	}

	/** The oldest `limit` queued location.db cleanups, in queue (rowid) order. Pure read. */
	pendingLocationCleanups(limit: number): PendingLocationCleanup[] {
		const rows = this.rangeStatement(
			'SELECT chat_jid, from_me, key_id, chat_forms, remote_resources FROM engine_pending_location_cleanup ' +
				'ORDER BY rowid LIMIT ?'
		).all(limit) as PendingLocationCleanupRow[]
		return rows.map(pendingLocationCleanupOf)
	}

	/** The queued location.db cleanup of one key, or null. Pure read. */
	pendingLocationCleanup(chatJid: string, fromMe: boolean, keyId: string): PendingLocationCleanup | null {
		const row = this.rangeStatement(
			'SELECT chat_jid, from_me, key_id, chat_forms, remote_resources FROM engine_pending_location_cleanup ' +
				'WHERE chat_jid = ? AND from_me = ? AND key_id = ?'
		).get(chatJid, fromMe ? 1 : 0, keyId) as PendingLocationCleanupRow | undefined
		return row ? pendingLocationCleanupOf(row) : null
	}

	/** Removes the queued cleanups of these keys. Call it only after location.db committed them. */
	completeLocationCleanups(entries: ReadonlyArray<Pick<PendingLocationCleanup, 'chatJid' | 'fromMe' | 'keyId'>>): void {
		if (!entries.length) return
		const remove = this.rangeStatement(
			'DELETE FROM engine_pending_location_cleanup WHERE chat_jid = ? AND from_me = ? AND key_id = ?'
		)
		this.db.transaction(() => {
			for (const entry of entries) remove.run(entry.chatJid, entry.fromMe ? 1 : 0, entry.keyId)
		})()
	}

	/**
	 * Whether the store holds the key deleted, read now: a stored row of the key,
	 * whatever its sender, is a revoke tombstone (see {@link isMessageDeleted} for
	 * one sender's message), or, with no row of it under `chatJid` itself, a live
	 * explicit-key delete tombstone (delete-for-me, clear/delete range) keeps it
	 * deleted — a keep-starred tombstone only while the key has no star fact. Both
	 * are matched under the chat's PN and LID forms, as the record gate matches
	 * them. A watermark clear leaves no tombstone and is not seen here. Pure read.
	 */
	isMessageKeyDeleted(chatJid: string, fromMe: boolean, keyId: string, nowMs = Date.now()): boolean {
		if (!chatJid || !keyId) return false
		const forms = this.chatAliasForms(chatJid)
		if (this.revokedRowsOf(chatJid, fromMe ? 1 : 0, keyId, forms).length) return true
		return this.keyTombstoned(chatJid, fromMe, keyId, nowMs, forms)
	}

	/**
	 * {@link isMessageKeyDeleted} for one message of a key that rows of several
	 * senders may share (outside our own messages the sender is part of the
	 * natural key, see recordRevoke): a revoked row of the key (`message_revoked`,
	 * or `message_type` REVOKED) deletes it only when it may be the message of
	 * `senderJid` ({@link mayBeSameSender}, as the record gate decides); the
	 * explicit-key delete tombstones keep their key semantics. Matched under the
	 * chat's PN and LID forms. Pure read.
	 */
	isMessageDeleted(
		chatJid: string,
		fromMe: boolean,
		keyId: string,
		senderJid: string | null | undefined,
		nowMs = Date.now()
	): boolean {
		if (!chatJid || !keyId) return false
		const direction = fromMe ? 1 : 0
		const forms = this.chatAliasForms(chatJid)
		const own = (row: { sender: string | null }) => this.mayBeSameSender(row.sender, senderJid)
		if (
			this.revokeCandidates(chatJid, direction, keyId).some(
				row => row.message_type === ANDROID_MESSAGE_TYPE.REVOKED && own(row)
			)
		)
			return true
		if (this.revokedRowsOf(chatJid, direction, keyId, forms).some(own)) return true
		return this.keyTombstoned(chatJid, fromMe, keyId, nowMs, forms)
	}

	/** The stored message row with this `_id`, or null. Pure read. */
	getMessageByRowId(rowId: number): MessageRow | null {
		return (this.rangeStatement('SELECT * FROM message WHERE _id = ?').get(rowId) as MessageRow | undefined) ?? null
	}

	/**
	 * The stored row of the message `senderJid` sent under a key that rows of
	 * several senders may share, among the rows of the key under the chat's PN
	 * and LID forms: the first whose recorded sender is that sender or its other
	 * PN/LID form by the current jid_map pair (a row recorded without a sender
	 * matches a message without one only). Null when none. Pure read.
	 */
	findMessageOfSender(chatJid: string, fromMe: boolean, keyId: string, senderJid: string | null): MessageRow | null {
		const row = this.revokeCandidates(chatJid, fromMe ? 1 : 0, keyId).find(candidate =>
			candidate.sender && senderJid ? this.isSameSender(candidate.sender, senderJid) : !candidate.sender && !senderJid
		)
		return row ? this.getMessageByRowId(row.id) : null
	}

	/**
	 * Every revoked row (`message_revoked`) of the key under the chat's PN and LID
	 * forms, with its recorded sender. recordRevoke links the row under its own key
	 * id, so both sides of the join have an indexed equality (message_key_id_idx,
	 * message_revoked_revoked_key_id_idx); the sender is a rowid lookup.
	 */
	private revokedRowsOf(chatJid: string, fromMe: number, keyId: string, forms?: readonly string[]): RevokedKeyRow[] {
		const revoked = this.rangeStatement(
			'SELECT j.raw_string AS chat_jid, (SELECT s.raw_string FROM jid s WHERE s._id = m.sender_jid_row_id) AS sender ' +
				'FROM message m JOIN message_revoked r ON r.message_row_id = m._id ' +
				'JOIN chat c ON c._id = m.chat_row_id JOIN jid j ON j._id = c.jid_row_id ' +
				'WHERE m.key_id = ? AND r.revoked_key_id = ? AND m.from_me = ?'
		).all(keyId, keyId, fromMe) as RevokedKeyRow[]
		return revoked.length ? this.rowsForChat(revoked, chatJid, forms) : revoked
	}

	/**
	 * Whether two recorded senders are one user: the same user identity
	 * ({@link senderIdentityOf}) or its other PN/LID form by the current jid_map
	 * pair (chatAliasForms).
	 */
	private isSameSender(a: string, b: string): boolean {
		const x = senderIdentityOf(a)
		const y = senderIdentityOf(b)
		return x === y || this.chatAliasForms(x).includes(y) || this.chatAliasForms(y).includes(x)
	}

	/**
	 * Whether a stored row recorded with `rowSender` may be the message of
	 * `senderJid`, the deleted-content rule for a key rows of several senders may
	 * share: {@link isSameSender}, an unknown sender on either side, or a PN and
	 * a LID user of which neither has a jid_map pair (they may be one person).
	 * Only a sender that is provably another is not: both known and of the same
	 * kind, or a PN and a LID one of which has a pair that is not the other.
	 */
	private mayBeSameSender(rowSender: string | null, senderJid: string | null | undefined): boolean {
		if (!rowSender || !senderJid) return true
		if (this.isSameSender(rowSender, senderJid)) return true
		const x = senderIdentityOf(rowSender)
		const y = senderIdentityOf(senderJid)
		const pn = (jid: string) => jid.endsWith('@s.whatsapp.net')
		const lid = (jid: string) => jid.endsWith('@lid')
		return (
			((pn(x) && lid(y)) || (lid(x) && pn(y))) &&
			this.chatAliasForms(x).length === 1 &&
			this.chatAliasForms(y).length === 1
		)
	}

	/**
	 * With no row of the key under `chatJid` itself, whether a live explicit-key
	 * delete tombstone (delete-for-me, clear/delete range) of the chat's PN or LID
	 * form keeps the key deleted, a keep-starred one only while the key has no
	 * star fact (see isMessageKeyDeleted).
	 */
	private keyTombstoned(
		chatJid: string,
		fromMe: boolean,
		keyId: string,
		nowMs: number,
		forms: readonly string[]
	): boolean {
		const direction = fromMe ? 1 : 0
		if (this.messageInChatForm(chatJid, fromMe, keyId)) return false
		const tombstones = this.rowsForChat(
			this.rangeStatement(
				'SELECT chat_jid, admit_if_starred, observed_at FROM engine_message_delete_tombstone WHERE key_id = ? AND from_me = ?'
			).all(keyId, direction) as TombstoneRow[],
			chatJid,
			forms
		).filter(row => row.observed_at >= nowMs - DELETE_TOMBSTONE_RETENTION_MS)
		if (!tombstones.length) return false
		if (tombstones.some(row => row.admit_if_starred !== 1)) return true
		return this.starFactsFor(chatJid, direction, keyId, forms).length === 0
	}

	/** {@link getMessageByKeyId}, with the chat form the row is stored under. */
	private findMessageByKey(
		chatJid: string,
		fromMe: boolean,
		keyId: string
	): { row: MessageRow; chatJid: string } | null {
		const own = this.messageInChatForm(chatJid, fromMe, keyId)
		if (own) return { row: own, chatJid }
		for (const form of this.chatAliasForms(chatJid)) {
			if (form === chatJid) continue
			const row = this.messageInChatForm(form, fromMe, keyId)
			if (row) return { row, chatJid: form }
		}

		return null
	}

	/** Exact-form lookup: a row stored under `chatJid` itself, never under its alias form. Pure read. */
	private messageInChatForm(chatJid: string, fromMe: boolean, keyId: string): MessageRow | null {
		const chatRowId = this.tryGetChatRowId(chatJid)
		if (chatRowId === null) return null
		const row = this.stmts.getMessageByKeyId.get(chatRowId, fromMe ? 1 : 0, keyId) as MessageRow | undefined
		return row ?? null
	}

	/**
	 * Advances the Android delivery state for an existing message, found under
	 * the chat's own form or else its other PN/LID form (getMessageByKeyId).
	 * Receipt states are ordered by the app's own lifecycle, not by their
	 * numeric value (`READ=13`, `PLAYED=8`), so compare through the explicit
	 * order above.
	 */
	updateMessageStatus(chatJid: string, fromMe: boolean, keyId: string, status: number): boolean {
		// The chat's own form first, then its other PN/LID form: receipt keys are
		// normalized to PN while an own send to a LID chat is stored under LID.
		const row = this.findMessageByKey(chatJid, fromMe, keyId)?.row
		if (!row) return false
		const chatRowId = row.chat_row_id

		// The official app has additional status values for special/system
		// messages. Do not reinterpret or overwrite an unknown Android state
		// with the ordinary delivery lifecycle.
		if (!shouldAdvanceAndroidMessageStatus(row.status, status)) return false

		// Promotion out of pending keeps native send/sort provenance; the
		// engine_message_pending_promotion_trigger invalidates its zero clock.
		this.stmts.updateMessageStatusByKey.run(status, chatRowId, fromMe ? 1 : 0, keyId)
		return true
	}

	/**
	 * Mirrors "delete for everyone" onto the existing message rows (see class
	 * doc for why this UPDATEs in place instead of replaying Android's own
	 * delete-then-reinsert-at-same-id sequence). The target is every stored row
	 * of the key under the chat's PN and LID forms that `isTargetSender` accepts
	 * (all of them without it): a message delivered live (PN) and imported by
	 * history (wire LID key) keeps no copy of its content, while a row of another
	 * sender that shares the key id is not the target. With `dropOldOrTerminal`,
	 * a target row already revoked or more than 72 h older than the revoke is
	 * kept as it is, as the app drops such a revoke (Business 2.26.40.73 smali
	 * `X/18a.1.smali:1719-1853`, consumer 2.26.42.2 `X/19r.1.smali:2748-2973`).
	 * Its content satellites ({@link MESSAGE_CONTENT_SATELLITES}), add-ons and UI
	 * elements are removed in the same transaction, as the app's delete of the
	 * original row removes them: the revoke store deletes the original
	 * (consumer 2.26.42.2 `C252819r.java:576` -> `C233411t.java:2127` ->
	 * `C0ZU.java:76-78`, type deleter plus row delete, which fires every
	 * `message_bd_for_<table>_trigger`, `C06450Sr.java:60` for add-ons,
	 * `C0S4.java:49` for UI elements) before it inserts the tombstone
	 * (`C252819r.java:593`), which carries only `message_revoked`
	 * (`AnonymousClass844.java:14-29`). The row's attribution, send counter,
	 * receipts and range provenance stay ({@link MESSAGE_ROW_SATELLITES}).
	 * Without `dropOldOrTerminal` (a revoke the drop rules do not decide, such as
	 * our own device's revoke of our own message), a row already revoked takes
	 * the new revoke's key id and timestamp and, when it names one, its admin
	 * (`admin_jid_row_id`; the app writes the row with
	 * CONFLICT_REPLACE, `AnonymousClass844.java:25-29`); a revoke naming no admin
	 * keeps the recorded admin, where REPLACE would clear it (a deliberate,
	 * conservative choice: a revoke without an `edit` attribute, such as a PDO copy,
	 * never erases an admin the mirror recorded).
	 * No-ops (does not throw) when the revoked message isn't locally known —
	 * matches this file's best-effort mirroring convention elsewhere. Returns the
	 * rows it revoked (`revokedTargets`, each with its recorded sender), which the
	 * location.db cleanup of the revoke follows (processMessage).
	 */
	recordRevoke(input: RecordRevokeInput): RecordRevokeResult {
		const candidates = this.revokeCandidates(input.chatJid, input.fromMe ? 1 : 0, input.revokedKeyId)
		const isTargetSender = input.isTargetSender
		let selected = isTargetSender ? candidates.filter(row => isTargetSender(row.sender)) : candidates
		if (!selected.length && input.soleSenderFallback && new Set(candidates.map(row => row.sender)).size === 1)
			selected = candidates
		const dropped = ({ message_type, timestamp }: RevokeCandidateRow) =>
			message_type === ANDROID_MESSAGE_TYPE.REVOKED || revokeDropsOld(input.revokeTimestamp, timestamp)
		const revokedRows = input.dropOldOrTerminal ? selected.filter(row => !dropped(row)) : selected
		const targets = revokedRows.map(row => row.id)
		const result: RecordRevokeResult = {
			revoked: targets.length,
			kept: candidates.length - targets.length,
			revokedTargets: revokedRows.map(row => ({
				rowId: row.id,
				chatJid: row.chat_jid,
				fromMe: input.fromMe,
				keyId: input.revokedKeyId,
				senderJid: row.sender
			}))
		}
		if (!targets.length) return result

		this.db.transaction(() => {
			const adminRowId = input.adminJid ? this.jidMap.resolveJidRowId(input.adminJid) : null
			this.revokeRows(
				targets.map(rowId => ({ rowId, keyId: input.revokedKeyId, adminRowId, revokeTimestamp: input.revokeTimestamp }))
			)
		})()
		return result
	}

	/**
	 * Turns stored rows into revoke tombstones (see recordRevoke): their content
	 * satellites, add-ons and UI elements go, `message_type` becomes 15 and
	 * `message_revoked` links each row under its key id with the revoke's facts.
	 * Runs inside the caller's transaction.
	 */
	private revokeRows(
		targets: ReadonlyArray<{ rowId: number; keyId: string; adminRowId: number | null; revokeTimestamp: number }>
	): void {
		// The official Android flow DELETEs the original row before reusing its
		// _id for the tombstone, which fires the content cleanup triggers. This
		// backend updates in place, so it removes that content explicitly.
		this.deleteMessageSatellites(
			targets.map(target => target.rowId),
			MESSAGE_CONTENT_SATELLITES
		)
		for (const { rowId, keyId, adminRowId, revokeTimestamp } of targets) {
			this.stmts.updateMessageForRevoke.run(ANDROID_MESSAGE_TYPE.REVOKED, rowId)
			this.stmts.upsertMessageRevoked.run(rowId, keyId, adminRowId, revokeTimestamp)
		}
	}

	/**
	 * Durably records a revoke of a 1:1 chat that found no row of its key under
	 * the chat while `jid_map` did not know the chat's PN/LID pair
	 * (`engine_unmatched_revoke`): once the pair is learned, the late-pair pass
	 * (reconcileLearnedPairTombstones) revokes the rows of the key stored under the
	 * chat's other form, under the drop rules when `dropOldOrTerminal` is set, and
	 * removes the record. processMessage calls it for an authorized revoke of the
	 * whole key (our own message, a 1:1 chat) that revoked and kept no row under
	 * any chat it looked the target up in, whether the consumer's `getMessage`
	 * returned the original or the revoke went to the orphan queue. Nothing is
	 * recorded for a chat without PN/LID forms (groups, newsletters, broadcast
	 * lists), a chat whose pair is known (the revoke already read its other form),
	 * or a key with a row under the chat. The record is the revoke stanza's
	 * (`revokeKey`), the target apart: two revokes of one key are two records, and
	 * a redelivered stanza keeps its first record. The app keeps a revoke whose
	 * original it does not find as an orphaned edit (consumer 2.26.42.2
	 * `C252819r.java:2243-2262`, `message_orphaned_edit` with message_type 0, keyed
	 * by the revoke's own key with the target in `revoked_key_id`, stored by `A03`
	 * at `:2858-2908`, which skips a stanza already stored at `:2881-2883`), under
	 * its one chat row for both forms, and a later pass re-runs every such revoke
	 * and then deletes them (`C39421pG.java:166-292`); this record is the mirror's
	 * counterpart for the form the revoke could not see. Returns whether a record
	 * was written.
	 */
	recordUnmatchedRevoke(input: UnmatchedRevokeInput, nowMs = Date.now()): boolean {
		const { chatJid, revokedKeyId, revokeKey } = input
		if (!chatJid || !revokedKeyId || !revokeKey?.id) return false
		if (!this.isPairableChat(chatJid) || this.chatAliasForms(chatJid).length > 1) return false
		if (this.revokeCandidates(chatJid, input.fromMe ? 1 : 0, revokedKeyId).length) return false
		return this.db.transaction(() => {
			const written = this.rangeStatement(
				'INSERT INTO engine_unmatched_revoke (chat_jid, revoke_from_me, revoke_key_id, from_me, key_id, ' +
					'revoke_timestamp, admin_jid, drop_old_or_terminal, observed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
					'ON CONFLICT(chat_jid, revoke_from_me, revoke_key_id) DO NOTHING'
			).run(
				chatJid,
				revokeKey.fromMe ? 1 : 0,
				revokeKey.id,
				input.fromMe ? 1 : 0,
				revokedKeyId,
				input.revokeTimestamp > 0 ? input.revokeTimestamp : 0,
				input.adminJid ?? null,
				input.dropOldOrTerminal ? 1 : 0,
				nowMs
			).changes
			this.pruneUnmatchedRevokes(nowMs, UNMATCHED_REVOKE_WRITE_BUDGET)
			return written > 0
		})()
	}

	/**
	 * Captures a legitimate server ACK clock (`t` of an outbound non-broadcast
	 * message ACK, in ms). ACK-proof capture is separate from status promotion:
	 * this never changes `message.status`. First observation wins.
	 *
	 * The native handler skips both the status and the `receipt_server_timestamp`
	 * write once the status rank is >= SERVER_ACK (statusdowngrade guard), so an
	 * ACK for such a row is rejected — except when the row's proof is the
	 * mirror's own unknown marker (< 0): the mirror never learned whether the
	 * native write happened (status-only promotion out of pending, history
	 * promotion, or a parent recorded after its orphan ACK expired), and this ACK
	 * is the only server clock received for the key. Returns true when a new
	 * clock was stored or an unknown proof was repaired.
	 *
	 * A clock is persisted only where something consumes it: for an absent
	 * parent (an orphan, bounded by `pruneOrphanAckClocks`) or for a parent with
	 * native range provenance (`engine_message_range_state`). An ACK for a
	 * present row without provenance (one stored before the sort-id producer, or
	 * a newsletter row) stores nothing and returns false. Were such a row later
	 * re-recorded with an explicit provenance, its proof is not rebuilt from an
	 * unattached clock: it is 0 while pending and the unknown marker (-1)
	 * otherwise, which keeps watermark selection fail-closed.
	 *
	 * The row is looked up under the chat's PN and LID forms (getMessageByKeyId):
	 * the receiver normalizes ACK keys to PN while an own send to a LID chat is
	 * stored under LID. A clock of a present row is keyed by the form the row is
	 * stored under, where recordMessage and the range deletes read it; an orphan
	 * clock by the ACK's own form.
	 */
	recordServerAckTimestamp(chatJid: string, fromMe: boolean, keyId: string, timestampMs: number): boolean {
		if (
			!fromMe ||
			!chatJid ||
			chatJid.endsWith('@broadcast') ||
			!keyId ||
			!Number.isSafeInteger(timestampMs) ||
			timestampMs <= 0
		)
			return false
		return this.db.transaction(() => {
			const found = this.findMessageByKey(chatJid, fromMe, keyId)
			const row = found?.row
			const clockChatJid = found?.chatJid ?? chatJid
			const proof = row
				? (this.rangeStatement(
						'SELECT receipt_server_timestamp_ms FROM engine_message_range_state WHERE message_row_id = ?'
					).get(row._id) as { receipt_server_timestamp_ms: number } | undefined)
				: undefined
			if (row && proof === undefined) return false
			const unknownProof = proof !== undefined && proof.receipt_server_timestamp_ms < 0
			if (row && !shouldAdvanceAndroidMessageStatus(row.status, 4) && !unknownProof) return false
			const result = this.rangeStatement(
				'INSERT INTO engine_message_ack_clock VALUES (?, ?, ?, ?) ON CONFLICT(chat_jid, from_me, key_id) DO NOTHING'
			).run(clockChatJid, 1, keyId, timestampMs)
			if (row) {
				const update = this.rangeStatement(
					'UPDATE engine_message_range_state SET receipt_server_timestamp_ms = ' +
						'(SELECT timestamp_ms FROM engine_message_ack_clock WHERE chat_jid = ? AND from_me = ? AND key_id = ?) WHERE message_row_id = ?'
				).run(clockChatJid, 1, keyId, row._id)
				return result.changes > 0 || (unknownProof && update.changes > 0)
			} else if (result.changes) {
				this.rangeStatement('INSERT OR IGNORE INTO engine_message_ack_orphan VALUES (?, ?, ?, ?)').run(
					chatJid,
					1,
					keyId,
					Date.now()
				)
				this.pruneOrphanAckClocks()
			}

			return result.changes > 0
		})()
	}

	/**
	 * Retain attached pending/replay proof; evict only orphan clocks, in bounded
	 * indexed pages. A clock is kept only while its parent is stored under the
	 * clock's own chat form, the one recordMessage attaches it from.
	 */
	pruneOrphanAckClocks(nowMs = Date.now()): number {
		return this.db.transaction(() => {
			const expired = this.rangeStatement(
				'SELECT chat_jid, from_me, key_id FROM engine_message_ack_orphan WHERE observed_at < ? ORDER BY observed_at LIMIT 64'
			).all(nowMs - 7 * 86_400_000)
			const overflow = this.rangeStatement(
				'SELECT chat_jid, from_me, key_id FROM engine_message_ack_orphan ORDER BY observed_at DESC LIMIT 64 OFFSET 4096'
			).all()
			let removed = 0
			for (const tuple of [...expired, ...overflow] as { chat_jid: string; from_me: number; key_id: string }[]) {
				if (!this.messageInChatForm(tuple.chat_jid, tuple.from_me === 1, tuple.key_id))
					removed += this.rangeStatement(
						'DELETE FROM engine_message_ack_clock WHERE chat_jid = ? AND from_me = ? AND key_id = ?'
					).run(tuple.chat_jid, tuple.from_me, tuple.key_id).changes
				this.rangeStatement(
					'DELETE FROM engine_message_ack_orphan WHERE chat_jid = ? AND from_me = ? AND key_id = ?'
				).run(tuple.chat_jid, tuple.from_me, tuple.key_id)
			}

			return removed
		})()
	}

	/**
	 * Records an app-state star fact for `(chatJid, fromMe, keyId)` and applies
	 * it to the existing row(s). The fact is kept separately from history/live
	 * snapshots and always outranks them (see recordMessage). Facts are ordered
	 * by mutation timestamp (ms): an older mutation never replaces a newer fact;
	 * an equal timestamp, or a missing one on both sides, lets the later call win;
	 * an untimed mutation never replaces a timed fact.
	 *
	 * When the parent row is absent the fact is parked durably — no jid, chat or
	 * message row is created — and recordMessage applies it when the row is
	 * recorded. A key kept deleted by a live tombstone that admits nothing
	 * (delete-starred clear, deleteChat or delete-for-me) records no fact: the
	 * deletion wins, as the app skips a star whose key has a parked delete-for-me
	 * mutation under either key form (AbstractC25280B9y.java:4826-4830). Returns
	 * false when the call lost the timestamp ordering or the deletion won.
	 *
	 * Ordering, the deletion check and the row update all cover the chat's PN and
	 * LID forms; the fact is stored under `chatJid` and supersedes a fact of the
	 * other form, so one fact per key remains.
	 */
	setStarred(
		chatJid: string,
		fromMe: boolean,
		keyId: string,
		starred: boolean,
		mutationTimestampMs?: number,
		nowMs = Date.now()
	): boolean {
		const timestamp =
			mutationTimestampMs !== undefined && Number.isSafeInteger(mutationTimestampMs) && mutationTimestampMs >= 0
				? mutationTimestampMs
				: null
		return this.db.transaction(() => {
			const from = fromMe ? 1 : 0
			const forms = this.chatAliasForms(chatJid)
			const current = this.starFactsFor(chatJid, from, keyId, forms)
			if (current.some(fact => (fact.mutation_timestamp_ms ?? -1) > (timestamp ?? -1))) return false
			const chats = this.chatRowsFor(forms)
			const present = () => chats.some(chat => this.stmts.getMessageByKeyId.get(chat.id, from, keyId) !== undefined)
			const tombstones = this.liveTombstonesFor(chatJid, from, keyId, nowMs, forms)
			if (tombstones.some(tombstone => tombstone.admit_if_starred === 0) && !present()) return false
			let applied = 0
			for (const chat of chats)
				applied += this.rangeStatement(
					'UPDATE message SET starred = ? WHERE chat_row_id = ? AND from_me = ? AND key_id = ?'
				).run(starred ? 1 : 0, chat.id, from, keyId).changes
			const parked = applied === 0 ? 1 : 0
			this.rangeStatement(
				'INSERT INTO engine_message_star_fact ' +
					'(chat_jid, from_me, key_id, starred, mutation_timestamp_ms, observed_at, parked) VALUES (?, ?, ?, ?, ?, ?, ?) ' +
					'ON CONFLICT(chat_jid, from_me, key_id) DO UPDATE SET starred = excluded.starred, ' +
					'mutation_timestamp_ms = excluded.mutation_timestamp_ms, observed_at = excluded.observed_at, parked = excluded.parked'
			).run(chatJid, from, keyId, starred ? 1 : 0, timestamp, nowMs, parked)
			for (const fact of current) {
				if (fact.chat_jid !== chatJid)
					this.rangeStatement(
						'DELETE FROM engine_message_star_fact WHERE chat_jid = ? AND from_me = ? AND key_id = ?'
					).run(fact.chat_jid, from, keyId)
			}

			if (parked) this.evictParkedStarFacts(this.parkedStarFactsBeyondCap(STAR_FACT_CAP_WRITE_BUDGET))
			return true
		})()
	}

	/** Parked facts outside the newest {@link STAR_FACT_PARK_MAX_ROWS} star-fact rowids (constant cost). */
	private parkedStarFactsBeyondCap(budget: number): KeyTuple[] {
		const newest = this.rangeStatement('SELECT MAX(rowid) AS max FROM engine_message_star_fact').get() as
			| { max: number | null }
			| undefined
		const threshold = (newest?.max ?? 0) - STAR_FACT_PARK_MAX_ROWS
		if (threshold <= 0) return []
		// Pinned: the partial (parked) rowid index serves both the range and the order.
		return this.rangeStatement(
			'SELECT chat_jid, from_me, key_id FROM engine_message_star_fact INDEXED BY engine_message_star_fact_parked_seq_idx ' +
				'WHERE parked = 1 AND rowid <= ? ORDER BY rowid LIMIT ?'
		).all(threshold, budget) as KeyTuple[]
	}

	/**
	 * Applies the newest star fact of the key, under any of `forms`, to the rows
	 * of the key stored in `chats`, and attaches (parked = 0) the facts of the
	 * key that were parked: the state recordMessage would have produced had the
	 * PN/LID pair been known when the row was recorded. Used where a pair learned
	 * after both the fact and the row links them. Returns false, changing
	 * nothing, when no row of the key is stored in `chats` or the key has no fact.
	 */
	private attachStarFacts(
		forms: readonly string[],
		chats: ReadonlyArray<{ jid: string; id: number }>,
		fromMe: number,
		keyId: string
	): boolean {
		const facts = this.starFactsFor(forms[0]!, fromMe, keyId, forms)
		if (!facts.length) return false
		const present = chats.filter(chat => this.stmts.getMessageByKeyId.get(chat.id, fromMe, keyId) !== undefined)
		if (!present.length) return false
		const { starred } = newestStarFact(facts)
		for (const chat of present)
			this.rangeStatement(
				'UPDATE message SET starred = ? WHERE chat_row_id = ? AND from_me = ? AND key_id = ? AND starred IS NOT ?'
			).run(starred, chat.id, fromMe, keyId, starred)
		for (const fact of facts) {
			if (fact.parked !== 1) continue
			this.rangeStatement(
				'UPDATE engine_message_star_fact SET parked = 0 WHERE chat_jid = ? AND from_me = ? AND key_id = ? AND parked = 1'
			).run(fact.chat_jid, fromMe, keyId)
		}

		return true
	}

	/**
	 * attachStarFacts for every key with a star fact under a form of the chat
	 * other than the one `chat` is stored under: the facts a PN/LID pair learned
	 * later links to rows of `chat`. Reads them by the chat-text prefix of the
	 * fact primary key.
	 */
	private attachOtherFormStarFacts(forms: readonly string[], chat: { jid: string; id: number }): void {
		for (const form of forms) {
			if (form === chat.jid) continue
			const keys = this.rangeStatement('SELECT from_me, key_id FROM engine_message_star_fact WHERE chat_jid = ?').all(
				form
			) as Array<{ from_me: number; key_id: string }>
			for (const key of keys) this.attachStarFacts(forms, [chat], key.from_me, key.key_id)
		}
	}

	/**
	 * Evicts parked facts. A fact whose parent exists under either chat form is
	 * attached instead, and the newest fact of the key is applied to that parent
	 * (see attachStarFacts).
	 */
	private evictParkedStarFacts(tuples: readonly KeyTuple[]): number {
		let removed = 0
		for (const tuple of tuples) {
			const forms = this.chatAliasForms(tuple.chat_jid)
			if (this.attachStarFacts(forms, this.chatRowsFor(forms), tuple.from_me, tuple.key_id)) continue
			removed += this.rangeStatement(
				'DELETE FROM engine_message_star_fact WHERE chat_jid = ? AND from_me = ? AND key_id = ? AND parked = 1'
			).run(tuple.chat_jid, tuple.from_me, tuple.key_id).changes
		}

		return removed
	}

	/**
	 * Evicts parked star facts older than {@link STAR_FACT_PARK_RETENTION_MS}
	 * or outside the {@link STAR_FACT_PARK_MAX_ROWS} rowid window, at most
	 * `budget` rows per bound. Both reads are pinned to their partial index
	 * (`engine_message_star_fact_parked_idx` in age order,
	 * `engine_message_star_fact_parked_seq_idx` in rowid order), so a page is an
	 * ordered index range with no temporary sort, whatever the planner
	 * statistics. A fact whose parent has meanwhile been recorded is attached
	 * (and applied) instead of being evicted.
	 */
	pruneParkedStarFacts(nowMs = Date.now(), budget = 512): number {
		return this.db.transaction(() => {
			const expired = this.rangeStatement(
				'SELECT chat_jid, from_me, key_id FROM engine_message_star_fact INDEXED BY engine_message_star_fact_parked_idx ' +
					'WHERE parked = 1 AND observed_at < ? ORDER BY observed_at LIMIT ?'
			).all(nowMs - STAR_FACT_PARK_RETENTION_MS, budget) as KeyTuple[]
			return this.evictParkedStarFacts(expired) + this.evictParkedStarFacts(this.parkedStarFactsBeyondCap(budget))
		})()
	}

	/**
	 * Evicts explicit-key delete tombstones older than
	 * {@link DELETE_TOMBSTONE_RETENTION_MS} (age index) or first inserted more
	 * than {@link DELETE_TOMBSTONE_MAX_ROWS} insertions ago (rowid window), at
	 * most `budget` rows per bound. Both are indexed range deletes: the cost
	 * does not grow with the table.
	 */
	pruneDeleteTombstones(nowMs = Date.now(), budget = 256): number {
		return this.db.transaction(() => {
			const expired = this.rangeStatement(
				'DELETE FROM engine_message_delete_tombstone WHERE rowid IN (SELECT rowid FROM engine_message_delete_tombstone ' +
					'INDEXED BY engine_message_delete_tombstone_age_idx WHERE observed_at < ? ORDER BY observed_at LIMIT ?)'
			).run(nowMs - DELETE_TOMBSTONE_RETENTION_MS, budget).changes
			const newest = this.rangeStatement('SELECT MAX(rowid) AS max FROM engine_message_delete_tombstone').get() as
				| { max: number | null }
				| undefined
			const threshold = (newest?.max ?? 0) - DELETE_TOMBSTONE_MAX_ROWS
			const overflow =
				threshold > 0
					? this.rangeStatement(
							'DELETE FROM engine_message_delete_tombstone WHERE rowid IN (SELECT rowid FROM engine_message_delete_tombstone ' +
								'WHERE rowid <= ? ORDER BY rowid LIMIT ?)'
						).run(threshold, budget).changes
					: 0
			return expired + overflow
		})()
	}

	/**
	 * Evicts unmatched revokes older than {@link UNMATCHED_REVOKE_RETENTION_MS}
	 * (age index) or first inserted more than {@link UNMATCHED_REVOKE_MAX_ROWS}
	 * insertions ago (rowid window), at most `budget` rows per bound, as
	 * {@link pruneDeleteTombstones} does.
	 */
	pruneUnmatchedRevokes(nowMs = Date.now(), budget = 256): number {
		return this.db.transaction(() => {
			const expired = this.rangeStatement(
				'DELETE FROM engine_unmatched_revoke WHERE rowid IN (SELECT rowid FROM engine_unmatched_revoke ' +
					'INDEXED BY engine_unmatched_revoke_age_idx WHERE observed_at < ? ORDER BY observed_at LIMIT ?)'
			).run(nowMs - UNMATCHED_REVOKE_RETENTION_MS, budget).changes
			const newest = this.rangeStatement('SELECT MAX(rowid) AS max FROM engine_unmatched_revoke').get() as
				| { max: number | null }
				| undefined
			const threshold = (newest?.max ?? 0) - UNMATCHED_REVOKE_MAX_ROWS
			const overflow =
				threshold > 0
					? this.rangeStatement(
							'DELETE FROM engine_unmatched_revoke WHERE rowid IN (SELECT rowid FROM engine_unmatched_revoke ' +
								'WHERE rowid <= ? ORDER BY rowid LIMIT ?)'
						).run(threshold, budget).changes
					: 0
			return expired + overflow
		})()
	}

	/**
	 * The queued entries of `event`'s syncd index, oldest first: the deferred
	 * events of the chat text `event.jid` (read through the per-chat
	 * `engine_pending_range_delete_chat_age_idx`) whose index is the event's. This
	 * revision keeps one entry per index; more come only from earlier revisions,
	 * which queued every deferral, and are folded into one by the next deferral or
	 * application of that index. A row that does not parse is left alone.
	 */
	private queuedRangeEvents(event: SyncdMessageRangeDelete): QueuedRangeEvent[] {
		const index = syncdRangeIndex(event)
		const rows = this.rangeStatement(
			'SELECT rowid, event_json, created_at FROM engine_pending_range_delete ' +
				'INDEXED BY engine_pending_range_delete_chat_age_idx WHERE chat_jid = ? ORDER BY created_at, rowid'
		).all(event.jid) as Array<{ rowid: number; event_json: string; created_at: number }>
		const queued: QueuedRangeEvent[] = []
		for (const row of rows) {
			let parsed: SyncdMessageRangeDelete
			try {
				parsed = JSON.parse(row.event_json) as SyncdMessageRangeDelete
			} catch {
				continue
			}

			if (parsed?.range && syncdRangeIndex(parsed) === index) {
				queued.push({ rowid: row.rowid, json: row.event_json, createdAt: row.created_at, event: parsed })
			}
		}

		return queued
	}

	/**
	 * Brings the eviction records back to
	 * {@link PENDING_RANGE_EVICTION_RECORD_MAX_ROWS}, evicting at most `budget`
	 * records: oldest latest-eviction first, read in order from
	 * `engine_pending_range_delete_eviction_age_idx`, never the record of a chat
	 * that still has queued events (one seek of the per-chat age index each).
	 * The count reads at most cap + budget index entries. Returns the number of
	 * records evicted.
	 */
	private prunePendingRangeEvictionRecords(budget: number): number {
		const records = this.rangeStatement(
			'SELECT COUNT(*) AS count FROM (SELECT 1 FROM engine_pending_range_delete_eviction ' +
				'INDEXED BY engine_pending_range_delete_eviction_age_idx LIMIT ?)'
		).get(PENDING_RANGE_EVICTION_RECORD_MAX_ROWS + budget) as { count: number }
		const excess = records.count - PENDING_RANGE_EVICTION_RECORD_MAX_ROWS
		if (excess <= 0) return 0
		return this.rangeStatement(
			'DELETE FROM engine_pending_range_delete_eviction WHERE rowid IN (SELECT e.rowid FROM ' +
				'engine_pending_range_delete_eviction e INDEXED BY engine_pending_range_delete_eviction_age_idx ' +
				'WHERE NOT EXISTS (SELECT 1 FROM engine_pending_range_delete q INDEXED BY engine_pending_range_delete_chat_age_idx ' +
				'WHERE q.chat_jid = e.chat_jid) ORDER BY e.last_evicted_at, e.rowid LIMIT ?)'
		).run(excess).changes
	}

	/**
	 * Durable record of the deferred range events of `chatJid` (the exact chat
	 * text the queue keys them by) that the bounded queue of an earlier revision
	 * evicted: how many, and when the latest eviction happened. This revision
	 * evicts no deferred event and writes no record. A trusted replay can use it
	 * to tell that the chat's queued events are incomplete. Null means no record:
	 * no eviction was recorded for the chat, or the record itself was evicted
	 * (only once the chat had no queued events, see
	 * {@link PENDING_RANGE_EVICTION_RECORD_MAX_ROWS}), or a revision without these
	 * records (a18c46b873 and before) evicted its events.
	 */
	pendingRangeEvictions(chatJid: string): { evicted: number; lastEvictedAt: number } | null {
		const row = this.rangeStatement(
			'SELECT evicted, last_evicted_at FROM engine_pending_range_delete_eviction WHERE chat_jid = ?'
		).get(chatJid) as { evicted: number; last_evicted_at: number } | undefined
		return row ? { evicted: row.evicted, lastEvictedAt: row.last_evicted_at } : null
	}

	/**
	 * Bounded retention pass, run whenever a backend is constructed: evicts up
	 * to `budget` expired delete tombstones, up to `budget` expired parked star
	 * facts and up to `budget` expired unmatched revokes (plus row-cap overflow
	 * of each) and up to `budget` eviction records beyond their bound, so a
	 * backlog an earlier revision left over a cap shrinks over successive opens.
	 * Deferred range events are never evicted. Returns the evicted counts.
	 */
	pruneRetention(
		nowMs = Date.now(),
		budget = RETENTION_OPEN_BUDGET
	): {
		deleteTombstones: number
		parkedStarFacts: number
		unmatchedRevokes: number
		pendingRangeEvictionRecords: number
	} {
		return {
			deleteTombstones: this.pruneDeleteTombstones(nowMs, budget),
			parkedStarFacts: this.pruneParkedStarFacts(nowMs, budget),
			unmatchedRevokes: this.pruneUnmatchedRevokes(nowMs, budget),
			pendingRangeEvictionRecords: this.db.transaction(() => this.prunePendingRangeEvictionRecords(budget))()
		}
	}

	/**
	 * Applies (or durably defers) an app-state clear/delete range, as the app
	 * applies it on arrival (consumer 2.26.42.2 `D01.java:4349-4350`, `:4399-4400`).
	 * The conversation is looked up under its PN and LID forms (see
	 * chatAliasForms): the app holds one conversation, so explicit keys are
	 * resolved in every stored form and a watermark selects over the union of
	 * both forms' rows, in native sort-id order.
	 *
	 * A watermark needs the native sort id and clock of every stored row; a
	 * conversation holding a row without them (one recorded before the sort-id
	 * producer, or an outgoing row whose ACK proof is unknown) is deferred whole
	 * (`deferred: 'missing-native-range-provenance'`), with nothing removed. A
	 * conversation the mirror does not hold has nothing to select, as for the app
	 * applying the range to it: its explicit keys get tombstones and nothing is
	 * queued. Exact key-only events are applied in any case.
	 *
	 * Deferred events keep one queued entry per syncd index (action, chat text and
	 * flags; see combineQueuedRangeEvents for how a newer event of the index joins
	 * it). None is ever evicted. When the conversation can be selected, the event
	 * applied is the queued entry of its index combined with the new event, and
	 * the entry leaves the queue; entries of other indexes wait for a trusted
	 * replayPendingSyncdRanges.
	 *
	 * Selection is the native one (selectNativeRange): once every row is proven,
	 * the coverage relation of the app's own local range decides between the
	 * whole conversation and the interval (FJF.smali:221). Removing the chat row
	 * itself (a covering deleteChat) still requires the trusted `complete`
	 * assertion: the mirror cannot prove it holds every row the app would hold.
	 * Before a clear that keeps starred messages selects, the newest star fact of
	 * either form is applied to the stored rows it covers (attachStarFacts), so a
	 * PN/LID pair learned after the fact and the row cannot let the clear delete a
	 * starred message. The removed keys reach the {@link onMessagesDeleted}
	 * listeners after the transaction.
	 */
	applySyncdRangeDelete(
		event: SyncdMessageRangeDelete,
		options: { complete?: boolean; nowMs?: number } = {}
	): NativeRangeSelection & { keys: WAMessageKey[]; deferred?: string } {
		let deleted: DeletedMessageKey[] = []
		const result = this.db.transaction(() => {
			const forms = this.chatAliasForms(event.jid)
			const chats = this.chatRowsFor(forms)
			const empty: NativeRangeSelection & { keys: WAMessageKey[]; deferred?: string } = {
				rowIds: [],
				keys: [],
				coversAll: false,
				deleteChat: false,
				upperSortId: -1,
				lowerSortId: -1
			}
			const nowMs = options.nowMs ?? Date.now()
			const isKeyOnly = (range: SyncdMessageRangeDelete['range']) =>
				range.lastMessageTimestamp === undefined && range.lastSystemMessageTimestamp === undefined
			// The app meets the events of an index one by one, oldest first.
			const queued = this.queuedRangeEvents(event)
			const combined = [...queued.map(entry => entry.event), event].reduce(combineQueuedRangeEvents)
			// One aggregate provenance query before any load. An exact key-only event
			// with nothing queued under its index needs none (its cost stays O(keys)).
			const unproven =
				(!isKeyOnly(event.range) || queued.length > 0) &&
				chats.some(
					chat =>
						this.rangeStatement(
							'SELECT 1 FROM message m LEFT JOIN engine_message_range_state r ON r.message_row_id = m._id ' +
								'WHERE m.chat_row_id = ? AND (r.message_row_id IS NULL OR ' +
								'(m.from_me = 1 AND m.status IS NOT 0 AND r.receipt_server_timestamp_ms < 0)) LIMIT 1'
						).get(chat.id) !== undefined
				)
			if (unproven && !isKeyOnly(event.range)) {
				// One entry per index: the combination replaces the queued rows of the index.
				const json = JSON.stringify(combined)
				if (queued.length !== 1 || queued[0]!.json !== json) {
					for (const entry of queued)
						this.rangeStatement('DELETE FROM engine_pending_range_delete WHERE rowid = ?').run(entry.rowid)
					this.rangeStatement('INSERT OR IGNORE INTO engine_pending_range_delete VALUES (?, ?, ?)').run(
						event.jid,
						json,
						Math.min(nowMs, ...queued.map(entry => entry.createdAt))
					)
				}

				return { ...empty, deferred: 'missing-native-range-provenance' }
			}

			// A key-only event over unproven rows is applied as it is; its queued
			// watermark entry, if any, keeps waiting for the conversation.
			const target = unproven ? event : combined
			for (const entry of unproven ? [] : queued)
				this.rangeStatement('DELETE FROM engine_pending_range_delete WHERE rowid = ?').run(entry.rowid)
			const keyOnly = isKeyOnly(target.range)
			const explicitKeys = [
				...new Map(
					target.range.messages
						.filter(entry => typeof entry.key.id === 'string' && entry.key.id.length > 0)
						.map(entry => [JSON.stringify([!!entry.key.fromMe, entry.key.id]), entry.key])
				).values()
			]
			const explicitIdentity = (fromMe: boolean, keyId: string) => JSON.stringify([fromMe, keyId])
			// Natively only a ClearChat that keeps starred messages spares a message
			// whose star mutation is pending (C30108DGs.java:195-213); DeleteChat and
			// delete-starred clears never do.
			const admitIfStarred = target.action === 'clearChat' && !target.deleteStarred
			const provenance = { chatJid: target.jid, action: target.action, mutationTimestampMs: target.mutationTimestamp }
			if (chats.length === 0) {
				// Every explicit target of an unknown chat is absent: arm the tombstones
				// (keyed by text, so no jid/chat row is materialized).
				this.writeDeleteTombstones(
					provenance,
					explicitKeys.map(key => ({ key, admitIfStarred })),
					nowMs,
					forms
				)
				return empty
			}

			// A keep-starred clear spares starred rows. A PN/LID pair learned after both
			// a star fact and its row links them only now: apply the newest fact of
			// either form to the stored rows first (attachStarFacts), as recordMessage
			// would have, so the selection reads the effective star.
			if (admitIfStarred) {
				if (keyOnly) for (const key of explicitKeys) this.attachStarFacts(forms, chats, key.fromMe ? 1 : 0, key.id!)
				else for (const chat of chats) this.attachOtherFormStarFacts(forms, chat)
			}

			type RangeRow = MessageRow & {
				timestamp_ms: number | null
				native_sort_id: number | null
				receipt_server_timestamp_ms: number | null
				starred: number | null
				raw_string: string | null
				system_stub_type: number | null
				expire_timestamp_ms: number | null
				keep_in_chat: number | null
			}
			const selectColumns =
				'SELECT m._id, m.from_me, m.key_id, m.chat_row_id, m.status, m.starred, m.message_type, m.view_mode, ' +
				'r.timestamp_ms, r.receipt_server_timestamp_ms, r.native_sort_id, r.system_stub_type, ' +
				// A correlated rowid lookup for the sender: as a join, small-table
				// statistics made the planner scan `jid` once per message row.
				'r.expire_timestamp_ms, r.keep_in_chat, ' +
				'(SELECT j.raw_string FROM jid j WHERE j._id = m.sender_jid_row_id) AS raw_string FROM message m'
			const joins = ' LEFT JOIN engine_message_range_state r ON r.message_row_id = m._id'
			const stored: RangeRow[] = []
			if (keyOnly) {
				// Explicit lookup is a natural-key seek of at most 200 ids per (chat, direction)
				// query, never chat-wide. The index is pinned: without useful statistics the
				// planner would otherwise walk message_chat_row_id_idx for the whole chat.
				for (const chat of chats) {
					for (const fromMe of [0, 1]) {
						const ids = explicitKeys.filter(key => (key.fromMe ? 1 : 0) === fromMe).map(key => key.id!)
						for (let offset = 0; offset < ids.length; offset += 200) {
							const batch = ids.slice(offset, offset + 200)
							stored.push(
								...(this.rangeStatement(
									`${selectColumns} INDEXED BY message_natural_key_idx${joins} ` +
										`WHERE m.chat_row_id = ? AND m.from_me = ? AND m.key_id IN (${batch.map(() => '?').join(', ')})`
								).all(chat.id, fromMe, ...batch) as RangeRow[])
							)
						}
					}
				}

				stored.sort((a, b) => a._id - b._id)
			} else {
				// The union of the conversation's forms; the selector orders it by native sort id.
				for (const chat of chats)
					stored.push(
						...(this.rangeStatement(`${selectColumns}${joins} WHERE m.chat_row_id = ? ORDER BY m._id`).all(
							chat.id
						) as RangeRow[])
					)
			}

			const nativeRows: NativeRangeMessage[] = stored
				.filter(row => row.timestamp_ms !== null && row.native_sort_id !== null)
				.map(row => ({
					rowId: row._id,
					key: {
						remoteJid: target.jid,
						fromMe: row.from_me === 1,
						id: row.key_id,
						...(!row.from_me && target.jid.endsWith('@g.us') && row.raw_string ? { participant: row.raw_string } : {})
					},
					sortId: row.native_sort_id!,
					timestampMs: row.timestamp_ms!,
					receiptServerTimestampMs: row.receipt_server_timestamp_ms ?? 0,
					status: row.status,
					starred: row.starred === 1,
					messageType: row.message_type,
					viewMode: row.view_mode,
					...(row.system_stub_type !== null ? { systemStubType: row.system_stub_type } : {}),
					expireTimestampMs: row.expire_timestamp_ms,
					keepInChat: row.keep_in_chat === 1
				}))
			const allKnown =
				nativeRows.length === stored.length &&
				stored.every(row => row.from_me !== 1 || row.status === 0 || (row.receipt_server_timestamp_ms ?? -1) >= 0)
			// Explicit keys honor delete-starred and native availability: an expired,
			// not-kept row is unavailable to the explicit lookup, as in selectNativeRange.
			const available = (row: RangeRow) =>
				row.expire_timestamp_ms === null || row.expire_timestamp_ms >= nowMs || row.keep_in_chat === 1
			// With every row proven the coverage of the app's own local range picks the
			// whole conversation or the interval, as natively (FJF.smali:221); the chat
			// row itself is removed only on the trusted complete assertion.
			const selection = keyOnly
				? {
						...empty,
						rowIds: stored
							.filter(row => (target.deleteStarred || row.starred !== 1) && available(row))
							.map(row => row._id)
					}
				: selectNativeRange(target, nativeRows, { nowMs, complete: allKnown })
			const removeChat = selection.deleteChat && options.complete === true
			const ids = new Set(selection.rowIds)

			const selected = stored.filter(row => ids.has(row._id))
			// Explicit targets that are now gone (absent before, or deleted here) keep a
			// durable tombstone; only a keep-starred clear's tombstone can admit them again.
			const remainingIdentities = new Set(
				stored.filter(row => !ids.has(row._id)).map(row => explicitIdentity(row.from_me === 1, row.key_id))
			)
			const tombstones = explicitKeys
				.filter(key => !remainingIdentities.has(explicitIdentity(!!key.fromMe, key.id!)))
				.map(key => ({ key, admitIfStarred }))
			for (const chat of chats)
				this.removeSelectedRows(
					forms,
					chat,
					selected.filter(row => row.chat_row_id === chat.id).map(row => row._id),
					removeChat
				)
			this.writeDeleteTombstones(provenance, tombstones, nowMs, forms)
			const chatJidOf = new Map(chats.map(chat => [chat.id, chat.jid]))
			const keys = selected.map(row => ({
				remoteJid: chatJidOf.get(row.chat_row_id)!,
				fromMe: row.from_me === 1,
				id: row.key_id
			}))
			// The location.db cleanup of the removed keys is owed from this commit on.
			deleted = this.deletedKeysOf(keys)
			this.queueLocationCleanups(deleted)
			return {
				...selection,
				deleteChat: removeChat,
				rowIds: selected.map(row => row._id),
				keys,
				...(!allKnown ? { deferred: 'missing-native-range-provenance' } : {})
			}
		})()
		this.notifyMessagesDeleted(deleted)
		return result
	}

	/** {@link DeletedMessageKey}s of removed keys, the alias forms resolved once per chat. */
	private deletedKeysOf(keys: readonly WAMessageKey[]): DeletedMessageKey[] {
		const formsOf = new Map<string, string[]>()
		return keys.map(key => {
			const chatJid = key.remoteJid ?? ''
			let chatForms = formsOf.get(chatJid)
			if (!chatForms) formsOf.set(chatJid, (chatForms = this.chatAliasForms(chatJid)))
			return { chatJid, chatForms, fromMe: !!key.fromMe, keyId: key.id ?? '' }
		})
	}

	/**
	 * Persists explicit-key tombstones under `provenance.chatJid` with event
	 * provenance (action, mutation timestamp, observation time). A repeated
	 * tombstone keeps the stricter admission (MIN) and the provenance of the
	 * latest observation; an expired one is replaced outright. A tombstone that
	 * admits nothing also drops the key's star fact under every form in `forms`,
	 * which can no longer apply.
	 */
	private writeDeleteTombstones(
		provenance: { chatJid: string; action: string; mutationTimestampMs?: number },
		targets: ReadonlyArray<{ key: WAMessageKey; admitIfStarred: boolean }>,
		nowMs: number,
		forms: readonly string[]
	): void {
		if (targets.length === 0) return
		const { chatJid, action } = provenance
		const mutationTimestamp =
			provenance.mutationTimestampMs !== undefined && Number.isSafeInteger(provenance.mutationTimestampMs)
				? provenance.mutationTimestampMs
				: null
		const insert = this.rangeStatement(
			'INSERT INTO engine_message_delete_tombstone ' +
				'(chat_jid, from_me, key_id, action, admit_if_starred, mutation_timestamp_ms, observed_at) VALUES (?, ?, ?, ?, ?, ?, ?) ' +
				'ON CONFLICT(chat_jid, from_me, key_id) DO UPDATE SET ' +
				'admit_if_starred = CASE WHEN engine_message_delete_tombstone.observed_at < ? THEN excluded.admit_if_starred ' +
				'ELSE MIN(engine_message_delete_tombstone.admit_if_starred, excluded.admit_if_starred) END, ' +
				'action = CASE WHEN excluded.observed_at >= engine_message_delete_tombstone.observed_at ' +
				'THEN excluded.action ELSE engine_message_delete_tombstone.action END, ' +
				'mutation_timestamp_ms = CASE WHEN excluded.observed_at >= engine_message_delete_tombstone.observed_at ' +
				'THEN excluded.mutation_timestamp_ms ELSE engine_message_delete_tombstone.mutation_timestamp_ms END, ' +
				'observed_at = MAX(engine_message_delete_tombstone.observed_at, excluded.observed_at)'
		)
		const dropFact = this.rangeStatement(
			'DELETE FROM engine_message_star_fact WHERE chat_jid = ? AND from_me = ? AND key_id = ?'
		)
		const expiredBefore = nowMs - DELETE_TOMBSTONE_RETENTION_MS
		for (const { key, admitIfStarred } of targets) {
			const fromMe = key.fromMe ? 1 : 0
			insert.run(chatJid, fromMe, key.id, action, admitIfStarred ? 1 : 0, mutationTimestamp, nowMs, expiredBefore)
			if (!admitIfStarred) for (const form of forms) dropFact.run(form, fromMe, key.id)
		}

		this.pruneDeleteTombstones(nowMs, Math.max(64, targets.length))
	}

	/**
	 * Removes selected message rows of one stored chat with their tuple ledgers
	 * and satellites, then either removes that chat (authorized full delete) or
	 * refreshes its aggregate. Tuple ledgers are keyed by chat text, so they are
	 * removed under every alias form in `forms` — except a parked star fact of a
	 * form other than the one the rows are stored under: it was never applied to
	 * these rows and stays app-state evidence for the key (a later record applies
	 * it, a keep-starred tombstone admits on it). Runs inside the caller's
	 * transaction.
	 */
	private removeSelectedRows(
		forms: readonly string[],
		chat: { jid: string; id: number },
		selectedRowIds: number[],
		deleteChat: boolean
	): void {
		const chatId = chat.id
		for (const table of [
			'engine_message_star_fact',
			'engine_message_ack_clock',
			'engine_message_ack_orphan',
			'engine_group_recipient_evidence',
			'engine_group_receipt_state',
			'engine_group_evidence_lid',
			'engine_group_aggregate_touch'
		]) {
			for (const chatJid of forms) {
				if (deleteChat) {
					// Authorized full-chat deletion also owns tuples recorded before their message.
					this.db.prepare(`DELETE FROM ${table} WHERE chat_jid = ?`).run(chatJid)
				} else {
					for (let offset = 0; offset < selectedRowIds.length; offset += 200) {
						const rowIds = selectedRowIds.slice(offset, offset + 200)
						const slots = rowIds.map(() => '?').join(',')
						const keepParked = table === 'engine_message_star_fact' && chatJid !== chat.jid ? ' AND parked = 0' : ''
						this.db
							.prepare(
								`DELETE FROM ${table} WHERE chat_jid = ? AND (from_me, key_id) IN ` +
									`(SELECT from_me, key_id FROM message WHERE _id IN (${slots}))${keepParked}`
							)
							.run(chatJid, ...rowIds)
					}
				}
			}
		}

		this.deleteMessageRows(selectedRowIds)
		if (deleteChat) {
			for (const table of [
				'message_add_on_reaction',
				'message_add_on_poll_vote',
				'message_add_on_poll_vote_selected_option',
				'message_add_on_receipt_device'
			])
				this.rangeStatement(
					`DELETE FROM ${table} WHERE message_add_on_row_id IN (SELECT _id FROM message_add_on WHERE chat_row_id = ?)`
				).run(chatId)
			for (const table of ['message_quarantine', 'message_orphaned_edit', 'message_add_on'])
				this.rangeStatement(`DELETE FROM ${table} WHERE chat_row_id = ?`).run(chatId)
			this.db.prepare('DELETE FROM composition WHERE chat_row_id = ?').run(chatId)
			this.db.prepare('DELETE FROM receipt_orphaned WHERE chat_row_id = ?').run(chatId)
			this.db.prepare('DELETE FROM chat WHERE _id = ?').run(chatId)
		} else {
			const latest = this.db
				.prepare(
					'SELECT _id, sort_id, timestamp FROM message WHERE chat_row_id = ? ORDER BY sort_id DESC, _id DESC LIMIT 1'
				)
				.get(chatId) as { _id: number; sort_id: number; timestamp: number | null } | undefined
			this.db
				.prepare('UPDATE chat SET last_message_row_id = ?, last_message_sort_id = ?, sort_timestamp = ? WHERE _id = ?')
				.run(latest?._id ?? null, latest?.sort_id ?? null, latest?.timestamp ?? null, chatId)
		}
	}

	/**
	 * Mirrors an app-state `deleteMessageForMe` for `(chatJid, fromMe, keyId)`:
	 * every stored row of that key — under the chat's PN and LID forms — is
	 * removed (starred or not — the user picked this message), with its tuple
	 * ledgers and satellites, and the key keeps a durable tombstone that admits
	 * nothing. An absent target therefore stays deleted when a later history/live
	 * row for it arrives under either form. Unknown chats create no jid/chat row.
	 * Media blobs are never unlinked (as for range deletes). Returns the removed
	 * keys, with the chat form each row was stored under. The removed keys, and
	 * the requested key itself, reach the {@link onMessagesDeleted} listeners
	 * after the transaction.
	 */
	applyDeleteMessageForMe(
		chatJid: string,
		fromMe: boolean,
		keyId: string,
		options: { mutationTimestampMs?: number; nowMs?: number } = {}
	): WAMessageKey[] {
		if (!chatJid || !keyId) return []
		let deleted: DeletedMessageKey[] = []
		const removed = this.db.transaction(() => {
			const nowMs = options.nowMs ?? Date.now()
			const forms = this.chatAliasForms(chatJid)
			const removed: WAMessageKey[] = []
			for (const chat of this.chatRowsFor(forms)) {
				const rowIds = (
					this.rangeStatement('SELECT _id FROM message WHERE chat_row_id = ? AND from_me = ? AND key_id = ?').all(
						chat.id,
						fromMe ? 1 : 0,
						keyId
					) as { _id: number }[]
				).map(row => row._id)
				if (!rowIds.length) continue
				this.removeSelectedRows(forms, chat, rowIds, false)
				removed.push({ remoteJid: chat.jid, fromMe, id: keyId })
			}

			this.writeDeleteTombstones(
				{ chatJid, action: 'deleteMessageForMe', mutationTimestampMs: options.mutationTimestampMs },
				[{ key: { remoteJid: chatJid, fromMe, id: keyId }, admitIfStarred: false }],
				nowMs,
				forms
			)
			// The key itself is deleted for this account from now on, stored or not;
			// its location.db cleanup is owed from this commit on.
			deleted = this.deletedKeysOf(removed)
			if (!removed.some(key => key.remoteJid === chatJid)) deleted.push({ chatJid, chatForms: forms, fromMe, keyId })
			this.queueLocationCleanups(deleted)
			return removed
		})()
		this.notifyMessagesDeleted(deleted)
		return removed
	}

	/**
	 * Applies explicit-key delete tombstones and revokes across a PN/LID pair
	 * `jid_map` learned after them. The kept-deleted check, the deletes and the
	 * revokes read a chat's other form through the pair current at that moment,
	 * so a tombstone or a revoke applied under one form while the pair was unknown
	 * did not reach a row of the same key recorded (before or after it) under the
	 * other form. The `engine_delete_tombstone_alias_queue` triggers queue the jid
	 * rows of every `jid_map` insert, update and delete made while a tombstone, a
	 * revoked row or an unmatched revoke exists, whoever writes it; this drains up
	 * to `budget` queued rows in one transaction. For every PN/LID chat form of a
	 * queued user, and the forms they now pair with:
	 *
	 * - a stored row whose key has a live tombstone under the chat's other form is
	 *   decided as keptDeletedReason decides a record: when every live tombstone
	 *   of the key keeps starred messages, star evidence (a star fact of either
	 *   form, or the row's own `starred = 1`) admits it — the tombstones of the
	 *   key go and its newest star fact is applied (attachStarFacts) — and
	 *   otherwise the row is removed as a delete-for-me removes it
	 *   (removeSelectedRows: satellites, tuple ledgers, chat aggregate), the
	 *   tombstone staying;
	 * - then a remaining row whose key the other form holds revoked, or for which
	 *   a revoke under the other form found no row ({@link recordUnmatchedRevoke}),
	 *   is revoked as recordRevoke revokes it with the pair known
	 *   (applyOtherFormRevokes), and the unmatched revokes of the other form go.
	 *
	 * The removed and revoked keys get their location.db cleanup queued in the
	 * transaction ({@link queueLocationCleanups}) and reach the
	 * {@link onMessagesDeleted} listeners after it. Per chat form the work is one
	 * join of the other form's tombstones (primary-key prefix), one of its
	 * revoked rows (`engine_message_revoked_chat_idx`) and one of its unmatched
	 * revokes (primary-key prefix), each with the message natural key, never a
	 * scan of the chat. Returns the queued rows drained, the removed keys and the
	 * revoked keys (with the form each row was stored under) and whether rows
	 * remain queued.
	 *
	 * The app has no such pass: it keeps one chat row for both forms (the PN chat
	 * row carries its LID in `chat.account_jid_row_id`, set by the chat LID
	 * migration, consumer 2.26.42.2 `C463123p.java:194-226`, and re-linked by the
	 * jid_map observer `C09690cU.java:95-106,132-141` when a LID changes), so a
	 * deletion or a revoke reaches the one copy of a key; it re-reads a parked
	 * delete-for-me under both forms when its message arrives
	 * (`C34305F4h.java:157-169`) and applies it to the row once inserted
	 * (`D01.java:2626-2640`). The mirror stores the two forms as two chat rows, so
	 * the copy under the other form must be removed or revoked here once the pair
	 * links them.
	 */
	reconcileLearnedPairTombstones(options: { budget?: number; nowMs?: number } = {}): {
		drained: number
		keys: WAMessageKey[]
		revoked: WAMessageKey[]
		more: boolean
	} {
		const budget = Math.max(1, Math.floor(options.budget ?? PAIR_RECONCILE_PAGE))
		let deleted: DeletedMessageKey[] = []
		const result = this.db.transaction(() => {
			const nowMs = options.nowMs ?? Date.now()
			const queued = this.rangeStatement(
				'SELECT q.jid_row_id, j.raw_string FROM engine_delete_tombstone_alias_queue q ' +
					'LEFT JOIN jid j ON j._id = q.jid_row_id ORDER BY q.jid_row_id LIMIT ?'
			).all(budget + 1) as Array<{ jid_row_id: number; raw_string: string | null }>
			const page = queued.slice(0, budget)
			const forms = new Set<string>()
			for (const { raw_string } of page) {
				if (!raw_string) continue
				const at = raw_string.indexOf('@')
				const user = at < 0 ? raw_string : raw_string.slice(0, at)
				for (const server of Object.keys(CHAT_ALIAS_SERVER))
					for (const form of this.chatAliasForms(`${user}@${server}`)) forms.add(form)
			}

			const keys: WAMessageKey[] = []
			for (const form of forms) keys.push(...this.applyOtherFormTombstones(form, nowMs))
			// After the removals, so a row a tombstone removed is not revoked.
			const revoked: DeletedMessageKey[] = []
			const pending = {
				revoked: !!(this.rangeStatement('SELECT MAX(message_row_id) AS max FROM message_revoked').get() as Max).max,
				unmatched: !!(this.rangeStatement('SELECT MAX(rowid) AS max FROM engine_unmatched_revoke').get() as Max).max
			}
			if (pending.revoked || pending.unmatched)
				for (const form of forms) revoked.push(...this.applyOtherFormRevokes(form, pending))
			const dequeue = this.rangeStatement('DELETE FROM engine_delete_tombstone_alias_queue WHERE jid_row_id = ?')
			for (const { jid_row_id } of page) dequeue.run(jid_row_id)
			// The location.db cleanup of the removed and revoked keys is owed from this
			// commit on, a revoked key's scoped to the senders it revoked.
			deleted = [...this.deletedKeysOf(keys), ...revoked]
			this.queueLocationCleanups(deleted)
			return {
				drained: page.length,
				keys,
				revoked: revoked.map(key => ({ remoteJid: key.chatJid, fromMe: key.fromMe, id: key.keyId })),
				more: queued.length > budget
			}
		})()
		this.notifyMessagesDeleted(deleted)
		return result
	}

	/**
	 * reconcileLearnedPairTombstones for one chat form: the rows stored under
	 * `chatJid` whose key has a tombstone under its other form (see
	 * chatAliasForms). Runs inside the caller's transaction.
	 */
	private applyOtherFormTombstones(chatJid: string, nowMs: number): WAMessageKey[] {
		const forms = this.chatAliasForms(chatJid)
		const other = forms.find(form => form !== chatJid)
		if (!other) return []
		const chatRowId = this.tryGetChatRowId(chatJid)
		if (chatRowId === null) return []
		// CROSS JOIN keeps the tombstones outside: each meets the natural key in full.
		const hits = this.rangeStatement(
			'SELECT message._id, message.from_me, message.key_id, message.starred FROM engine_message_delete_tombstone ' +
				'CROSS JOIN message INDEXED BY message_natural_key_idx ON message.chat_row_id = ? ' +
				'AND message.from_me = engine_message_delete_tombstone.from_me ' +
				'AND message.key_id = engine_message_delete_tombstone.key_id ' +
				'WHERE engine_message_delete_tombstone.chat_jid = ?'
		).all(chatRowId, other) as Array<{ _id: number; from_me: number; key_id: string; starred: number | null }>
		if (!hits.length) return []
		const byKey = new Map<string, { fromMe: number; keyId: string; rowIds: number[]; starred: boolean }>()
		for (const hit of hits) {
			const identity = JSON.stringify([hit.from_me, hit.key_id])
			const entry = byKey.get(identity) ?? { fromMe: hit.from_me, keyId: hit.key_id, rowIds: [], starred: false }
			entry.rowIds.push(hit._id)
			if (hit.starred === 1) entry.starred = true
			byKey.set(identity, entry)
		}

		const chat = { jid: chatJid, id: chatRowId }
		const removedRowIds: number[] = []
		const keys: WAMessageKey[] = []
		for (const { fromMe, keyId, rowIds, starred } of byKey.values()) {
			const tombstones = this.liveTombstonesFor(chatJid, fromMe, keyId, nowMs, forms)
			if (!tombstones.length) continue
			// The gate's keep-starred admission (keptDeletedReason), with the row's star as the snapshot.
			if (
				tombstones.every(tombstone => tombstone.admit_if_starred === 1) &&
				(starred || this.starFactsFor(chatJid, fromMe, keyId, forms).length > 0)
			) {
				for (const tombstone of tombstones) this.deleteTombstone(tombstone.chat_jid, fromMe, keyId)
				this.attachStarFacts(forms, [chat], fromMe, keyId)
				continue
			}

			removedRowIds.push(...rowIds)
			keys.push({ remoteJid: chatJid, fromMe: fromMe === 1, id: keyId })
		}

		if (removedRowIds.length) this.removeSelectedRows(forms, chat, removedRowIds, false)
		return keys
	}

	/**
	 * reconcileLearnedPairTombstones for the revokes of one chat form: the rows
	 * stored under `chatJid` whose key its other form holds revoked
	 * (`message_revoked`), or for which a revoke under the other form found no
	 * row (`engine_unmatched_revoke`), are revoked as recordRevoke revokes them
	 * with the pair known (revokeRows, with the revoke's key id, admin and
	 * timestamp). A row already revoked is left as it is (`revoke-drop-terminal`).
	 * A row of someone else's message more than 72 h older than the revoke is
	 * kept (`revoke-drop-old`): for a revoked row of the other form because
	 * processMessage applies the drop rules to someone else's message in a user
	 * chat, for an unmatched revoke when it was recorded under them. A revoked row
	 * reaches only a row that may be the same sender's message (mayBeSameSender,
	 * as the record gate decides), so a provably different sender's message that
	 * shares the key id keeps its content (decision 25). Unmatched revokes are
	 * read in the order they were recorded, and the first one the drop rules let
	 * through revokes the row, as the app re-runs its orphaned revokes in storage
	 * order and a later one then meets a revoked row (`revoke-drop-terminal`). The
	 * other form's unmatched revokes are removed, applied or not: the pair they
	 * waited for is known. `pending` says which of the two tables holds rows at
	 * all, so an empty one costs no statement. Runs inside the caller's
	 * transaction. Returns one deleted key per revoked key, scoped to the senders
	 * of its revoked rows (senderShareForms) when every one has a recorded sender,
	 * so location.db ends their shares only, as the app's live-location observer
	 * stops the share of each deleted original's own sender (consumer 2.26.42.2
	 * `AJJ.java:133-138`).
	 */
	private applyOtherFormRevokes(
		chatJid: string,
		pending: { revoked: boolean; unmatched: boolean }
	): DeletedMessageKey[] {
		const forms = this.chatAliasForms(chatJid)
		const other = forms.find(form => form !== chatJid)
		if (!other) return []
		const chatRowId = this.tryGetChatRowId(chatJid)
		const otherRowId = pending.revoked ? this.tryGetChatRowId(other) : null
		type Hit = {
			_id: number
			from_me: number
			key_id: string
			timestamp: number | null
			message_type: number | null
			sender: string | null
		}
		const targets = new Map<
			number,
			{ rowId: number; keyId: string; adminRowId: number | null; revokeTimestamp: number }
		>()
		const keys = new Map<string, DeletedMessageKey & { senders: Array<string | null> }>()
		const target = (hit: Hit, adminRowId: number | null, revokeTimestamp: number) => {
			targets.set(hit._id, { rowId: hit._id, keyId: hit.key_id, adminRowId, revokeTimestamp })
			const identity = JSON.stringify([hit.from_me, hit.key_id])
			const key = keys.get(identity) ?? {
				chatJid,
				chatForms: forms,
				fromMe: hit.from_me === 1,
				keyId: hit.key_id,
				senders: []
			}
			key.senders.push(hit.sender)
			keys.set(identity, key)
		}

		if (chatRowId !== null && otherRowId !== null) {
			// CROSS JOINs keep the order: the other form's revoked rows (partial index),
			// their revoke link (primary key), then this form's natural key in full.
			const revoked = this.rangeStatement(
				'SELECT m._id, m.from_me, m.key_id, m.timestamp, m.message_type, ' +
					'(SELECT s.raw_string FROM jid s WHERE s._id = m.sender_jid_row_id) AS sender, ' +
					'(SELECT s.raw_string FROM jid s WHERE s._id = o.sender_jid_row_id) AS revoked_sender, ' +
					'r.admin_jid_row_id, r.revoke_timestamp FROM message o INDEXED BY engine_message_revoked_chat_idx ' +
					'CROSS JOIN message_revoked r ON r.message_row_id = o._id AND r.revoked_key_id = o.key_id ' +
					'CROSS JOIN message m INDEXED BY message_natural_key_idx ON m.chat_row_id = ? ' +
					'AND m.from_me = o.from_me AND m.key_id = o.key_id ' +
					`WHERE o.chat_row_id = ? AND o.message_type = ${ANDROID_MESSAGE_TYPE.REVOKED}`
			).all(chatRowId, otherRowId) as Array<
				Hit & { revoked_sender: string | null; admin_jid_row_id: number | null; revoke_timestamp: number | null }
			>
			for (const hit of revoked) {
				if (hit.message_type === ANDROID_MESSAGE_TYPE.REVOKED || targets.has(hit._id)) continue
				if (!this.mayBeSameSender(hit.revoked_sender, hit.sender)) continue
				if (hit.from_me === 0 && revokeDropsOld(hit.revoke_timestamp, hit.timestamp)) continue
				target(hit, hit.admin_jid_row_id, hit.revoke_timestamp ?? 0)
			}
		}

		if (pending.unmatched && chatRowId !== null) {
			const unmatched = this.rangeStatement(
				'SELECT m._id, m.from_me, m.key_id, m.timestamp, m.message_type, ' +
					'(SELECT s.raw_string FROM jid s WHERE s._id = m.sender_jid_row_id) AS sender, ' +
					'u.revoke_timestamp, u.admin_jid, u.drop_old_or_terminal FROM engine_unmatched_revoke u ' +
					'CROSS JOIN message m INDEXED BY message_natural_key_idx ON m.chat_row_id = ? ' +
					'AND m.from_me = u.from_me AND m.key_id = u.key_id WHERE u.chat_jid = ? ORDER BY u.rowid'
			).all(chatRowId, other) as Array<
				Hit & { revoke_timestamp: number; admin_jid: string | null; drop_old_or_terminal: number }
			>
			for (const hit of unmatched) {
				if (hit.message_type === ANDROID_MESSAGE_TYPE.REVOKED || targets.has(hit._id)) continue
				if (hit.drop_old_or_terminal === 1 && revokeDropsOld(hit.revoke_timestamp, hit.timestamp)) continue
				target(hit, hit.admin_jid ? this.jidMap.resolveJidRowId(hit.admin_jid) : null, hit.revoke_timestamp)
			}
		}

		if (pending.unmatched) this.rangeStatement('DELETE FROM engine_unmatched_revoke WHERE chat_jid = ?').run(other)
		if (targets.size) this.revokeRows([...targets.values()])
		return [...keys.values()].map(({ senders, ...key }) =>
			senders.every(sender => !!sender)
				? { ...key, remoteResources: [...new Set(senders.flatMap(sender => this.senderShareForms(sender!)))] }
				: key
		)
	}

	/**
	 * The `remote_resource` forms of a share of `sender`: the jid as recorded,
	 * its user identity and the identity's other PN/LID form by the current
	 * `jid_map` pair, each with its hosted form (a share keeps the participant its
	 * message carried), as processMessage forms them for a revoke.
	 */
	private senderShareForms(sender: string): string[] {
		const forms = new Set([sender, ...this.chatAliasForms(senderIdentityOf(sender))])
		for (const form of [...forms]) {
			const hosted = hostedChatCounterpart(form)
			if (hosted) forms.add(hosted)
		}

		return [...forms]
	}

	private deleteMessageRows(rowIds: number[]): void {
		this.deleteMessageSatellites(rowIds, [...MESSAGE_CONTENT_SATELLITES, ...MESSAGE_ROW_SATELLITES])
		for (let offset = 0; offset < rowIds.length; offset += 200) {
			const ids = rowIds.slice(offset, offset + 200)
			// Blob paths/refcounts are not a license to unlink a shared media file.
			this.db.prepare(`DELETE FROM message WHERE _id IN (${ids.map(() => '?').join(',')})`).run(...ids)
		}
	}

	/** Deletes the add-ons, UI elements and the given `message_row_id` satellites of `rowIds`, keeping the rows. */
	private deleteMessageSatellites(rowIds: readonly number[], satellites: readonly string[]): void {
		for (let offset = 0; offset < rowIds.length; offset += 200) {
			const ids = rowIds.slice(offset, offset + 200)
			const slots = ids.map(() => '?').join(',')
			for (const table of [
				'message_add_on_reaction',
				'message_add_on_poll_vote',
				'message_add_on_poll_vote_selected_option',
				'message_add_on_receipt_device'
			]) {
				this.db
					.prepare(
						`DELETE FROM ${table} WHERE message_add_on_row_id IN ` +
							`(SELECT _id FROM message_add_on WHERE parent_message_row_id IN (${slots}))`
					)
					.run(...ids)
			}

			this.db.prepare(`DELETE FROM message_add_on WHERE parent_message_row_id IN (${slots})`).run(...ids)
			this.db
				.prepare(
					'DELETE FROM message_ui_element_context WHERE ui_element_row_id IN ' +
						`(SELECT _id FROM message_ui_elements WHERE message_row_id IN (${slots}))`
				)
				.run(...ids)
			this.db.prepare(`DELETE FROM message_ui_elements WHERE message_row_id IN (${slots})`).run(...ids)
			for (const table of satellites)
				this.db.prepare(`DELETE FROM ${table} WHERE message_row_id IN (${slots})`).run(...ids)
		}
	}

	/**
	 * Trusted replay of the deferred events queued under the exact chat text
	 * `jid`, oldest rowid first, yielding every 32 events: each goes through
	 * applySyncdRangeDelete again (combined with its own index entry), and is
	 * applied once the conversation's rows are all proven, else stays queued.
	 * The app applies a range only when it arrives, so nothing replays
	 * automatically: an application now selects over rows stored after the event
	 * too, which the app's history importer would have kept (no range check on
	 * import). Returns the number of events applied.
	 */
	async replayPendingSyncdRanges(jid: string, options: { complete?: boolean; nowMs?: number } = {}): Promise<number> {
		let cursor = 0
		let applied = 0
		for (;;) {
			const page = this.rangeStatement(
				'SELECT rowid, event_json FROM engine_pending_range_delete WHERE chat_jid = ? AND rowid > ? ORDER BY rowid LIMIT 32'
			).all(jid, cursor) as { rowid: number; event_json: string }[]
			if (!page.length) return applied
			for (const pending of page) {
				cursor = pending.rowid
				// An entry folded into one applied or re-queued earlier in this replay is gone.
				if (!this.rangeStatement('SELECT 1 FROM engine_pending_range_delete WHERE rowid = ?').get(pending.rowid))
					continue
				if (!this.applySyncdRangeDelete(JSON.parse(pending.event_json) as SyncdMessageRangeDelete, options).deferred)
					applied++
			}

			await new Promise<void>(resolve => setImmediate(resolve))
		}
	}

	/** Increments (creating on first call) the outbound retry counter for a message. */
	recordSendAttempt(messageRowId: number): void {
		this.db.transaction(() => {
			this.stmts.upsertMessageSendCount.run(messageRowId)
			this.stmts.incrementMessageSendCount.run(messageRowId)
		})()
	}
}

/**
 * Wires {@link MessageStoreBackend.reconcileLearnedPairTombstones} to the
 * socket: one drain now, which reconciles the pairs `jid_map` received while
 * nothing drained the queue (earlier sessions, writers outside a socket), and
 * one on every `lid-mapping.committed` (the pairs the mapping store just made
 * durable, the engine's counterpart of the app's jid_map observers). A drain
 * runs its first page synchronously and the following ones on later turns of
 * the event loop. Call it after the {@link MessageStoreBackend.onMessagesDeleted}
 * listeners are registered, so they hear the rows the first drain removes or revokes.
 * Best-effort: a failure is logged, and the queued rows stay for the next
 * drain. Returns the unsubscribe function.
 */
export const reconcileTombstonesOnLearnedPairs = (
	messageStore: Pick<MessageStoreBackend, 'reconcileLearnedPairTombstones'>,
	ev: Pick<BaileysEventEmitter, 'on' | 'off'>,
	logger?: { warn(obj: unknown, msg?: string): void }
): (() => void) => {
	let scheduled = false
	let stopped = false
	const drain = () => {
		scheduled = false
		if (stopped) return
		try {
			if (messageStore.reconcileLearnedPairTombstones().more) {
				scheduled = true
				setImmediate(drain)
			}
		} catch (err) {
			logger?.warn({ err }, 'failed to reconcile msgstore delete tombstones and revokes with learned PN/LID pairs')
		}
	}

	// A page already scheduled drains the newly queued rows too.
	const onCommitted = () => {
		if (!scheduled) drain()
	}

	ev.on('lid-mapping.committed', onCommitted)
	drain()
	return () => {
		stopped = true
		ev.off('lid-mapping.committed', onCommitted)
	}
}
