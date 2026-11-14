import { Boom } from '@hapi/boom'
import { randomBytes } from 'crypto'
import { type Transform } from 'stream'
import { proto } from '../../WAProto/index.js'
import {
	CALL_AUDIO_PREFIX,
	CALL_VIDEO_PREFIX,
	MEDIA_KEYS,
	type MediaType,
	URL_REGEX,
	WA_DEFAULT_EPHEMERAL
} from '../Defaults'
import type {
	AnyMediaMessageContent,
	AnyMessageContent,
	ButtonMessageOptions,
	CarouselMessageOptions,
	DownloadableMessage,
	ListMessageOptions,
	MessageContentGenerationOptions,
	MessageGenerationOptions,
	MessageGenerationOptionsFromContent,
	MessageUserReceipt,
	MessageWithContextInfo,
	NativeButton,
	NativeFlowButton,
	NativePixOptions,
	OtpMessageOptions,
	ProductCarouselMessageOptions,
	ProductListMessageOptions,
	WAMediaUpload,
	WAMessage,
	WAMessageContent,
	WAMessageKey,
	WATextMessage
} from '../Types'
import { WAMessageStatus, WAProto } from '../Types'
import {
	isAnyLidUser,
	isJidGroup,
	isJidNewsletter,
	isJidStatusBroadcast,
	jidDecode,
	jidNormalizedUser
} from '../WABinary'
import { sha256 } from './crypto'
import { generateMessageIDV2, getKeyAuthor, unixTimestampSeconds } from './generics'
import type { ILogger } from './logger'
import {
	assertMessageSecret,
	deriveMessageSecretKey,
	encryptEventResponse,
	encryptWithMessageSecretKey
} from './message-secret-envelope'
import {
	downloadContentFromMessage,
	downloadPlainContent,
	encryptedStream,
	extractImageThumb,
	generateThumbnail,
	getAudioDuration,
	getAudioWaveform,
	getHttpStream,
	getRawMediaUploadData,
	getStream,
	type MediaDownloadOptions,
	removeTmpFiles,
	toBuffer
} from './messages-media'
import { shouldIncludeReportingToken } from './reporting-utils'
import { prepareStickerPackMessage } from './sticker-pack.js'

/**
 * Loose runtime views of the legacy interactive payloads. The generator accepts
 * a few aliases beyond the declared `Buttonable`/`Templatable`/`Listable`/
 * `Carouselable` shapes (e.g. `displayText`/`text` on buttons, `id` on rows).
 */
type LegacyButtonsInput = {
	text?: string
	footerText?: string
	headerType?: proto.Message.ButtonsMessage.HeaderType
	buttons: Array<{
		buttonId?: string
		buttonText?: { displayText?: string }
		displayText?: string
		text?: string
		type?: proto.Message.ButtonsMessage.Button.Type
	}>
}

type LegacyMediaButtonsInput = Omit<LegacyButtonsInput, 'headerType'> & {
	image?: WAMediaUpload
	video?: WAMediaUpload
	caption?: string
	jpegThumbnail?: string
	mimetype?: string
	gifPlayback?: boolean
	ptv?: boolean
}

type LegacyTemplateInput = {
	text?: string
	footer?: string
	templateButtons: Array<{
		index?: number
		quickReplyButton?: proto.HydratedTemplateButton.IHydratedQuickReplyButton
		urlButton?: proto.HydratedTemplateButton.IHydratedURLButton
		callButton?: proto.HydratedTemplateButton.IHydratedCallButton
	}>
}

type LegacyListInput = {
	text?: string
	title?: string
	buttonText?: string
	footerText?: string
	sections: Array<{
		title: string
		rows: Array<{ id?: string; rowId?: string; title: string; description?: string }>
	}>
}

type LegacyCarouselInput = {
	text?: string
	carousel: {
		header?: proto.Message.InteractiveMessage.IHeader
		title?: string
		description?: string
		footer?: string
		cards: Array<Pick<proto.Message.IInteractiveMessage, 'header' | 'body' | 'footer' | 'nativeFlowMessage'>>
		messageVersion?: number
	}
}

/** Any inner message proto that may carry a `contextInfo` */
type MessageWithContextInfoShape = { contextInfo?: proto.IContextInfo | null }

type ExtractByKey<T, K extends PropertyKey> = T extends Record<K, unknown> ? T : never
type RequireKey<T, K extends keyof T> = T & {
	[P in K]-?: Exclude<T[P], null | undefined>
}

type WithKey<T, K extends PropertyKey> = T extends unknown ? (K extends keyof T ? RequireKey<T, K> : never) : never

type MediaUploadData = {
	media: WAMediaUpload
	caption?: string
	ptt?: boolean
	ptv?: boolean
	seconds?: number
	gifPlayback?: boolean
	fileName?: string
	jpegThumbnail?: string
	mimetype?: string
	width?: number
	height?: number
	waveform?: Uint8Array
	backgroundArgb?: number
}

const MIMETYPE_MAP: { [T in MediaType]?: string } = {
	image: 'image/jpeg',
	video: 'video/mp4',
	document: 'application/pdf',
	audio: 'audio/ogg; codecs=opus',
	sticker: 'image/webp',
	'product-catalog-image': 'image/jpeg'
}

const MessageTypeProto = {
	image: WAProto.Message.ImageMessage,
	video: WAProto.Message.VideoMessage,
	audio: WAProto.Message.AudioMessage,
	sticker: WAProto.Message.StickerMessage,
	document: WAProto.Message.DocumentMessage
} as const

const eventResponseType = (response: string) => {
	switch (response) {
		case 'going':
			return proto.Message.EventResponseMessage.EventResponseType.GOING
		case 'not_going':
			return proto.Message.EventResponseMessage.EventResponseType.NOT_GOING
		case 'maybe':
			return proto.Message.EventResponseMessage.EventResponseType.MAYBE
	}
}

const rawUserFromJid = (jid: string | null | undefined, fieldName: string): string => {
	const normalized = jid ? jidNormalizedUser(jid) : undefined
	const raw = normalized?.split('@')[0]
	if (!raw) {
		throw new Boom(`${fieldName} is required to derive the encrypted envelope key`, { statusCode: 400 })
	}

	return raw
}

/**
 * Uses a regex to test whether the string contains a URL, and returns the URL if it does.
 * @param text eg. hello https://google.com
 * @returns the URL, eg. https://google.com
 */
export const extractUrlFromText = (text: string) => text.match(URL_REGEX)?.[0]

export const generateLinkPreviewIfRequired = async (
	text: string,
	getUrlInfo: MessageGenerationOptions['getUrlInfo'],
	logger: MessageGenerationOptions['logger']
) => {
	const url = extractUrlFromText(text)
	if (!!getUrlInfo && url) {
		try {
			const urlInfo = await getUrlInfo(url)
			return urlInfo
		} catch (error) {
			// ignore if fails
			logger?.warn({ trace: (error as Error).stack }, 'url generation failed')
		}
	}
}

const assertColor = async (color: number | string) => {
	let assertedColor
	if (typeof color === 'number') {
		assertedColor = color > 0 ? color : 0xffffffff + Number(color) + 1
		// Missing `return` here used to silently produce `undefined` for any
		// numeric input (audit UTL-02). Numeric callers (`backgroundArgb`,
		// status text color) all ended up with `undefined` argb downstream.
		return assertedColor
	} else {
		let hex = color.trim().replace('#', '')
		if (hex.length <= 6) {
			hex = 'FF' + hex.padStart(6, '0')
		}

		assertedColor = parseInt(hex, 16)
		return assertedColor
	}
}

export const prepareWAMessageMedia = async (
	message: AnyMediaMessageContent,
	options: MessageContentGenerationOptions
) => {
	const logger = options.logger

	let mediaType: (typeof MEDIA_KEYS)[number] | undefined
	for (const key of MEDIA_KEYS) {
		// Skip boolean flags. After NEWSLETTER_MEDIA_PATH_MAP and the
		// missing-keys cleanup landed in this PR, MEDIA_KEYS now also
		// includes `'ptt'` and `'gif'` — both of which appear in caller
		// payloads as `{ audio: Buffer, ptt: true }` and
		// `{ video: Buffer, gif: true }`. Without the type guard the loop
		// would overwrite `mediaType` with the flag name and then try to
		// upload `true` as media, breaking every voice note and animated
		// GIF send. The guard makes the loop pick the real payload key
		// regardless of iteration order.
		if (key in message && typeof (message as Record<string, unknown>)[key] !== 'boolean') {
			mediaType = key
		}
	}

	if (!mediaType) {
		throw new Boom('Invalid media type', { statusCode: 400 })
	}

	const uploadData: MediaUploadData = {
		...message,
		media: (message as Record<string, unknown>)[mediaType] as MediaUploadData['media']
	}
	delete (uploadData as Record<string, unknown>)[mediaType]
	// check if cacheable + generate cache key
	const cacheableKey =
		typeof uploadData.media === 'object' &&
		'url' in uploadData.media &&
		!!uploadData.media.url &&
		!!options.mediaCache &&
		mediaType + ':' + uploadData.media.url.toString()

	if (mediaType === 'document' && !uploadData.fileName) {
		uploadData.fileName = 'file'
	}

	if (!uploadData.mimetype) {
		uploadData.mimetype = MIMETYPE_MAP[mediaType]
	}

	if (cacheableKey) {
		const mediaBuff = await options.mediaCache?.get<Buffer>(cacheableKey)
		if (mediaBuff) {
			logger?.debug({ cacheableKey }, 'got media cache hit')

			const obj = proto.Message.decode(mediaBuff)
			const key = `${mediaType}Message`

			const mediaMsg = obj[key as keyof proto.Message]
			if (mediaMsg) {
				Object.assign(mediaMsg, { ...uploadData, media: undefined })
			}

			return obj
		}
	}

	const isNewsletter = !!options.jid && isJidNewsletter(options.jid)
	if (isNewsletter) {
		logger?.info({ key: cacheableKey }, 'Preparing raw media for newsletter')
		const { filePath, fileSha256, fileLength } = await getRawMediaUploadData(
			uploadData.media,
			options.mediaTypeOverride || mediaType,
			logger
		)

		const fileSha256B64 = fileSha256.toString('base64')
		const { mediaUrl, directPath } = await options
			.upload(filePath, {
				fileEncSha256B64: fileSha256B64,
				mediaType: mediaType,
				timeoutMs: options.mediaUploadTimeoutMs,
				// Route through NEWSLETTER_MEDIA_PATH_MAP so the upload goes to
				// `/newsletter/newsletter-<type>` instead of `/mms/<type>`.
				// Server-side routing enforces this — a newsletter message that
				// references a `/mms/*` upload is rejected with ACK 479 and the
				// media never becomes visible to subscribers.
				newsletter: true
			})
			// A failed upload must not leave the raw media behind (audit G-03).
			.finally(() => removeTmpFiles([filePath], logger))

		const obj = WAProto.Message.fromObject({
			// todo: add more support here
			[`${mediaType}Message`]: MessageTypeProto[mediaType as keyof typeof MessageTypeProto].fromObject({
				url: mediaUrl,
				directPath,
				fileSha256,
				fileLength,
				...uploadData,
				media: undefined
			})
		})

		if (uploadData.ptv) {
			obj.ptvMessage = obj.videoMessage
			delete obj.videoMessage
		}

		if (obj.stickerMessage) {
			obj.stickerMessage.stickerSentTs = Date.now()
		}

		if (cacheableKey) {
			logger?.debug({ cacheableKey }, 'set cache')
			await options.mediaCache?.set(cacheableKey, WAProto.Message.encode(obj).finish())
		}

		return obj
	}

	const requiresDurationComputation = mediaType === 'audio' && typeof uploadData.seconds === 'undefined'
	const requiresThumbnailComputation =
		(mediaType === 'image' || mediaType === 'video') && typeof uploadData['jpegThumbnail'] === 'undefined'
	// WhatsApp PTT waveforms are 64 unsigned bytes (0-100 each). When the caller
	// provides a malformed waveform (wrong length or out-of-range values), we
	// regenerate it from the original audio instead of sending bogus metadata.
	const isValidWaveform = (w: unknown): boolean => {
		if (!(w instanceof Uint8Array) || w.length !== 64) return false
		for (let i = 0; i < 64; i++) {
			const v = w[i]!
			if (v > 100) return false
		}

		return true
	}

	const requiresWaveformProcessing =
		mediaType === 'audio' &&
		uploadData.ptt === true &&
		(typeof uploadData.waveform === 'undefined' || !isValidWaveform(uploadData.waveform))
	const requiresAudioBackground = options.backgroundColor && mediaType === 'audio' && uploadData.ptt === true
	const requiresOriginalForSomeProcessing =
		requiresDurationComputation || requiresThumbnailComputation || requiresWaveformProcessing
	const { mediaKey, encFilePath, originalFilePath, fileEncSha256, fileSha256, fileLength } = await encryptedStream(
		uploadData.media,
		options.mediaTypeOverride || mediaType,
		{
			logger,
			saveOriginalFileIfRequired: requiresOriginalForSomeProcessing,
			opts: options.options
		}
	)

	const fileEncSha256B64 = fileEncSha256.toString('base64')
	const [{ mediaUrl, directPath }] = await Promise.all([
		(async () => {
			const result = await options.upload(encFilePath, {
				fileEncSha256B64,
				mediaType,
				timeoutMs: options.mediaUploadTimeoutMs
			})
			logger?.debug({ mediaType, cacheableKey }, 'uploaded media')
			return result
		})(),
		(async () => {
			try {
				if (
					(requiresThumbnailComputation || requiresDurationComputation || requiresWaveformProcessing) &&
					!originalFilePath
				) {
					throw new Boom('Missing file path for processing')
				}

				const filePath = originalFilePath!

				if (requiresThumbnailComputation) {
					const { thumbnail, originalImageDimensions } = await generateThumbnail(
						filePath,
						mediaType as 'image' | 'video',
						options
					)
					uploadData.jpegThumbnail = thumbnail
					if (!uploadData.width && originalImageDimensions) {
						uploadData.width = originalImageDimensions.width
						uploadData.height = originalImageDimensions.height
						logger?.debug('set dimensions')
					}

					logger?.debug('generated thumbnail')
				}

				if (requiresDurationComputation) {
					uploadData.seconds = await getAudioDuration(filePath)
					logger?.debug('computed audio duration')
				}

				if (requiresWaveformProcessing) {
					uploadData.waveform = await getAudioWaveform(filePath, logger)
					logger?.debug('processed waveform')
				}

				if (requiresAudioBackground) {
					uploadData.backgroundArgb = await assertColor(options.backgroundColor!)
					logger?.debug('computed backgroundColor audio status')
				}
			} catch (error) {
				logger?.warn({ trace: error instanceof Error ? error.stack : String(error) }, 'failed to obtain extra info')
			}
		})()
	]).finally(async () => {
		await removeTmpFiles([encFilePath, originalFilePath], logger)
		logger?.debug('removed tmp files')
	})

	const obj = WAProto.Message.fromObject({
		[`${mediaType}Message`]: MessageTypeProto[mediaType as keyof typeof MessageTypeProto].fromObject({
			url: mediaUrl,
			directPath,
			mediaKey,
			fileEncSha256,
			fileSha256,
			fileLength,
			mediaKeyTimestamp: unixTimestampSeconds(),
			...uploadData,
			media: undefined
		})
	})

	if (uploadData.ptv) {
		obj.ptvMessage = obj.videoMessage
		delete obj.videoMessage
	}

	if (cacheableKey) {
		logger?.debug({ cacheableKey }, 'set cache')
		await options.mediaCache?.set(cacheableKey, WAProto.Message.encode(obj).finish())
	}

	return obj
}

/** Timers the app offers for disappearing messages (AB 19232 default); others are dropped by the receiver. */
export const DISAPPEARING_MESSAGE_DURATIONS = [0, 86400, 604800, 7776000] as const

/**
 * The disappearing-messages setting of a chat. With `chatJid` it is built as the
 * app sends it in a chat (`X/C175717oa.java:105-133`): the protocol message
 * itself, keyed to the chat, with a `disappearingMode` saying who changed it
 * (`CHAT_SETTING` by us when turned on, `UNKNOWN` when turned off). Without
 * `chatJid` the previous shape is kept for existing callers.
 */
export const prepareDisappearingMessageSettingContent = (ephemeralExpiration?: number, chatJid?: string) => {
	ephemeralExpiration = ephemeralExpiration || 0
	if (chatJid) {
		return WAProto.Message.fromObject({
			protocolMessage: {
				key: { remoteJid: chatJid, fromMe: true },
				type: WAProto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING,
				ephemeralExpiration,
				disappearingMode:
					ephemeralExpiration > 0
						? { trigger: WAProto.DisappearingMode.Trigger.CHAT_SETTING, initiatedByMe: true }
						: { trigger: WAProto.DisappearingMode.Trigger.UNKNOWN }
			}
		})
	}

	const content: WAMessageContent = {
		ephemeralMessage: {
			message: {
				protocolMessage: {
					type: WAProto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING,
					ephemeralExpiration
				}
			}
		}
	}
	return WAProto.Message.fromObject(content)
}

/**
 * Generate forwarded message content like WA does
 * @param message the message to forward
 * @param options.forceForward will show the message as forwarded even if it is from you
 */
/** Content types whose payload is bound to a per-message secret (votes, RSVPs). */
const FORWARD_SECRET_CONTENT_TYPES = new Set<keyof proto.IMessage>([
	'pollCreationMessage',
	'pollCreationMessageV2',
	'pollCreationMessageV3',
	'pollCreationMessageV5',
	'pollCreationMessageV6',
	'eventMessage'
])

export const generateForwardMessageContent = (message: WAMessage, forceForward?: boolean) => {
	let content = message.message
	if (!content) {
		throw new Boom('no content in message', { statusCode: 400 })
	}

	// hacky copy
	content = normalizeMessageContent(content)
	if (!content) {
		throw new Boom('no content in message', { statusCode: 400 })
	}

	content = proto.Message.decode(proto.Message.encode(content).finish())

	// A forward is a new message: the original's messageContextInfo (its message
	// secret, device list metadata, reporting token) belongs to the original and
	// is never relayed. Decoding returns fields in field-number order, so the
	// content node must be found by type, not by position: messageContextInfo
	// (field 35) precedes ptvMessage, pollCreationMessageV3, eventMessage, …
	delete content.messageContextInfo
	let key = getContentType(content)
	if (!key) {
		throw new Boom('unable to determine message content type', { statusCode: 400 })
	}

	if (FORWARD_SECRET_CONTENT_TYPES.has(key)) {
		content.messageContextInfo = { messageSecret: randomBytes(32) }
	}

	let score = (content?.[key] as { contextInfo: proto.IContextInfo })?.contextInfo?.forwardingScore || 0
	score += message.key.fromMe && !forceForward ? 0 : 1
	if (key === 'conversation') {
		content.extendedTextMessage = { text: content[key] }
		delete content.conversation

		key = 'extendedTextMessage'
	}

	const key_ = content?.[key] as { contextInfo: proto.IContextInfo }
	if (score > 0) {
		key_.contextInfo = { forwardingScore: score, isForwarded: true }
	} else {
		key_.contextInfo = {}
	}

	return content
}

export const hasNonNullishProperty = <K extends PropertyKey>(
	message: AnyMessageContent,
	key: K
): message is ExtractByKey<AnyMessageContent, K> => {
	return (
		typeof message === 'object' &&
		message !== null &&
		key in message &&
		(message as Record<PropertyKey, unknown>)[key] !== null &&
		(message as Record<PropertyKey, unknown>)[key] !== undefined
	)
}

// ========== Native Flow Button Utilities ==========

/**
 * Validates that a string is not empty or whitespace-only
 */
const validateNonEmptyString = (value: unknown, fieldName: string): void => {
	if (typeof value !== 'string' || value.trim().length === 0) {
		throw new Boom(`Button ${fieldName} is required and cannot be empty`, { statusCode: 400 })
	}
}

/**
 * Validates the fields required by each native button type.
 */
const validateNativeButton = (button: NativeButton): void => {
	if (!button || typeof button !== 'object') {
		throw new Boom('Invalid native button', { statusCode: 400 })
	}

	validateNonEmptyString(button.text, 'text')

	switch (button.type) {
		case 'url':
			validateNonEmptyString(button.url, 'url')
			return
		case 'copy':
			validateNonEmptyString(button.copyText, 'copyText')
			return
		case 'reply':
			validateNonEmptyString(button.id, 'id')
			return
		case 'call':
			validateNonEmptyString(button.phoneNumber, 'phoneNumber')
			return
		default:
			throw new Boom('Invalid button type', { statusCode: 400 })
	}
}

/** Converts a validated NativeButton to the WhatsApp Native Flow format. */
export const formatNativeFlowButton = (button: NativeButton): NativeFlowButton => {
	validateNativeButton(button)

	switch (button.type) {
		case 'url':
			return {
				name: 'cta_url',
				buttonParamsJson: JSON.stringify({
					display_text: button.text,
					url: button.url,
					merchant_url: button.merchantUrl || button.url
				})
			}
		case 'copy':
			return {
				name: 'cta_copy',
				buttonParamsJson: JSON.stringify({ display_text: button.text, copy_code: button.copyText })
			}
		case 'reply':
			return {
				name: 'quick_reply',
				buttonParamsJson: JSON.stringify({ display_text: button.text, id: button.id })
			}
		case 'call':
			return {
				name: 'cta_call',
				buttonParamsJson: JSON.stringify({ display_text: button.text, phone_number: button.phoneNumber })
			}
	}
}

const PIX_AMOUNT_OFFSET = 100
/** Generates an 11-char reference_id for a PIX payment (like the WhatsApp app). */
const generatePixReferenceId = (): string => randomBytes(8).toString('hex').slice(0, 11).toUpperCase()

/**
 * Builds the WhatsApp Pay PIX interactiveMessage (nativeFlowMessage). Captured live
 * from the app (Clips → Payment → PIX): without amount => `payment_info` (static code
 * with a zeroed order block, receives any value); with amount => `review_and_pay`
 * (a charge, with additional_note and no order block). Carries a `pix_static_code`.
 */
export const buildNativePixInteractive = (pix: NativePixOptions) => {
	if (!pix || typeof pix !== 'object') throw new Boom('nativePix must be an object', { statusCode: 400 })
	if (!pix.key || typeof pix.key !== 'string') throw new Boom('nativePix.key is required', { statusCode: 400 })
	if (!pix.keyType) throw new Boom('nativePix.keyType is required', { statusCode: 400 })
	if (!pix.merchantName || typeof pix.merchantName !== 'string')
		throw new Boom('nativePix.merchantName is required', { statusCode: 400 })
	const hasAmount = typeof pix.amount === 'number' && pix.amount > 0
	const cents = hasAmount ? Math.round((pix.amount as number) * PIX_AMOUNT_OFFSET) : 0
	const pixStaticCode = { merchant_name: pix.merchantName, key: pix.key, key_type: pix.keyType, flow_type: 'NATIVE' }
	const base = {
		currency: 'BRL',
		total_amount: { value: cents, offset: PIX_AMOUNT_OFFSET },
		reference_id: pix.referenceId || generatePixReferenceId(),
		type: 'physical-goods'
	}
	const params = hasAmount
		? {
				...base,
				payment_settings: [{ type: 'pix_static_code', pix_static_code: pixStaticCode }],
				...(pix.note ? { additional_note: pix.note } : {}),
				share_payment_status: false,
				is_soft_deleted: false
			}
		: {
				...base,
				order: {
					status: 'pending',
					subtotal: { value: 0, offset: PIX_AMOUNT_OFFSET },
					order_type: 'ORDER',
					items: [
						{
							name: '',
							amount: { value: 0, offset: PIX_AMOUNT_OFFSET },
							quantity: 0,
							sale_amount: { value: 0, offset: PIX_AMOUNT_OFFSET }
						}
					]
				},
				payment_settings: [{ type: 'pix_static_code', pix_static_code: pixStaticCode }],
				share_payment_status: false,
				is_soft_deleted: false,
				referral: 'chat_attachment'
			}
	const name = hasAmount ? 'review_and_pay' : 'payment_info'
	return { nativeFlowMessage: { buttons: [{ name, buttonParamsJson: JSON.stringify(params) }] } }
}

const prepareNativeButtonHeader = async (
	{ headerTitle, headerImage, headerVideo }: Pick<ButtonMessageOptions, 'headerTitle' | 'headerImage' | 'headerVideo'>,
	mediaOptions?: MessageContentGenerationOptions
): Promise<proto.Message.InteractiveMessage.IHeader> => {
	if (headerImage && headerVideo) {
		throw new Boom('Cannot have both headerImage and headerVideo. Choose one.', { statusCode: 400 })
	}

	const hasMedia = !!(headerImage || headerVideo)
	const header: proto.Message.InteractiveMessage.IHeader = {
		title: hasMedia ? '' : headerTitle || '',
		hasMediaAttachment: hasMedia
	}

	if (hasMedia) {
		if (!mediaOptions) {
			throw new Boom('mediaOptions required for processing header media', { statusCode: 400 })
		}

		if (headerImage) {
			const { imageMessage } = await prepareWAMessageMedia({ image: headerImage }, mediaOptions)
			header.imageMessage = imageMessage
		} else if (headerVideo) {
			const { videoMessage } = await prepareWAMessageMedia({ video: headerVideo }, mediaOptions)
			header.videoMessage = videoMessage
		}
	}

	return header
}

const validateRequiredOtpField = (value: unknown, fieldName: string): void => {
	if (typeof value !== 'string' || value.trim().length === 0) {
		throw new Boom(`${fieldName} is required and cannot be empty`, { statusCode: 400 })
	}
}

const OTP_CONFLICTING_FIELDS = [
	'nativeButtons',
	'buttons',
	'image',
	'video',
	'document',
	'sticker',
	'audio',
	'ptv',
	'caption',
	'poll',
	'location',
	'contacts',
	'react',
	'event',
	'product',
	'nativeCarousel',
	'nativeList',
	'productCarousel',
	'productList'
] as const

const validateOtpMessage = (otp: OtpMessageOptions): void => {
	if (!otp || typeof otp !== 'object') {
		throw new Boom('otp must be an object', { statusCode: 400 })
	}

	validateRequiredOtpField(otp.ctaDisplayName, 'otp.ctaDisplayName')

	const allowedTypes = new Set(['ONE_TAP', 'ZERO_TAP', 'COPY_CODE'])
	const otpType = otp.otpType || 'ONE_TAP'
	if (!allowedTypes.has(otpType)) {
		throw new Boom('otp.otpType must be ONE_TAP, ZERO_TAP or COPY_CODE', { statusCode: 400 })
	}

	if (
		otp.codeExpirationMinutes !== undefined &&
		(!Number.isSafeInteger(otp.codeExpirationMinutes) || otp.codeExpirationMinutes <= 0)
	) {
		throw new Boom('otp.codeExpirationMinutes must be a positive integer', { statusCode: 400 })
	}

	if (otp.supportedApps !== undefined && !Array.isArray(otp.supportedApps)) {
		throw new Boom('otp.supportedApps must be an array', { statusCode: 400 })
	}

	const supportedApps = otp.supportedApps || []
	if (otpType !== 'COPY_CODE' && supportedApps.length === 0) {
		throw new Boom('otp.supportedApps requires at least one Android app', { statusCode: 400 })
	}

	for (const [index, app] of supportedApps.entries()) {
		if (!app || typeof app !== 'object') {
			throw new Boom(`otp.supportedApps[${index}] must be an object`, { statusCode: 400 })
		}

		validateRequiredOtpField(app.packageName, `otp.supportedApps[${index}].packageName`)
		validateRequiredOtpField(app.signatureHash, `otp.supportedApps[${index}].signatureHash`)
	}
}

/**
 * Generates the official native-flow OTP envelope.
 *
 * APK evidence (WhatsApp/W4B 2.26.37.6):
 * - IncomingOtpMessageHandler selects a native-flow button whose name is "otp"
 *   and parses that button's params JSON.
 * - Params contain otp_type, cta_display_name, code_expiration_minutes and
 *   supported_apps. The visible disposable code remains in the message body.
 */
export const generateOtpMessage = (options: {
	otp: OtpMessageOptions
	text: string
	footer?: string
}): WAMessageContent => {
	const { otp, text, footer } = options

	if (!otp || typeof otp !== 'object') {
		throw new Boom('otp is required', { statusCode: 400 })
	}

	validateRequiredOtpField(text, 'text')
	validateOtpMessage(otp)

	const supportedApps = otp.supportedApps || []
	const officialParams = {
		otp_type: otp.otpType || 'ONE_TAP',
		cta_display_name: otp.ctaDisplayName,
		...(otp.codeExpirationMinutes === undefined ? {} : { code_expiration_minutes: otp.codeExpirationMinutes }),
		...(supportedApps.length
			? {
					supported_apps: supportedApps.map(app => ({
						package_name: app.packageName,
						signature_hash: app.signatureHash
					}))
				}
			: {})
	}

	return {
		interactiveMessage: {
			body: { text },
			footer: footer ? { text: footer } : undefined,
			nativeFlowMessage: {
				buttons: [
					{
						name: 'otp',
						buttonParamsJson: JSON.stringify(officialParams)
					}
				],
				messageParamsJson: JSON.stringify({}),
				messageVersion: 1
			}
		}
	}
}

/**
 * Generates a button message using Native Flow at the protobuf root.
 * The direct interactiveMessage envelope is understood by current companion clients.
 *
 * @example
 * ```typescript
 * const msg = await generateButtonMessage({
 *   buttons: [
 *     { type: 'url', text: 'Visit Site', url: 'https://example.com' },
 *     { type: 'copy', text: 'Copy Code', copyText: 'ABC123' },
 *     { type: 'reply', text: 'Contact Support', id: 'btn_support' }
 *   ],
 *   text: 'Choose an option:',
 *   footer: 'Powered by InfiniteAPI'
 * }, options)
 * await sock.sendMessage(jid, msg)
 * ```
 */
export const generateButtonMessage = async (
	options: ButtonMessageOptions,
	mediaOptions?: MessageContentGenerationOptions
): Promise<WAMessageContent> => {
	const { buttons, text, footer, headerTitle, headerImage, headerVideo } = options

	if (!buttons || buttons.length === 0) {
		throw new Boom('At least one button is required', { statusCode: 400 })
	}

	if (buttons.length > 3) {
		throw new Boom('Maximum 3 buttons allowed', { statusCode: 400 })
	}

	// Format buttons to Native Flow format
	const formattedButtons = buttons.map(formatNativeFlowButton)
	const header = await prepareNativeButtonHeader({ headerTitle, headerImage, headerVideo }, mediaOptions)

	// Build the interactive message (used for CTA buttons: url, copy, call)
	const interactiveMessage: proto.Message.IInteractiveMessage = {
		body: { text: text || '' },
		footer: footer ? { text: footer } : undefined,
		header,
		nativeFlowMessage: {
			buttons: formattedButtons,
			messageParamsJson: JSON.stringify({}),
			messageVersion: 1
		}
	}

	return {
		interactiveMessage
	}
}

/**
 * Generates a carousel message with multiple cards, each with their own buttons
 * Uses viewOnceMessage wrapper for better iOS/Android compatibility
 *
 * @example
 * ```typescript
 * const msg = await generateCarouselMessage({
 *   cards: [
 *     {
 *       title: 'Product 1',
 *       body: 'Amazing product description',
 *       footer: '$99.00',
 *       buttons: [
 *         { type: 'url', text: 'Buy Now', url: 'https://shop.com/item1' }
 *       ]
 *     },
 *     {
 *       title: 'Product 2',
 *       body: 'Another great product',
 *       footer: '$149.00',
 *       buttons: [
 *         { type: 'url', text: 'Buy Now', url: 'https://shop.com/item2' }
 *       ]
 *     }
 *   ],
 *   text: 'Check out our products!',
 *   footer: 'Swipe to see more'
 * }, options)
 * await sock.sendMessage(jid, msg)
 * ```
 */
export const generateCarouselMessage = async (
	options: CarouselMessageOptions,
	mediaOptions?: MessageContentGenerationOptions
): Promise<WAMessageContent> => {
	const { cards, title, text, footer } = options

	if (!cards || cards.length < 2) {
		throw new Boom('Carousel requires at least 2 cards', { statusCode: 400 })
	}

	if (cards.length > 10) {
		throw new Boom('Maximum 10 cards allowed in carousel', { statusCode: 400 })
	}

	// Validate cards
	for (let i = 0; i < cards.length; i++) {
		const card = cards[i]
		if (!card) continue

		// Validate mutual exclusivity of media types
		if (card.image && card.video) {
			throw new Boom(`Card ${i}: Cannot have both image and video. Choose one.`, { statusCode: 400 })
		}

		// Validate buttons are not empty
		if (!card.buttons || card.buttons.length === 0) {
			throw new Boom(`Card ${i}: At least one button is required per card`, { statusCode: 400 })
		}
	}

	// Check if any card has media
	const hasAnyMedia = cards.some(card => card.image || card.video)
	if (hasAnyMedia && !mediaOptions) {
		throw new Boom('mediaOptions required for processing card media', { statusCode: 400 })
	}

	// WhatsApp requires ALL carousel cards to have media attachments (image or video)
	// Cards without media will not render on WhatsApp Web/Desktop
	const cardsWithoutMedia = cards.filter(card => !card.image && !card.video)
	if (cardsWithoutMedia.length > 0) {
		mediaOptions?.logger?.warn(
			{ cardsWithoutMedia: cardsWithoutMedia.length, totalCards: cards.length },
			'[CAROUSEL] WARNING: Cards without media will NOT render on WhatsApp Web. Every card MUST have an image or video.'
		)
	}

	const recoverCarouselImageMetadata = async (
		imageMessage: proto.Message.IImageMessage | null | undefined,
		cardImage: WAMediaUpload,
		cardTitle: string | undefined,
		uploadOptions: MessageContentGenerationOptions
	) => {
		if (!imageMessage) {
			return
		}

		const missingThumbnail = !imageMessage.jpegThumbnail
		const missingWidth = !imageMessage.width
		const missingHeight = !imageMessage.height
		if (!missingThumbnail && !missingWidth && !missingHeight) {
			return
		}

		try {
			const { stream } = await getStream(cardImage, uploadOptions.options)
			const { buffer, original } = await extractImageThumb(stream)

			if (missingThumbnail) {
				imageMessage.jpegThumbnail = buffer.toString('base64')
			}

			if (missingWidth && original.width) {
				imageMessage.width = original.width
			}

			if (missingHeight && original.height) {
				imageMessage.height = original.height
			}

			uploadOptions.logger?.info(
				{
					cardTitle,
					recoveredThumbnail: !!imageMessage.jpegThumbnail,
					width: imageMessage.width,
					height: imageMessage.height
				},
				'[CAROUSEL] Recovered image metadata from source media'
			)
		} catch (error) {
			uploadOptions.logger?.warn(
				{
					cardTitle,
					trace: error instanceof Error ? error.stack : String(error)
				},
				'[CAROUSEL] Failed source-media thumbnail fallback'
			)
		}
	}

	// Map cards to the carousel format (processing media)
	const carouselCards = await Promise.all(
		cards.map(async card => {
			const hasMedia = !!(card.image || card.video)

			const header: proto.Message.InteractiveMessage.IHeader = {
				title: card.title || '',
				subtitle: card.footer || '',
				hasMediaAttachment: hasMedia
			}

			// Process media if present
			if (hasMedia && mediaOptions) {
				if (card.image) {
					const { imageMessage } = await prepareWAMessageMedia({ image: card.image }, mediaOptions)

					// Mirror the known-working reference result: every carousel image card should
					// carry a jpegThumbnail and dimensions before it reaches the Web live renderer.
					await recoverCarouselImageMetadata(imageMessage, card.image, card.title, mediaOptions)

					// Validate image fields needed for WhatsApp rendering
					if (imageMessage && !imageMessage.jpegThumbnail) {
						mediaOptions.logger?.warn(
							{ cardTitle: card.title },
							'[CAROUSEL] imageMessage missing jpegThumbnail - Web may not render'
						)
					}

					if (imageMessage && (!imageMessage.height || !imageMessage.width)) {
						mediaOptions.logger?.warn(
							{ cardTitle: card.title, height: imageMessage.height, width: imageMessage.width },
							'[CAROUSEL] imageMessage missing dimensions - setting defaults'
						)
						if (!imageMessage.height) imageMessage.height = 500
						if (!imageMessage.width) imageMessage.width = 500
					}

					header.imageMessage = imageMessage
				} else if (card.video) {
					const { videoMessage } = await prepareWAMessageMedia({ video: card.video }, mediaOptions)
					header.videoMessage = videoMessage
				}
			}

			return {
				header,
				body: { text: card.body || '' },
				footer: card.footer ? { text: card.footer } : undefined,
				nativeFlowMessage: {
					buttons: card.buttons.map(formatNativeFlowButton)
				}
			}
		})
	)

	// Build the interactive message with carousel
	// carouselMessage first, then header/body/footer (matches working structure)
	const interactiveMessage: proto.Message.IInteractiveMessage = {
		carouselMessage: {
			cards: carouselCards,
			messageVersion: 1
		},
		header: { title: title || ' ', hasMediaAttachment: false },
		body: { text: text || '' },
		footer: footer ? { text: footer } : undefined
	}

	// Log carousel structure summary for debugging
	mediaOptions?.logger?.info(
		{
			totalCards: carouselCards.length,
			cards: carouselCards.map((c, i) => ({
				index: i,
				hasMedia: c.header?.hasMediaAttachment,
				mediaType: c.header?.imageMessage ? 'image' : c.header?.videoMessage ? 'video' : 'none',
				hasSubtitle: c.header?.subtitle !== undefined,
				hasJpegThumbnail: !!c.header?.imageMessage?.jpegThumbnail,
				imgHeight: c.header?.imageMessage?.height,
				imgWidth: c.header?.imageMessage?.width,
				hasBody: !!c.body?.text,
				hasFooter: !!c.footer?.text,
				buttonsCount: c.nativeFlowMessage?.buttons?.length || 0
			})),
			rootHeader: interactiveMessage.header?.title,
			rootBody: !!interactiveMessage.body?.text
		},
		'[CAROUSEL] Structure summary'
	)

	// Direct interactiveMessage at root (field 45) — no viewOnceMessage wrapper
	return {
		interactiveMessage
	}
}

/**
 * Generates a list message using Native Flow format (single_select)
 * Uses viewOnceMessage wrapper for better iOS/Android compatibility
 *
 * @example
 * ```typescript
 * const msg = generateListMessage({
 *   buttonText: 'View Options',
 *   text: 'Choose an option:',
 *   title: 'Menu',
 *   sections: [
 *     {
 *       title: 'Category 1',
 *       rows: [
 *         { id: 'opt1', title: 'Option 1', description: 'Description 1' },
 *         { id: 'opt2', title: 'Option 2', description: 'Description 2' }
 *       ]
 *     }
 *   ],
 *   footer: 'Select one item'
 * })
 * await sock.sendMessage(jid, msg)
 * ```
 */
// ========== List Message Limits (WhatsApp enforced) ==========

const LIST_LIMITS = {
	MAX_SECTIONS: 10,
	MAX_ROWS_PER_SECTION: 10,
	MAX_TOTAL_ROWS: 30,
	MAX_SECTION_TITLE: 24,
	MAX_ROW_TITLE: 24,
	MAX_ROW_DESCRIPTION: 72,
	MAX_ROW_ID: 200,
	MAX_BUTTON_TEXT: 20
} as const

// Teto de botões de resposta rápida que o WhatsApp renderiza em Android+Web+iOS.
// Limite oficial da Meta ("up to 10 buttons"), validado ao vivo em 2026-11-13
// (10 ✅ nos 3; 12/14/16 só no Android). Acima disso não há container único que
// renderize na Web — o chamador precisa paginar. Ver interactive_479_wire_findings.
const MAX_NATIVE_FLOW_QUICK_REPLY_BUTTONS = 10
/** The catalog-share preview thumbnail, as wide as the link previews. */
const CATALOG_PREVIEW_THUMBNAIL_WIDTH = 192

/**
 * Validates and sanitizes list message sections according to WhatsApp limits.
 * Truncates strings that exceed max length, throws on structural violations.
 */
const validateListSections = (
	sections: Array<{ title: string; rows: Array<{ id?: string; rowId?: string; title: string; description?: string }> }>,
	buttonText?: string
): void => {
	if (!sections || sections.length === 0) {
		throw new Boom('At least one section is required', { statusCode: 400 })
	}

	if (sections.length > LIST_LIMITS.MAX_SECTIONS) {
		throw new Boom(`Maximum ${LIST_LIMITS.MAX_SECTIONS} sections allowed, got ${sections.length}`, { statusCode: 400 })
	}

	if (buttonText && buttonText.length > LIST_LIMITS.MAX_BUTTON_TEXT) {
		throw new Boom(`buttonText max ${LIST_LIMITS.MAX_BUTTON_TEXT} characters, got ${buttonText.length}`, {
			statusCode: 400
		})
	}

	let totalRows = 0
	for (const section of sections) {
		if (section.title && section.title.length > LIST_LIMITS.MAX_SECTION_TITLE) {
			throw new Boom(
				`Section title max ${LIST_LIMITS.MAX_SECTION_TITLE} characters, got ${section.title.length}: "${section.title}"`,
				{ statusCode: 400 }
			)
		}

		if (!section.rows || section.rows.length === 0) {
			throw new Boom('Each section must have at least one row', { statusCode: 400 })
		}

		if (section.rows.length > LIST_LIMITS.MAX_ROWS_PER_SECTION) {
			throw new Boom(
				`Maximum ${LIST_LIMITS.MAX_ROWS_PER_SECTION} rows per section, got ${section.rows.length} in "${section.title}"`,
				{ statusCode: 400 }
			)
		}

		for (const row of section.rows) {
			const rowId = row.id || row.rowId || ''
			if (rowId.length > LIST_LIMITS.MAX_ROW_ID) {
				throw new Boom(`Row ID max ${LIST_LIMITS.MAX_ROW_ID} characters, got ${rowId.length}`, { statusCode: 400 })
			}

			if (row.title && row.title.length > LIST_LIMITS.MAX_ROW_TITLE) {
				throw new Boom(
					`Row title max ${LIST_LIMITS.MAX_ROW_TITLE} characters, got ${row.title.length}: "${row.title}"`,
					{ statusCode: 400 }
				)
			}

			if (row.description && row.description.length > LIST_LIMITS.MAX_ROW_DESCRIPTION) {
				throw new Boom(
					`Row description max ${LIST_LIMITS.MAX_ROW_DESCRIPTION} characters, got ${row.description.length}: "${row.description.substring(0, 30)}..."`,
					{ statusCode: 400 }
				)
			}
		}

		totalRows += section.rows.length
	}

	if (totalRows > LIST_LIMITS.MAX_TOTAL_ROWS) {
		throw new Boom(`Maximum ${LIST_LIMITS.MAX_TOTAL_ROWS} total rows allowed, got ${totalRows}`, { statusCode: 400 })
	}
}

export const generateListMessage = (options: ListMessageOptions): WAMessageContent => {
	const { buttonText, sections, text, title, footer } = options

	validateListSections(sections, buttonText)

	// Build sections for single_select
	const formattedSections = sections.map(section => ({
		title: section.title,
		rows: section.rows.map(row => ({
			id: row.id,
			title: row.title,
			description: row.description || ''
		}))
	}))

	// Create native flow message with single_select button
	const nativeFlowMessage = {
		buttons: [
			{
				name: 'single_select',
				buttonParamsJson: JSON.stringify({
					title: buttonText,
					sections: formattedSections
				})
			}
		],
		messageParamsJson: JSON.stringify({}),
		messageVersion: 2
	}

	// Build the interactive message
	const interactiveMessage: proto.Message.IInteractiveMessage = {
		body: { text: text || '' },
		footer: footer ? { text: footer } : undefined,
		header: title
			? {
					title,
					subtitle: '',
					hasMediaAttachment: false
				}
			: undefined,
		nativeFlowMessage
	}

	// Wrap in viewOnceMessage for better compatibility
	return {
		viewOnceMessage: {
			message: {
				messageContextInfo: {
					deviceListMetadata: {},
					deviceListMetadataVersion: 2
				},
				interactiveMessage
			}
		}
	}
}

/**
 * Generates a product list message (multi-product) from the WhatsApp Business catalog
 * Allows sending multiple products organized in sections
 *
 * Note: Requires a WhatsApp Business account with a configured catalog.
 * Does NOT require Meta Business Manager integration.
 *
 * @example
 * ```typescript
 * const msg = generateProductListMessage({
 *   title: 'Our Best Sellers',
 *   description: 'Check out our most popular products!',
 *   buttonText: 'View Products',
 *   footerText: 'Tap to browse our catalog',
 *   businessOwnerJid: '5511999999999@s.whatsapp.net',
 *   productSections: [
 *     {
 *       title: 'Electronics',
 *       products: [
 *         { productId: 'product_001' },
 *         { productId: 'product_002' }
 *       ]
 *     },
 *     {
 *       title: 'Accessories',
 *       products: [
 *         { productId: 'product_003' },
 *         { productId: 'product_004' }
 *       ]
 *     }
 *   ],
 *   headerImage: { productId: 'product_001' }
 * })
 * await sock.sendMessage(jid, msg)
 * ```
 */
export const generateProductListMessage = (options: ProductListMessageOptions): WAMessageContent => {
	const { title, description, buttonText, footerText, businessOwnerJid, productSections, headerImage } = options

	// Validation
	if (!title || title.trim().length === 0) {
		throw new Boom('Product list title is required', { statusCode: 400 })
	}

	if (!description || description.trim().length === 0) {
		throw new Boom('Product list description is required', { statusCode: 400 })
	}

	if (!buttonText || buttonText.trim().length === 0) {
		throw new Boom('Product list buttonText is required', { statusCode: 400 })
	}

	if (!businessOwnerJid || businessOwnerJid.trim().length === 0) {
		throw new Boom('businessOwnerJid is required (catalog owner JID)', { statusCode: 400 })
	}

	if (!productSections || productSections.length === 0) {
		throw new Boom('At least one product section is required', { statusCode: 400 })
	}

	// Validate sections have valid titles and products
	for (const section of productSections) {
		// Validate section title
		if (!section.title || typeof section.title !== 'string' || section.title.trim().length === 0) {
			throw new Boom('Each section must have a non-empty title', { statusCode: 400 })
		}

		// Validate section has products
		if (!section.products || section.products.length === 0) {
			throw new Boom(`Section "${section.title}" must have at least one product`, { statusCode: 400 })
		}

		// Validate each product has a valid productId
		for (const product of section.products) {
			if (!product || typeof product.productId !== 'string' || product.productId.trim().length === 0) {
				throw new Boom(`Each product in section "${section.title}" must have a non-empty productId`, {
					statusCode: 400
				})
			}
		}
	}

	// Count total products (max 30 per WhatsApp limits)
	const totalProducts = productSections.reduce((sum, section) => sum + section.products.length, 0)
	if (totalProducts > 30) {
		throw new Boom(`Maximum 30 products allowed, got ${totalProducts}`, { statusCode: 400 })
	}

	// Build product sections for the protocol
	const formattedSections = productSections.map(section => ({
		title: section.title,
		products: section.products.map(product => ({
			productId: product.productId
		}))
	}))

	// Build product list info
	const productListInfo: proto.Message.ListMessage.IProductListInfo = {
		productSections: formattedSections,
		businessOwnerJid: jidNormalizedUser(businessOwnerJid)
	}

	// Add header image if provided (with validation)
	if (headerImage) {
		if (
			!headerImage.productId ||
			typeof headerImage.productId !== 'string' ||
			headerImage.productId.trim().length === 0
		) {
			throw new Boom('headerImage.productId must be a non-empty string', { statusCode: 400 })
		}

		productListInfo.headerImage = {
			productId: headerImage.productId,
			jpegThumbnail: headerImage.jpegThumbnail
		}
	}

	// Create list message with PRODUCT_LIST type
	const listMessage: proto.Message.IListMessage = {
		title,
		description,
		buttonText,
		listType: proto.Message.ListMessage.ListType.PRODUCT_LIST,
		productListInfo,
		footerText: footerText || undefined
	}

	return {
		listMessage: WAProto.Message.ListMessage.fromObject(listMessage)
	}
}

/**
 * Generates a product carousel message using products from WhatsApp Business catalog
 * Uses viewOnceMessage wrapper for better iOS/Android compatibility
 *
 * Each card in the carousel references a product from the business catalog using
 * collectionMessage with bizJid (business owner) and id (product ID).
 *
 * @example
 * ```typescript
 * const msg = generateProductCarouselMessage({
 *   businessOwnerJid: '5511999999999@s.whatsapp.net',
 *   products: [
 *     { productId: 'produto_001' },
 *     { productId: 'produto_002' },
 *     { productId: 'produto_003' }
 *   ],
 *   body: 'Confira nossos produtos em destaque!'
 * })
 * await sock.sendMessage(jid, msg)
 * ```
 */
export const generateProductCarouselMessage = (options: ProductCarouselMessageOptions): WAMessageContent => {
	const { businessOwnerJid, products, body } = options

	if (!businessOwnerJid || typeof businessOwnerJid !== 'string' || businessOwnerJid.trim().length === 0) {
		throw new Boom('businessOwnerJid is required and must be a non-empty string', { statusCode: 400 })
	}

	if (!products || products.length < 2) {
		throw new Boom('Product carousel requires at least 2 products', { statusCode: 400 })
	}

	if (products.length > 10) {
		throw new Boom('Maximum 10 products allowed in carousel', { statusCode: 400 })
	}

	// Validate each product has a valid productId
	for (let i = 0; i < products.length; i++) {
		const product = products[i]
		if (!product) continue

		if (!product.productId || typeof product.productId !== 'string' || product.productId.trim().length === 0) {
			throw new Boom(`Product at index ${i} must have a non-empty productId`, { statusCode: 400 })
		}
	}

	// Normalize business owner JID
	const normalizedBizJid = jidNormalizedUser(businessOwnerJid)

	// Build cards array - each card is an IInteractiveMessage with collectionMessage
	// collectionMessage references a product from the business catalog
	const cards: proto.Message.IInteractiveMessage[] = products.map(product => ({
		collectionMessage: {
			bizJid: normalizedBizJid,
			id: product.productId,
			messageVersion: 1
		}
	}))

	// Build the interactive message with carousel type
	const interactiveMessage: proto.Message.IInteractiveMessage = {
		body: { text: body || '' },
		carouselMessage: {
			cards,
			messageVersion: 1
		}
	}

	// Wrap in viewOnceMessage for better compatibility
	return {
		viewOnceMessage: {
			message: {
				messageContextInfo: {
					deviceListMetadata: {},
					deviceListMetadataVersion: 2
				},
				interactiveMessage
			}
		}
	}
}

// ========== Legacy Message Functions ==========

/**
 * Generates a button message using the legacy buttonsMessage format
 * ⚠️ WARNING: This format is deprecated and may not work on all devices
 *
 * @deprecated Use generateButtonMessage instead for better compatibility
 */
export const generateButtonMessageLegacy = (
	buttons: Array<{ id?: string; text: string }>,
	text: string,
	footer?: string
): WAMessageContent => {
	const formattedButtons = buttons.map((button, index) => ({
		buttonId: button.id || `btn_${index}`,
		buttonText: { displayText: button.text },
		type: proto.Message.ButtonsMessage.Button.Type.RESPONSE
	}))

	return {
		buttonsMessage: WAProto.Message.ButtonsMessage.fromObject({
			contentText: text,
			footerText: footer,
			buttons: formattedButtons,
			headerType: proto.Message.ButtonsMessage.HeaderType.EMPTY
		})
	}
}

/**
 * Generates a list message using the legacy listMessage format
 * ⚠️ WARNING: This format is deprecated and may not work on all devices
 *
 * @deprecated Use generateListMessage instead for better compatibility
 */
export const generateListMessageLegacy = (
	listInfo: {
		sections: Array<{
			title: string
			rows: Array<{ id?: string; rowId?: string; title: string; description?: string }>
		}>
	},
	title: string,
	description: string,
	buttonText: string,
	footer?: string
): WAMessageContent => {
	validateListSections(listInfo.sections, buttonText)

	return {
		listMessage: WAProto.Message.ListMessage.fromObject({
			title,
			description,
			buttonText,
			footerText: footer,
			listType: WAProto.Message.ListMessage.ListType.SINGLE_SELECT,
			sections: listInfo.sections.map(section => ({
				title: section.title,
				rows: section.rows.map(row => ({
					rowId: row.id || row.rowId,
					title: row.title,
					description: row.description
				}))
			}))
		})
	}
}

function hasOptionalProperty<T, K extends PropertyKey>(obj: T, key: K): obj is WithKey<T, K> {
	return typeof obj === 'object' && obj !== null && key in obj && (obj as Record<PropertyKey, unknown>)[key] !== null
}

export const generateWAMessageContent = async (
	message: AnyMessageContent,
	options: MessageContentGenerationOptions
) => {
	let m: WAMessageContent = {}

	// A caller may already provide a complete interactiveMessage (for example,
	// buildFlowMessage/simpleFlowForm). Preserve that wire-ready object instead of
	// falling through to the media fallback below.
	if (hasNonNullishProperty(message, 'interactiveMessage')) {
		m.interactiveMessage = message.interactiveMessage
		return m
	}

	// ========== PIX NATIVO (WhatsApp Pay) ==========
	// A plataforma só manda os campos (key/keyType/merchantName/amount/note); o motor
	// constrói aqui o interactiveMessage.nativeFlowMessage (payment_info sem valor /
	// review_and_pay com valor). Ver buildNativePixInteractive.
	if (hasNonNullishProperty(message, 'nativePix')) {
		const pixMsg = message as typeof message & { nativePix: NativePixOptions }
		m.interactiveMessage = buildNativePixInteractive(pixMsg.nativePix)
		return m
	}

	// ========== OFFICIAL NATIVE-FLOW OTP ==========
	if (hasNonNullishProperty(message, 'otp')) {
		const conflictingFields = OTP_CONFLICTING_FIELDS.filter(field => hasNonNullishProperty(message, field))
		if (conflictingFields.length > 0) {
			throw new Boom(`otp cannot be combined with ${conflictingFields.join(', ')}; choose one`, {
				statusCode: 400
			})
		}

		const otpMsg = message as unknown as { otp: OtpMessageOptions; text?: string; footer?: string }
		m = generateOtpMessage({
			otp: otpMsg.otp,
			text: otpMsg.text || '',
			footer: otpMsg.footer
		})
	}
	// ========== NATIVE FLOW BUTTONS (Modern approach) ==========
	// Check for nativeButtons first - this is the recommended modern approach
	else if (hasNonNullishProperty(message, 'nativeButtons')) {
		const nativeMsg = message
		const nativeButtons = nativeMsg.nativeButtons
		if (!Array.isArray(nativeButtons)) {
			throw new Boom('nativeButtons must be an array', { statusCode: 400 })
		}

		if (nativeButtons.length === 0) {
			throw new Boom('nativeButtons requires at least one button', { statusCode: 400 })
		}

		for (const button of nativeButtons) validateNativeButton(button)
		const buttons = nativeButtons

		// Standard reply sets use the legacy envelope validated across mobile and
		// companion clients. Sets beyond that envelope's limit become a list.
		const allQuickReply = buttons.every(btn => btn.type === 'reply')

		if (allQuickReply) {
			const hasHeaderMedia = Boolean(nativeMsg.headerImage || nativeMsg.headerVideo)

			// WhatsApp Web e iOS não renderizam mais que MAX_NATIVE_FLOW_QUICK_REPLY_BUTTONS
			// botões de resposta rápida (limite oficial da Meta; medido ao vivo 2026-11-13).
			// Antes o excedente virava single_select/listMessage, mas esses NÃO renderizam
			// na Web — entregava algo quebrado. Agora rejeitamos e orientamos a paginar.
			if (buttons.length > MAX_NATIVE_FLOW_QUICK_REPLY_BUTTONS) {
				throw new Boom(
					`Máximo ${MAX_NATIVE_FLOW_QUICK_REPLY_BUTTONS} botões de resposta rápida. ` +
						`Para mais opções, pagine: envie em mensagens de até ${MAX_NATIVE_FLOW_QUICK_REPLY_BUTTONS} ` +
						`botões (ex.: 9 opções + 1 botão "Próxima página" tratado no seu fluxo).`,
					{ statusCode: 400 }
				)
			}

			if (hasHeaderMedia) {
				const header = await prepareNativeButtonHeader(
					{
						headerTitle: nativeMsg.headerTitle,
						headerImage: nativeMsg.headerImage,
						headerVideo: nativeMsg.headerVideo
					},
					options
				)

				m.interactiveMessage = {
					body: { text: nativeMsg.text || '' },
					footer: nativeMsg.footer ? { text: nativeMsg.footer } : undefined,
					header,
					nativeFlowMessage: {
						buttons: buttons.map(formatNativeFlowButton),
						messageParamsJson: JSON.stringify({}),
						messageVersion: 1
					}
				}
				options.logger?.info('Sending media quick_reply as direct nativeFlowMessage')
			} else {
				// Quick replies used to go as the legacy buttonsMessage. WhatsApp
				// stopped delivering that structure (server ack, nunca entregue,
				// em WEB e em Android). NativeFlowMessage é o caminho entregue.
				const header = await prepareNativeButtonHeader(
					{
						headerTitle: nativeMsg.headerTitle,
						headerImage: nativeMsg.headerImage,
						headerVideo: nativeMsg.headerVideo
					},
					options
				)
				m.interactiveMessage = {
					body: { text: nativeMsg.text || '' },
					footer: nativeMsg.footer ? { text: nativeMsg.footer } : undefined,
					header,
					nativeFlowMessage: {
						buttons: buttons.map(formatNativeFlowButton),
						messageParamsJson: JSON.stringify({}),
						// messageVersion 1 é o que o cliente renderiza em Android+Web+iOS
						// (captura ao vivo do bot ClickTech 2026-11-13; v1 com até 10 botões
						// renderizou na Web, v2 não validado). Ver interactive_479_wire_findings.
						messageVersion: 1
					}
				}
				options.logger?.info({ quickReplyCount: buttons.length }, 'Sending quick_reply set as direct nativeFlowMessage')
			}
		} else {
			// CTA buttons (url, copy, call) — use nativeFlowMessage
			const buttonOptions: ButtonMessageOptions = {
				buttons,
				text: nativeMsg.text || '',
				footer: nativeMsg.footer,
				headerTitle: nativeMsg.headerTitle,
				headerImage: nativeMsg.headerImage,
				headerVideo: nativeMsg.headerVideo
			}
			const generated = await generateButtonMessage(buttonOptions, options)
			// CTA vai DIRETO (interactiveMessage campo 45). O viewOnce NÃO chega
			// (medido ao vivo 2026-11-13: url+call direto renderiza em Android+Web;
			// embrulhado em viewOnce não chega em nenhuma). cta_copy quebra o Android
			// por si só (gate do cliente) — tratado à parte. Ver wire_findings.
			m.interactiveMessage = generated.interactiveMessage
			options.logger?.info('Sending CTA buttons as direct nativeFlowMessage')
		}
	}
	// Check for nativeCarousel
	else if (hasNonNullishProperty(message, 'nativeCarousel')) {
		const carouselMsg = message as typeof message & { title?: string; nativeCarousel: { title?: string } }
		const carouselOptions: CarouselMessageOptions = {
			cards: carouselMsg.nativeCarousel.cards,
			title: carouselMsg.nativeCarousel.title || carouselMsg.title,
			text: carouselMsg.text,
			footer: carouselMsg.footer
		}
		// Pass options for media processing if cards have images/videos
		const generated = await generateCarouselMessage(carouselOptions, options)
		// Frida capture shows interactiveMessage DIRECT (field 45) in DSM — no viewOnceMessage wrapper
		// Testing without wrapper: biz node + quality_control already match reference WA CDP stanza
		m.interactiveMessage = generated.interactiveMessage
		return m
	}
	// Check for nativeList
	else if (hasNonNullishProperty(message, 'nativeList')) {
		const listMsg = message
		// Lista nativa vai como listMessage DIRETO (sem viewOnce). O motor injeta o nó
		// biz>list no stanza — é o formato que sempre renderizou (Android/Web/iOS).
		// Setar viewOnce JUNTO com listMessage criava dois campos de conteúdo no mesmo
		// proto e o servidor não entregava. Ver interactive_479_wire_findings.
		m.listMessage = generateListMessageLegacy(
			{ sections: listMsg.nativeList.sections },
			listMsg.title || '',
			listMsg.text || '',
			listMsg.nativeList.buttonText,
			listMsg.footer
		).listMessage
		options.logger?.info('Sending nativeList as direct listMessage')
	}
	// Check for productList (multi-product message from catalog)
	else if (hasNonNullishProperty(message, 'productList')) {
		// `productList` is accepted at runtime but not declared in AnyMessageContent
		const productMsg = message as { productList: ProductListMessageOptions }
		const productListOptions: ProductListMessageOptions = {
			title: productMsg.productList.title,
			description: productMsg.productList.description,
			buttonText: productMsg.productList.buttonText,
			footerText: productMsg.productList.footerText,
			businessOwnerJid: productMsg.productList.businessOwnerJid,
			productSections: productMsg.productList.productSections,
			headerImage: productMsg.productList.headerImage
		}
		const generated = generateProductListMessage(productListOptions)
		m.listMessage = generated.listMessage
		options.logger?.info('Sending productListMessage (multi-product from catalog)')
	}
	// Check for productCarousel (WhatsApp Business catalog products)
	else if (hasNonNullishProperty(message, 'productCarousel')) {
		const productCarouselMsg = message
		const productCarouselOptions: ProductCarouselMessageOptions = {
			businessOwnerJid: productCarouselMsg.productCarousel.businessOwnerJid,
			products: productCarouselMsg.productCarousel.products,
			body: productCarouselMsg.productCarousel.body
		}
		const generated = generateProductCarouselMessage(productCarouselOptions)
		m.viewOnceMessage = generated.viewOnceMessage
		options.logger?.info('Sending productCarouselMessage with viewOnceMessage wrapper')
	}
	// Interactive messages: buttons, lists, templates
	else if (hasNonNullishProperty(message, 'text') && hasNonNullishProperty(message, 'buttons')) {
		// Process buttons for text messages
		const buttonsInput = message as LegacyButtonsInput
		const buttonsMessage: proto.Message.IButtonsMessage = {
			contentText: buttonsInput.text,
			footerText: buttonsInput.footerText,
			headerType: buttonsInput.headerType || proto.Message.ButtonsMessage.HeaderType.EMPTY
		}

		buttonsMessage.buttons = buttonsInput.buttons.map((btn, idx) => ({
			buttonId: btn.buttonId || `btn_${idx}`,
			buttonText: { displayText: btn.buttonText?.displayText || btn.displayText || btn.text },
			type: btn.type || proto.Message.ButtonsMessage.Button.Type.RESPONSE
		}))

		m.buttonsMessage = buttonsMessage
		options.logger?.info('[Interactive] Sending buttonsMessage (legacy format)')
	} else if (hasNonNullishProperty(message, 'text') && hasNonNullishProperty(message, 'templateButtons')) {
		// Process templateButtons
		const templateInput = message as LegacyTemplateInput
		const hydratedButtons = templateInput.templateButtons.map(btn => {
			if (btn.quickReplyButton) {
				return { index: btn.index, quickReplyButton: btn.quickReplyButton }
			} else if (btn.urlButton) {
				return { index: btn.index, urlButton: btn.urlButton }
			} else if (btn.callButton) {
				return { index: btn.index, callButton: btn.callButton }
			}

			return btn
		})

		const templateMessage: proto.Message.ITemplateMessage = {
			hydratedTemplate: {
				hydratedContentText: templateInput.text,
				hydratedFooterText: templateInput.footer,
				hydratedButtons
			}
		}

		m.templateMessage = templateMessage
		options.logger?.info('[Interactive] Sending templateMessage')
	} else if (hasNonNullishProperty(message, 'sections')) {
		// Process list messages - validate limits
		const listInput = message as LegacyListInput
		validateListSections(listInput.sections, listInput.buttonText)
		// listMessage DIRETO (sem viewOnce) — o motor injeta o nó biz>list no stanza.
		m.listMessage = generateListMessageLegacy(
			{ sections: listInput.sections },
			listInput.title || '',
			listInput.text || '',
			listInput.buttonText || 'View options',
			listInput.footerText
		).listMessage
		options.logger?.info(
			{ sections: listInput.sections.length },
			'[Interactive] Sending listMessage as native single_select (sections: ' + listInput.sections.length + ')'
		)
	} else if (hasNonNullishProperty(message, 'carousel')) {
		// Process carousel/interactive messages with viewOnceMessage wrapper
		const carouselInput = message as LegacyCarouselInput
		const carousel = carouselInput.carousel
		const interactiveMessage: proto.Message.IInteractiveMessage = {
			header: carousel.header || { title: carousel.title || 'Carousel', hasMediaAttachment: false },
			body: { text: carouselInput.text || carousel.description || '' },
			footer: carousel.footer ? { text: carousel.footer } : undefined,
			carouselMessage: {
				cards: carousel.cards.map(card => ({
					header: card.header,
					body: card.body,
					footer: card.footer,
					nativeFlowMessage: card.nativeFlowMessage
				})),
				messageVersion: carousel.messageVersion || 1
			}
		}

		// Direct interactiveMessage — no viewOnceMessage wrapper
		m.interactiveMessage = interactiveMessage
	} else if (hasNonNullishProperty(message, 'album')) {
		// Album message validation - actual sending is handled in messages-send.ts
		const { medias } = message.album

		// Validate minimum items (WhatsApp requirement)
		if (!medias || medias.length < 2) {
			throw new Boom('Album must have at least 2 media items', { statusCode: 400 })
		}

		// Validate maximum items (WhatsApp limit)
		if (medias.length > 10) {
			throw new Boom('Album cannot have more than 10 media items (WhatsApp limit)', { statusCode: 400 })
		}

		// Count and validate each media item
		let expectedImageCount = 0
		let expectedVideoCount = 0

		for (let i = 0; i < medias.length; i++) {
			const media = medias[i]
			if (!media) continue

			if (hasNonNullishProperty(media as AnyMessageContent, 'image')) {
				expectedImageCount++
			} else if (hasNonNullishProperty(media as AnyMessageContent, 'video')) {
				expectedVideoCount++
			} else {
				throw new Boom(`Album media at index ${i} must have 'image' or 'video' property`, { statusCode: 400 })
			}
		}

		// Create album root message
		m.albumMessage = WAProto.Message.AlbumMessage.create({
			expectedImageCount,
			expectedVideoCount
		})

		options.logger?.info(
			{ expectedImageCount, expectedVideoCount, totalItems: medias.length },
			'Album message validated - sending will be handled by relayMessage'
		)
	} else if (hasNonNullishProperty(message, 'albumRoot')) {
		const { expectedImageCount, expectedVideoCount } = message.albumRoot
		const counts = [expectedImageCount, expectedVideoCount]
		const total = expectedImageCount + expectedVideoCount
		if (!counts.every(count => Number.isInteger(count) && count >= 0) || total < 2 || total > 10) {
			throw new Boom('albumRoot expects 2 to 10 images and videos in total', { statusCode: 400 })
		}

		m.albumMessage = WAProto.Message.AlbumMessage.create({ expectedImageCount, expectedVideoCount })
	} else if (hasNonNullishProperty(message, 'text')) {
		// Normal text message processing
		const extContent = { text: message.text } as WATextMessage

		let urlInfo = message.linkPreview
		if (typeof urlInfo === 'undefined') {
			urlInfo = await generateLinkPreviewIfRequired(message.text, options.getUrlInfo, options.logger)
		}

		if (urlInfo) {
			extContent.matchedText = urlInfo['matched-text']
			extContent.jpegThumbnail = urlInfo.jpegThumbnail
			extContent.description = urlInfo.description
			extContent.title = urlInfo.title
			extContent.previewType = 0

			const img = urlInfo.highQualityThumbnail
			if (img) {
				extContent.thumbnailDirectPath = img.directPath
				extContent.mediaKey = img.mediaKey
				extContent.mediaKeyTimestamp = img.mediaKeyTimestamp
				extContent.thumbnailWidth = img.width
				extContent.thumbnailHeight = img.height
				extContent.thumbnailSha256 = img.fileSha256
				extContent.thumbnailEncSha256 = img.fileEncSha256
			}
		}

		if (options.backgroundColor) {
			extContent.backgroundArgb = await assertColor(options.backgroundColor)
		}

		if (options.font) {
			extContent.font = options.font
		}

		m.extendedTextMessage = extContent
	} else if (hasNonNullishProperty(message, 'contacts')) {
		const contactLen = message.contacts.contacts.length
		if (!contactLen) {
			throw new Boom('require atleast 1 contact', { statusCode: 400 })
		}

		if (contactLen === 1) {
			m.contactMessage = WAProto.Message.ContactMessage.create(message.contacts.contacts[0])
		} else {
			m.contactsArrayMessage = WAProto.Message.ContactsArrayMessage.create(message.contacts)
		}
	} else if (hasNonNullishProperty(message, 'location')) {
		m.locationMessage = WAProto.Message.LocationMessage.create(message.location)
	} else if (hasNonNullishProperty(message, 'react')) {
		if (!message.react.senderTimestampMs) {
			message.react.senderTimestampMs = Date.now()
		}

		const { parentMessageSecret, targetAuthorJid, senderJid, ...reaction } = message.react
		if (parentMessageSecret) {
			const targetKey = reaction.key
			if (!targetKey?.id) {
				throw new Boom('react.key.id is required for an encrypted CAG reaction', { statusCode: 400 })
			}

			assertMessageSecret(parentMessageSecret)
			const targetAuthorRaw = rawUserFromJid(
				targetAuthorJid ||
					(targetKey.fromMe ? senderJid || (options as MessageGenerationOptions).userJid : targetKey.participant || ''),
				'reaction target author'
			)
			const senderRaw = rawUserFromJid(senderJid || (options as MessageGenerationOptions).userJid, 'reaction sender')
			const key = deriveMessageSecretKey(parentMessageSecret, 'Enc Reaction', {
				targetAuthorRaw,
				senderRaw,
				targetMessageId: targetKey.id
			})
			// Android clears ReactionMessage.key before encryption and carries it
			// once on EncReactionMessage.targetMessageKey.
			const plaintext = WAProto.Message.ReactionMessage.create({ ...reaction, key: null })
			const { iv, payload } = encryptWithMessageSecretKey(
				WAProto.Message.ReactionMessage.encode(plaintext).finish(),
				key
			)
			m.encReactionMessage = WAProto.Message.EncReactionMessage.create({
				targetMessageKey: targetKey,
				encPayload: payload,
				encIv: iv
			})
		} else {
			m.reactionMessage = WAProto.Message.ReactionMessage.create(reaction)
		}
	} else if (hasNonNullishProperty(message, 'channelComment')) {
		const comment = message.channelComment
		assertMessageSecret(comment.parentMessageSecret)
		const targetKey = comment.targetMessageKey
		const targetMessageId = targetKey.id
		if (!targetMessageId) {
			throw new Boom('channelComment.targetMessageKey.id is required', { statusCode: 400 })
		}

		const senderJid = comment.senderJid || (options as MessageGenerationOptions).userJid
		const targetAuthorCandidate =
			comment.targetAuthorJid || (targetKey.fromMe ? senderJid : targetKey.participant || '')
		const targetAuthorJid = targetAuthorCandidate || ''
		const targetAuthorRaw = rawUserFromJid(targetAuthorJid, 'channelComment target author')
		const senderRaw = rawUserFromJid(senderJid, 'channelComment sender')
		const key = deriveMessageSecretKey(comment.parentMessageSecret, 'Enc Comment', {
			targetAuthorRaw,
			senderRaw,
			targetMessageId
		})

		// Android decrypts an E2E.Message (not a bare CommentMessage) and reads
		// its commentMessage field. Keep this framing byte-for-byte compatible.
		const innerMessage = await generateWAMessageContent(comment.message, { ...options, jid: options.jid })
		const commentPlaintext = WAProto.Message.create({
			commentMessage: WAProto.Message.CommentMessage.create({
				message: innerMessage,
				targetMessageKey: targetKey
			})
		})
		const { iv, payload } = encryptWithMessageSecretKey(WAProto.Message.encode(commentPlaintext).finish(), key)
		m.encCommentMessage = WAProto.Message.EncCommentMessage.create({
			targetMessageKey: targetKey,
			encPayload: payload,
			encIv: iv
		})
	} else if (hasNonNullishProperty(message, 'delete')) {
		m.protocolMessage = {
			key: message.delete,
			type: WAProto.Message.ProtocolMessage.Type.REVOKE
		}
	} else if (hasNonNullishProperty(message, 'forward')) {
		m = generateForwardMessageContent(message.forward, message.force)
	} else if (hasNonNullishProperty(message, 'disappearingMessagesInChat')) {
		const exp =
			typeof message.disappearingMessagesInChat === 'boolean'
				? message.disappearingMessagesInChat
					? WA_DEFAULT_EPHEMERAL
					: 0
				: message.disappearingMessagesInChat
		if (!(DISAPPEARING_MESSAGE_DURATIONS as readonly number[]).includes(exp)) {
			throw new Boom(`Unsupported disappearing duration ${exp}: use ${DISAPPEARING_MESSAGE_DURATIONS.join(', ')}`, {
				statusCode: 400
			})
		}

		// A 1:1 chat gets the app's shape; a group is changed by its own IQ in the socket.
		m = prepareDisappearingMessageSettingContent(exp, options.jid && !isJidGroup(options.jid) ? options.jid : undefined)
	} else if (hasNonNullishProperty(message, 'groupInvite')) {
		m.groupInviteMessage = {}
		m.groupInviteMessage.inviteCode = message.groupInvite.inviteCode
		m.groupInviteMessage.inviteExpiration = message.groupInvite.inviteExpiration
		m.groupInviteMessage.caption = message.groupInvite.text

		m.groupInviteMessage.groupJid = message.groupInvite.jid
		m.groupInviteMessage.groupName = message.groupInvite.subject
		//TODO: use built-in interface and get disappearing mode info etc.
		//TODO: cache / use store!?
		if (options.getProfilePicUrl) {
			const pfpUrl = await options.getProfilePicUrl(message.groupInvite.jid, 'preview')
			if (pfpUrl) {
				try {
					const stream = await getHttpStream(pfpUrl, options.options)
					m.groupInviteMessage.jpegThumbnail = await toBuffer(stream)
				} catch (error) {
					const responseStatus = (error as { data?: { responseStatus?: unknown } } | undefined)?.data?.responseStatus
					if (typeof responseStatus !== 'number') throw error
				}
			}
		}
	} else if (hasNonNullishProperty(message, 'pin')) {
		m.pinInChatMessage = {}
		m.messageContextInfo = {}

		m.pinInChatMessage.key = message.pin
		m.pinInChatMessage.type = message.type
		m.pinInChatMessage.senderTimestampMs = Date.now()

		// As the app: 7 days by default (`X/C190998aA.java:10`), 24 hours, 7 or 30 days,
		// always with a STATIC expiry, on pin and unpin alike (`X/C35611i1.java:11-36`).
		const pinDuration = message.type === 1 ? message.time || 604800 : 0
		if (message.type === 1 && ![86400, 604800, 2592000].includes(pinDuration)) {
			throw new Boom(`Unsupported pin duration ${pinDuration}: use 86400, 604800 or 2592000`, { statusCode: 400 })
		}

		m.messageContextInfo.messageAddOnDurationInSecs = pinDuration
		m.messageContextInfo.messageAddOnExpiryType = WAProto.MessageContextInfo.MessageAddonExpiryType.STATIC
	} else if (hasNonNullishProperty(message, 'buttonReply')) {
		switch (message.type) {
			case 'template':
				m.templateButtonReplyMessage = {
					selectedDisplayText: message.buttonReply.displayText,
					selectedId: message.buttonReply.id,
					selectedIndex: message.buttonReply.index
				}
				break
			case 'plain':
				m.buttonsResponseMessage = {
					selectedButtonId: message.buttonReply.id,
					selectedDisplayText: message.buttonReply.displayText,
					type: proto.Message.ButtonsResponseMessage.Type.DISPLAY_TEXT
				}
				break
		}
	}
	// Process buttons with media (image/video)
	else if (
		(hasNonNullishProperty(message, 'image') || hasNonNullishProperty(message, 'video')) &&
		hasNonNullishProperty(message, 'buttons')
	) {
		const mediaType = hasNonNullishProperty(message, 'image') ? 'image' : 'video'
		const headerType =
			mediaType === 'image'
				? proto.Message.ButtonsMessage.HeaderType.IMAGE
				: proto.Message.ButtonsMessage.HeaderType.VIDEO

		// Extract only media properties to avoid type errors
		const mediaInput = message as LegacyMediaButtonsInput
		const mediaContent: AnyMediaMessageContent =
			mediaType === 'image'
				? {
						image: mediaInput.image!,
						caption: mediaInput.caption,
						jpegThumbnail: mediaInput.jpegThumbnail,
						mimetype: mediaInput.mimetype
					}
				: {
						video: mediaInput.video!,
						caption: mediaInput.caption,
						jpegThumbnail: mediaInput.jpegThumbnail,
						gifPlayback: mediaInput.gifPlayback,
						ptv: mediaInput.ptv,
						mimetype: mediaInput.mimetype
					}

		// Prepare media
		const mediaMessage = await prepareWAMessageMedia(mediaContent, options)

		const buttonsMessage: proto.Message.IButtonsMessage = {
			contentText: mediaInput.caption || mediaInput.text || '',
			footerText: mediaInput.footerText,
			headerType: headerType
		}

		// Add media
		if (mediaType === 'image') {
			buttonsMessage.imageMessage = mediaMessage.imageMessage
		} else {
			buttonsMessage.videoMessage = mediaMessage.videoMessage
		}

		// Add buttons
		buttonsMessage.buttons = mediaInput.buttons.map((btn, idx) => ({
			buttonId: btn.buttonId || `btn_${idx}`,
			buttonText: { displayText: btn.buttonText?.displayText || btn.displayText || btn.text },
			type: btn.type || proto.Message.ButtonsMessage.Button.Type.RESPONSE
		}))

		m.buttonsMessage = buttonsMessage
		options.logger?.info('[Interactive] Sending buttonsMessage with media')
	} else if (hasOptionalProperty(message, 'ptv') && message.ptv) {
		const { videoMessage } = await prepareWAMessageMedia({ video: message.video }, options)
		m.ptvMessage = videoMessage
	} else if (hasNonNullishProperty(message, 'product')) {
		const { imageMessage } = await prepareWAMessageMedia({ image: message.product.productImage }, options)
		// As the app sends it (`X/E46.A00`): the catalog owner always (the receiver drops a
		// product without it; ours by default) and the product's image count.
		const ownerJid = message.businessOwnerJid || (options as MessageGenerationOptions).userJid
		m.productMessage = WAProto.Message.ProductMessage.create({
			...message,
			...(ownerJid ? { businessOwnerJid: jidNormalizedUser(ownerJid) } : {}),
			product: {
				...message.product,
				productImageCount: message.product.productImageCount ?? 1,
				productImage: imageMessage
			}
		})
	} else if (hasNonNullishProperty(message, 'productCatalog')) {
		// Share the whole catalog as the app does today: the catalog link in a text with an
		// image preview (`X/C32220EGx` convertCatalogToTextMessageForPreview). The receiver
		// shows "View catalog" under the preview of a wa.me/c link (`X/C28337Cep`, deep link
		// 6); the old ProductMessage.catalog is deprecated and shows as unsupported
		// (`X/C33118Egf`).
		const { catalogImage, title, description, businessOwnerJid } = message.productCatalog
		const ownerJid = businessOwnerJid || (options as MessageGenerationOptions).userJid
		const owner = ownerJid ? jidDecode(jidNormalizedUser(ownerJid)) : undefined
		if (!owner?.user || owner.server !== 's.whatsapp.net') {
			throw new Boom('A catalog share needs the phone number of the catalog owner (businessOwnerJid)', {
				statusCode: 400
			})
		}

		const link = `https://wa.me/c/${owner.user}`
		const { stream } = await getStream(catalogImage, options.options)
		const { buffer: jpegThumbnail } = await extractImageThumb(stream, CATALOG_PREVIEW_THUMBNAIL_WIDTH)
		m.extendedTextMessage = {
			// The description, then the link on its own line, unless it already has it.
			text: !description ? link : description.includes(link) ? description : `${description}\n${link}`,
			matchedText: link,
			...(title ? { title } : {}),
			jpegThumbnail,
			previewType: proto.Message.ExtendedTextMessage.PreviewType.IMAGE
		}
	} else if (hasNonNullishProperty(message, 'listReply')) {
		m.listResponseMessage = { ...message.listReply }
	} else if (hasNonNullishProperty(message, 'event')) {
		m.eventMessage = {}
		const startTime = Math.floor(message.event.startDate.getTime() / 1000)

		if (message.event.call && options.getCallLink) {
			const token = await options.getCallLink(message.event.call, { startTime })
			m.eventMessage.joinLink = (message.event.call === 'audio' ? CALL_AUDIO_PREFIX : CALL_VIDEO_PREFIX) + token
		}

		m.messageContextInfo = {
			// encKey
			messageSecret: message.event.messageSecret || randomBytes(32)
		}

		m.eventMessage.name = message.event.name
		m.eventMessage.description = message.event.description
		m.eventMessage.startTime = startTime
		m.eventMessage.endTime = message.event.endDate ? message.event.endDate.getTime() / 1000 : undefined
		m.eventMessage.isCanceled = message.event.isCancelled ?? false
		m.eventMessage.extraGuestsAllowed = message.event.extraGuestsAllowed
		m.eventMessage.isScheduleCall = message.event.isScheduleCall ?? false
		m.eventMessage.location = message.event.location
	} else if (hasNonNullishProperty(message, 'eventResponse')) {
		const rsvp = message.eventResponse
		const eventKey = rsvp.eventKey
		if (!eventKey?.id) {
			throw new Boom('eventResponse.eventKey.id is required', { statusCode: 400 })
		}

		const response = eventResponseType(rsvp.response)
		if (response === undefined) {
			throw new Boom('eventResponse.response must be going, not_going or maybe', { statusCode: 400 })
		}

		if (rsvp.eventMessageSecret?.length !== 32) {
			throw new Boom('eventResponse.eventMessageSecret must be the 32-byte messageSecret of the event', {
				statusCode: 400
			})
		}

		const extraGuestCount = rsvp.extraGuestCount ?? 0
		if (!Number.isInteger(extraGuestCount) || extraGuestCount < 0) {
			throw new Boom('eventResponse.extraGuestCount must be a non-negative integer', { statusCode: 400 })
		}

		const responderJid = rsvp.responderJid || (options as MessageGenerationOptions).userJid
		const eventCreatorJid =
			rsvp.eventCreatorJid || (eventKey.fromMe ? responderJid : eventKey.participant || eventKey.remoteJid)
		if (!responderJid || !eventCreatorJid) {
			throw new Boom('eventResponse requires the event creator and responder identities', { statusCode: 400 })
		}

		// Android always sets extraGuestCount (has-bit), then encrypts the bare
		// EventResponseMessage and carries the creation key only on the envelope.
		const { encIv, encPayload } = encryptEventResponse(
			{ response, timestampMs: rsvp.timestampMs ?? Date.now(), extraGuestCount },
			{
				eventMsgId: eventKey.id,
				eventEncKey: rsvp.eventMessageSecret,
				eventCreatorJid: jidNormalizedUser(eventCreatorJid),
				responderJid: jidNormalizedUser(responderJid)
			}
		)
		m.encEventResponseMessage = WAProto.Message.EncEventResponseMessage.create({
			eventCreationMessageKey: {
				remoteJid: eventKey.remoteJid,
				fromMe: eventKey.fromMe,
				id: eventKey.id,
				participant: eventKey.participant
			},
			encPayload,
			encIv
		})
	} else if (hasNonNullishProperty(message, 'poll')) {
		message.poll.selectableCount ||= 0
		message.poll.toAnnouncementGroup ||= false

		if (!Array.isArray(message.poll.values)) {
			throw new Boom('Invalid poll values', { statusCode: 400 })
		}

		if (message.poll.selectableCount < 0 || message.poll.selectableCount > message.poll.values.length) {
			throw new Boom(`poll.selectableCount in poll should be >= 0 and <= ${message.poll.values.length}`, {
				statusCode: 400
			})
		}

		m.messageContextInfo = {
			// encKey
			messageSecret: message.poll.messageSecret || randomBytes(32)
		}

		const pollCreationMessage = {
			name: message.poll.name,
			selectableOptionsCount: message.poll.selectableCount,
			options: message.poll.values.map(optionName => ({ optionName }))
		}

		if (message.poll.toAnnouncementGroup) {
			// poll v2 is for community announcement groups (single select and multiple)
			m.pollCreationMessageV2 = pollCreationMessage
		} else {
			if (message.poll.selectableCount === 1) {
				//poll v3 is for single select polls
				m.pollCreationMessageV3 = pollCreationMessage
			} else {
				// poll for multiple choice polls
				m.pollCreationMessage = pollCreationMessage
			}
		}
	} else if (hasNonNullishProperty(message, 'sharePhoneNumber')) {
		m.protocolMessage = {
			type: proto.Message.ProtocolMessage.Type.SHARE_PHONE_NUMBER
		}
	} else if (hasNonNullishProperty(message, 'requestPhoneNumber')) {
		m.requestPhoneNumberMessage = {}
	} else if (hasNonNullishProperty(message, 'stickerPack')) {
		// Prepare sticker pack message (3-30 stickers per WhatsApp official spec)
		options.logger?.info('Generating sticker pack message')

		const stickerPackMessage = await prepareStickerPackMessage(message.stickerPack, {
			upload: options.upload,
			logger: options.logger
		})

		m.stickerPackMessage = stickerPackMessage
	} else if (hasNonNullishProperty(message, 'limitSharing')) {
		m.protocolMessage = {
			type: proto.Message.ProtocolMessage.Type.LIMIT_SHARING,
			limitSharing: {
				sharingLimited: message.limitSharing === true,
				trigger: 1,
				limitSharingSettingTimestamp: Date.now(),
				initiatedByMe: true
			}
		}
	} else {
		m = await prepareWAMessageMedia(message, options)
	}

	if (hasOptionalProperty(message, 'viewOnce') && !!message.viewOnce) {
		m = { viewOnceMessage: { message: m } }
	}

	if (
		(hasOptionalProperty(message, 'mentions') && message.mentions?.length) ||
		(hasOptionalProperty(message, 'mentionAll') && message.mentionAll)
	) {
		// Unwrap viewOnceMessage to reach the actual content node that carries contextInfo.
		// Object.keys(m)[0] would otherwise resolve to 'viewOnceMessage' (or 'messageContextInfo'
		// if reporting tokens were attached first), and mentions would be lost on the wrapper.
		const target = 'viewOnceMessage' in m && m.viewOnceMessage?.message ? m.viewOnceMessage.message : m
		const messageType = (Object.keys(target).find(k => k !== 'messageContextInfo') ||
			Object.keys(target)[0]) as Extract<keyof proto.IMessage, MessageWithContextInfo>
		if (messageType) {
			const key = target[messageType]
			if (key) {
				const contextInfo = ('contextInfo' in key && key.contextInfo) || {}
				if (message.mentions?.length) {
					contextInfo.mentionedJid = message.mentions
				}

				if (message.mentionAll) {
					contextInfo.nonJidMentions = 1
				}

				;(key as { contextInfo?: proto.IContextInfo }).contextInfo = contextInfo
			}
		}
	}

	if (hasOptionalProperty(message, 'edit')) {
		m = {
			protocolMessage: {
				key: message.edit,
				editedMessage: m,
				timestampMs: Date.now(),
				type: WAProto.Message.ProtocolMessage.Type.MESSAGE_EDIT
			}
		}
	}

	if (hasOptionalProperty(message, 'contextInfo') && !!message.contextInfo) {
		const messageType = Object.keys(m)[0] as Extract<keyof proto.IMessage, MessageWithContextInfo>
		if (messageType) {
			const key = m[messageType]
			if (key && 'contextInfo' in key && !!key.contextInfo) {
				key.contextInfo = { ...key.contextInfo, ...message.contextInfo }
			} else if (key) {
				key.contextInfo = message.contextInfo
			}
		}
	}

	if (hasOptionalProperty(message, 'albumParentKey') && !!message.albumParentKey) {
		m.messageContextInfo = {
			...m.messageContextInfo,
			messageAssociation: {
				associationType: WAProto.MessageAssociation.AssociationType.MEDIA_ALBUM,
				parentMessageKey: message.albumParentKey
			}
		}
	}

	// Add messageContextInfo with reporting token for non-carousel messages
	// Carousel messages return early with fromObject encoding and don't need this
	// The app adds no secret to a message add-on such as a pin (`X/C34931gv.java:18-21`).
	if (shouldIncludeReportingToken(m) && !m.pinInChatMessage) {
		m.messageContextInfo = m.messageContextInfo || {}
		if (!m.messageContextInfo.messageSecret) {
			m.messageContextInfo.messageSecret = randomBytes(32)
		}
	}

	// Lottie animated stickers (`.was`, `application/was`) MUST be wrapped in a
	// `lottieStickerMessage` (FutureProofMessage at proto field 74). Mobile
	// WhatsApp clients silently drop Lottie payloads delivered inside a plain
	// `stickerMessage` (field 26), even when `isLottie:true` is set — Web
	// tolerates it but the sticker bubble never renders on the recipient's
	// phone (the server accepts the message, no exception, no log).
	//
	// Trigger mirrors a defensive read of WA Web's `WAWebE2EProtoGenerator`:
	//   t.type === STICKER && d.stickerMessage?.isLottie && (d = S(d))
	// WA Web checks `isLottie` only; we additionally accept the
	// `application/was` mimetype so callers that set only the mimetype get
	// the right shape too. Both flags are then forced true (defensive) so the
	// wrap and the recipient's parser observe a consistent view.
	//
	// Wrap shape (`S(e)` in WA Web):
	//   d = { lottieStickerMessage: { message: d } }
	// where `d` (the outer Message) carries EVERYTHING that was on top —
	// not just `stickerMessage`. PR #2592 (#2563) elevates `messageContextInfo`
	// back to the top level inside its wrap, which diverges from WA Web's
	// shape; in our experience the inner-message-carries-context-info form is
	// closer to what mobile clients expect, especially for stickers carrying
	// a `messageSecret` (the receive-side `normalizeMessageContent` below
	// re-unwraps so downstream readers don't care either way).
	if (m.stickerMessage && (m.stickerMessage.mimetype === 'application/was' || m.stickerMessage.isLottie)) {
		m.stickerMessage.isAnimated = true
		m.stickerMessage.isLottie = true
		m = { lottieStickerMessage: { message: m } }
	}

	return WAProto.Message.create(m)
}

/**
 * Identity that authors our own message when it is quoted: the LID when the
 * quoted chat is LID-addressed, otherwise undefined (the PN `userJid` applies).
 * The key decides first (its addressing mode, or any LID among the JIDs and
 * their alternates — a direct send routed over LID keeps the PN in `remoteJid`
 * and the wire LID in `remoteJidAlt`); `chatAddressingMode` is how the quoted
 * chat is addressed when the key does not tell.
 */
export const resolveQuotedSelfJid = (
	quotedKey: WAMessageKey,
	meLid: string | null | undefined,
	chatAddressingMode?: string
): string | undefined => {
	if (!quotedKey.fromMe || !meLid) {
		return undefined
	}

	let lidAddressed: boolean
	if (quotedKey.addressingMode === 'lid' || quotedKey.addressingMode === 'pn') {
		lidAddressed = quotedKey.addressingMode === 'lid'
	} else if (
		[quotedKey.participant, quotedKey.participantAlt, quotedKey.remoteJid, quotedKey.remoteJidAlt].some(jid =>
			isAnyLidUser(jid || undefined)
		)
	) {
		lidAddressed = true
	} else {
		lidAddressed = chatAddressingMode === 'lid'
	}

	return lidAddressed ? jidNormalizedUser(meLid) : undefined
}

export const generateWAMessageFromContent = (
	jid: string,
	message: WAMessageContent,
	options: MessageGenerationOptionsFromContent
) => {
	// set timestamp to now
	// if not specified
	if (!options.timestamp) {
		options.timestamp = new Date()
	}

	const innerMessage = normalizeMessageContent(message)
	if (!innerMessage) {
		throw new Boom('no content in message', { statusCode: 400 })
	}

	const key = getContentType(innerMessage)
	if (!key) {
		throw new Boom('unable to determine message content type', { statusCode: 400 })
	}

	const timestamp = unixTimestampSeconds(options.timestamp)
	const { quoted, userJid } = options

	if (quoted && !isJidNewsletter(jid)) {
		// Our own quoted message is authored by the identity the chat addresses us
		// by: the LID in LID-addressed groups/chats (the same identity the relay
		// encrypts group messages as), the PN otherwise.
		const participant = quoted.key.fromMe
			? options.quotedSelfJid || userJid
			: quoted.participant || quoted.key.participant || quoted.key.remoteJid

		let quotedMsg = normalizeMessageContent(quoted.message)
		if (!quotedMsg) {
			throw new Boom('no content in quoted message', { statusCode: 400 })
		}

		const msgType = getContentType(quotedMsg)
		if (!msgType) {
			throw new Boom('unable to determine quoted message content type', { statusCode: 400 })
		}

		// strip any redundant properties
		quotedMsg = proto.Message.create({ [msgType]: quotedMsg[msgType] })

		const quotedContent = quotedMsg[msgType]
		if (typeof quotedContent === 'object' && quotedContent && 'contextInfo' in quotedContent) {
			delete quotedContent.contextInfo
		}

		const innerContent = innerMessage[key as Exclude<keyof proto.IMessage, 'conversation'>]
		const contextInfo: proto.IContextInfo =
			(innerContent &&
				typeof innerContent === 'object' &&
				'contextInfo' in innerContent &&
				((innerContent as Record<string, unknown>).contextInfo as proto.IContextInfo)) ||
			{}
		contextInfo.participant = jidNormalizedUser(participant!)
		contextInfo.stanzaId = quoted.key.id
		contextInfo.quotedMessage = quotedMsg

		// if a participant is quoted, then it must be a group
		// hence, remoteJid of group must also be entered
		if (jid !== quoted.key.remoteJid) {
			contextInfo.remoteJid = quoted.key.remoteJid
		}

		if (contextInfo && innerMessage[key]) {
			/* @ts-ignore */
			innerMessage[key].contextInfo = contextInfo
		}
	}

	// Skip ephemeral contextInfo for carousel messages
	const isCarouselEphemeral =
		!!message?.interactiveMessage?.carouselMessage ||
		!!message?.viewOnceMessage?.message?.interactiveMessage?.carouselMessage
	if (
		// if we want to send a disappearing message
		!!options?.ephemeralExpiration &&
		// and it's not a protocol message -- delete, toggle disappear message
		key !== 'protocolMessage' &&
		// already not converted to disappearing message
		key !== 'ephemeralMessage' &&
		// newsletters don't support ephemeral messages
		!isJidNewsletter(jid) &&
		// carousel messages should not have ephemeral contextInfo
		!isCarouselEphemeral
	) {
		/* @ts-ignore */
		innerMessage[key].contextInfo = {
			...((innerMessage[key] as MessageWithContextInfoShape).contextInfo || {}),
			expiration: options.ephemeralExpiration || WA_DEFAULT_EPHEMERAL
			//ephemeralSettingTimestamp: options.ephemeralOptions.eph_setting_ts?.toString()
		}
	}

	// Skip Message.create() for carousel — InteractiveMessage has oneOf (fields 4-7)
	// and create() may corrupt the carouselMessage/nativeFlowMessage oneOf resolution
	const isCarouselMsg =
		!!message?.interactiveMessage?.carouselMessage ||
		!!message?.viewOnceMessage?.message?.interactiveMessage?.carouselMessage
	if (!isCarouselMsg) {
		message = WAProto.Message.create(message)
	}

	const messageJSON = {
		key: {
			remoteJid: jid,
			fromMe: true,
			id: options?.messageId || generateMessageIDV2()
		},
		message: message,
		messageTimestamp: timestamp,
		messageStubParameters: [],
		participant: isJidGroup(jid) || isJidStatusBroadcast(jid) ? userJid : undefined, // TODO: Add support for LIDs
		status: WAMessageStatus.PENDING
	}
	return WAProto.WebMessageInfo.fromObject(messageJSON) as WAMessage
}

export const generateWAMessage = async (jid: string, content: AnyMessageContent, options: MessageGenerationOptions) => {
	// ensure msg ID is with every log
	options.logger = options?.logger?.child({ msgId: options.messageId })
	// Pass jid in the options to generateWAMessageContent
	return generateWAMessageFromContent(jid, await generateWAMessageContent(content, { ...options, jid }), options)
}

const findContentType = (content: proto.IMessage | undefined, requirePresentValue: boolean) => {
	if (content) {
		const keys = Object.keys(content)
		const key = keys.find(
			k =>
				(k === 'conversation' || k.includes('Message')) &&
				k !== 'senderKeyDistributionMessage' &&
				(!requirePresentValue ||
					(content[k as keyof typeof content] !== null && content[k as keyof typeof content] !== undefined))
		)
		return key as keyof typeof content
	}
}

/** Get the key to access the true type of content. */
export const getContentType = (content: proto.IMessage | undefined) => findContentType(content, false)

/**
 * Returns a stable, human-readable label for operational logs and metrics.
 * Future-proof wrappers (ephemeral, view-once, edited, etc.) are unwrapped
 * before classification, while unknown protobuf message types still receive
 * a deterministic snake_case label instead of being collapsed into "other".
 */
export type MessageTypeLabelOptions = {
	isViewOnce?: boolean
}

const getFutureProofMessage = (message: WAMessageContent | null | undefined) =>
	message?.ephemeralMessage ||
	message?.viewOnceMessage ||
	message?.documentWithCaptionMessage ||
	message?.viewOnceMessageV2 ||
	message?.viewOnceMessageV2Extension ||
	message?.editedMessage ||
	message?.associatedChildMessage ||
	message?.groupStatusMessage ||
	message?.groupStatusMessageV2 ||
	// Lottie animated stickers arrive wrapped in lottieStickerMessage;
	// keeping it in this shared helper preserves the existing unwrap behavior.
	message?.lottieStickerMessage

const containsViewOnceContent = (content: WAMessageContent | null | undefined): boolean => {
	let current = content
	for (let depth = 0; current && depth < 5; depth++) {
		if (current.viewOnceMessage || current.viewOnceMessageV2 || current.viewOnceMessageV2Extension) return true
		const inner = getFutureProofMessage(current)
		if (!inner) break
		current = inner.message
	}

	const normalized = normalizeMessageContent(content)
	return !!(
		normalized?.imageMessage?.viewOnce ||
		normalized?.videoMessage?.viewOnce ||
		normalized?.audioMessage?.viewOnce
	)
}

export const getMessageTypeLabel = (
	content: WAMessageContent | null | undefined,
	options: MessageTypeLabelOptions = {}
): string => {
	const isViewOnce = !!options.isViewOnce || containsViewOnceContent(content)
	const normalized = normalizeMessageContent(content)
	// Protobuf objects can retain optional fields as explicit nulls. Operational
	// logs and metrics must classify the first value that is actually present,
	// rather than a null media key that happens to precede the real text field.
	const contentType = findContentType(normalized, true)
	if (!contentType) return isViewOnce ? 'view_once' : 'unknown'

	const type = String(contentType)
	switch (type) {
		case 'conversation':
		case 'extendedTextMessage':
			return 'text'
		case 'imageMessage':
			return isViewOnce ? 'view_once_image' : 'image'
		case 'videoMessage':
			return isViewOnce ? 'view_once_video' : normalized?.videoMessage?.gifPlayback ? 'gif' : 'video'
		case 'audioMessage':
			return isViewOnce ? 'view_once_audio' : normalized?.audioMessage?.ptt ? 'voice' : 'audio'
		case 'documentMessage':
			return 'document'
		case 'stickerMessage':
			return 'sticker'
		case 'stickerPackMessage':
			return 'sticker_pack'
		case 'reactionMessage':
			return 'reaction'
		case 'locationMessage':
			return 'location'
		case 'liveLocationMessage':
			return 'live_location'
		case 'contactMessage':
			return 'contact'
		case 'contactsArrayMessage':
			return 'contacts'
		case 'pollUpdateMessage':
			return 'poll_vote'
		case 'buttonsResponseMessage':
		case 'listResponseMessage':
		case 'templateButtonReplyMessage':
		case 'interactiveResponseMessage':
			return 'interactive_response'
		case 'buttonsMessage':
		case 'listMessage':
		case 'templateMessage':
		case 'interactiveMessage':
			return 'interactive'
	}

	if (type.startsWith('pollCreationMessage')) return 'poll'

	return type
		.replace(/Message$/, '')
		.replace(/([a-z0-9])([A-Z])/g, '$1_$2')
		.toLowerCase()
}

/**
 * Normalizes ephemeral, view once messages to regular message content
 * Eg. image messages in ephemeral messages, in view once messages etc.
 * @param content
 * @returns
 */
export const normalizeMessageContent = (content: WAMessageContent | null | undefined): WAMessageContent | undefined => {
	if (!content) {
		return undefined
	}

	// set max iterations to prevent an infinite loop
	for (let i = 0; i < 5; i++) {
		const inner = getFutureProofMessage(content)
		if (!inner) {
			break
		}

		content = inner.message
	}

	return content!
}

/** Returns the media bucket required by WhatsApp's encrypted stanza. */
export const getRelayMediaType = (message: proto.IMessage): string => {
	const normalizedMessage = normalizeMessageContent(message) || message

	if (normalizedMessage.imageMessage) return 'image'
	if (normalizedMessage.videoMessage) return normalizedMessage.videoMessage.gifPlayback ? 'gif' : 'video'
	if (normalizedMessage.audioMessage) return normalizedMessage.audioMessage.ptt ? 'ptt' : 'audio'
	if (normalizedMessage.ptvMessage) return 'ptv'
	if (normalizedMessage.contactMessage) return 'vcard'
	if (normalizedMessage.documentMessage) return 'document'
	if (normalizedMessage.contactsArrayMessage) return 'contact_array'
	if (normalizedMessage.locationMessage) return 'location'
	if (normalizedMessage.liveLocationMessage) return 'livelocation'
	if (normalizedMessage.stickerMessage || normalizedMessage.lottieStickerMessage) return 'sticker'
	if (normalizedMessage.listMessage) return 'list'
	if (normalizedMessage.listResponseMessage) return 'list_response'
	if (normalizedMessage.buttonsResponseMessage) return 'buttons_response'
	if (normalizedMessage.orderMessage) return 'order'
	if (normalizedMessage.productMessage) return 'product'
	if (normalizedMessage.interactiveResponseMessage) return 'native_flow_response'
	if (normalizedMessage.groupInviteMessage) return 'url'

	return ''
}

/**
 * Extract the true message content from a message
 * Eg. extracts the inner message from a disappearing message/view once message
 */
export const extractMessageContent = (content: WAMessageContent | undefined | null): WAMessageContent | undefined => {
	const extractFromTemplateMessage = (
		msg: proto.Message.TemplateMessage.IHydratedFourRowTemplate | proto.Message.IButtonsMessage
	) => {
		if (msg.imageMessage) {
			return { imageMessage: msg.imageMessage }
		} else if (msg.documentMessage) {
			return { documentMessage: msg.documentMessage }
		} else if (msg.videoMessage) {
			return { videoMessage: msg.videoMessage }
		} else if (msg.locationMessage) {
			return { locationMessage: msg.locationMessage }
		} else {
			return {
				conversation:
					'contentText' in msg ? msg.contentText : 'hydratedContentText' in msg ? msg.hydratedContentText : ''
			}
		}
	}

	content = normalizeMessageContent(content)

	if (content?.buttonsMessage) {
		return extractFromTemplateMessage(content.buttonsMessage)
	}

	if (content?.templateMessage?.hydratedFourRowTemplate) {
		return extractFromTemplateMessage(content?.templateMessage?.hydratedFourRowTemplate)
	}

	if (content?.templateMessage?.hydratedTemplate) {
		return extractFromTemplateMessage(content?.templateMessage?.hydratedTemplate)
	}

	if (content?.templateMessage?.fourRowTemplate) {
		return extractFromTemplateMessage(content?.templateMessage?.fourRowTemplate)
	}

	return content
}

/**
 * Returns the device predicted by message ID
 */
export const getDevice = (id: string) =>
	/^3A.{18}$/.test(id)
		? 'ios'
		: /^3E.{20}$/.test(id)
			? 'web'
			: /^(.{21}|.{32})$/.test(id)
				? 'android'
				: /^(3F|.{18}$)/.test(id)
					? 'desktop'
					: 'unknown'

/** Upserts a receipt in the message */
export const updateMessageWithReceipt = (msg: Pick<WAMessage, 'userReceipt'>, receipt: MessageUserReceipt) => {
	msg.userReceipt = msg.userReceipt || []
	const recp = msg.userReceipt.find(m => m.userJid === receipt.userJid)
	if (recp) {
		Object.assign(recp, receipt)
	} else {
		msg.userReceipt.push(receipt)
	}
}

/** Update the message with a new reaction */
export const updateMessageWithReaction = (msg: Pick<WAMessage, 'reactions'>, reaction: proto.IReaction) => {
	const authorID = getKeyAuthor(reaction.key)

	const reactions = (msg.reactions || []).filter(r => getKeyAuthor(r.key) !== authorID)
	reaction.text = reaction.text || ''
	reactions.push(reaction)
	msg.reactions = reactions
}

/** Update the message with a new poll update */
export const updateMessageWithPollUpdate = (msg: Pick<WAMessage, 'pollUpdates'>, update: proto.IPollUpdate) => {
	const authorID = getKeyAuthor(update.pollUpdateMessageKey)

	const reactions = (msg.pollUpdates || []).filter(r => getKeyAuthor(r.pollUpdateMessageKey) !== authorID)
	if (update.vote?.selectedOptions?.length) {
		reactions.push(update)
	}

	msg.pollUpdates = reactions
}

/** Update the message with a new event response */
export const updateMessageWithEventResponse = (
	msg: Pick<WAMessage, 'eventResponses'>,
	update: proto.IEventResponse
) => {
	const authorID = getKeyAuthor(update.eventResponseMessageKey)

	const responses = (msg.eventResponses || []).filter(r => getKeyAuthor(r.eventResponseMessageKey) !== authorID)
	responses.push(update)

	msg.eventResponses = responses
}

type VoteAggregation = {
	name: string
	voters: string[]
}

/**
 * Aggregates all poll updates in a poll.
 * @param msg the poll creation message
 * @param meId your jid
 * @returns A list of options & their voters
 */
export function getAggregateVotesInPollMessage(
	{ message, pollUpdates }: Pick<WAMessage, 'pollUpdates' | 'message'>,
	meId?: string
) {
	const opts =
		message?.pollCreationMessage?.options ||
		message?.pollCreationMessageV2?.options ||
		message?.pollCreationMessageV3?.options ||
		[]
	const voteHashMap = opts.reduce(
		(acc, opt) => {
			const hash = sha256(Buffer.from(opt.optionName || '')).toString()
			acc[hash] = {
				name: opt.optionName || '',
				voters: []
			}
			return acc
		},
		{} as { [_: string]: VoteAggregation }
	)

	for (const update of pollUpdates || []) {
		const { vote } = update
		if (!vote) {
			continue
		}

		for (const option of vote.selectedOptions || []) {
			const hash = option.toString()
			let data = voteHashMap[hash]
			if (!data) {
				voteHashMap[hash] = {
					name: 'Unknown',
					voters: []
				}
				data = voteHashMap[hash]
			}

			voteHashMap[hash]!.voters.push(getKeyAuthor(update.pollUpdateMessageKey, meId))
		}
	}

	return Object.values(voteHashMap)
}

type ResponseAggregation = {
	response: string
	responders: string[]
}

/**
 * Aggregates all event responses in an event message.
 * @param msg the event creation message
 * @param meId your jid
 * @returns A list of response types & their responders
 */
export function getAggregateResponsesInEventMessage(
	{ eventResponses }: Pick<WAMessage, 'eventResponses'>,
	meId?: string
) {
	const responseTypes = ['GOING', 'NOT_GOING', 'MAYBE']
	const responseMap: { [_: string]: ResponseAggregation } = {}

	for (const type of responseTypes) {
		responseMap[type] = {
			response: type,
			responders: []
		}
	}

	for (const update of eventResponses || []) {
		const responseType = (update as unknown as { eventResponse?: string }).eventResponse || 'UNKNOWN'
		if (responseType !== 'UNKNOWN' && responseMap[responseType]) {
			responseMap[responseType].responders.push(getKeyAuthor(update.eventResponseMessageKey, meId))
		}
	}

	return Object.values(responseMap)
}

/** Given a list of message keys, aggregates them by chat & sender. Useful for sending read receipts in bulk */
export const aggregateMessageKeysNotFromMe = (keys: WAMessageKey[]) => {
	const keyMap: { [id: string]: { jid: string; participant: string | undefined; messageIds: string[] } } = {}
	for (const { remoteJid, id, participant, fromMe } of keys) {
		if (!fromMe) {
			const uqKey = `${remoteJid}:${participant || ''}`
			if (!keyMap[uqKey]) {
				keyMap[uqKey] = {
					jid: remoteJid!,
					participant: participant!,
					messageIds: []
				}
			}

			keyMap[uqKey].messageIds.push(id!)
		}
	}

	return Object.values(keyMap)
}

type DownloadMediaMessageContext = {
	reuploadRequest: (msg: WAMessage) => Promise<WAMessage>
	logger: ILogger
}

const REUPLOAD_REQUIRED_STATUS = [410, 404]

/**
 * Downloads the given message. Throws an error if it's not a media message.
 *
 * PR #493 review P2-002 — note on `options.host`:
 * `MediaDownloadOptions.host` (per-socket CDN host introduced in upstream
 * #2432) is passed through to `downloadContentFromMessage` verbatim. When
 * the message's proto carries a WhatsApp-CDN-signed `url`, that URL is
 * used as-is (post-P1-001 fix) and `options.host` is ignored. When only
 * `directPath` is present, `options.host` controls the CDN host used to
 * build the URL.
 *
 * Consumers who want this socket's CDN host should pass:
 * ```ts
 * await downloadMediaMessage(msg, 'buffer', { host: sock.getMediaHost() }, ctx)
 * ```
 *
 * Omitting `options.host` falls back to `DEF_MEDIA_HOST` ("mmg.whatsapp.net").
 */
export const downloadMediaMessage = async <Type extends 'buffer' | 'stream'>(
	message: WAMessage,
	type: Type,
	options: MediaDownloadOptions,
	ctx?: DownloadMediaMessageContext
) => {
	const isChannelMessage = isJidNewsletter(message.key.remoteJid ?? undefined)
	const result = await downloadMsg().catch(async error => {
		// HTTP failures from `getHttpStream` are thrown as `Boom` (see
		// `messages-media.ts:386`), which exposes the response code on
		// `error.output.statusCode` — NOT `error.status`. The previous
		// check on `error?.status` therefore never matched, leaving this
		// whole branch dead code: a 410/404 from the CDN would propagate
		// straight to the caller and the reupload request that Baileys
		// is supposed to send was never issued. We fall back to
		// `error?.status` so consumers throwing a plain object with a
		// status field still trigger the same path. (audit P1-MED-03)
		const httpStatus =
			(typeof error?.output?.statusCode === 'number' ? error.output.statusCode : undefined) ??
			(typeof error?.status === 'number' ? (error.status as number) : undefined)

		if (ctx && !isChannelMessage && httpStatus !== undefined && REUPLOAD_REQUIRED_STATUS.includes(httpStatus)) {
			ctx.logger.info({ key: message.key, httpStatus }, 'sending reupload media request...')
			// request reupload
			message = await ctx.reuploadRequest(message)
			const result = await downloadMsg()
			return result
		}

		throw error
	})

	return result as Type extends 'buffer' ? Buffer : Transform

	async function downloadMsg() {
		const mContent = extractMessageContent(message.message)
		if (!mContent) {
			throw new Boom('No message present', { statusCode: 400, data: message })
		}

		const contentType = getContentType(mContent)
		let mediaType = contentType?.replace('Message', '') as MediaType
		const media = mContent[contentType!]

		if (
			!media ||
			typeof media !== 'object' ||
			(!('url' in media) && !('directPath' in media) && !('thumbnailDirectPath' in media))
		) {
			throw new Boom(`"${contentType}" message is not a media message`)
		}

		let download: DownloadableMessage
		if ('thumbnailDirectPath' in media && !('url' in media) && !('directPath' in media)) {
			download = {
				directPath: media.thumbnailDirectPath,
				mediaKey: media.mediaKey
			}
			mediaType = 'thumbnail-link'
		} else {
			download = media
		}

		// Channel media is unencrypted even when the message carries a media key: the
		// bytes fail the media HMAC and match `fileSha256` as they come.
		const stream = isChannelMessage
			? await downloadPlainContent(download as Parameters<typeof downloadPlainContent>[0], options)
			: await downloadContentFromMessage(download, mediaType, options)
		if (type === 'buffer') {
			const bufferArray: Buffer[] = []
			for await (const chunk of stream) {
				bufferArray.push(chunk)
			}

			return Buffer.concat(bufferArray)
		}

		return stream
	}
}

/** Checks whether the given message is a media message; if it is returns the inner content */
export const assertMediaContent = (content: proto.IMessage | null | undefined) => {
	content = extractMessageContent(content)
	const mediaContent =
		content?.documentMessage ||
		content?.imageMessage ||
		content?.videoMessage ||
		content?.audioMessage ||
		content?.stickerMessage
	if (!mediaContent) {
		throw new Boom('given message is not a media message', { statusCode: 400, data: content })
	}

	return mediaContent
}
