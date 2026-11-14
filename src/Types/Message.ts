import type { Readable } from 'stream'
import type { URL } from 'url'
import { proto } from '../../WAProto/index.js'
import type { MediaType } from '../Defaults'
import type { BinaryNode } from '../WABinary'
import type { GroupMetadata } from './GroupMetadata'
import type { CacheStore } from './Socket'

// export the WAMessage Prototypes
export { proto as WAProto }
export type MessageSenderSourceType = 'primary_device' | 'linked_device' | 'web' | 'unknown'
export type MessageSenderSourceConfidence = 'low' | 'high' | 'unknown'
export type MessageSenderSourceEvidence = 'author_device_jid' | 'current_client_transport' | 'missing_author_device'

/**
 * Protocol-level attribution of the device that authored a message.
 * This does not claim that a person manually typed the message.
 */
export type MessageSenderSource = {
	type: MessageSenderSourceType
	/** Raw author JID captured before public JID normalization. */
	authorDeviceJid?: string
	deviceId?: number
	platform?: string
	confidence: MessageSenderSourceConfidence
	evidence: MessageSenderSourceEvidence
}

export type WAMessageMetaAi = {
	botJid: string
	type?: MetaAiPromptRequest['type']
	edit?: 'first' | 'inner' | 'last' | 'full'
	editTargetId?: string
	targetId?: string
	targetSenderJid?: string
	clientThreadId?: string
	threadType?: 'default' | 'incognito' | 'side_chat'
	sourceChatJid?: string
	title?: string
	createdNewThread?: boolean
}

export type MetaAiPromptRequest = {
	botJid?: string
	type?:
		| 'request_welcome'
		| 'prompt'
		| 'command'
		| 'search'
		| 'memu_onboarding'
		| 'memu_invoke'
		| 'voice'
		| 'voice_background'
		| 'text_input'
		| 'live_ai'
		| 'feedback'
	personaType?: '1p' | 'ugc' | '3p'
	modeSelected?: string | number
	thread?: {
		id?: string
		type?: 'default' | 'incognito' | 'side_chat'
		sourceChatJid?: string
		title?: string
	}
	personaId?: string
	invokerJid?: string
	entryPoint?:
		| 'chat_shortcut'
		| 'context_menu'
		| 'invoke_1on1'
		| 'invoke_group'
		| 'forward'
		| 'ai_tab'
		| 'ai_home'
		| 'deeplink'
	threadEntryPoint?:
		| 'ai_tab_thread'
		| 'ai_home_thread'
		| 'ai_deeplink_immersive_thread'
		| 'ai_deeplink_thread'
		| 'ask_meta_ai_context_menu_thread'
}

/**
 * Inputs of the consumer 2.26.42.2 server-ACK recipient count (`X/C233411t.java:2809-2897`;
 * see docs/pr53nativeproof.md). Each field is a native predicate result, not inferred from today's roster.
 */
export type NativeGroupAckCountContext = {
	/** `C1WY.A04(message)` (Business 2.26.40.73: `1fw.A03`). */
	specialMessage: boolean | null
	/** `C0DS.A0l(chat)` (group/temp-group JID); read only for a non-special message. */
	group: boolean | null
	/** `C0DS.A0k(chat)` (user-chat JID); read only for a special message with raw count 0. Never infer it from `group`. */
	userJid?: boolean | null
	/** A0J participants (0-2) of the LID participant map (`C1Y6.A08`): `867051314767696@bot`, plus `1273596044787272@bot` only when a message device belongs to it. Always 0 in a PN-addressed group (`C1Y6.A00 == 0` keeps no bot participant). Read only when `group` is true. */
	fixedBotParticipantCount: number | null
	/** Distinct message-device users with `1Rv.A00 && !A0J` (bot users or PN bot-range users, minus the native exclusions); no participant-membership filter. Read only when `group` is true. */
	additionalBotUserJids: string[] | null
	/** AB 37766; read only when `additionalBotUserJids` is non-empty. */
	botCountGate: boolean | null
}

export type GroupRecipientEvidence = {
	source: 'sender_snapshot' | 'server_ack_count' | 'message_recipient_count'
	recipientCount: number | null
	/** True only for a proven message-scoped audience, never today's group metadata. */
	authoritative: boolean
	observedAt: number
	recipientJids?: string[]
	rawServerCount?: number
	reason?: string
}

export type GroupReceiptAggregate = {
	key: WAMessageKey
	recipientCount: number | null
	deliveredCount: number
	readCount: number
	playedCount: number
	allDelivered: boolean | null
	allRead: boolean | null
	allPlayed: boolean | null
	evidenceState: 'authoritative' | 'unknown' | 'conflict'
	evidence: GroupRecipientEvidence[]
	/** Whether the ledger is persisted across socket restarts. */
	durable: boolean
}

export type WAMessage = proto.IWebMessageInfo & {
	key: WAMessageKey
	messageStubParameters?: unknown[]
	category?: string
	retryCount?: number
	/**
	 * Server timestamp (µs, raw string) added to inbound envelopes (`sts` attr).
	 * Receipts echo it verbatim and never send `t` (A00 / captured W4B wire).
	 */
	sts?: string | null
	/** Decoded `<reporting><reporting_tag>` payload from the inbound envelope. */
	reportingTag?: Uint8Array | null
	/** Captured before public JID normalization removes the device suffix. */
	senderSource?: MessageSenderSource
	/** Present when this message is a Meta AI prompt or decrypted msmsg response. */
	metaAi?: WAMessageMetaAi
	/**
	 * Only in a MESSAGE_EDIT `messages.update`: the edit's `ProtocolMessage.timestampMs`
	 * in milliseconds, untruncated. `messageTimestamp` in the same update is that
	 * value floored to seconds. Absent when the edit carried no `timestampMs`.
	 */
	editSenderTimestampMs?: number
	/**
	 * Only in a MESSAGE_EDIT `messages.update`: the edit message's own timestamp
	 * (seconds), which `messageTimestamp` replaces whenever `timestampMs` is present.
	 */
	editMessageTimestamp?: number
	/**
	 * Only in a REVOKE `messages.update`: the revoke message's own timestamp in ms
	 * (`revokeMessageTimestamp` × 1000). The app's 72 h `revoke-drop-old` rule
	 * compares it with the original in ms.
	 */
	revokeTimestampMs?: number
	/**
	 * REVOKE target in this account's perspective, attached BEFORE admitMessage.
	 * protocolMessage.key remains RAW sender-perspective data. Consume this field
	 * directly; never normalize it again. Preserve it in object/JSON durable
	 * snapshots (WebMessageInfo protobuf encoding omits engine-only fields).
	 * This is identity resolution only, attached to refused revokes too: apply
	 * the revoke only when {@link revokeAuthorization} says `authorized: true`.
	 */
	normalizedRevokeTargetKey?: WAMessageKey
	/**
	 * On a REVOKE: whether the engine applies it, attached with
	 * {@link normalizedRevokeTargetKey} before admitMessage and set again by
	 * processMessage (orphan replay included) with what it knows then. The engine
	 * emits the `messages.update` REVOKE, and mirrors it, only for `authorized:
	 * true`. Preserve it in object/JSON durable snapshots like
	 * normalizedRevokeTargetKey.
	 *
	 * Also in that `messages.update` REVOKE (of the target's key): the verdict the
	 * engine applied, the replay verdict for an orphan. With `basis:
	 * 'claimed-author'` the author was not checked against a stored target; see
	 * {@link RevokeAuthorization} for what a consumer does then.
	 */
	revokeAuthorization?: RevokeAuthorization
	/**
	 * Raw `edit` attribute of the `<message>` stanza (`'1'` edit, `'2'` pin, `'7'`
	 * sender revoke, `'8'` admin revoke, ...): set when an inbound stanza is
	 * decoded, and on a message this socket sends with one (the `sendMessage`
	 * result and its own-event `messages.upsert`). Absent when the stanza carried
	 * none and on messages that are not a stanza (history sync, PDO responses). A
	 * REVOKE is an admin revoke only with `'8'`. Preserve it in object/JSON durable
	 * snapshots (WebMessageInfo protobuf encoding omits it).
	 */
	stanzaEdit?: string
	/**
	 * Only on a group message sent by this socket (the `sendMessage` result and its
	 * own-event `messages.upsert`): group participants minus this account, the count
	 * this engine stores as recipient_count at send time. The app instead stores the
	 * server ack's `count` (see `serverRecipientCount` on `message.delivery-state`).
	 * Absent for 1:1, status and newsletter sends.
	 */
	recipientCount?: number
	/** Explicit message-scoped audience proof; recipientCount alone is legacy, not proof. */
	groupRecipientEvidence?: GroupRecipientEvidence
}
export type WAMessageContent = proto.IMessage
export type WAContactMessage = proto.Message.IContactMessage
export type WAContactsArrayMessage = proto.Message.IContactsArrayMessage
export type WAMessageKey = proto.IMessageKey & {
	remoteJidAlt?: string
	remoteJidUsername?: string
	participantAlt?: string
	participantUsername?: string
	server_id?: string
	addressingMode?: string
	isViewOnce?: boolean // TODO: remove out of the message key, place in WebMessageInfo
}

/** Metadata cached for CTWA placeholder resend to preserve original message details */
export type PlaceholderMessageData = {
	key: WAMessageKey
	pushName?: string | null
	messageTimestamp?: WAMessage['messageTimestamp']
	participant?: string | null
	participantAlt?: string | null
}

export type WATextMessage = proto.Message.IExtendedTextMessage
export type WAContextInfo = proto.IContextInfo
export type WALocationMessage = proto.Message.ILocationMessage
export type WAGenericMediaMessage =
	| proto.Message.IVideoMessage
	| proto.Message.IImageMessage
	| proto.Message.IAudioMessage
	| proto.Message.IDocumentMessage
	| proto.Message.IStickerMessage
export const WAMessageStubType = proto.WebMessageInfo.StubType
export const WAMessageStatus = proto.WebMessageInfo.Status
import type { ILogger } from '../Utils/logger'
export type WAMediaPayloadURL = { url: URL | string }
export type WAMediaPayloadStream = { stream: Readable }
export type WAMediaUpload = Buffer | WAMediaPayloadStream | WAMediaPayloadURL

/**
 * Individual sticker in a sticker pack
 */
export type Sticker = {
	/** Buffer, Stream or URL of the sticker image (WebP or Lottie/WAS format) */
	data: WAMediaUpload
	/** Array of emojis associated with this sticker (max 3 recommended per WhatsApp standards) */
	emojis?: string[]
	/** Accessibility label for screen readers (max 125 chars for static, 255 for animated) */
	accessibilityLabel?: string
	/** Force Lottie format detection (auto-detected if omitted) */
	isLottie?: boolean
}

/**
 * Sticker Pack message - send a complete pack of stickers
 *
 * Follows WhatsApp official specifications:
 * - 3-30 stickers per pack (enforced)
 * - WebP format (auto-converted)
 * - Max 100KB per static sticker, 500KB per animated (recommended, not enforced)
 * - Either all static OR all animated (recommended)
 *
 * @example
 * ```typescript
 * await sock.sendMessage(jid, {
 *   stickerPack: {
 *     name: 'My Awesome Pack',
 *     publisher: 'Your Name',
 *     description: 'Cool stickers collection',
 *     cover: Buffer.from(...), // or URL or Stream
 *     stickers: [
 *       { data: Buffer.from(...), emojis: ['😀', '😃'] },
 *       { data: 'https://example.com/sticker.webp', emojis: ['😎'] }
 *     ]
 *   }
 * })
 * ```
 */
export type StickerPack = {
	/** Array of stickers (minimum 3, maximum 30 per WhatsApp official spec) */
	stickers: Sticker[]
	/** Cover/tray icon for the pack (will be auto-resized to 252x252 JPEG) */
	cover: WAMediaUpload
	/** Pack name (max 128 characters) */
	name: string
	/** Publisher/author name (max 128 characters) */
	publisher: string
	/** Optional pack description */
	description?: string
	/** Optional custom pack ID (auto-generated if omitted) */
	packId?: string
}

/** Set of message types that are supported by the library */
export type MessageType = keyof proto.Message

export enum WAMessageAddressingMode {
	PN = 'pn',
	LID = 'lid'
}

export type MessageWithContextInfo =
	| 'imageMessage'
	| 'contactMessage'
	| 'locationMessage'
	| 'extendedTextMessage'
	| 'documentMessage'
	| 'audioMessage'
	| 'videoMessage'
	| 'call'
	| 'contactsArrayMessage'
	| 'liveLocationMessage'
	| 'templateMessage'
	| 'stickerMessage'
	| 'groupInviteMessage'
	| 'templateButtonReplyMessage'
	| 'productMessage'
	| 'listMessage'
	| 'orderMessage'
	| 'listResponseMessage'
	| 'buttonsMessage'
	| 'buttonsResponseMessage'
	| 'interactiveMessage'
	| 'interactiveResponseMessage'
	| 'pollCreationMessage'
	| 'requestPhoneNumberMessage'
	| 'messageHistoryBundle'
	| 'eventMessage'
	| 'newsletterAdminInviteMessage'
	| 'albumMessage'
	| 'stickerPackMessage'
	| 'pollResultSnapshotMessage'
	| 'messageHistoryNotice'

export type DownloadableMessage = { mediaKey?: Uint8Array | null; directPath?: string | null; url?: string | null }

export type MessageReceiptType =
	| 'read'
	| 'read-self'
	| 'hist_sync'
	| 'peer_msg'
	| 'sender'
	| 'inactive'
	| 'played'
	| undefined

export type MediaConnInfo = {
	auth: string
	ttl: number
	hosts: { hostname: string; maxContentLengthBytes: number }[]
	fetchDate: Date
}

export interface WAUrlInfo {
	'canonical-url': string
	'matched-text': string
	title: string
	description?: string
	jpegThumbnail?: Buffer
	highQualityThumbnail?: proto.Message.IImageMessage
	originalThumbnailUrl?: string
}

// types to generate WA messages
type Mentionable = {
	/** list of jids that are mentioned in the accompanying text */
	mentions?: string[]
	/** mention all */
	mentionAll?: boolean
}
type Contextable = {
	/** add contextInfo to the message */
	contextInfo?: proto.IContextInfo
}
type ViewOnce = {
	viewOnce?: boolean
}

type Editable = {
	edit?: WAMessageKey
}
type WithDimensions = {
	width?: number
	height?: number
}

export type PollMessageOptions = {
	name: string
	selectableCount?: number
	values: string[]
	/** 32 byte message secret to encrypt poll selections */
	messageSecret?: Uint8Array
	toAnnouncementGroup?: boolean
}

export type EventMessageOptions = {
	name: string
	description?: string
	startDate: Date
	endDate?: Date
	location?: WALocationMessage
	call?: 'audio' | 'video'
	isCancelled?: boolean
	isScheduleCall?: boolean
	extraGuestsAllowed?: boolean
	messageSecret?: Uint8Array<ArrayBufferLike>
}

/**
 * An RSVP to an event. The public envelope is always `encEventResponseMessage`:
 * the official clients encrypt the `EventResponseMessage` with the event's
 * `messageContextInfo.messageSecret`, purpose "Event Response".
 */
export type EventResponseMessageOptions = {
	/** Key of the event creation message being answered. */
	eventKey: WAMessageKey
	/** 32-byte secret from the event creation message's `messageContextInfo`. */
	eventMessageSecret: Uint8Array
	response: 'going' | 'not_going' | 'maybe'
	/** Guests besides the responder. The official clients always send the field (0 when none). */
	extraGuestCount?: number
	/** Defaults to the send time. */
	timestampMs?: number
	/**
	 * Phone-number identity of the event creator. Resolved by the send path from
	 * `eventKey` when omitted; exposed for deterministic crypto tests.
	 */
	eventCreatorJid?: string
	/** Phone-number identity of the responder. Resolved by the send path from the local account. */
	responderJid?: string
}

type SharePhoneNumber = {
	sharePhoneNumber: boolean
}

type RequestPhoneNumber = {
	requestPhoneNumber: boolean
}

/**
 * A reply threaded under a community announcement-group post.
 *
 * The public envelope is always `encCommentMessage`; the official clients encrypt
 * the `CommentMessage` payload before transmission. `parentMessageSecret` is the
 * 32-byte `messageContextInfo.messageSecret` from the parent post.
 */
export type ChannelCommentMessageOptions = {
	/** The announcement-group post being commented on. */
	targetMessageKey: WAMessageKey
	/** 32-byte secret from the parent post's `messageContextInfo`. */
	parentMessageSecret: Uint8Array
	/** Plaintext comment content. Text and extended text are the interoperable subset. */
	message: AnyRegularMessageContent
	/**
	 * Resolved by the send path from the local account when omitted. Exposed only
	 * for deterministic crypto tests and LID mappings that cannot be inferred.
	 */
	senderJid?: string
	/** Resolved from `targetMessageKey.participant` (or the sender for from-me parents). */
	targetAuthorJid?: string
}

/**
 * A reaction in a community announcement group (CAG). Official clients require the
 * encrypted `encReactionMessage` envelope; regular groups retain the plaintext
 * `reactionMessage` envelope. When `parentMessageSecret` is omitted, existing
 * plaintext reaction callers remain unchanged.
 */
export type ReactionMessageOptions = proto.Message.IReactionMessage & {
	/** 32-byte secret from the reacted-to post. Presence selects encrypted CAG framing. */
	parentMessageSecret?: Uint8Array
	/** Resolved by the send path when omitted. */
	targetAuthorJid?: string
	/** Resolved by the send path when omitted. */
	senderJid?: string
}

export type AnyMediaMessageContent = (
	| ({
			image: WAMediaUpload
			caption?: string
			jpegThumbnail?: string
	  } & Mentionable &
			Contextable &
			WithDimensions)
	| ({
			video: WAMediaUpload
			caption?: string
			gifPlayback?: boolean
			jpegThumbnail?: string
			/** if set to true, will send as a `video note` */
			ptv?: boolean
	  } & Mentionable &
			Contextable &
			WithDimensions)
	| {
			audio: WAMediaUpload
			/** if set to true, will send as a `voice note` */
			ptt?: boolean
			/** optionally tell the duration of the audio */
			seconds?: number
			/**
			 * Optional pre-computed PTT waveform (64 bytes, values 0-100).
			 * When provided, the library skips waveform extraction; otherwise it
			 * extracts the waveform from the source audio automatically.
			 */
			waveform?: Uint8Array
	  }
	| ({
			sticker: WAMediaUpload
			isAnimated?: boolean
	  } & WithDimensions)
	| ({
			document: WAMediaUpload
			mimetype: string
			fileName?: string
			caption?: string
	  } & Contextable)
) & { mimetype?: string } & Editable &
	Partial<Buttonable> &
	Partial<Templatable> & {
		/** key of the parent albumMessage to associate this media with */
		albumParentKey?: WAMessageKey
	}

export type ButtonReplyInfo = {
	displayText: string
	id: string
	index: number
}

export type GroupInviteInfo = {
	inviteCode: string
	inviteExpiration: number
	text: string
	jid: string
	subject: string
}

export type WASendableProduct = Omit<proto.Message.ProductMessage.IProductSnapshot, 'productImage'> & {
	productImage: WAMediaUpload
}

// Interactive message types

export type ButtonInfo = {
	buttonId: string
	buttonText: { displayText: string }
	type?: proto.Message.ButtonsMessage.Button.Type
}

export type Buttonable = {
	buttons: ButtonInfo[]
	headerType?: proto.Message.ButtonsMessage.HeaderType
	footerText?: string
}

export type TemplateButton =
	| { index: number; quickReplyButton: { displayText: string; id: string } }
	| { index: number; urlButton: { displayText: string; url: string } }
	| { index: number; callButton: { displayText: string; phoneNumber: string } }

export type Templatable = {
	templateButtons: TemplateButton[]
	footer?: string
}

export type ListSection = {
	title: string
	rows: Array<{
		rowId: string
		title: string
		description?: string
	}>
}

export type Listable = {
	sections: ListSection[]
	title?: string
	buttonText?: string
}

// ========== Native Flow Button Types ==========

/**
 * Button types supported by WhatsApp Native Flow
 * - cta_url: Opens a URL
 * - cta_copy: Copies text to clipboard
 * - cta_call: Initiates a phone call
 * - quick_reply: Sends a quick reply with ID
 * - single_select: Opens a list selection
 */
export type NativeFlowButtonType = 'cta_url' | 'cta_copy' | 'cta_call' | 'quick_reply' | 'single_select'

/**
 * URL button - opens a link when clicked
 */
export type UrlButton = {
	type: 'url'
	text: string
	url: string
	/** Optional merchant URL for tracking */
	merchantUrl?: string
}

/**
 * Copy button - copies text to clipboard when clicked
 */
export type CopyButton = {
	type: 'copy'
	text: string
	copyText: string
}

/**
 * Quick reply button - sends a reply with an ID
 */
export type QuickReplyButton = {
	type: 'reply'
	text: string
	id: string
}

/**
 * Call button - initiates a phone call when clicked
 */
export type CallButton = {
	type: 'call'
	text: string
	phoneNumber: string
}

/**
 * Union type for all button types
 */
export type NativeButton = UrlButton | CopyButton | QuickReplyButton | CallButton

/** Tipos de chave PIX aceitos pelo WhatsApp (EVP = chave aleatória). */
export type NativePixKeyType = 'PHONE' | 'CPF' | 'CNPJ' | 'EMAIL' | 'EVP'

/**
 * PIX nativo (WhatsApp Pay — o mesmo de Clips → Pagamento → PIX).
 * Sem `amount` (ou 0) => código estático que recebe qualquer valor;
 * com `amount` (em reais) => cobrança com valor fixo.
 */
export type NativePixOptions = {
	/** A chave PIX (telefone com DDI, CPF, CNPJ, e-mail ou chave aleatória EVP). */
	key: string
	keyType: NativePixKeyType
	/** Nome exibido no cartão de pagamento. */
	merchantName: string
	/** Valor em reais (ex.: 49.9). Ausente ou 0 => código estático. */
	amount?: number
	/** Observação da cobrança; aplicada só quando há amount. */
	note?: string
	/** Referência do pedido (11 chars). Gerada automaticamente quando ausente. */
	referenceId?: string
}

/**
 * Formatted button for Native Flow (internal use)
 */
export type NativeFlowButton = {
	name: string
	buttonParamsJson: string
}

/**
 * OTP delivery mode accepted by the official Android incoming OTP handler.
 */
export type OtpMessageType = 'ONE_TAP' | 'ZERO_TAP' | 'COPY_CODE'

/**
 * Android app allowed to receive the OTP through WhatsApp's one-tap flow.
 */
export type OtpSupportedApp = {
	/** Android package name, for example com.example.app */
	packageName: string
	/** SHA signature hash compared by the official client */
	signatureHash: string
}

/**
 * Official WhatsApp native-flow OTP button payload.
 * The body carries the human-readable code text; this structured payload only
 * selects the delivery mode and the apps authorized to autofill it.
 */
type OtpMessageOptionsBase = {
	/** Button/service name shown to the recipient */
	ctaDisplayName: string
	/** Official client default is 10 minutes */
	codeExpirationMinutes?: number
}

/**
 * Official WhatsApp native-flow OTP options.
 * COPY_CODE is handled before Android app matching, so it does not require
 * supported apps. The other official modes require at least one target app.
 */
export type OtpMessageOptions =
	| (OtpMessageOptionsBase & {
			/** Delivery mode; omitted means the official ONE_TAP default */
			otpType?: 'ONE_TAP'
			/** Apps authorized to receive the code */
			supportedApps: OtpSupportedApp[]
	  })
	| (OtpMessageOptionsBase & {
			otpType: 'ZERO_TAP'
			/** Apps authorized to receive the code */
			supportedApps: OtpSupportedApp[]
	  })
	| (OtpMessageOptionsBase & {
			otpType: 'COPY_CODE'
			/** Optional; the official COPY_CODE path does not match Android apps */
			supportedApps?: OtpSupportedApp[]
	  })

/**
 * Row item in a list section
 */
export type ListRow = {
	/** Unique ID returned when selected */
	id: string
	/** Display title */
	title: string
	/** Optional description */
	description?: string
}

/**
 * Section in a native list message (uses ListRow with id)
 */
export type NativeListSection = {
	/** Section title */
	title: string
	/** Rows in this section */
	rows: ListRow[]
}

/**
 * Options for generating a list message
 */
export type ListMessageOptions = {
	/** Button text to open the list */
	buttonText: string
	/** Sections with selectable items */
	sections: NativeListSection[]
	/** Main text/body of the message */
	text: string
	/** Title shown in header */
	title?: string
	/** Footer text */
	footer?: string
}

/**
 * Options for generating a button message
 */
export type ButtonMessageOptions = {
	/** Array of buttons (2-3 recommended) */
	buttons: NativeButton[]
	/** Main text/body of the message */
	text: string
	/** Footer text (optional) */
	footer?: string
	/** Header title (optional, used if no media) */
	headerTitle?: string
	/** Header image (optional) */
	headerImage?: WAMediaUpload
	/** Header video (optional) */
	headerVideo?: WAMediaUpload
	/**
	 * @deprecated Retained for source compatibility. Native Flow buttons use
	 * protocol version 1 because current companion clients reject version 2.
	 */
	messageVersion?: number
}

/**
 * Single card in a carousel message
 */
export type CarouselCardInput = {
	/** Card title in header */
	title: string
	/** Card body text */
	body: string
	/** Card footer text (optional) */
	footer?: string
	/** Card image (optional) */
	image?: WAMediaUpload
	/** Card video (optional) */
	video?: WAMediaUpload
	/** Buttons for this card */
	buttons: NativeButton[]
}

/**
 * Options for generating a carousel message
 */
export type CarouselMessageOptions = {
	/** Cards in the carousel (2-10 recommended) */
	cards: CarouselCardInput[]
	/** Header title (displayed once above the carousel) */
	title?: string
	/** Main body text */
	text?: string
	/** Footer text */
	footer?: string
}

export type CarouselCard = {
	header: {
		title: string
		imageMessage?: {
			url: string
			mimetype: string
		}
		videoMessage?: {
			url: string
			mimetype: string
		}
		hasMediaAttachment: boolean
	}
	body: { text: string }
	footer?: { text: string }
	/**
	 * Native flow message (wire parity W4B 2.26.36.72, captured 2026-10-15).
	 * `messageVersion` and `messageParamsJson` are the captured defaults (3, "{}").
	 * `buttons[0].name = "galaxy_message"` carries the flow form; the JSON
	 * structure is in {@link FlowMessageParams} (Utils/flow-message.ts).
	 */
	nativeFlowMessage?: {
		buttons: Array<{
			name: string
			buttonParamsJson: string
		}>
		/** Proto field 2 (optional string). Captured: "{}". */
		messageParamsJson?: string
		/** Proto field 3 (optional int32). Captured: 3. */
		messageVersion?: number
	}
}

export type Carouselable = {
	carousel: {
		cards: CarouselCard[]
		messageVersion?: number
	}
}

// ========== Product List Message Types ==========

/**
 * Product reference in a product list
 * Uses the product ID from the WhatsApp Business catalog
 */
export type ProductItem = {
	/** Product ID from the catalog */
	productId: string
}

/**
 * Section containing products in a product list message
 */
export type ProductSection = {
	/** Section title */
	title: string
	/** Products in this section */
	products: ProductItem[]
}

/**
 * Header image configuration for product list
 * Can reference a product's image from the catalog
 */
export type ProductListHeaderImage = {
	/** Product ID whose image to use as header */
	productId: string
	/** Optional JPEG thumbnail */
	jpegThumbnail?: Buffer
}

/**
 * Options for generating a product list message (multi-product)
 * Allows sending multiple products from the catalog in a single message
 *
 * @example
 * ```typescript
 * const msg = generateProductListMessage({
 *   title: 'Our Best Sellers',
 *   description: 'Check out our most popular products!',
 *   buttonText: 'View Products',
 *   footerText: 'Tap to browse',
 *   businessOwnerJid: '5511999999999@s.whatsapp.net',
 *   productSections: [
 *     {
 *       title: 'Electronics',
 *       products: [
 *         { productId: 'prod_001' },
 *         { productId: 'prod_002' }
 *       ]
 *     },
 *     {
 *       title: 'Accessories',
 *       products: [
 *         { productId: 'prod_003' }
 *       ]
 *     }
 *   ],
 *   headerImage: { productId: 'prod_001' }
 * })
 * await sock.sendMessage(jid, msg)
 * ```
 */
export type ProductListMessageOptions = {
	/** Message title */
	title: string
	/** Message description/body text */
	description: string
	/** Button text to open the product list */
	buttonText: string
	/** Footer text (optional) */
	footerText?: string
	/** Business owner JID (the catalog owner) */
	businessOwnerJid: string
	/** Sections with products */
	productSections: ProductSection[]
	/** Header image configuration (optional) */
	headerImage?: ProductListHeaderImage
}

// ========== Album Message Types ==========

/**
 * Single media item in an album (image or video)
 * Each item can have its own caption, thumbnail, and metadata
 */
export type AlbumMediaItem =
	| ({
			image: WAMediaUpload
			caption?: string
			jpegThumbnail?: string
	  } & Mentionable &
			Contextable &
			WithDimensions)
	| ({
			video: WAMediaUpload
			caption?: string
			gifPlayback?: boolean
			jpegThumbnail?: string
			/** Duration in seconds */
			seconds?: number
	  } & Mentionable &
			Contextable &
			WithDimensions)

/**
 * Configuration for album message sending
 */
export type AlbumMessageOptions = {
	/** Array of media items (images/videos) - min 2, max 10 */
	medias: AlbumMediaItem[]
	/**
	 * Delay strategy between media sends
	 * - 'adaptive': Calculates delay based on media type (videos get 2x delay),
	 *   position in album, and random jitter (recommended)
	 * - number: Fixed delay in milliseconds
	 * @default 'adaptive'
	 */
	delay?: 'adaptive' | number
	/**
	 * Number of retry attempts for failed media items
	 * @default 3
	 */
	retryCount?: number
	/**
	 * Whether to continue sending remaining items if one fails
	 * @default true
	 */
	continueOnFailure?: boolean
}

/**
 * Result of a single media item send attempt
 */
export type AlbumMediaResult = {
	/** Index in the original medias array */
	index: number
	/** Whether this item was sent successfully */
	success: boolean
	/** The sent message (if successful) */
	message?: WAMessage
	/** Error details (if failed) */
	error?: Error
	/** Total number of attempts made (1 = success on first try, >1 = retries occurred) */
	retryAttempts: number
	/** Time taken to send this item in ms */
	latencyMs: number
}

/**
 * Complete result of album message sending
 */
export type AlbumSendResult = {
	/** Key of the album root message */
	albumKey: WAMessageKey
	/** Results for each media item */
	results: AlbumMediaResult[]
	/** Total number of items in the album */
	totalItems: number
	/** Number of items that were actually attempted (may be < totalItems if stoppedEarly) */
	attemptedItems: number
	/** Number of successfully sent items */
	successCount: number
	/** Number of failed items */
	failedCount: number
	/** Indices of failed items (for potential retry) */
	failedIndices: number[]
	/** Overall success (all items sent) */
	success: boolean
	/** Whether the send was interrupted early due to continueOnFailure=false */
	stoppedEarly: boolean
	/** Total time taken in ms */
	totalLatencyMs: number
}

// ========== Product Carousel Message Types ==========

/**
 * Single product card in a product carousel
 * References a product from WhatsApp Business catalog
 */
export type ProductCarouselCard = {
	/** Product retailer ID from the catalog */
	productId: string
}

/**
 * Options for generating a product carousel message
 * Uses products from WhatsApp Business catalog
 *
 * @example
 * ```typescript
 * await sock.sendMessage(jid, {
 *   productCarousel: {
 *     businessOwnerJid: '5511999999999@s.whatsapp.net',
 *     products: [
 *       { productId: 'iphone_15' },
 *       { productId: 'macbook_air' },
 *       { productId: 'apple_watch' }
 *     ]
 *   },
 *   body: 'Check out our featured products!'
 * })
 * ```
 */
export type ProductCarouselMessageOptions = {
	/** JID of the business owner (who owns the catalog) */
	businessOwnerJid: string
	/** Products to display (2-10 cards required) */
	products: ProductCarouselCard[]
	/** Body text for the message */
	body?: string
}

export type AnyRegularMessageContent = (
	| ({
			text: string
			linkPreview?: WAUrlInfo | null
	  } & Mentionable &
			Contextable &
			Editable &
			Partial<Buttonable> &
			Partial<Templatable> &
			Partial<Listable> &
			Partial<Carouselable>)
	| {
			/**
			 * Wire-ready interactive message. Constructed helpers such as
			 * `buildFlowMessage` and `simpleFlowForm` return this shape.
			 */
			interactiveMessage: proto.Message.IInteractiveMessage
	  }
	| AnyMediaMessageContent
	| { event: EventMessageOptions }
	| { eventResponse: EventResponseMessageOptions }
	| ({
			poll: PollMessageOptions
	  } & Mentionable &
			Contextable &
			Editable)
	| {
			contacts: {
				displayName?: string
				contacts: proto.Message.IContactMessage[]
			}
	  }
	| {
			location: WALocationMessage
	  }
	| { react: ReactionMessageOptions }
	| {
			channelComment: ChannelCommentMessageOptions
	  }
	| {
			buttonReply: ButtonReplyInfo
			type: 'template' | 'plain'
	  }
	| {
			groupInvite: GroupInviteInfo
	  }
	| {
			listReply: Omit<proto.Message.IListResponseMessage, 'contextInfo'>
	  }
	| {
			pin: WAMessageKey
			type: proto.PinInChat.Type
			/**
			 * 24 hours, 7 days, 30 days
			 */
			time?: 86400 | 604800 | 2592000
	  }
	| {
			product: WASendableProduct
			businessOwnerJid?: string
			body?: string
			footer?: string
	  }
	| {
			/**
			 * Shares the whole catalog as the app does today: its link (wa.me/c/<number>) in a
			 * text with an image preview, which the receiver shows with "View catalog".
			 */
			productCatalog: {
				/** The preview image. */
				catalogImage: WAMediaUpload
				/** The preview title. */
				title?: string
				/** The text before the link. */
				description?: string
				/** The catalog owner (a phone-number jid); ours when left out. */
				businessOwnerJid?: string
			}
	  }
	| {
			/**
			 * Native Flow Buttons - Modern button message format
			 * Reply-only sets with 1-16 options use the legacy reply envelope.
			 * Sets with 17-30 reply options are represented as a single-select list.
			 * Header media uses a direct interactiveMessage and supports up to 10 replies.
			 * CTA-only sets continue to use a direct interactiveMessage. Combining
			 * reply and CTA buttons is not interoperable with current Web clients.
			 *
			 * @example
			 * ```typescript
			 * await sock.sendMessage(jid, {
			 *   text: 'Choose an option:',
			 *   nativeButtons: [
			 *     { type: 'url', text: 'Visit Site', url: 'https://example.com' },
			 *     { type: 'copy', text: 'Copy Code', copyText: 'ABC123' },
			 *     { type: 'call', text: 'Contact Us', phoneNumber: '+5511999999999' }
			 *   ],
			 *   footer: 'Powered by InfiniteAPI'
			 * })
			 * ```
			 */
			nativeButtons: NativeButton[]
			text?: string
			footer?: string
			headerTitle?: string
			headerImage?: WAMediaUpload
			headerVideo?: WAMediaUpload
	  }
	| {
			/**
			 * Native Carousel Message - Multiple swipeable cards with buttons
			 *
			 * @example
			 * ```typescript
			 * await sock.sendMessage(jid, {
			 *   text: 'Our Products',
			 *   nativeCarousel: {
			 *     cards: [
			 *       { title: 'Item 1', body: 'Description', buttons: [...] },
			 *       { title: 'Item 2', body: 'Description', buttons: [...] }
			 *     ]
			 *   },
			 *   footer: 'Swipe for more'
			 * })
			 * ```
			 */
			nativeCarousel: {
				cards: CarouselCardInput[]
			}
			text?: string
			footer?: string
	  }
	| {
			/**
			 * Native PIX payment (WhatsApp Pay — the same as Clips → Payment → PIX).
			 * The engine builds a direct interactiveMessage.nativeFlowMessage with a single
			 * button: `payment_info` (no amount: static code, receives any value) or
			 * `review_and_pay` (with amount: a charge), carrying a `pix_static_code`.
			 *
			 * @example
			 * ```typescript
			 * await sock.sendMessage(jid, {
			 *   nativePix: { key: '+5515999999999', keyType: 'PHONE', merchantName: 'ACME', amount: 49.9, note: 'Order #123' }
			 * })
			 * ```
			 */
			nativePix: NativePixOptions
	  }
	| {
			/**
			 * Native WhatsApp OTP message.
			 * The body is the visible message (including the disposable code).
			 *
			 * @example
			 * ```typescript
			 * await sock.sendMessage(jid, {
			 *   text: '123456 is your verification code',
			 *   otp: {
			 *     otpType: 'ONE_TAP',
			 *     ctaDisplayName: 'Example App',
			 *     codeExpirationMinutes: 10,
			 *     supportedApps: [
			 *       { packageName: 'com.example.app', signatureHash: 'AB:CD:...' }
			 *     ]
			 *   }
			 * })
			 * ```
			 */
			otp: OtpMessageOptions
			/** Visible body containing the disposable code */
			text: string
			footer?: string
	  }
	| {
			/**
			 * Product Carousel Message - Swipeable product cards from WhatsApp Business catalog
			 * Requires: WhatsApp Business account with configured catalog
			 *
			 * @example
			 * ```typescript
			 * await sock.sendMessage(jid, {
			 *   productCarousel: {
			 *     businessOwnerJid: '5511999999999@s.whatsapp.net',
			 *     products: [
			 *       { productId: 'produto_001' },
			 *       { productId: 'produto_002' },
			 *       { productId: 'produto_003' }
			 *     ]
			 *   },
			 *   body: 'Confira nossos produtos em destaque!'
			 * })
			 * ```
			 */
			productCarousel: ProductCarouselMessageOptions
			body?: string
	  }
	| {
			/**
			 * Native List Message - Interactive list with sections
			 *
			 * @example
			 * ```typescript
			 * await sock.sendMessage(jid, {
			 *   text: 'Choose an option:',
			 *   title: 'Menu',
			 *   nativeList: {
			 *     buttonText: 'View Options',
			 *     sections: [
			 *       {
			 *         title: 'Category 1',
			 *         rows: [
			 *           { id: 'opt1', title: 'Option 1', description: 'Desc' },
			 *           { id: 'opt2', title: 'Option 2' }
			 *         ]
			 *       }
			 *     ]
			 *   },
			 *   footer: 'Select one'
			 * })
			 * ```
			 */
			nativeList: {
				buttonText: string
				sections: NativeListSection[]
			}
			text?: string
			title?: string
			footer?: string
	  }
	| {
			/**
			 * Album message - send multiple images/videos grouped together
			 * ⚠️ WARNING: Do NOT use with sendMessage() - use sendAlbumMessage() instead!
			 * sendMessage only relays the root message and won't send individual media items
			 * @internal Used internally by generateWAMessage
			 */
			album: AlbumMessageOptions
	  }
	| {
			/**
			 * Only the album root (`albumMessage`), sent with `sendMessage` under the
			 * caller's `messageId`. For callers that reserve each message id before
			 * transmitting: the items then go out one by one with `albumParentKey`
			 * set to the root's key. `sendAlbumMessage` does both in one call.
			 */
			albumRoot: { expectedImageCount: number; expectedVideoCount: number }
	  }
	| {
			/**
			 * Sticker Pack - Send a complete pack of stickers (3-30 stickers)
			 *
			 * The pack will appear in the recipient's sticker tray, similar to official sticker packs.
			 * All stickers are automatically converted to WebP format if needed.
			 *
			 * @example
			 * ```typescript
			 * import { readFileSync } from 'fs'
			 *
			 * await sock.sendMessage(jid, {
			 *   stickerPack: {
			 *     name: 'Emoji Pack',
			 *     publisher: 'InfiniteAPI',
			 *     description: 'Fun emoji stickers',
			 *     cover: readFileSync('./pack-cover.png'),
			 *     stickers: [
			 *       { data: readFileSync('./sticker1.webp'), emojis: ['😀'] },
			 *       { data: readFileSync('./sticker2.png'), emojis: ['😎', '🔥'] },
			 *       { data: { url: 'https://example.com/sticker3.webp' }, emojis: ['🎉'] }
			 *     ]
			 *   }
			 * })
			 * ```
			 *
			 * **Requirements:**
			 * - `fflate` package (installed automatically)
			 * - `sharp` package for image processing: `yarn add sharp`
			 *
			 * **Specifications (WhatsApp Official):**
			 * - Minimum 3 stickers, maximum 30 per pack
			 * - Recommended: 100KB per static sticker, 500KB per animated
			 * - WebP format (auto-converted from PNG/JPG/etc)
			 * - Best practice: All stickers either static OR animated, not mixed
			 */
			stickerPack: StickerPack
	  }
	| SharePhoneNumber
	| RequestPhoneNumber
) &
	ViewOnce

export type AnyMessageContent =
	| AnyRegularMessageContent
	| {
			forward: WAMessage
			force?: boolean
	  }
	| {
			/** Delete your message or anyone's message in a group (admin required) */
			delete: WAMessageKey
	  }
	| {
			disappearingMessagesInChat: boolean | number
	  }
	| {
			limitSharing: boolean
	  }

export type GroupMetadataParticipants = Pick<GroupMetadata, 'participants'>

type MinimalRelayOptions = {
	/** override the message ID with a custom provided string */
	messageId?: string
	/** should we use group metadata cache, or fetch afresh from the server; default assumed to be "true" */
	useCachedGroupMetadata?: boolean
}

export type MessageRelayOptions = MinimalRelayOptions & {
	/** Notifies the caller of the public canonical identity used for this direct send. */
	onResolvedRecipient?: (identity: {
		requestedJid: string
		canonicalJid: string
		wireJid: string
	}) => void | Promise<void>
	/** only send to a specific participant; used when a message decryption fails for a single user */
	participant?: { jid: string; count: number }
	/** additional attributes to add to the WA binary node */
	additionalAttributes?: { [_: string]: string }
	additionalNodes?: BinaryNode[]
	/** should we use the devices cache, or fetch afresh from the server; default assumed to be "true" */
	useUserDevicesCache?: boolean
	/** jid list of participants for status@broadcast */
	statusJidList?: string[]
	/**
	 * Live-location share window, in seconds. WhatsApp carries this metadata
	 * on every encrypted child (`<enc duration="…">`), not inside
	 * `LiveLocationMessage`.
	 */
	liveLocationDuration?: number
	/** Opt-in Meta AI prompt/thread controls. A direct `@bot` destination can omit `botJid`. */
	metaAi?: MetaAiPromptRequest
	/** Internal hook used by sendMessage to expose the generated thread metadata. */
	onMetaAiPrepared?: (metadata: WAMessageMetaAi) => void
}

export type MiscMessageGenerationOptions = MinimalRelayOptions & {
	/** Opt-in Meta AI prompt/thread controls. A direct `@bot` destination can omit `botJid`. */
	metaAi?: MetaAiPromptRequest
	/** Internal hook used by sendMessage to expose the generated thread metadata. */
	onMetaAiPrepared?: (metadata: WAMessageMetaAi) => void
	/** optional, if you want to manually set the timestamp of the message */
	timestamp?: Date
	/** the message you want to quote */
	quoted?: WAMessage
	/** disappearing messages settings */
	ephemeralExpiration?: number | string
	/** timeout for media upload to WA server */
	mediaUploadTimeoutMs?: number
	/** jid list of participants for status@broadcast */
	statusJidList?: string[]
	/** backgroundcolor for status */
	backgroundColor?: string
	/** font type for status */
	font?: number
	/** if it is broadcast */
	broadcast?: boolean
}
export type MessageGenerationOptionsFromContent = MiscMessageGenerationOptions & {
	userJid: string
	/**
	 * Author of our own quoted message as the quoted chat addresses us (our LID in
	 * LID-addressed chats). Resolved by `sendMessage`; falls back to `userJid`.
	 */
	quotedSelfJid?: string
}

export type WAMediaUploadFunction = (
	encFilePath: string,
	opts: {
		fileEncSha256B64: string
		mediaType: MediaType
		timeoutMs?: number
		/**
		 * When true, the upload uses the newsletter (channel) path map
		 * (e.g. `/newsletter/newsletter-image`) instead of the default
		 * `/mms/*` paths. Set by callers that build a message destined
		 * for a `@newsletter` JID.
		 */
		newsletter?: boolean
	}
) => Promise<{ mediaUrl: string; directPath: string; meta_hmac?: string; ts?: number; fbid?: number }>

export type MediaGenerationOptions = {
	logger?: ILogger
	mediaTypeOverride?: MediaType
	upload: WAMediaUploadFunction
	/** cache media so it does not have to be uploaded again */
	mediaCache?: CacheStore

	mediaUploadTimeoutMs?: number

	options?: RequestInit

	backgroundColor?: string

	font?: number
}
export type MessageContentGenerationOptions = MediaGenerationOptions & {
	getUrlInfo?: (text: string) => Promise<WAUrlInfo | undefined>
	getProfilePicUrl?: (jid: string, type: 'image' | 'preview') => Promise<string | undefined>
	getCallLink?: (type: 'audio' | 'video', event?: { startTime: number }) => Promise<string | undefined>
	jid?: string
}
export type MessageGenerationOptions = MessageContentGenerationOptions & MessageGenerationOptionsFromContent

/**
 * Type of message upsert
 * 1. notify => notify the user, this message was just received
 * 2. append => append the message to the chat history, no notification required
 */
export type MessageUpsertType = 'append' | 'notify'

/**
 * The engine's verdict on a REVOKE (`WAMessage.revokeAuthorization`), as the
 * app decides it: our own identities may revoke anything; an admin revoke
 * (stanza `edit="8"`) is valid only in a g.us, temp or interop.g.us group with a
 * wire key of `fromMe=false` naming the chat and a participant; any other revoke
 * by someone else never reaches a message of ours and must come from the
 * target's sender (PN/LID forms by known mapping), unless the target is a bot's
 * message.
 *
 * Every `authorized: true` basis but `claimed-author` was checked against our
 * identities, the keys, the mirror's recorded sender or the arriving target.
 * `claimed-author` was not: the engine had no stored target and relied on the
 * author the target key names, its `participant` or, when it names none (a
 * broadcast list), the revoke's own author (the participant of the revoke
 * stanza key, `update.key` in the REVOKE update). A consumer applies it only
 * when the author it stored for that message is that claimed author (PN and LID
 * forms of one user being equal by its own mapping); otherwise it drops it.
 */
export type RevokeAuthorization =
	| {
			authorized: true
			/** An admin revoke (`edit="8"`); recorded with the revoke's author as `message_revoked.admin_jid_row_id`. */
			admin: boolean
			/**
			 * Why it is accepted: `own-identity` (one of our identities revoked),
			 * `newsletter` (unchanged engine resolution), `admin` (a valid admin revoke),
			 * `one-to-one` (the target is the peer's message in a 1:1 chat, whose only
			 * other author is the peer), `target-sender` (the target's recorded sender, or
			 * at orphan replay the arriving target's author, is the revoke's author),
			 * `bot-target` (that recorded sender or arriving author is a bot user, whose
			 * messages need no sender check) or `claimed-author` (the target is not
			 * stored: the author the target key names is the revoke's author, or a bot
			 * user named by the wire key). A `claimed-author` REVOKE is emitted at once
			 * when the consumer's `getMessage` returns the original; otherwise it is
			 * queued as an orphan and, when the target arrives, decided again against
			 * its real author (`target-sender` or `bot-target`, or dropped).
			 */
			basis: 'own-identity' | 'newsletter' | 'admin' | 'one-to-one' | 'target-sender' | 'bot-target' | 'claimed-author'
	  }
	| {
			authorized: false
			/**
			 * `own-target-other-author`: another author's revoke resolves to a message
			 * of ours outside an admin revoke; `invalid-admin-revoke`: `edit="8"` outside
			 * a group or with a wire key that is not the app's admin form;
			 * `not-target-author`: the target's sender (or the author the target key
			 * names) is not the revoke's author; `unknown-target-author`: the target is
			 * not known and its key names no author.
			 */
			reason: 'own-target-other-author' | 'invalid-admin-revoke' | 'not-target-author' | 'unknown-target-author'
	  }

/** Context passed to `SocketConfig.admitMessage` for one inbound stanza. */
export type MessageAdmissionInfo = {
	/**
	 * `ready`: the message exactly as `messages.upsert` will carry it (message-secret
	 * comments/reactions already decrypted). `pending-envelope`: an encrypted
	 * comment/reaction whose parent is not known yet; the engine holds it in memory
	 * and, when the parent arrives, admits the decrypted child again with the same
	 * key as `ready` before emitting it. Store both; let `ready` supersede.
	 */
	phase: 'ready' | 'pending-envelope'
	/** the `messages.upsert` type the message will be emitted with */
	type: MessageUpsertType
	/** stanza `id` attribute */
	stanzaId: string
	/** true when the stanza came from the offline queue */
	offline: boolean
	/** decode category (`'peer'` for peer messages) */
	category?: string
	/** receipt that follows admission; `undefined` for newsletters, which only get the transport ACK */
	receiptType?: 'delivery' | 'sender' | 'peer_msg' | 'inactive'
}

export type MessageUserReceipt = proto.IUserReceipt

export type WAMessageUpdate = { update: Partial<WAMessage>; key: WAMessageKey }

export type WAMessageCursor = { before: WAMessageKey | undefined } | { after: WAMessageKey | undefined }

export type MessageUserReceiptUpdate = { key: WAMessageKey; receipt: MessageUserReceipt }

export type MediaDecryptionKeyInfo = {
	iv: Uint8Array
	cipherKey: Uint8Array
	macKey?: Uint8Array
}

export type MinimalMessage = Pick<WAMessage, 'key' | 'messageTimestamp'>
