import NodeCache from '@cacheable/node-cache'
import { Boom } from '@hapi/boom'
import { randomBytes, randomUUID } from 'crypto'
import { proto } from '../../WAProto/index.js'
import { DEFAULT_CACHE_MAX_KEYS, DEFAULT_CACHE_TTLS, URL_REGEX, WA_DEFAULT_EPHEMERAL } from '../Defaults'
import { createFastRatchetSenderKeyState, encodeFastRatchetSenderKeyDistribution } from '../Signal/fast-ratchet'
import { LID_MAPPING_DESTROY_TIMEOUT_MS } from '../Signal/lid-mapping'
import type {
	AlbumMediaItem,
	AlbumMediaResult,
	AlbumMessageOptions,
	AlbumSendResult,
	AnyMessageContent,
	MediaConnInfo,
	MessageReceiptType,
	MessageRelayOptions,
	MiscMessageGenerationOptions,
	SocketConfig,
	WAMessage,
	WAMessageKey
} from '../Types'
import type { GroupRecipientEvidence } from '../Types/Message'
import {
	aggregateMessageKeysNotFromMe,
	assertCanStartLiveLocation,
	assertDirectRecipientCiphertext,
	assertMediaContent,
	assertMeId,
	assertNewChatAllowed,
	bindWaitForEvent,
	buildAppStateSyncKeyPeerNode,
	buildDirectRecipientChatMerges,
	captureProtocolWire,
	classifyCurrentClientMessageSenderSource,
	decryptMediaRetryData,
	DEF_MEDIA_HOST,
	emitMessageDeliveryState,
	encodeNewsletterMessage,
	encodeSignedDeviceIdentity,
	encodeWAMessage,
	encryptMediaRetryRequest,
	extractDeviceJids,
	generateMessageIDV2,
	generateParticipantHashV2,
	generateWAMessage,
	generateWAMessageFromContent,
	getMessageTypeLabel,
	getRelayMediaType,
	getStatusCodeForMediaRetry,
	getUrlFromDirectPath,
	getWAUploadToServer,
	hasNonNullishProperty,
	isOwnAccountJid,
	type LiveLocationSendOptions,
	MessageRetryManager,
	normalizeMessageContent,
	parseAndInjectE2ESessions,
	resolveDirectRecipientWireJid,
	resolveQuotedSelfJid,
	runDetached,
	runDirectRecipientPreflight,
	safeCacheSet,
	TcTokenLifecycleService,
	toNumber,
	transmitWithRetryPayload,
	unixTimestampSeconds,
	validateLiveLocationSendOptions
} from '../Utils'
import { encodePrimaryDeviceJid } from '../Utils/app-state-sync-key-devices'
import { logMessageSent, logTcToken } from '../Utils/baileys-logger'
import { fetchBizVNameCert } from '../Utils/biz-vname-cert'
import { registerCanonicalCredentialTransport } from '../Utils/canonical-credentials'
import { type ColdOutboundMode, evaluateColdOutboundReadiness } from '../Utils/cold-outbound-readiness'
import { buildContactRefreshRequest, generateContactRefreshRequestId } from '../Utils/contact-refresh'
import { GroupAggregateQueue, socketGroupAggregateQueues } from '../Utils/group-aggregate-queue'
import { GroupReceiptAggregateStore, socketGroupReceiptAggregates } from '../Utils/group-receipt-aggregate'
import { getUrlInfo } from '../Utils/link-preview'
import { makeKeyedMutex, makeMutex } from '../Utils/make-mutex'
import { getMessageEcho, takeMessageEcho } from '../Utils/message-echo-cache'
import { buildMsmsgCacheKey, makeMsmsgSecretCache, type MsmsgSecretCache } from '../Utils/meta-ai-msmsg'
import {
	buildMetaAiPromptContext,
	buildMetaAiSendResult,
	type MetaAiPromptMetadata,
	type MetaAiSendRequest,
	normalizeMetaAiSendRequest,
	resolveAccountMetaAiVariant,
	resolveMetaAiPrompt
} from '../Utils/meta-ai-outbound'
import {
	JidMapBackend,
	LocationBackend,
	MediaJobBackend,
	MessageStoreBackend,
	type MultiDbSqliteStore,
	SignalTypedBackend,
	StickersBackend
} from '../Utils/multi-db-sqlite'
import { isRegistrationSeededPrimary } from '../Utils/native-android-transport'
import { buildCsTokenNode, resolveCsTokenMode } from '../Utils/nct-token'
import { evaluateOutboundPolicy } from '../Utils/outbound-policy'
import {
	describeNewChatQuota,
	makeOutboundPolicyCache,
	type OutboundPolicySnapshot
} from '../Utils/outbound-policy-cache'
import { getRevokeStanzaEdit, rememberRelayedRecipientCount, takeRelayedRecipientCount } from '../Utils/process-message'
import { metrics, recordMessageFailure, recordMessageSent } from '../Utils/prometheus-metrics'
import {
	appendParticipantFanoutNode,
	appendTcTokensToParticipantFanout,
	assertSelfSendFanoutLid,
	canonicalizeParticipantFanoutRecipient,
	canonicalizeSelfSendFanoutRecipient,
	dedupeParticipantFanout,
	dedupeSelfSendFanout,
	isSelfRetryParticipant,
	mapParticipantFanout,
	resolveSelfSendLid
} from '../Utils/relay-stanza'
import { getMessageReportingToken, shouldIncludeReportingToken } from '../Utils/reporting-utils'
import { resolveSessionFetchJids } from '../Utils/session-fetch-addressing'
import {
	isRegularUser,
	resolveTcTokenAliases,
	resolveTcTokenBucketPolicy,
	resolveUsableTcTokenForJid,
	selectNewestUsableTcToken,
	TcTokenAckEligibilityIndex
} from '../Utils/tc-token-utils'
import { getKnownUsername, rememberUsername } from '../Utils/username-map'
import {
	areJidsSameUser,
	type BinaryNode,
	type BinaryNodeAttributes,
	type FullJid,
	getBinaryNodeChild,
	getBinaryNodeChildren,
	isAnyLidUser,
	isAnyPnUser,
	isHostedLidUser,
	isHostedPnUser,
	isJidBot,
	isJidGroup,
	isJidMetaAI,
	isJidNewsletter,
	isLidUser,
	isPnUser,
	jidDecode,
	jidEncode,
	jidNormalizedUser,
	type JidWithDevice,
	S_WHATSAPP_NET
} from '../WABinary'
import { mapUSyncResultToLIDMappings, USyncQuery, USyncUser } from '../WAUSync'
import { markNativeAndroidIntegrityCleared } from './native-android-integrity-state'
import { makeNewsletterSocket } from './newsletter'

/** `buttonParamsJson` payload of a native-flow `single_select` button */
type SingleSelectButtonParams = {
	title?: string
	sections?: Array<{
		title?: string
		rows?: Array<{ id?: string; rowId?: string; title?: string; description?: string }>
	}>
}

/**
 * Envelope attrs the stanza builder computes. Caller `additionalAttributes`
 * may fill in extras the engine does not produce (`category`, `push_priority`,
 * …) but never override these: a caller-supplied `to`/`id`/`type` would
 * re-address the send and a `peer_recipient_*`/`verified_name` would forge
 * peer metadata the mapping does not support.
 */
const RESERVED_ENVELOPE_ATTRS = new Set([
	'to',
	'id',
	'type',
	'participant',
	'recipient',
	'peer_recipient_pn',
	'peer_recipient_lid',
	'peer_recipient_username',
	'verified_name'
])

const withoutReservedEnvelopeAttrs = (attrs?: { [_: string]: string }): { [_: string]: string } => {
	const extras: { [_: string]: string } = {}
	for (const [key, value] of Object.entries(attrs ?? {})) {
		if (!RESERVED_ENVELOPE_ATTRS.has(key)) {
			extras[key] = value
		}
	}

	return extras
}

export const makeMessagesSocket = (config: SocketConfig) => {
	const {
		logger,
		linkPreviewImageThumbnailWidth,
		autoImageFromLinkInNewsletter,
		generateHighQualityLinkPreview,
		options: httpRequestOptions,
		patchMessageBeforeSending,
		cachedGroupMetadata,
		enableRecentMessageCache,
		maxMsgRetryCount,
		enableInteractiveMessages,
		enforceAnnounceAdmin
	} = config
	const sock = makeNewsletterSocket(config)
	const tcTokenBucketPolicy = resolveTcTokenBucketPolicy(config.transportProfile, config.tcTokenAbProps)
	const csTokenMode = resolveCsTokenMode(config.csTokenMode)
	const coldOutboundMode: ColdOutboundMode = config.coldOutboundMode ?? 'legacy'
	const coldOutboundReadiness = (policy: Pick<OutboundPolicySnapshot, 'reachout' | 'capping'>) =>
		evaluateColdOutboundReadiness({
			mode: coldOutboundMode,
			...policy,
			nctSalt: authState.creds.nctSalt,
			abProps: authState.creds.abProps?.values,
			csTokenMode
		})
	const {
		ev,
		authState,
		messageMutex,
		signalRepository,
		sessionActivityTracker,
		upsertMessage,
		query,
		fetchPrivacySettings,
		fetchAccountReachoutTimelock,
		fetchNewChatMessageCap,
		fetchStartChatTrustSignals,
		sendNode,
		groupMetadata,
		groupToggleEphemeral,
		registerSocketDrainHandler,
		registerSocketEndHandler,
		runWithSocketOperation
	} = sock
	const assertNativeAndroidIntegrityReady = (
		sock as typeof sock & { assertNativeAndroidIntegrityReady?: (egress?: 'message' | 'call') => void }
	).assertNativeAndroidIntegrityReady
	/** Shared with messages-recv so a prompt secret exists before the bot can answer. */
	const msmsgSecretCache: MsmsgSecretCache = makeMsmsgSecretCache()
	;(sock as typeof sock & { __msmsgSecretCache?: MsmsgSecretCache }).__msmsgSecretCache = msmsgSecretCache
	const currentClientSenderSource = () =>
		classifyCurrentClientMessageSenderSource(config.transportProfile, authState.creds.me?.id)
	const groupAggregateSelfJids = [authState.creds.me?.id, authState.creds.me?.lid].filter((jid): jid is string => !!jid)
	let groupReceiptAggregates: GroupReceiptAggregateStore
	try {
		// Lock contention while persisting the self identities does not throw (the ledger retries it
		// in its first retention slice), so reaching the catch means the ledger cannot use this msgstore
		// handle (for example, missing aggregate tables). An unusable store fails socket creation earlier.
		groupReceiptAggregates = new GroupReceiptAggregateStore(
			config.multiDbStore ? (config.multiDbStore as MultiDbSqliteStore).handle('msgstore.db') : undefined,
			groupAggregateSelfJids
		)
	} catch (error) {
		// Explicit degradation for this socket's lifetime: every aggregate carries `durable: false`,
		// and receipts ingested now are not in the durable ledger the next socket opens.
		logger.error(
			{ error, code: 'GROUP_AGGREGATE_LEDGER_NOT_DURABLE' },
			'group aggregate durable ledger unavailable; this socket uses a non-durable memory ledger'
		)
		groupReceiptAggregates = new GroupReceiptAggregateStore(undefined, groupAggregateSelfJids)
	}

	const emitGroupReceiptAggregate = (aggregate: ReturnType<GroupReceiptAggregateStore['get']>) => {
		try {
			ev.emit('message.group-receipt.aggregate', aggregate)
		} catch (error) {
			logger.warn({ error }, 'group aggregate listener failed')
		}

		return aggregate
	}

	// The queue subscribes to the ledger's committed writes, so send-only snapshots also drive
	// bounded retention. Its error callback carries work faults and backlog degradation alike.
	// A receipt's legacy event is emitted into the event buffer when it buffers (every handled
	// stanza, and the offline phase): its aggregate publication waits for the flush that delivers it.
	// (Only the socket's buffered emitter has these methods; a plain emitter buffers nothing.)
	const bufferedEv = ev as Partial<Pick<typeof ev, 'isBuffering' | 'getStatistics' | 'process'>>
	const groupAggregateEventBuffer =
		typeof bufferedEv.isBuffering === 'function' &&
		typeof bufferedEv.getStatistics === 'function' &&
		typeof bufferedEv.process === 'function'
			? { isBuffering: () => ev.isBuffering(), flushCount: () => ev.getStatistics().totalFlushes }
			: undefined
	const groupAggregateQueue = new GroupAggregateQueue(
		groupReceiptAggregates,
		emitGroupReceiptAggregate,
		error => logger.warn({ error }, 'group aggregate queue fault or degradation'),
		{ eventBuffer: groupAggregateEventBuffer }
	)
	const stopGroupAggregateFlushWake = groupAggregateEventBuffer
		? ev.process(() => {
				groupAggregateQueue.eventsDelivered()
			})
		: () => {}

	/**
	 * Returns the key's aggregate read right after the write. Its event is emitted synchronously,
	 * except while the event buffer buffers: a legacy receipt of this key may be held there (the read
	 * already counts it), so the publication goes through the queue and is emitted after the flush
	 * that delivers it, reading the then-current state. This covers the server-ACK hook as well. A
	 * refused trusted proof (cap) still marked the key incomplete: publish that state (or queue it),
	 * then throw. A failed read after a committed write is retried by the queue instead of being lost.
	 */
	const observeGroupRecipientEvidence = (key: WAMessageKey, evidence: GroupRecipientEvidence) => {
		const { written, refused } = groupReceiptAggregates.recordEvidence(key, evidence)
		if (refused && !written) throw refused
		let aggregate: ReturnType<GroupReceiptAggregateStore['get']>
		try {
			aggregate = groupReceiptAggregates.get(key)
		} catch (error) {
			groupAggregateQueue.publication(key)
			throw refused ?? error
		}

		if (groupAggregateEventBuffer?.isBuffering()) groupAggregateQueue.publication(key)
		else emitGroupReceiptAggregate(aggregate)
		if (refused) throw refused
		return aggregate
	}

	const reconcileGroupReceiptAliases = (mappings: Parameters<GroupReceiptAggregateStore['reconcileAliases']>[0]) => {
		try {
			groupAggregateQueue.aliases(mappings)
		} catch (error) {
			logger.warn({ error }, 'group aggregate alias capture failed')
		}
	}

	// Aliases reach the ledger as committed pairs only: the mapping store persists every
	// lid-mapping.update (chats listener) and announces new or changed pairs after they are durable,
	// in chunks of at most its batch size (975) with event-loop yields between them. Capturing the
	// raw update instead would write an unbounded history-sync batch synchronously in one turn.
	ev.on('lid-mapping.committed', reconcileGroupReceiptAliases)
	const stopGroupAggregateQueue = () => {
		groupAggregateQueue.stop()
		stopGroupAggregateFlushWake()
	}

	// Transport close is untyped on the socket API; ev close covers all transports.
	const groupAggregateTransport = (sock as { ws?: { on?: (event: string, listener: () => void) => void } }).ws
	groupAggregateTransport?.on?.('close', stopGroupAggregateQueue)
	ev.on('connection.update', ({ connection }) => {
		if (connection === 'close') stopGroupAggregateQueue()
	})
	// The committed-pair subscription outlives the stopped queue: a mapping write still in flight at
	// close commits while teardown drains Signal/LID work, and a durable ledger writes that pair into
	// its inbox for the next socket (a stopped queue schedules nothing). It ends once the mapping
	// store has finished (resolved or rejected), including a teardown that defers that drain, and at
	// the latest LID_MAPPING_DESTROY_TIMEOUT_MS after this handler runs (after the repository's own
	// bounded drain), so a drain that never settles cannot pin the listener and the queue it holds.
	// A pair committed after that is still in the mapping store but not in the aggregate inbox.
	registerSocketEndHandler(() => {
		const unsubscribe = () => {
			clearTimeout(deadline)
			ev.off('lid-mapping.committed', reconcileGroupReceiptAliases)
		}

		const deadline = setTimeout(unsubscribe, LID_MAPPING_DESTROY_TIMEOUT_MS)
		deadline.unref?.()
		Promise.resolve()
			.then(() => signalRepository.waitForClose())
			.then(unsubscribe, unsubscribe)
	})

	/**
	 * Newsletter (channel) link upgrade.
	 *
	 * When the destination is a newsletter and the caller is sending plain
	 * text containing a URL, upgrade the message to an `imageMessage` with
	 * the URL's og:image as media and the original text as caption. This
	 * matches how news outlets (g1 in our reference capture) post articles
	 * in channels: full-resolution image + caption with title and URL.
	 *
	 * Without this upgrade, channels show the raw URL with no preview at
	 * all — the official mobile client never auto-generates one for posts
	 * in channels, so any preview a Baileys caller produces is the only
	 * preview that exists.
	 *
	 * Best-effort: if og:image is missing, unreachable, or times out, the
	 * original text content is returned unchanged so the send still goes
	 * out as text. Non-newsletter JIDs and non-text content always return
	 * the original.
	 *
	 * Security note (residual risk, accepted): `getUrlInfo` fetches the
	 * page to extract og:image, and the upload step later fetches the
	 * og:image URL itself. Both reuse the same fetch path Baileys uses
	 * everywhere else, so no NEW SSRF surface is introduced — but the
	 * 3s timeout, opt-in flag, and the fact that only newsletter owners
	 * can trigger this make the residual risk acceptable for the feature.
	 * Hosts that need strict egress filtering should set
	 * `autoImageFromLinkInNewsletter: false` and produce their own image
	 * messages upstream of `sendMessage`.
	 */
	const tryUpgradeNewsletterLinkToImage = async (
		jid: string,
		content: AnyMessageContent
	): Promise<AnyMessageContent> => {
		if (autoImageFromLinkInNewsletter === false) return content
		if (!isJidNewsletter(jid)) return content
		// Only act on a bare `{ text }`. If caller is already sending image,
		// video, document, etc. — respect their intent.
		if (typeof content !== 'object' || content === null) return content
		const text = (content as { text?: string }).text
		if (typeof text !== 'string' || text.length === 0) return content
		// Stricter than checking known media keys: any non-text field
		// (mentions, contextInfo, linkPreview: false, edit, quoted, etc.)
		// signals the caller has intent beyond a bare text + URL post.
		// Refuse to silently drop those by upgrading. The newsletter
		// broadcast nature means mentions and replies aren't meaningful
		// in practice, but respecting the input shape avoids surprise
		// regressions for callers that pass extra fields.
		const hasExtraFields = Object.keys(content).some(k => k !== 'text')
		if (hasExtraFields) return content

		// Find the first URL in the text.
		URL_REGEX.lastIndex = 0
		const match = URL_REGEX.exec(text)
		if (!match) return content
		const url = match[0]

		try {
			const info = await getUrlInfo(url, {
				thumbnailWidth: linkPreviewImageThumbnailWidth,
				fetchOpts: {
					timeout: 3_000,
					...(httpRequestOptions || {})
				},
				logger
			})
			const ogImage = info?.originalThumbnailUrl
			if (!ogImage) return content

			logger?.debug({ jid, url, ogImage }, 'newsletter link upgrade: posting as imageMessage with og:image')
			return {
				image: { url: ogImage },
				caption: text
			} as AnyMessageContent
		} catch (err) {
			logger?.debug(
				{ jid, url, err: (err as Error | null | undefined)?.message },
				'newsletter link upgrade: og:image fetch failed, falling back to text'
			)
			return content
		}
	}

	const getLIDForPN = signalRepository.lidMapping.getLIDForPN.bind(signalRepository.lidMapping)
	const getKnownLIDForPN = signalRepository.lidMapping.getKnownLIDForPN.bind(signalRepository.lidMapping)
	const getPNForLID = signalRepository.lidMapping.getPNForLID.bind(signalRepository.lidMapping)
	const getKnownPNForLID = signalRepository.lidMapping.getKnownPNForLID.bind(signalRepository.lidMapping)

	/**
	 * This account's verified-name certificate serial — the value W4B stamps as
	 * the `verified_name` envelope attr (`X/C28989Cmn` fetch → `X/DIX.C7i`
	 * parse; the cert blob serial overrides the attr). Cached in creds after the
	 * first fetch so later sends never wait. Regular accounts have no
	 * certificate: the failure is memoized per connection, so a missing cert
	 * costs at most one `w:biz` IQ per session and the attr is simply omitted.
	 */
	let selfVerifiedNameSerial: Promise<string | undefined> | undefined
	const getSelfVerifiedNameSerial = async (): Promise<string | undefined> => {
		const cached = authState.creds.verifiedNameSerial
		if (cached) return cached
		if (!selfVerifiedNameSerial) {
			selfVerifiedNameSerial = (async () => {
				const candidates = [authState.creds.me?.id, authState.creds.me?.lid]
					.map(jid => (jid ? jidNormalizedUser(jid) : undefined))
					.filter((jid): jid is string => !!jid)
				for (const userJid of [...new Set(candidates)]) {
					try {
						const cert = await fetchBizVNameCert(query, userJid)
						if (cert?.serial) {
							ev.emit('creds.update', { verifiedNameSerial: cert.serial })
							return cert.serial
						}
					} catch (err) {
						logger.debug({ err, userJid }, 'verified-name certificate lookup failed')
					}
				}

				return undefined
			})()
		}

		return selfVerifiedNameSerial
	}

	/** Bare user jid or explicit `:0` device — the only targets A07 stamps peer_recipient_* for. */
	const isPrimaryUserTargetJid = (jid: string | undefined): boolean => {
		if (!jid || !(isAnyPnUser(jid) || isAnyLidUser(jid))) return false
		const decoded = jidDecode(jid)
		return !!decoded && (decoded.device === undefined || decoded.device === 0)
	}

	/**
	 * A06 receipt addressing: the sender's device jid. The stanza `from`/`participant`
	 * normally carries the device; when it was bare (primary sender) the captured
	 * receipts use explicit `:0` (`from='6274@lid'` → `to='6274:0@lid'`).
	 */
	const withExplicitSenderDevice = (jid: string, senderDeviceJid?: string | null): string => {
		const base = senderDeviceJid && areJidsSameUser(senderDeviceJid, jid) ? senderDeviceJid : jid
		if (isPnUser(base) || isLidUser(base)) {
			const atIndex = base.indexOf('@')
			const userPart = base.slice(0, atIndex)
			if (!userPart.includes(':')) {
				return `${userPart}:0@${base.slice(atIndex + 1)}`
			}
		}

		return base
	}

	/** Encrypted message-secret envelopes use raw phone identities in HKDF info. */
	const resolveSecretCryptoJid = async (
		jid: string | null | undefined,
		fallback?: string
	): Promise<string | undefined> => {
		if (!jid) return fallback
		const normalized = jidNormalizedUser(jid)
		if (!isAnyLidUser(normalized)) return normalized
		const pn = await getPNForLID(normalized)
		if (!pn) return undefined
		return jidNormalizedUser(pn)
	}

	const prepareMessageSecretCryptoContent = async (
		content: AnyMessageContent,
		userJid: string
	): Promise<AnyMessageContent> => {
		if (typeof content !== 'object' || content === null) return content

		if ('channelComment' in content && !!content.channelComment) {
			const comment = content.channelComment
			const senderJid = await resolveSecretCryptoJid(comment.senderJid, userJid)
			const targetAuthorJid = await resolveSecretCryptoJid(
				comment.targetAuthorJid || (comment.targetMessageKey.fromMe ? senderJid : comment.targetMessageKey.participant)
			)
			if (!senderJid || !targetAuthorJid) {
				throw new Boom('LID→PN mapping required to send an encrypted channel comment is unavailable', {
					statusCode: 400
				})
			}

			return {
				...content,
				channelComment: { ...comment, senderJid, targetAuthorJid }
			}
		}

		if ('eventResponse' in content && !!content.eventResponse) {
			const rsvp = content.eventResponse
			const eventKey = rsvp.eventKey
			const responderJid = await resolveSecretCryptoJid(rsvp.responderJid, userJid)
			const eventCreatorJid = await resolveSecretCryptoJid(
				rsvp.eventCreatorJid || (eventKey?.fromMe ? responderJid : eventKey?.participant || eventKey?.remoteJid)
			)
			if (!responderJid || !eventCreatorJid) {
				throw new Boom('LID→PN mapping required to send an encrypted event response is unavailable', {
					statusCode: 400
				})
			}

			return {
				...content,
				eventResponse: { ...rsvp, responderJid, eventCreatorJid }
			}
		}

		if ('react' in content && !!content.react?.parentMessageSecret) {
			const react = content.react
			const targetKey = react.key
			if (!targetKey?.id) {
				throw new Boom('react.key.id is required for an encrypted CAG reaction', { statusCode: 400 })
			}

			const senderJid = await resolveSecretCryptoJid(react.senderJid, userJid)
			const targetAuthorJid = await resolveSecretCryptoJid(
				react.targetAuthorJid || (targetKey.fromMe ? senderJid : targetKey.participant)
			)
			if (!senderJid || !targetAuthorJid) {
				throw new Boom('LID→PN mapping required to send an encrypted CAG reaction is unavailable', {
					statusCode: 400
				})
			}

			return {
				...content,
				react: { ...react, senderJid, targetAuthorJid }
			}
		}

		return content
	}

	const userDevicesCache =
		config.userDevicesCache ||
		new NodeCache<JidWithDevice[]>({
			stdTTL: DEFAULT_CACHE_TTLS.USER_DEVICES, // 5 minutes
			useClones: false,
			// Audit memory — cap defined in DEFAULT_CACHE_MAX_KEYS but never
			// applied here. NodeCache TTL re-extends on every `.set()`, so
			// under sustained traffic the TTL never expires; only `maxKeys`
			// provides a hard ceiling. Empirical Frida capture on WA Android
			// 2.26.21.75 confirms each outbound group msg can lazy-discover
			// a new device → in a gateway with 50 active groups × 100 members
			// × 1.5 devices avg the cache hits ~7,500 entries (already over
			// the intended 5,000 cap).
			maxKeys: DEFAULT_CACHE_MAX_KEYS.USER_DEVICES
		})
	/** Serializes writes to userDevicesCache across USync refresh and device-notification handling. */
	const devicesMutex = makeMutex()
	let lastLiveLocationSequenceNumber = 0
	const nextLiveLocationSequenceNumber = (): number => {
		// LocationSharingManager derives the first persisted sequence from the
		// server-adjusted millisecond clock multiplied by 1000, then increments
		// it. Preserve monotonicity when two shares start within one millisecond.
		const candidate = Date.now() * 1000 + 1
		lastLiveLocationSequenceNumber = Math.max(candidate, lastLiveLocationSequenceNumber + 1)
		return lastLiveLocationSequenceNumber
	}

	// Initialize message retry manager if enabled. Pass a typed backend when a
	// multi-db-sqlite store is wired so base-key anchors mirror into the
	// `message_base_key` table AND held stanzas mirror into
	// `unordered_stanza_queue` (both best-effort; the in-memory caches stay
	// primary). One SignalTypedBackend satisfies both mirror interfaces.
	const retryTypedBackend = config.multiDbStore
		? new SignalTypedBackend((config.multiDbStore as MultiDbSqliteStore).handle('axolotl.db'))
		: undefined
	const messageRetryManager = enableRecentMessageCache
		? new MessageRetryManager(logger, maxMsgRetryCount, retryTypedBackend, retryTypedBackend)
		: null
	/**
	 * ACK correlation must not depend on the optional retry cache. Consumers may
	 * disable that cache, while Android still schedules the trusted-contact job
	 * after a positive server ACK. Keep a short-lived, payload-free eligibility
	 * index keyed by the wire and canonical JIDs; it contains no message bytes
	 * or token material.
	 */
	const tcTokenAckEligibility = new TcTokenAckEligibilityIndex()

	// Send-side location.db mirror. Duration is also attached to every
	// encrypted child by relayMessage, matching Android's live-location
	// transport contract.
	let sendLocationBackend: LocationBackend | undefined
	if (config.multiDbStore) {
		try {
			sendLocationBackend = new LocationBackend((config.multiDbStore as MultiDbSqliteStore).handle('location.db'))
		} catch (err) {
			// A bad handle / failed `prepare` must not break socket setup — the
			// mirror is best-effort; sends keep working without it.
			logger.warn({ err }, 'location.db backend init failed — sent-live-location mirror disabled')
		}
	}

	// msgstore.db reader for the deletion check before a sent share is recorded
	// (a second wrapper over the same connection, as messages-recv keeps one).
	// Without it, a share is recorded without that check.
	let sendMessageStore: MessageStoreBackend | undefined
	if (sendLocationBackend) {
		try {
			const msgstore = (config.multiDbStore as MultiDbSqliteStore).handle('msgstore.db')
			sendMessageStore = new MessageStoreBackend(msgstore, new JidMapBackend(msgstore))
		} catch (err) {
			logger.warn({ err }, 'msgstore.db reader init failed — sent live-location shares skip the deletion check')
		}
	}

	// Recent_stickers mirror: sending a sticker makes it "recent"
	// (mirrors the mobile). Best-effort; a bad handle just disables the mirror.
	let sendStickersBackend: StickersBackend | undefined
	if (config.multiDbStore) {
		try {
			sendStickersBackend = new StickersBackend((config.multiDbStore as MultiDbSqliteStore).handle('stickers.db'))
		} catch (err) {
			logger.warn({ err }, 'stickers.db backend init failed — recent-sticker mirror disabled')
		}
	}

	// Prevent race conditions in Signal session encryption by user
	const encryptionMutex = makeKeyedMutex()
	const directRecipientPreflightMutex = makeKeyedMutex()
	// Account restriction state for new-chat sends, kept like the app keeps
	// it: from the server's notifications, and refetched only when stale.
	const outboundPolicy = makeOutboundPolicyCache({
		fetchReachout: () => fetchAccountReachoutTimelock(false),
		fetchCapping: fetchNewChatMessageCap,
		logger
	})
	ev.on('connection.update', ({ reachoutTimeLock }) => {
		if (reachoutTimeLock) outboundPolicy.setReachout(reachoutTimeLock)
	})
	ev.on('message-capping.update', info => outboundPolicy.setCapping(info))
	/**
	 * The account's reachout timelock and new-chat quota (total, used,
	 * remaining, cycle). `refresh` asks the server instead of the cache.
	 */
	const getOutboundPolicyState = async ({ refresh = false }: { refresh?: boolean } = {}) => {
		const snapshot = await outboundPolicy.get({ force: refresh })
		return { ...snapshot, newChatQuota: describeNewChatQuota(snapshot.capping) }
	}

	/**
	 * Whether a new 1:1 chat can start now under `coldOutboundMode`, plus
	 * every gap the stricter modes would report (`gaps`) and the NCT inputs
	 * behind them, so an operator sees why a first message carries no
	 * `<cstoken>`. The start-chat trust lookup is per recipient and not here.
	 */
	const getColdOutboundReadiness = async ({ refresh = false }: { refresh?: boolean } = {}) => {
		const state = await getOutboundPolicyState({ refresh })
		const restriction = evaluateOutboundPolicy({ reachout: state.reachout, capping: state.capping }).restriction
		const reasons = [...(restriction ? [restriction.code] : []), ...coldOutboundReadiness(state)]
		const abProps = authState.creds.abProps?.values
		return {
			mode: coldOutboundMode,
			coldOutboundAllowed: reasons.length === 0,
			reasons,
			gaps: evaluateColdOutboundReadiness({
				mode: 'strict',
				...state,
				nctSalt: authState.creds.nctSalt,
				abProps,
				csTokenMode
			}),
			nct: {
				saltPresent: !!authState.creds.nctSalt?.length,
				csTokenMode,
				// `undefined`: not received yet. 24915 is what makes the primary create the salt.
				abProp24941: abProps?.['24941'],
				abProp24915: abProps?.['24915']
			},
			restriction,
			reachout: state.reachout,
			newChatQuota: state.newChatQuota
		}
	}

	const tcTokenLifecycle = new TcTokenLifecycleService({
		keys: authState.keys,
		resolvers: { getLIDForPN, getPNForLID },
		logger,
		bucketPolicy: tcTokenBucketPolicy,
		send: job => {
			const t = job.issueTimestamp.toString()
			return query(
				{
					tag: 'iq',
					attrs: { to: S_WHATSAPP_NET, type: 'set', xmlns: 'privacy' },
					content: [
						{
							tag: 'tokens',
							attrs: {},
							content: [
								{
									tag: 'token',
									attrs: { jid: job.canonicalJid, t, type: 'trusted_contact' }
								}
							]
						}
					]
				},
				job.timeoutMs
			)
		}
	})
	const startTcTokenRecovery = ({ connection }: { connection?: string }) => {
		if (connection !== 'open') return
		void tcTokenLifecycle
			.startRecovery()
			.catch(error =>
				logger.warn({ error }, 'durable trusted-contact token recovery could not start; jobs remain persisted')
			)
	}

	ev.on('connection.update', startTcTokenRecovery)
	registerSocketDrainHandler(async () => {
		ev.off('connection.update', startTcTokenRecovery)
		await tcTokenLifecycle.stop()
	})

	let mediaConn: Promise<MediaConnInfo> | undefined
	/**
	 * Per-socket media host (Upstream #2432). Starts at `DEF_MEDIA_HOST`
	 * (`mmg.whatsapp.net`) and is refreshed every time `refreshMediaConn`
	 * fetches a new `media_conn`. The server can publish a non-default
	 * CDN host for regional balancing — honoring it shaves the round-trip
	 * latency on every `getUrlFromDirectPath` produced by media updates.
	 *
	 * No behavior change for the default case: when the server returns
	 * `mmg.whatsapp.net` (the historical default), this variable stays at
	 * `DEF_MEDIA_HOST` and the URLs are identical to the pre-port build.
	 */
	let mediaHost: string = DEF_MEDIA_HOST
	/**
	 * Single-flight guard for the media-conn fetch (adapted from upstream #2579 Stage 9).
	 * Two concurrent callers used to both observe `mediaConn` as expired and both
	 * reassign the in-flight promise, leaking the first fetch's result. The mutex
	 * ensures only one refresh runs at a time; subsequent callers await the
	 * in-flight or reuse the freshly-cached value.
	 */
	const mediaConnMutex = makeMutex()
	/**
	 * Safely await the cached `mediaConn` promise. If a previous fetch stored a
	 * REJECTED promise, awaiting it again would just rethrow forever and poison
	 * every subsequent caller with the stale failure — there'd be no way to retry.
	 * Clear the cache slot on rejection so the next caller falls through to a
	 * fresh `media_conn` query.
	 */
	const safeAwaitMediaConn = async (): Promise<MediaConnInfo | undefined> => {
		if (!mediaConn) return undefined
		try {
			return await mediaConn
		} catch (err) {
			logger.warn({ err }, 'previous media_conn fetch failed, will retry')
			mediaConn = undefined
			return undefined
		}
	}

	const refreshMediaConn = async (forceGet = false): Promise<MediaConnInfo> => {
		const cached = await safeAwaitMediaConn()
		if (cached && !forceGet && new Date().getTime() - cached.fetchDate.getTime() <= cached.ttl * 1000) {
			return cached
		}

		return mediaConnMutex.mutex(async () => {
			// Re-check inside the lock: another caller may have refreshed while
			// we were waiting on the mutex.
			const after = await safeAwaitMediaConn()
			if (after && !forceGet && new Date().getTime() - after.fetchDate.getTime() <= after.ttl * 1000) {
				return after
			}

			mediaConn = (async () => {
				const result = await query({
					tag: 'iq',
					attrs: {
						type: 'set',
						xmlns: 'w:m',
						to: S_WHATSAPP_NET
					},
					content: [{ tag: 'media_conn', attrs: {} }]
				})
				const mediaConnNode = getBinaryNodeChild(result, 'media_conn')
				if (!mediaConnNode) throw new Boom('Missing media_conn node')
				// TODO: explore full length of data that whatsapp provides
				const node: MediaConnInfo = {
					hosts: getBinaryNodeChildren(mediaConnNode, 'host').map(({ attrs }) => ({
						hostname: attrs.hostname!,
						// R2: captured from the server's media_conn but intentionally NOT
						// enforced client-side before upload — the engine relies on the
						// server's own size rejection (failed_server_rejected_media), like
						// the app. A pre-upload check is deferred on purpose (a conservative
						// announced limit could otherwise reject valid uploads).
						maxContentLengthBytes: +attrs.maxContentLengthBytes!
					})),
					auth: mediaConnNode.attrs.auth!,
					ttl: +mediaConnNode.attrs.ttl!,
					fetchDate: new Date()
				}
				// Upstream #2432: pick up the server-published CDN host for this socket.
				// Falls back to the existing `mediaHost` (initially `DEF_MEDIA_HOST`) when
				// the server returns an empty host list — behavior unchanged for that case.
				// PR #490 review (Copilot P3): check `hosts[0]?.hostname` truthy — guards
				// against an empty-string hostname slot, which would otherwise produce
				// `https:///${directPath}` (malformed) on the next media URL build.
				if (node.hosts[0]?.hostname) {
					mediaHost = node.hosts[0].hostname
				}

				logger.debug('fetched media conn')
				return node
			})()

			return mediaConn
		})
	}

	/**
	 * generic send receipt function
	 * used for receipts of phone call, read, delivery etc.
	 *
	 * Wire shape per `X/AbstractC29398Cuq.A00` and the captured W4B receipts:
	 * attrs `to, id, type?, participant?, recipient?, sts?` — never `t`.
	 * `sts` is the exact inbound echo (read receipts carry it), delivery
	 * receipts are type-less (bare `<receipt to id/>` — captured peer ack),
	 * and `to`/`participant` carry the SENDER's device jid
	 * (`X/AbstractC29271CsI.A06` — bare from becomes explicit `:0`).
	 * */
	const sendReceipt = async (
		jid: string,
		participant: string | undefined,
		messageIds: string[],
		type: MessageReceiptType,
		sts?: string | null
	) => {
		if (!messageIds || messageIds.length === 0) {
			throw new Boom('missing ids in receipt')
		}

		// The read-family receipt is the last one a message id gets (delivery
		// and hist_sync receipts precede it), so it consumes the entry. Earlier
		// receipts peek: spending the echo here would leave the later read
		// receipt without its `sts` and the sender's device. A miss (restart,
		// TTL, eviction) falls back to bare-jid `:0` addressing with no `sts`.
		const echo =
			type === 'read' || type === 'read-self' || type === 'played'
				? takeMessageEcho(authState.creds.me?.id, messageIds[0])
				: getMessageEcho(authState.creds.me?.id, messageIds[0])
		const receiptSts = sts ?? echo?.sts
		const isSenderReceipt = type === 'sender' && (isPnUser(jid) || isLidUser(jid))

		let to = jid
		let participantAttr: string | undefined
		let recipientAttr: string | undefined
		if (isSenderReceipt) {
			if (!participant) throw new Boom('Missing participant for sender receipt')
			to = participant
			recipientAttr = jid
		} else if (participant) {
			// group/broadcast: to = chat, participant = sending device (A06)
			to = jid
			participantAttr = withExplicitSenderDevice(participant, echo?.senderDeviceJid)
		} else {
			to = withExplicitSenderDevice(jid, echo?.senderDeviceJid)
		}

		const attrs: BinaryNode['attrs'] = {}
		attrs.to = to
		attrs.id = messageIds[0]!
		// A00 writes `type` only when non-null — a plain delivery receipt is the
		// bare `<receipt to id/>` seen on the wire (captured partner delivery ack
		// and companion peer ack).
		if (type) {
			attrs.type = type
		}

		if (participantAttr) {
			attrs.participant = participantAttr
		}

		if (recipientAttr) {
			attrs.recipient = recipientAttr
		}

		if (receiptSts) {
			attrs.sts = receiptSts
		}

		const node: BinaryNode = {
			tag: 'receipt',
			attrs
		}

		const remainingMessageIds = messageIds.slice(1)
		if (remainingMessageIds.length) {
			node.content = [
				{
					tag: 'list',
					attrs: {},
					content: remainingMessageIds.map(id => ({
						tag: 'item',
						attrs: { id }
					}))
				}
			]
		}

		logger.debug({ attrs: node.attrs, messageIds }, 'sending receipt for messages')
		await sendNode(node)
	}

	/** Correctly bulk send receipts to multiple chats, participants */
	const sendReceipts = async (keys: WAMessageKey[], type: MessageReceiptType) => {
		const recps = aggregateMessageKeysNotFromMe(keys)
		for (const { jid, participant, messageIds } of recps) {
			await sendReceipt(jid, participant, messageIds, type)
		}
	}

	/** Bulk read messages. Keys can be from different chats & participants */
	const readMessages = async (keys: WAMessageKey[]) => {
		const privacySettings = await fetchPrivacySettings()
		// based on privacy settings, we have to change the read type
		const readType = privacySettings.readreceipts === 'all' ? 'read' : 'read-self'
		await sendReceipts(keys, readType)
	}

	/** Device info with wire JID */
	type DeviceWithJid = JidWithDevice & {
		jid: string
	}

	/** Fetch all the devices we've to send a message to */
	const getUSyncDevices = async (
		jids: string[],
		useCache: boolean,
		ignoreZeroDevices: boolean
	): Promise<DeviceWithJid[]> => {
		const deviceResults: DeviceWithJid[] = []

		if (!useCache) {
			logger.debug('not using cache for devices')
		}

		const toFetch: string[] = []

		const jidsWithUser = jids
			.map(jid => {
				const decoded = jidDecode(jid)
				const user = decoded?.user
				const device = decoded?.device
				const isExplicitDevice = typeof device === 'number' && device >= 0

				if (isExplicitDevice && user) {
					deviceResults.push({
						user,
						device,
						jid
					})
					return null
				}

				jid = jidNormalizedUser(jid)
				return { jid, user }
			})
			.filter(jid => jid !== null)

		let mgetDevices: undefined | Record<string, FullJid[] | undefined>

		if (useCache && userDevicesCache.mget) {
			const usersToFetch = jidsWithUser.map(j => j?.user).filter(Boolean) as string[]
			mgetDevices = await userDevicesCache.mget(usersToFetch)
		}

		for (const { jid, user } of jidsWithUser) {
			if (useCache) {
				const devices =
					mgetDevices?.[user!] ||
					(userDevicesCache.mget ? undefined : ((await userDevicesCache.get(user!)) as FullJid[]))
				if (devices) {
					const devicesWithJid = devices.map(d => ({
						...d,
						jid: jidEncode(d.user, d.server, d.device)
					}))
					deviceResults.push(...devicesWithJid)

					logger.trace({ user }, 'using cache for devices')
				} else {
					toFetch.push(jid)
				}
			} else {
				toFetch.push(jid)
			}
		}

		if (!toFetch.length) {
			return deviceResults
		}

		const requestedLidUsers = new Set<string>()
		for (const jid of toFetch) {
			if (isAnyLidUser(jid)) {
				const user = jidDecode(jid)?.user
				if (user) requestedLidUsers.add(user)
			}
		}

		const query = new USyncQuery().withContext('message').withDeviceProtocol().withLIDProtocol()

		const users = await mapParticipantFanout(toFetch, async jid => {
			const user = new USyncUser().withId(jid)
			const privacyToken = await resolveUsableTcTokenForJid({
				authState,
				jid,
				getLIDForPN,
				getPNForLID,
				bucketPolicy: tcTokenBucketPolicy
			})
			if (privacyToken.buffer) user.withPrivacyToken(privacyToken.buffer, privacyToken.timestamp)
			return user
		})
		for (const user of users) query.withUser(user)

		const result = await sock.executeUSyncQuery(query)

		if (result) {
			// Keep the PN/LID aliases returned by USync. The row's `id` is not
			// guaranteed to be the PN: cold-recipient responses may use `new_jid`
			// or a LID as the primary identity.
			const lidResults = mapUSyncResultToLIDMappings(result.list, toFetch)
			if (lidResults.length > 0) {
				logger.trace('Storing LID maps from device call')
				await signalRepository.lidMapping.storeLIDPNMappings(lidResults)

				// Force-refresh sessions for newly mapped LIDs to align identity addressing
				try {
					const lids = lidResults.map(a => a.lid)
					if (lids.length) {
						await assertSessions(lids, true)
					}
				} catch (e) {
					logger.warn({ e, count: lidResults.length }, 'failed to assert sessions for newly mapped LIDs')
				}
			}

			const meId = authState.creds.me?.id
			if (!meId) throw new Boom('Not authenticated', { statusCode: 401 })
			const meLid = authState.creds.me?.lid || ''

			const extracted = extractDeviceJids(result?.list, meId, meLid, ignoreZeroDevices)
			const deviceMap: { [_: string]: FullJid[] } = {}

			for (const item of extracted) {
				deviceMap[item.user] = deviceMap[item.user] || []
				deviceMap[item.user]?.push(item)
			}

			// Process each user's devices as a group for bulk LID migration
			for (const [user, userDevices] of Object.entries(deviceMap)) {
				const isLidUser = requestedLidUsers.has(user)

				// Process all devices for this user
				for (const item of userDevices) {
					const finalJid = isLidUser
						? jidEncode(user, item.server, item.device)
						: jidEncode(item.user, item.server, item.device)

					deviceResults.push({
						...item,
						jid: finalJid
					})

					logger.debug(
						{
							user: item.user,
							device: item.device,
							finalJid,
							usedLid: isLidUser
						},
						'Processed device with LID priority'
					)
				}
			}

			await devicesMutex.mutex(async () => {
				// Audit ECACHEFULL — @cacheable/node-cache throws "Cache max keys amount
				// exceeded" when `maxKeys` is reached (instead of LRU-evicting). For
				// `mset` we fall back to a per-key path on ECACHEFULL so partial writes
				// don't surface as send failures; for `.set` we route through
				// `safeCacheSet` which already swallows ECACHEFULL with a debug log.
				// Either way, durable state is unaffected — a cache miss next round
				// triggers a USync refresh, same as a TTL-expired entry.
				if (userDevicesCache.mset) {
					try {
						await userDevicesCache.mset(Object.entries(deviceMap).map(([key, value]) => ({ key, value })))
					} catch (err) {
						const msg = (err as Error)?.message ?? ''
						if (!msg.includes('max keys') && !msg.includes('ECACHEFULL')) throw err
						logger.debug(
							{ entries: Object.keys(deviceMap).length },
							'userDevicesCache mset hit ECACHEFULL — falling back to per-key safeCacheSet'
						)
						for (const key in deviceMap) {
							if (deviceMap[key]) {
								await safeCacheSet(userDevicesCache, key, deviceMap[key], logger, 'userDevicesCache')
							}
						}
					}
				} else {
					for (const key in deviceMap) {
						if (deviceMap[key]) {
							await safeCacheSet(userDevicesCache, key, deviceMap[key], logger, 'userDevicesCache')
						}
					}
				}
			})

			const userDeviceUpdates: { [userId: string]: string[] } = {}
			for (const [userId, devices] of Object.entries(deviceMap)) {
				if (devices && devices.length > 0) {
					userDeviceUpdates[userId] = devices.map(d => d.device?.toString() || '0')
				}
			}

			if (Object.keys(userDeviceUpdates).length > 0) {
				try {
					await authState.keys.set({ 'device-list': userDeviceUpdates })
					logger.debug(
						{ userCount: Object.keys(userDeviceUpdates).length },
						'stored user device lists for bulk migration'
					)
				} catch (error) {
					logger.warn({ error }, 'failed to store user device lists')
				}
			}
		}

		return deviceResults
	}

	/**
	 * Resolve a previously unknown PN before its first direct send. The first
	 * USync validates registration and returns all identity aliases. Once the
	 * mapping is committed, devices are queried again by LID so Signal sessions
	 * are never built from a stale PN-addressed row.
	 */
	const newChatGate = {
		fetchReachout: async () => (await outboundPolicy.get()).reachout,
		fetchCapping: async () => (await outboundPolicy.get()).capping,
		hasPrivacyToken: async (jids: string[]) => {
			const aliases = [...new Set(jids.map(jid => jidNormalizedUser(jid)).filter(Boolean))]
			const tokens = await authState.keys.get('tctoken', aliases)
			return aliases.some(alias => !!tokens[alias]?.token?.length)
		},
		coldOutboundReadiness,
		logger
	}

	const preflightDirectRecipient = async (requestedJid: string) => {
		const requestedPn = jidNormalizedUser(requestedJid)
		if (isLidUser(requestedPn)) {
			// A new chat addressed straight to a LID has no PN to resolve, but it
			// is still a new chat: the same gate applies. The privacy token may be
			// filed under the PN alias, so the token check consults it too — via
			// the LOCAL mapping only (a remote lookup could make a remote LID look
			// like us) and never a PN that resolves to this account.
			if (isRegularUser(requestedPn) && !isOwnAccountJid([requestedPn], authState.creds.me)) {
				const knownPn = await getKnownPNForLID(requestedPn).catch(() => null)
				const knownPnNormalized = knownPn ? jidNormalizedUser(knownPn) : undefined
				const knownPnAlias =
					knownPnNormalized &&
					isAnyPnUser(knownPnNormalized) &&
					!isOwnAccountJid([knownPnNormalized], authState.creds.me)
						? knownPnNormalized
						: undefined
				await assertNewChatAllowed({
					...newChatGate,
					requestedJid: requestedPn,
					aliases: knownPnAlias ? [requestedPn, knownPnAlias] : [requestedPn]
				})
			}

			return undefined
		}

		if (!isAnyPnUser(requestedPn)) return undefined

		return directRecipientPreflightMutex.mutex(requestedPn, () =>
			runDirectRecipientPreflight<DeviceWithJid>({
				requestedJid: requestedPn,
				getKnownLIDForPN,
				getKnownPNForLID,
				...newChatGate,
				isOwnAccount: jids => isOwnAccountJid(jids, authState.creds.me),
				fetchStartChatTrustSignals,
				startChatTrustSignalsPolicy: config.startChatTrustSignalsPolicy ?? 'observe',
				resolveUSync: async phoneUser => {
					const query = new USyncQuery()
						.withContext('message')
						.withContactProtocol()
						.withLIDProtocol()
						.withDeviceProtocol()
						.withUsernameProtocol()
						.withUser(new USyncUser().withPhone(`+${phoneUser}`))
					return (await sock.executeUSyncQuery(query))?.list ?? []
				},
				storeMapping: mapping => signalRepository.lidMapping.storeLIDPNMappings([mapping]),
				onResolvedIdentity: identity => {
					const merges = buildDirectRecipientChatMerges(identity)
					if (merges.length > 0) ev.emit('chats.update', merges)
				},
				onResolvedUsername: resolution => {
					// Remember under both addressing aliases so A07 can stamp
					// peer_recipient_username on the next envelope either way.
					rememberUsername(resolution.lidJid, resolution.username)
					rememberUsername(resolution.pnJid, resolution.username)
					ev.emit('contacts.upsert', [
						{
							id: resolution.lidJid!,
							lid: resolution.lidJid,
							phoneNumber: resolution.pnJid,
							username: resolution.username
						}
					])
				},
				getDevices: lid => getUSyncDevices([lid], false, false),
				logger
			})
		)
	}

	/**
	 * Update Member Label
	 */
	const updateMemberLabel = (jid: string, memberLabel: string) => {
		return relayMessage(
			jid,
			{
				protocolMessage: {
					type: proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE,
					memberLabel: {
						label: memberLabel?.slice(0, 30),
						labelTimestamp: unixTimestampSeconds()
					}
				}
			},
			{
				additionalNodes: [
					{
						tag: 'meta',
						attrs: {
							tag_reason: 'user_update',
							appdata: 'member_tag'
						},
						content: undefined
					}
				]
			}
		)
	}

	const assertSessions = async (jids: string[], force?: boolean) => {
		let didFetchNewSession = false
		const uniqueJids = [...new Set(jids)]
		const jidsRequiringFetch: string[] = []

		logger.debug({ jids }, 'assertSessions call with jids')

		// Upstream #2432 fix: removed `peerSessionsCache` — its 'session exists' TTL outlived
		// session deletions caused by identity changes / Bad MAC, so a stale `true` would
		// short-circuit assertSessions and downstream encrypt would fail silently. Always
		// hit `validateSession` (cheap libsignal read) and let the result drive the decision.
		for (const jid of uniqueJids) {
			if (!force) {
				const sessionValidation = await signalRepository.validateSession(jid)
				if (sessionValidation.exists) {
					continue
				}
			}

			jidsRequiringFetch.push(jid)
		}

		if (jidsRequiringFetch.length) {
			// LID if mapped, otherwise original
			const pnJids = jidsRequiringFetch.filter(jid => isAnyPnUser(jid))
			const mappings = (await signalRepository.lidMapping.getLIDsForPNs(pnJids)) || []
			const wireJids = resolveSessionFetchJids(jidsRequiringFetch, mappings)

			logger.debug({ jidsRequiringFetch, wireJids }, 'fetching sessions')
			const result = await query({
				tag: 'iq',
				attrs: {
					xmlns: 'encrypt',
					type: 'get',
					to: S_WHATSAPP_NET
				},
				content: [
					{
						tag: 'key',
						attrs: {},
						content: wireJids.map(jid => {
							const attrs: { [key: string]: string } = { jid }
							if (force) attrs.reason = 'identity'
							return { tag: 'user', attrs }
						})
					}
				]
			})
			await parseAndInjectE2ESessions(result, signalRepository)
			didFetchNewSession = true
		}

		return didFetchNewSession
	}

	const canonicalizeCarouselRecipients = async (recipientJids: string[]): Promise<string[]> => {
		if (!recipientJids.length) {
			return recipientJids
		}

		const pnRecipients = [...new Set(recipientJids.filter(jid => isAnyPnUser(jid)))]
		if (!pnRecipients.length) {
			return recipientJids
		}

		const mappings = (await signalRepository.lidMapping.getLIDsForPNs(pnRecipients)) || []
		if (!mappings.length) {
			logger.debug({ recipientCount: recipientJids.length }, '[CAROUSEL] No PN→LID recipient mappings found')
			return recipientJids
		}

		const pnToLid = new Map(mappings.map(item => [item.pn, item.lid]))
		const mapped = recipientJids.map(jid => pnToLid.get(jid) || jid)
		const changed = mapped.filter((jid, index) => jid !== recipientJids[index]).length

		logger.info(
			{
				recipientCount: recipientJids.length,
				pnRecipients: pnRecipients.length,
				mappedRecipients: changed
			},
			'[CAROUSEL] Canonicalized recipient addressing to LID before session assert/encrypt'
		)

		return mapped
	}

	const sendPeerDataOperationMessage = async (
		pdoMessage: proto.Message.IPeerDataOperationRequestMessage,
		opts?: { pushPriority?: string; messageId?: string }
	): Promise<string> => {
		//TODO: for later, abstract the logic to send a Peer Message instead of just PDO - useful for App State Key Resync with phone
		// `assertMeId` lança Boom 401 padronizado e devolve o id já validado
		// (port de upstream `798f2a93b9`, audit ROBUST-03). Usar o retorno
		// elimina o non-null assertion (`!`) e o duplicate-check abaixo.
		const meId = assertMeId(authState.creds)

		const protocolMessage: proto.IMessage = {
			protocolMessage: {
				peerDataOperationRequestMessage: pdoMessage,
				type: proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_MESSAGE
			}
		}

		// FIX 4: SendPeerMessageJob endereça o row ao DeviceJid PRIMÁRIO do
		// próprio usuário (`userJid.getPrimaryDevice()` = device 0), nunca ao bare
		// jid. Um `category:'peer'` sem device explícito é classificado como
		// mensagem normal e o servidor recusa com 479 (smax-invalid) — o mesmo
		// contrato de app-state-sync-key-peer.ts ("Peer jobs must retain an
		// explicit destination device, including the primary phone").
		const targetJid = encodePrimaryDeviceJid(meId)

		// SendPeerMessageJob mapeia requestType 9 (nonce fetch) para
		// push_priority "high"; os demais PDOs usam "high_force" (comportamento
		// pré-existente preservado).
		const pushPriority =
			opts?.pushPriority ??
			(pdoMessage.peerDataOperationRequestType ===
			proto.Message.PeerDataOperationRequestType.COMPANION_CANONICAL_USER_NONCE_FETCH
				? 'high'
				: 'high_force')

		// FIX 5: enviar via relayMessage empacota a stanza no maquinário 1:1
		// (peer_recipient_*, verified_name, device-identity, fanout de
		// participantes, type=getMessageType→'text') e o servidor recusa o
		// `category:'peer'` com 479 (smax-invalid) antes de chegar ao telefone.
		// O contrato correto é o nó mínimo SendPeerMessageJob que
		// buildAppStateSyncKeyPeerNode + sendAppStatePeerMessage já usam com
		// sucesso no app-state sync:
		//   {tag:'message', attrs:{id,to,type:'text',category:'peer',
		//    push_priority}, content:[<meta/><enc/><device-identity>?]}
		// relayMessage fica intocado (carrossel/lista/botões sem regressão).
		const messageId = opts?.messageId ?? generateMessageIDV2(meId)

		// Mesmo ensure de sessão peer de sendAppStatePeerMessage: valida via
		// validateSession e busca o bundle `iq encrypt` se a sessão faltar.
		await assertSessions([targetJid])
		const encrypted = await signalRepository.encryptMessage({
			jid: targetJid,
			data: encodeWAMessage(protocolMessage)
		})

		let deviceIdentity: Uint8Array | undefined
		if (encrypted.type === 'pkmsg' && !isRegistrationSeededPrimary(authState.creds)) {
			const account = authState.creds.account
			if (account) deviceIdentity = encodeSignedDeviceIdentity(account, true)
		}

		// query() registra o listener de ACK antes do write e converte um ACK
		// tardio/ausente num timeout retryable (contrato SendPeerMessageJob).
		await query(
			buildAppStateSyncKeyPeerNode({
				targetDeviceJid: targetJid,
				messageId,
				encrypted,
				deviceIdentity,
				primary: isRegistrationSeededPrimary(authState.creds),
				pushPriority,
				// `<meta appdata='default'/>` ANTES do `<enc/>` — wire capturado.
				preContentNodes: [{ tag: 'meta', attrs: { appdata: 'default' } }]
			})
		)

		return messageId
	}

	// Enables the XMPP peer-data nonce fallback (482/484) in the
	// canonical-credential ladder — see Utils/canonical-credentials.ts.
	registerCanonicalCredentialTransport({ sendPeerDataOperationMessage })
	// Complete THIS socket's transport holder (created in makeSocket) so createFlowForm
	// sends the peer-data nonce request over its own connection/account instead of the
	// cross-instance singleton. The holder is the same object reference the inner
	// makeSocket returned; this mutation is visible to createFlowForm at call time.
	// Guarded: some harnesses build makeMessagesSocket over a stub sock without the
	// holder — when absent, createFlowForm falls back to the global registration.
	if (sock.canonicalCredentialTransport) {
		sock.canonicalCredentialTransport.sendPeerDataOperationMessage = sendPeerDataOperationMessage
	}

	/**
	 * Sends a bare CONTACT_REFRESH_REQUEST (peer data operation type 14) to
	 * the primary — 1:1 with the app's companion request. The request id
	 * travels as the protocol message's key.id, generated in the app's own id
	 * format, and is recorded in wa_contact_refresh_pending. The primary's
	 * reply carries facts only (contact data arrives later as syncd contact
	 * mutations) and settles the pending row via reconcileContactRefresh.
	 *
	 * Trigger gating is the caller's responsibility — this is only the send
	 * primitive plus bookkeeping. Before ANY call-site enables type 14 it
	 * must reproduce the app's full gate chain (W4B 2.26.36.72):
	 *   1. the sysconfig master switch (B9O.A05);
	 *   2. the primary's advertised contactRefresh capability
	 *      (readContactRefreshCapability);
	 *   3. the secondary sysconfig gate (B9O.A07);
	 *   4. the manual-trigger cooldown between requests.
	 * Nothing in the engine currently calls this — enabling it without that
	 * chain would fire uncoordinated refresh requests at the primary.
	 */
	const sendContactRefreshRequest = async (opts?: { requestStartMs?: number }): Promise<string> => {
		const meId = assertMeId(authState.creds)
		const meJid = jidNormalizedUser(meId)
		const requestStartMs = opts?.requestStartMs ?? Date.now()
		const requestId = generateContactRefreshRequestId(meJid, requestStartMs)

		await sendPeerDataOperationMessage(buildContactRefreshRequest(), { messageId: requestId })
		sock.contactRefreshBackend?.recordRequestSent(requestId, requestStartMs)
		logger.info({ requestId }, 'contact refresh request sent to primary')
		return requestId
	}

	const resolveDsmMessageForRecipient = (
		jid: string,
		patchedMessage: proto.IMessage,
		dsmMessage: proto.IMessage | undefined,
		meId: string,
		meLid: string | undefined,
		meLidUser: string | null | undefined
	) => {
		if (!dsmMessage) {
			return patchedMessage
		}

		const { user: targetUser } = jidDecode(jid)!
		const { user: ownPnUser } = jidDecode(meId)!
		const isOwnUser = targetUser === ownPnUser || (meLidUser && targetUser === meLidUser)
		const isExactSenderDevice = jid === meId || (meLid && jid === meLid)

		if (isOwnUser && !isExactSenderDevice) {
			logger.debug({ jid, targetUser }, 'Using DSM for own device')
			return dsmMessage
		}

		return patchedMessage
	}

	const encryptPatchedMessageForRecipient = async ({
		jid,
		patchedMessage,
		dsmMessage,
		meId,
		meLid,
		meLidUser,
		extraAttrs,
		onPkmsg,
		useLegacyLock
	}: {
		jid: string
		patchedMessage: proto.IMessage
		dsmMessage: proto.IMessage | undefined
		meId: string
		meLid: string | undefined
		meLidUser: string | null | undefined
		extraAttrs: BinaryNode['attrs'] | undefined
		onPkmsg: () => void
		useLegacyLock?: boolean
	}) => {
		if (!jid) return null

		try {
			const msgToEncrypt = resolveDsmMessageForRecipient(jid, patchedMessage, dsmMessage, meId, meLid, meLidUser)
			const bytes = encodeWAMessage(msgToEncrypt)
			const mutexKey = jid

			return await encryptionMutex.mutex(mutexKey, async () => {
				const { type, ciphertext } = await signalRepository.encryptMessage({ jid, data: bytes, useLegacyLock })

				if (type === 'pkmsg') {
					onPkmsg()
				}

				return {
					tag: 'to',
					attrs: { jid },
					content: [
						{
							tag: 'enc',
							attrs: { v: '2', type, ...(extraAttrs || {}) },
							content: ciphertext
						}
					]
				} as BinaryNode
			})
		} catch (err) {
			logger.error({ jid, err }, 'Failed to encrypt for recipient')
			return null
		}
	}

	const createParticipantNodes = async (
		recipientJids: string[],
		message: proto.IMessage,
		extraAttrs?: BinaryNode['attrs'],
		dsmMessage?: proto.IMessage,
		useLegacyLock?: boolean,
		preserveRecipientJids = false
	) => {
		if (!recipientJids.length) {
			return { nodes: [] as BinaryNode[], shouldIncludeDeviceIdentity: false, recipientCount: 0 }
		}

		const canonicalRecipients = preserveRecipientJids
			? dedupeParticipantFanout(recipientJids, jid => jid)
			: dedupeParticipantFanout(
					await mapParticipantFanout(recipientJids, jid => canonicalizeParticipantFanoutRecipient(jid, getLIDForPN)),
					jid => jid
				)

		const patched = await patchMessageBeforeSending(message, canonicalRecipients)
		const patchedMessages = Array.isArray(patched)
			? patched
			: canonicalRecipients.map(jid => ({ recipientJid: jid, message: patched }))

		let shouldIncludeDeviceIdentity = false
		const meId = authState.creds.me?.id
		if (!meId) throw new Boom('Not authenticated', { statusCode: 401 })
		const meLid = authState.creds.me?.lid
		const meLidUser = meLid ? (jidDecode(meLid)?.user ?? null) : null
		const onPkmsg = () => {
			shouldIncludeDeviceIdentity = true
		}

		const encrypted = await mapParticipantFanout(
			patchedMessages as { recipientJid: string; message: proto.IMessage }[],
			({ recipientJid: jid, message: patchedMessage }: { recipientJid: string; message: proto.IMessage }) =>
				encryptPatchedMessageForRecipient({
					jid,
					patchedMessage,
					dsmMessage,
					meId,
					meLid,
					meLidUser,
					extraAttrs,
					onPkmsg,
					useLegacyLock
				})
		)

		const nodes = encrypted.filter(node => node !== null)

		if (canonicalRecipients.length > 0 && nodes.length === 0) {
			recordMessageFailure('send', 'encryption_failed')
			throw new Boom('All encryptions failed', { statusCode: 500 })
		}

		// Android's PrivacyTokenMessageSendStanzaContributor adds one token to
		// the first <to> for each user. This is deliberately best-effort: token
		// lookup must never turn an otherwise valid encrypted fanout into a
		// failed message, and companion device JIDs remain untouched.
		await appendTcTokensToParticipantFanout(nodes, {
			enabled: config.tcTokenFanout?.enabled ?? false,
			maxUsers: config.tcTokenFanout?.maxUsers ?? 2000,
			resolveToken: async userJid =>
				(
					await resolveUsableTcTokenForJid({
						authState,
						jid: userJid,
						getLIDForPN,
						getPNForLID,
						bucketPolicy: tcTokenBucketPolicy
					})
				).buffer,
			onResolveError: (error, userJid) => logger.debug({ error, userJid }, 'participant TcToken lookup skipped')
		})

		return { nodes, shouldIncludeDeviceIdentity, recipientCount: canonicalRecipients.length }
	}

	const liveLocationKeyMutex = makeMutex()

	/**
	 * Android's SendLiveLocationKeyJob runs after the initial live-location
	 * message has been queued. It creates one
	 * eight-chain fast-ratchet sender key, wraps its distribution bytes in
	 * Message.fastRatchetKeySenderKeyDistributionMessage, individually Signal
	 * encrypts that message for each recipient primary device, and sends the
	 * resulting participant list to `location@broadcast`.
	 *
	 * The state is durable in every auth backend. Re-sending the distribution
	 * for a new share is deliberate and idempotent for the receiver; persisting
	 * the same state prevents restart/reconnect from silently changing keys.
	 */
	const sendLiveLocationKeyDistribution = async (conversationJid: string): Promise<void> =>
		liveLocationKeyMutex.mutex(async () => {
			const meId = authState.creds.me?.id
			if (!meId) throw new Boom('Not authenticated', { statusCode: 401 })

			const ownUser = jidDecode(meId)?.user
			if (!ownUser) throw new Boom('Authenticated JID has no user component', { statusCode: 500 })
			// Android permits persistence only for the singleton
			// `location@broadcast` fast-ratchet group. The conversation is not
			// the cryptographic group id; it is only the recipient of the
			// initial/final share notification.
			const fastRatchetGroupId = 'location@broadcast'
			const stateId = `${fastRatchetGroupId}::${ownUser}::0`
			const legacyStateId = fastRatchetGroupId
			const stored = await authState.keys.get('fast-ratchet-sender-key', [stateId, legacyStateId])
			const state = stored[stateId] || stored[legacyStateId] || createFastRatchetSenderKeyState()
			if (!stored[stateId]) {
				await authState.keys.set({ 'fast-ratchet-sender-key': { [stateId]: state } })
			}

			const rawRecipients = isJidGroup(conversationJid)
				? (await groupMetadata(conversationJid)).participants.map(participant => participant.id)
				: [conversationJid]
			const meLid = authState.creds.me?.lid
			const normalizedRecipients = rawRecipients
				.map(jidNormalizedUser)
				.filter(recipient => !areJidsSameUser(recipient, meId) && (!meLid || !areJidsSameUser(recipient, meLid)))
			const recipients = dedupeParticipantFanout(
				await mapParticipantFanout(normalizedRecipients, jid =>
					canonicalizeParticipantFanoutRecipient(jid, getLIDForPN)
				),
				recipient => recipient
			)
			if (!recipients.length) return

			// SendLiveLocationKeyJob targets each UserJid's primary device. The
			// `<to jid>` therefore remains the normalized user jid, while Signal
			// resolves/creates the device-0 session underneath.
			await assertSessions(recipients)
			const distributionMessage: proto.IMessage = {
				fastRatchetKeySenderKeyDistributionMessage: {
					groupId: fastRatchetGroupId,
					axolotlSenderKeyDistributionMessage: encodeFastRatchetSenderKeyDistribution(state)
				}
			}
			// SendLiveLocationKeyJob calls Message.toByteArray() and hands those
			// bytes directly to the Signal session. Ordinary message fanout uses
			// encodeWAMessage(), which appends random protobuf padding; that
			// padded plaintext is not the official key-notification wire shape.
			const distributionBytes = Buffer.from(proto.Message.encode(distributionMessage).finish())
			const nodes = (
				await mapParticipantFanout(recipients, recipient =>
					encryptionMutex.mutex(recipient, async () => {
						try {
							const { type, ciphertext } = await signalRepository.encryptMessage({
								jid: recipient,
								data: distributionBytes
							})
							return {
								tag: 'to',
								attrs: { jid: recipient },
								content: [{ tag: 'enc', attrs: { v: '2', type }, content: ciphertext }]
							} as BinaryNode
						} catch (err) {
							logger.error({ recipient, err }, 'failed to encrypt live-location key distribution')
							return null
						}
					})
				)
			).filter((node): node is BinaryNode => node !== null)
			if (nodes.length !== recipients.length) {
				throw new Boom('Live-location key distribution could not encrypt for every recipient', {
					statusCode: 500,
					data: { expected: recipients.length, encrypted: nodes.length }
				})
			}

			const notificationId = generateMessageIDV2(sock.user?.id)
			await sendNode({
				tag: 'notification',
				attrs: {
					id: notificationId,
					to: 'location@broadcast',
					type: 'location'
				},
				content: [{ tag: 'participants', attrs: {}, content: nodes }]
			})
			if (sendLocationBackend) {
				for (const recipient of recipients) {
					sendLocationBackend.setLocationKeyDistribution(recipient, true)
				}
			}

			logger.info(
				{ conversationJid, fastRatchetGroupId, notificationId, recipients, recipientCount: recipients.length },
				'live-location fast-ratchet key distribution sent'
			)
		})

	// Interactive message detection and binary node injection

	/**
	 * Detects the type of interactive message and returns the appropriate binary node tag
	 * Returns 'native_flow' for modern nativeFlowMessage format (recommended)
	 * Returns legacy types for older button formats
	 */
	const getButtonType = (message: proto.IMessage): string | undefined => {
		// Check direct message types (legacy formats)
		if (message.buttonsMessage) {
			return 'buttons'
		} else if (message.templateMessage) {
			return 'template'
		} else if (message.listMessage) {
			// All listMessages (SINGLE_SELECT and PRODUCT_LIST) need biz > list node
			return 'list'
		} else if (message.buttonsResponseMessage) {
			return 'buttons_response'
		} else if (message.listResponseMessage) {
			return 'list_response'
		} else if (message.templateButtonReplyMessage) {
			return 'template_reply'
		} else if (message.interactiveMessage) {
			// Check if it has nativeFlowMessage (modern format)
			if (message.interactiveMessage.nativeFlowMessage) {
				return 'native_flow'
			}

			// Check if it's a carousel with nativeFlowMessage buttons in cards
			if (message.interactiveMessage.carouselMessage?.cards?.length) {
				const hasNativeFlowButtons = message.interactiveMessage.carouselMessage.cards.some(
					(card: proto.Message.IInteractiveMessage) => card?.nativeFlowMessage?.buttons?.length
				)
				if (hasNativeFlowButtons) {
					return 'native_flow'
				}
			}

			// Check if it's a collection/product carousel
			if (message.interactiveMessage.carouselMessage?.cards?.length) {
				const hasCollectionCards = message.interactiveMessage.carouselMessage.cards.some(
					card => card?.collectionMessage
				)
				if (hasCollectionCards) {
					return 'native_flow'
				}
			}

			return 'interactive'
		}

		// Check inside viewOnceMessage/viewOnceMessageV2 wrapper (modern nativeFlowMessage format)
		// V2 is the recommended format for interactive messages (carousel, buttons)
		const innerMessage = message.viewOnceMessage?.message || message.viewOnceMessageV2?.message
		if (innerMessage) {
			if (innerMessage.buttonsMessage) {
				return 'buttons'
			} else if (innerMessage.templateMessage) {
				return 'template'
			} else if (innerMessage.listMessage) {
				// All listMessages (SINGLE_SELECT and PRODUCT_LIST) need biz > list node
				return 'list'
			} else if (innerMessage.buttonsResponseMessage) {
				return 'buttons_response'
			} else if (innerMessage.listResponseMessage) {
				return 'list_response'
			} else if (innerMessage.templateButtonReplyMessage) {
				return 'template_reply'
			} else if (innerMessage.interactiveMessage) {
				// Check if it has nativeFlowMessage (modern format)
				if (innerMessage.interactiveMessage.nativeFlowMessage) {
					return 'native_flow'
				}

				// Check if it's a carousel with nativeFlowMessage buttons in cards
				if (innerMessage.interactiveMessage.carouselMessage?.cards?.length) {
					const hasNativeFlowButtons = innerMessage.interactiveMessage.carouselMessage.cards.some(
						card => card?.nativeFlowMessage?.buttons?.length
					)
					if (hasNativeFlowButtons) {
						return 'native_flow'
					}
				}

				// Check if it's a collection/product carousel
				if (innerMessage.interactiveMessage.carouselMessage?.cards?.length) {
					const hasCollectionCards = innerMessage.interactiveMessage.carouselMessage.cards.some(
						card => card?.collectionMessage
					)
					if (hasCollectionCards) {
						return 'native_flow'
					}
				}

				return 'interactive'
			}
		}

		return undefined
	}

	/**
	 * Returns the attributes for the interactive binary node based on message type
	 * For native_flow: returns { v: '4', name: '' } or special attributes for payment flows
	 */
	// eslint-disable-next-line @typescript-eslint/no-unused-vars
	const _getButtonArgs = (message: proto.IMessage): BinaryNodeAttributes => {
		const buttonType = getButtonType(message)

		// For native_flow messages, check for special button types that need specific attributes
		if (buttonType === 'native_flow') {
			const interactiveMsg =
				message.interactiveMessage ||
				message.viewOnceMessage?.message?.interactiveMessage ||
				message.viewOnceMessageV2?.message?.interactiveMessage

			if (interactiveMsg?.nativeFlowMessage?.buttons?.[0]) {
				const firstButtonName = interactiveMsg.nativeFlowMessage.buttons[0].name

				// Special button types that require specific attributes
				// Based on official WhatsApp client traffic
				if (firstButtonName === 'review_and_pay' || firstButtonName === 'payment_info') {
					return { v: '4', name: 'payment_info' }
				} else if (firstButtonName === 'mpm') {
					return { v: '4', name: 'mpm' }
				} else if (firstButtonName === 'review_order') {
					return { v: '4', name: 'order_details' }
				}
			}

			// Default native_flow attributes
			return { v: '4', name: '' }
		}

		// For other button types, return empty attributes
		return {}
	}

	/**
	 * Checks if the message is a carousel (media carousel or product carousel)
	 * Carousels should NOT have the bot node injected as they are not bot messages
	 */
	const isCarouselMessage = (message: proto.IMessage): boolean => {
		const interactiveMsg =
			message.interactiveMessage ||
			message.viewOnceMessage?.message?.interactiveMessage ||
			message.viewOnceMessageV2?.message?.interactiveMessage

		if (interactiveMsg?.carouselMessage?.cards?.length) {
			return true
		}

		return false
	}

	/**
	 * Checks if the message is a catalog/product message (catalog_message, single_product)
	 * These messages may need different biz node handling or no biz node at all
	 */
	const isCatalogMessage = (message: proto.IMessage): boolean => {
		const interactiveMsg =
			message.interactiveMessage ||
			message.viewOnceMessage?.message?.interactiveMessage ||
			message.viewOnceMessageV2?.message?.interactiveMessage

		const nativeFlow = interactiveMsg?.nativeFlowMessage
		if (nativeFlow?.buttons?.length) {
			// Check if any button is a catalog-type button
			return nativeFlow.buttons.some(
				btn => btn?.name === 'catalog_message' || btn?.name === 'single_product' || btn?.name === 'product_list'
			)
		}

		return false
	}

	/**
	 * Checks if the nativeFlowMessage is a list (single_select button)
	 * Lists need type='list' in the biz node instead of type='native_flow'
	 */
	const isListNativeFlow = (message: proto.IMessage): boolean => {
		const interactiveMsg =
			message.interactiveMessage ||
			message.viewOnceMessage?.message?.interactiveMessage ||
			message.viewOnceMessageV2?.message?.interactiveMessage

		const nativeFlow = interactiveMsg?.nativeFlowMessage
		if (nativeFlow?.buttons?.length) {
			// Check if any button is a list-type button (single_select or multi_select)
			return nativeFlow.buttons.some(btn => btn?.name === 'single_select' || btn?.name === 'multi_select')
		}

		return false
	}

	const relayMessageUnsafe = async (
		jid: string,
		message: proto.IMessage,
		{
			messageId: msgId,
			onResolvedRecipient,
			participant,
			additionalAttributes,
			additionalNodes,
			useUserDevicesCache,
			useCachedGroupMetadata,
			statusJidList,
			liveLocationDuration,
			metaAi,
			onMetaAiPrepared
		}: MessageRelayOptions
	) => {
		const meId = authState.creds.me?.id
		if (!meId) throw new Boom('Not authenticated', { statusCode: 401 })
		const meLid = authState.creds.me?.lid
		let metaAiBotNode: BinaryNode | undefined
		const isRetryResend = Boolean(participant?.jid)
		const isPeerMessage = additionalAttributes?.['category'] === 'peer'
		let shouldIncludeDeviceIdentity = isRetryResend
		const statusJid = 'status@broadcast'

		const jidDecoded = jidDecode(jid)
		if (!jidDecoded) throw new Boom('Invalid JID')
		const { user, server } = jidDecoded
		const isGroup = server === 'g.us'
		const isStatus = jid === statusJid
		const isLid = server === 'lid'
		const isNewsletter = server === 'newsletter'
		const isGroupOrStatus = isGroup || isStatus
		// Retry, peer, and newsletter protocol traffic must remain available
		// while an integrity challenge is pending. Only fresh direct user
		// messages are fail-closed.
		if (!isRetryResend && !isPeerMessage && !isNewsletter) {
			assertNativeAndroidIntegrityReady?.()
		}

		const finalJid = jid
		const requestedJid = jidNormalizedUser(jid) || jid
		const metaAiPrompt = resolveMetaAiPrompt(finalJid, metaAi)
		const directRecipient =
			!isRetryResend && !isGroupOrStatus && !isNewsletter ? await preflightDirectRecipient(jid) : undefined
		let mappedSelfLid: string | undefined
		if (!isRetryResend && isAnyLidUser(jid)) {
			try {
				const knownOwnLid = await getKnownLIDForPN(jidNormalizedUser(meId))
				const normalizedOwnLid = knownOwnLid ? jidNormalizedUser(knownOwnLid) : ''
				if (normalizedOwnLid && areJidsSameUser(jid, normalizedOwnLid)) mappedSelfLid = normalizedOwnLid
			} catch (error) {
				logger.debug({ error, jid }, 'known own-LID lookup failed; treating the requested LID as a remote route')
			}
		}

		const selfSendLid =
			!isRetryResend && !isPeerMessage
				? resolveSelfSendLid(jid, meId, meLid, directRecipient?.lidJid || mappedSelfLid)
				: null

		// WhatsApp's legacy buttonsMessage is a PN-envelope protocol. The
		// recipient preflight normally canonicalizes direct sends to a private
		// LID, which is correct for text/media/native-flow messages, but the
		// legacy reply-button pipeline silently drops when its outer envelope is
		// changed to LID. Keep this narrow exception external-only and use the
		// canonical PN recovered from the LID map so stale requested numbers do
		// not create a second conversation.
		const isLegacyReplyButtons = Boolean(
			message.buttonsMessage &&
			!message.buttonsMessage.imageMessage &&
			!message.buttonsMessage.videoMessage &&
			!message.buttonsMessage.documentMessage
		)
		const mappedCanonicalPn =
			isLegacyReplyButtons && directRecipient?.lidJid && !selfSendLid
				? await getPNForLID(directRecipient.lidJid)
				: undefined
		const legacyButtonsPnCandidate = jidNormalizedUser(mappedCanonicalPn || directRecipient?.pnJid || requestedJid)
		const legacyButtonsWireJid =
			isLegacyReplyButtons && !selfSendLid && isAnyPnUser(legacyButtonsPnCandidate)
				? legacyButtonsPnCandidate
				: undefined

		msgId = msgId || generateMessageIDV2(meId)
		useUserDevicesCache = useUserDevicesCache !== false
		useCachedGroupMetadata = useCachedGroupMetadata !== false && !isStatus

		// Convert nativeFlowMessage with single_select to direct listMessage (legacy format)
		// This is required because WhatsApp expects listMessage format with biz > list node
		// The viewOnceMessage > interactiveMessage > nativeFlowMessage wrapper causes error 479
		// Reference: direct listMessage works on phone + web
		const innerMsg = message.viewOnceMessage?.message
		const nativeFlow = innerMsg?.interactiveMessage?.nativeFlowMessage
		if (nativeFlow?.buttons?.length) {
			const singleSelectBtn = nativeFlow.buttons.find(btn => btn?.name === 'single_select')
			if (singleSelectBtn?.buttonParamsJson) {
				try {
					const params = JSON.parse(singleSelectBtn.buttonParamsJson) as SingleSelectButtonParams
					const sections = params.sections?.map(section => ({
						title: section.title,
						rows: section.rows?.map(row => ({
							rowId: row.id || row.rowId,
							title: row.title,
							description: row.description || ''
						}))
					}))

					if (sections?.length) {
						// Build direct listMessage (legacy format that works)
						const listMessage = proto.Message.ListMessage.fromObject({
							title: innerMsg?.interactiveMessage?.header?.title || '',
							description: innerMsg?.interactiveMessage?.body?.text || '',
							buttonText: params.title || 'Menu',
							footerText: innerMsg?.interactiveMessage?.footer?.text || '',
							listType: proto.Message.ListMessage.ListType.SINGLE_SELECT,
							sections
						})

						// Mutate message in-place: remove viewOnceMessage, add listMessage
						delete message.viewOnceMessage
						message.listMessage = listMessage
						// Keep messageContextInfo if it was nested
						// eslint-disable-next-line max-depth
						if (!message.messageContextInfo && innerMsg?.messageContextInfo) {
							message.messageContextInfo = innerMsg.messageContextInfo
						}

						logger.info(
							{ msgId, sectionsCount: sections.length, buttonText: params.title },
							'[LIST CONVERT] Converted nativeFlowMessage(single_select) to direct listMessage format'
						)
					}
				} catch (err) {
					logger.warn(
						{ msgId, error: (err as Error).message },
						'[LIST CONVERT] Failed to convert nativeFlowMessage to listMessage, sending as-is'
					)
				}
			}
		}

		const participants: BinaryNode[] = []
		const destinationJid =
			!isStatus && !isPeerMessage
				? legacyButtonsWireJid || resolveDirectRecipientWireJid(finalJid, directRecipient?.lidJid)
				: isStatus
					? statusJid
					: finalJid
		const publicCanonicalJid =
			!isStatus && !isGroupOrStatus && !isNewsletter && !isPeerMessage
				? mappedCanonicalPn || directRecipient?.pnJid || requestedJid
				: requestedJid

		if (metaAiPrompt && !isRetryResend) {
			const promptContext = buildMetaAiPromptContext(
				finalJid,
				metaAiPrompt,
				meId,
				message.messageContextInfo?.messageSecret ?? undefined
			)
			metaAiBotNode = { tag: 'bot', attrs: promptContext.botNode.attrs }
			const promptContextInfo: proto.IMessageContextInfo = {
				...(message.messageContextInfo || {}),
				botMessageSecret: promptContext.botMessageSecret,
				botMetadata: promptContext.botMetadata
			}
			delete promptContextInfo.messageSecret
			message.messageContextInfo = promptContextInfo

			const cacheRemotes = new Set([finalJid, requestedJid, publicCanonicalJid].filter(Boolean))
			const cacheParticipants = new Set(
				isGroup ? [jidNormalizedUser(meId), meLid ? jidNormalizedUser(meLid) : ''].filter(Boolean) : []
			)
			for (const cacheRemote of cacheRemotes) {
				for (const cacheParticipant of [undefined, ...cacheParticipants]) {
					safeCacheSet(
						msmsgSecretCache,
						buildMsmsgCacheKey({
							fromMe: true,
							remoteJid: cacheRemote,
							id: msgId,
							participant: cacheParticipant
						}),
						promptContext.messageSecret,
						logger,
						'meta-ai-prompt-secret'
					).catch(error => logger.warn({ error, msgId }, 'failed to cache Meta AI prompt secret'))
				}
			}

			onMetaAiPrepared?.(promptContext.metadata)
			logger.info(
				{
					msgId,
					to: finalJid,
					botJid: promptContext.metadata.botJid,
					type: promptContext.metadata.type,
					threadId: promptContext.metadata.clientThreadId,
					threadType: promptContext.metadata.threadType,
					createdNewThread: promptContext.metadata.createdNewThread
				},
				'[META-AI] Prepared native prompt'
			)
		}

		if (onResolvedRecipient) {
			let timeout: NodeJS.Timeout | undefined
			try {
				await Promise.race([
					Promise.resolve(
						onResolvedRecipient({ requestedJid, canonicalJid: publicCanonicalJid, wireJid: destinationJid })
					),
					new Promise<never>((_, reject) => {
						timeout = setTimeout(() => reject(new Error('recipient identity callback timed out')), 5_000)
					})
				])
			} catch (error) {
				logger.warn(
					{ error, requestedJid, canonicalJid: publicCanonicalJid },
					'recipient identity callback failed; send continues'
				)
			} finally {
				if (timeout) clearTimeout(timeout)
			}
		}

		const binaryNodeContent: BinaryNode[] = []
		const devices: DeviceWithJid[] = []
		let reportingMessage: proto.IMessage | undefined

		// `messageContextInfo` (carries the reporting token / messageSecret) for
		// the DSM envelope is normally read from the top-level `message`. For
		// stickers wrapped in `lottieStickerMessage` (proto field 74), that top
		// level is the wrap itself and the real context info lives one level
		// deeper at `message.lottieStickerMessage.message.messageContextInfo`.
		// Read it from there when the wrapper is present so the sender's other
		// devices (DSM recipients) receive the same reporting token + secret as
		// the primary recipient — otherwise multi-device flows would drop the
		// token on every Lottie sticker send.
		const dsmMessageContextInfo =
			message.lottieStickerMessage?.message?.messageContextInfo ?? message.messageContextInfo

		const meMsg: proto.IMessage = {
			deviceSentMessage: {
				destinationJid,
				message
			},
			messageContextInfo: dsmMessageContextInfo
		}

		const extraAttrs: BinaryNodeAttributes = {}
		if (message.liveLocationMessage && liveLocationDuration !== undefined) {
			if (!Number.isSafeInteger(liveLocationDuration) || liveLocationDuration < 0) {
				throw new Boom('Invalid live-location duration', {
					statusCode: 400,
					data: { liveLocationDuration }
				})
			}

			// Official Android attaches the duration to every encrypted child.
			// The receiver's IncomingLiveLocationHandler reads this exact attr.
			extraAttrs.duration = String(liveLocationDuration)
		}

		if (participant) {
			if (!isGroup && !isStatus) {
				additionalAttributes = { ...additionalAttributes, device_fanout: 'false' }
			}

			// `participant` means a direct retry resend. The dedicated block below
			// encrypts exactly one top-level <enc> for this device. Do not also add
			// it to `devices`: doing so builds a second ciphertext under
			// <participants>, producing the invalid `enc + participants` stanza
			// shape rejected by the server with SmaxInvalid (479).
			if (!jidDecode(participant.jid)) throw new Boom('Invalid participant JID')
		}

		// Interactive 1-on-1 fanout omits the broad outer meId transaction so
		// sibling device encryptions can each acquire their own record-scoped
		// Signal transaction. Group/status sends retain the outer transaction for
		// sender-key-memory read-modify-write atomicity.
		const _isInteractiveSendBypass =
			!isGroup && !isStatus && !isNewsletter && (isCarouselMessage(message) || getButtonType(message) !== undefined)

		const runSendBody = async () => {
			const mediaType = getMediaType(message)
			if (mediaType) {
				extraAttrs['mediatype'] = mediaType
			}

			if (isNewsletter) {
				const patched = patchMessageBeforeSending ? await patchMessageBeforeSending(message, []) : message
				const bytes = encodeNewsletterMessage(patched as proto.IMessage)
				// `mediatype` on the plaintext node lets the channel server
				// route the message to the right media CDN bucket. Without
				// it, media-bearing newsletter messages can be ACK'd 479 and
				// drop silently for subscribers. The attribute mirrors the
				// `mediatype` set on `enc` for non-newsletter encrypted sends.
				// PTV note: `getMediaType` returns '' for `ptvMessage`. Without a
				// fallback, a newsletter PTV send would land without the
				// `mediatype` attribute and the server may ACK it 479. Detect
				// PTV directly so the plaintext node carries `mediatype="ptv"`.
				const plaintextMediaType = mediaType || ((patched as proto.IMessage | undefined)?.ptvMessage ? 'ptv' : '')
				const plaintextAttrs: BinaryNodeAttributes = plaintextMediaType ? { mediatype: plaintextMediaType } : {}
				binaryNodeContent.push({
					tag: 'plaintext',
					attrs: plaintextAttrs,
					content: bytes
				})
				const stanza: BinaryNode = {
					tag: 'message',
					attrs: {
						to: jid,
						id: msgId,
						type: getMessageType(message),
						...withoutReservedEnvelopeAttrs(additionalAttributes)
					},
					content: binaryNodeContent
				}
				logger.debug({ msgId }, `sending newsletter message to ${jid}`)
				await sendNode(stanza)
				return
			}

			if (normalizeMessageContent(message)?.pinInChatMessage || normalizeMessageContent(message)?.reactionMessage) {
				extraAttrs['decrypt-fail'] = 'hide' // todo: expand for reactions and other types
			}

			if (isGroupOrStatus && !isRetryResend) {
				const [groupData, senderKeyMap] = await Promise.all([
					(async () => {
						let groupData = useCachedGroupMetadata && cachedGroupMetadata ? await cachedGroupMetadata(jid) : undefined // todo: should we rely on the cache specially if the cache is outdated and the metadata has new fields?
						if (groupData && Array.isArray(groupData?.participants)) {
							logger.trace({ jid, participants: groupData.participants.length }, 'using cached group metadata')
						} else if (!isStatus) {
							groupData = await groupMetadata(jid) // TODO: start storing group participant list + addr mode in Signal & stop relying on this
						}

						return groupData
					})(),
					(async () => {
						if (!participant && !isStatus) {
							// what if sender memory is less accurate than the cached metadata
							// on participant change in group, we should do sender memory manipulation
							const result = await authState.keys.get('sender-key-memory', [jid]) // TODO: check out what if the sender key memory doesn't include the LID stuff now?
							return result[jid] || {}
						}

						return {}
					})()
				])

				// SECURITY GUARD — "admins only" (announce) groups / locked communities.
				// When opted in (`enforceAnnounceAdmin`) and the group is in announce mode,
				// refuse to emit the stanza if we can positively determine that our own
				// identity is a non-admin participant. WhatsApp's server enforces this too,
				// but failing fast here avoids the rejected-send volume that drives bans and
				// blocks this socket from being used as a bulk-spam relay into locked groups.
				// We only block on a positive non-admin match: an unknown identity (stale /
				// partial cached metadata) is allowed so legit admin sends are never broken.
				if (enforceAnnounceAdmin && isGroup && groupData?.announce && !participant && !isStatus) {
					const meParticipant = groupData.participants.find(
						p => areJidsSameUser(p.id, meId) || (meLid ? areJidsSameUser(p.id, meLid) : false)
					)
					if (meParticipant && !meParticipant.admin && !meParticipant.isAdmin) {
						const by = meLid && isLidUser(meParticipant.id) ? meLid : meId
						// Visible, structured log so the operator can immediately spot an
						// attempt to post into a locked community where this account is not
						// an admin (e.g. an abuser using the API to spam an announce group).
						logger.warn(
							{
								jid,
								by,
								groupSubject: groupData.subject,
								messageId: msgId,
								reason: 'announce-non-admin'
							},
							`[SECURITY] blocked send into "admins only" group ${groupData.subject || jid} — account ${by} is not an admin`
						)
						// Emit a dedicated event so the attempt can be detected / alerted on.
						ev.emit('security.announce-violation', {
							jid,
							by,
							reason: 'announce-non-admin',
							messageId: msgId,
							groupSubject: groupData.subject,
							timestamp: Date.now()
						})
						throw new Boom(
							'Refusing to send: group is in "admins only" (announce) mode and this account is not an admin',
							{ statusCode: 403, data: { jid, reason: 'announce-non-admin' } }
						)
					}
				}

				const participantsList = groupData ? groupData.participants.map(p => p.id) : []

				if (groupData?.ephemeralDuration && groupData.ephemeralDuration > 0) {
					additionalAttributes = {
						...additionalAttributes,
						expiration: groupData.ephemeralDuration.toString()
					}
				}

				if (isStatus && statusJidList) {
					participantsList.push(...statusJidList)
				}

				if (isGroup) {
					// R6: pin the app's add-msg recipient_count (participants
					// including me − 1, BotUtilPreprocessor X/A7L.java) on the relayed
					// content so the mirrored message row can aggregate group receipt
					// status exactly like MessageStatusStore.A02.
					rememberRelayedRecipientCount(message, Math.max(participantsList.length - 1, 0))
					try {
						observeGroupRecipientEvidence(
							{ remoteJid: destinationJid, fromMe: true, id: msgId },
							{
								source: 'sender_snapshot',
								recipientCount: null,
								authoritative: false,
								observedAt: Date.now(),
								reason: 'group_metadata_not_message_audience_proof'
							}
						)
					} catch (error) {
						logger.warn({ error }, 'group sender snapshot evidence unavailable')
					}
				}

				const additionalDevices = await getUSyncDevices(participantsList, !!useUserDevicesCache, false)
				devices.push(...additionalDevices)

				if (isGroup) {
					additionalAttributes = {
						...additionalAttributes,
						addressing_mode: groupData?.addressingMode || 'lid'
					}
				}

				const patched = await patchMessageBeforeSending(message)
				if (Array.isArray(patched)) {
					throw new Boom('Per-jid patching is not supported in groups')
				}

				const bytes = encodeWAMessage(patched)
				reportingMessage = patched
				const groupAddressingMode = additionalAttributes?.['addressing_mode'] || groupData?.addressingMode || 'lid'
				const groupSenderIdentity = groupAddressingMode === 'lid' && meLid ? meLid : meId

				const { ciphertext, senderKeyDistributionMessage } = await signalRepository.encryptGroupMessage({
					group: destinationJid,
					data: bytes,
					meId: groupSenderIdentity
				})

				const forceCarouselSenderKeyDistribution = isGroup && isCarouselMessage(message)
				const senderKeyRecipients: string[] = []
				for (const device of devices) {
					const deviceJid = device.jid
					const hasKey = !!senderKeyMap[deviceJid]
					if (
						(!hasKey || !!participant || forceCarouselSenderKeyDistribution) &&
						!isHostedLidUser(deviceJid) &&
						!isHostedPnUser(deviceJid) &&
						device.device !== 99
					) {
						//todo: revamp all this logic
						// the goal is to follow with what I said above for each group, and instead of a true false map of ids, we can set an array full of those the app has already sent pkmsgs
						senderKeyRecipients.push(deviceJid)
						senderKeyMap[deviceJid] = true
					}
				}

				if (senderKeyRecipients.length) {
					logger.debug({ senderKeyJids: senderKeyRecipients }, 'sending new sender key')

					const senderKeyMsg: proto.IMessage = {
						senderKeyDistributionMessage: {
							axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage,
							groupId: destinationJid
						}
					}

					const senderKeySessionTargets = senderKeyRecipients
					await assertSessions(senderKeySessionTargets)

					const result = await createParticipantNodes(senderKeyRecipients, senderKeyMsg, extraAttrs)
					shouldIncludeDeviceIdentity = shouldIncludeDeviceIdentity || result.shouldIncludeDeviceIdentity

					participants.push(...result.nodes)
				}

				binaryNodeContent.push({
					tag: 'enc',
					attrs: { v: '2', type: 'skmsg', ...extraAttrs },
					content: ciphertext
				})

				await authState.keys.set({ 'sender-key-memory': { [jid]: senderKeyMap } })
			} else {
				// ADDRESSING CONSISTENCY: Match own identity to conversation context
				// TODO: investigate if this is true
				let ownId = meId
				if (isLid && meLid) {
					ownId = meLid
					logger.debug({ to: jid, ownId }, 'Using LID identity for @lid conversation')
				} else {
					logger.debug({ to: jid, ownId }, 'Using PN identity for @s.whatsapp.net conversation')
				}

				const { user: ownUser } = jidDecode(ownId)!
				if (!participant) {
					const patchedForReporting = await patchMessageBeforeSending(message, [jid])
					reportingMessage = Array.isArray(patchedForReporting)
						? patchedForReporting.find(item => item.recipientJid === jid) || patchedForReporting[0]
						: patchedForReporting
				}

				if (!isRetryResend) {
					const targetUserServer = isLid ? 'lid' : isJidMetaAI(finalJid) ? 'bot' : 's.whatsapp.net'
					devices.push({
						user,
						device: 0,
						jid: jidEncode(user, targetUserServer, 0) // rajeh, todo: this entire logic is convoluted and weird.
					})

					if (user !== ownUser) {
						const ownUserServer = isLid ? 'lid' : 's.whatsapp.net'
						const ownUserForAddressing = isLid && meLid ? jidDecode(meLid)!.user : jidDecode(meId)!.user

						devices.push({
							user: ownUserForAddressing,
							device: 0,
							jid: jidEncode(ownUserForAddressing, ownUserServer, 0)
						})
					}

					if (additionalAttributes?.['category'] !== 'peer') {
						// Clear placeholders and enumerate actual devices
						devices.length = 0

						// Use conversation-appropriate sender identity
						const senderIdentity =
							isAnyLidUser(destinationJid) && meLid
								? jidEncode(jidDecode(meLid)?.user!, 'lid', undefined)
								: jidEncode(jidDecode(meId)?.user!, 's.whatsapp.net', undefined)

						// Enumerate the target by canonical LID. A newly discovered recipient
						// already has a forced-refresh result from the second USync, so only
						// our own devices need another lookup here.
						const targetLookupJid = legacyButtonsWireJid || directRecipient?.lidJid || jid
						const sessionDevices =
							!legacyButtonsWireJid && directRecipient?.freshTargetDevices
								? [...(await getUSyncDevices([senderIdentity], true, false)), ...directRecipient.freshTargetDevices]
								: await getUSyncDevices([senderIdentity, targetLookupJid], true, false)
						if (isJidMetaAI(finalJid) && !sessionDevices.some(device => device.jid === finalJid)) {
							sessionDevices.unshift({ user: jidDecode(finalJid)!.user, device: 0, jid: finalJid })
						}

						devices.push(...sessionDevices)

						logger.debug(
							{
								deviceCount: devices.length,
								devices: devices.map(d => `${d.user}:${d.device}@${jidDecode(d.jid)?.server}`)
							},
							'Device enumeration complete with unified addressing'
						)
					}
				}

				const meRecipients: string[] = []
				const otherRecipients: string[] = []
				const { user: mePnUser } = jidDecode(meId)!
				const { user: meLidUser } = meLid ? jidDecode(meLid)! : { user: null }
				const meDevice = jidDecode(meId)?.device

				for (const { user, jid } of devices) {
					const decodedRecipient = jidDecode(jid)
					const isRotatedSelfSenderDevice = Boolean(
						selfSendLid && areJidsSameUser(jid, selfSendLid) && decodedRecipient?.device === meDevice
					)
					const isExactSenderDevice = jid === meId || (meLid && jid === meLid) || isRotatedSelfSenderDevice
					if (isExactSenderDevice) {
						logger.debug({ jid, meId, meLid }, 'Skipping exact sender device (whatsmeow pattern)')
						continue
					}

					// Check if this is our device (could match PN, credential LID, or
					// a freshly resolved self-send LID after rotation).
					const selfSendUser = selfSendLid ? jidDecode(selfSendLid)?.user : null
					const isMe = user === mePnUser || user === meLidUser || user === selfSendUser

					if (isMe) {
						// Send DSM to ALL own companion devices including carousel
						// Error 479 on companion devices is non-fatal
						meRecipients.push(jid)
					} else {
						otherRecipients.push(jid)
					}
				}

				// LID canonicalization is required for carousel rendering on Web and for
				// every normal self-send. A self-send PN envelope with LID participant nodes is
				// rejected by the server with ACK 400, regardless of message content.
				// Was experimentally extended to all interactive types (commit ae4de453bf)
				// but reverted 2026-05-25 — extending it to legacy `buttonsMessage` /
				// `listMessage` protos didn't fix Web rendering and risks routing buttons
				// down a different Web pipeline that expects PN envelopes for legacy
				// proto. Remote recipients therefore keep the existing carousel-only rule.
				const isCarouselFanout = isCarouselMessage(message)
				const canonicalizeSelfRecipients = (recipients: string[], ownLid: string) =>
					dedupeParticipantFanout(
						recipients.map(recipient => canonicalizeSelfSendFanoutRecipient(recipient, meId, ownLid, meLid)),
						recipient => recipient
					)
				const canonicalMeRecipients = selfSendLid
					? canonicalizeSelfRecipients(meRecipients, selfSendLid)
					: isCarouselFanout
						? await canonicalizeCarouselRecipients(meRecipients)
						: meRecipients
				const canonicalOtherRecipients = selfSendLid
					? canonicalizeSelfRecipients(otherRecipients, selfSendLid)
					: isCarouselFanout
						? await canonicalizeCarouselRecipients(otherRecipients)
						: otherRecipients
				const selfSendFanout = selfSendLid
					? dedupeSelfSendFanout(canonicalMeRecipients, canonicalOtherRecipients)
					: undefined
				const effectiveMeRecipients = selfSendFanout?.meRecipients || canonicalMeRecipients
				const effectiveOtherRecipients = selfSendFanout?.otherRecipients || canonicalOtherRecipients
				const effectiveAllRecipients = selfSendFanout?.allRecipients || [
					...effectiveMeRecipients,
					...effectiveOtherRecipients
				]
				if (selfSendLid) assertSelfSendFanoutLid(selfSendLid, effectiveAllRecipients)

				await assertSessions(effectiveAllRecipients)

				const [
					{ nodes: meNodes, shouldIncludeDeviceIdentity: s1 },
					{ nodes: otherNodes, shouldIncludeDeviceIdentity: s2, recipientCount: otherRecipientCount }
				] = await Promise.all([
					// For own devices: use DSM (deviceSentMessage) wrapper
					createParticipantNodes(
						effectiveMeRecipients,
						meMsg || message,
						extraAttrs,
						undefined,
						isLegacyReplyButtons,
						Boolean(legacyButtonsWireJid)
					),
					createParticipantNodes(
						effectiveOtherRecipients,
						message,
						extraAttrs,
						undefined,
						isLegacyReplyButtons,
						Boolean(legacyButtonsWireJid)
					)
				])
				const targetUser = jidDecode(directRecipient?.lidJid || destinationJid)?.user
				const selfSendUser = selfSendLid ? jidDecode(selfSendLid)?.user : undefined
				const isExternalDirectRecipient =
					!isGroupOrStatus &&
					!isNewsletter &&
					!isRetryResend &&
					Boolean(targetUser) &&
					targetUser !== mePnUser &&
					targetUser !== meLidUser &&
					targetUser !== selfSendUser
				assertDirectRecipientCiphertext({
					isExternalDirectRecipient,
					recipientCount: otherRecipientCount,
					ciphertextCount: otherNodes.length,
					requestedJid,
					lidJid: directRecipient?.lidJid
				})

				participants.push(...meNodes)
				participants.push(...otherNodes)

				if (effectiveMeRecipients.length > 0 || effectiveOtherRecipients.length > 0) {
					extraAttrs['phash'] = generateParticipantHashV2(effectiveAllRecipients)
				}

				shouldIncludeDeviceIdentity = shouldIncludeDeviceIdentity || s1 || s2
			}

			if (isRetryResend) {
				if (!participant) throw new Boom('Missing participant for retry resend')
				// Hosted LID receipts use the same self-device comparison as regular
				// LID receipts. A strict `@lid` check leaves the hosted own-device
				// retry on the remote-message path and omits the DSM wrapper.
				const isMe = isSelfRetryParticipant(participant.jid, meId, meLid)

				// For group/status retry resends, attach a SenderKeyDistributionMessage so
				// the recipient can decrypt our group ciphertext even when their local
				// SenderKeyRecord is empty (the bug #2506 fixed upstream).
				// We pick the sender identity that already has a sender key — LID if
				// present, otherwise PN — and skip silently when neither exists. The
				// SKDM is added as an inner-message field; the outer DSM wrap (when
				// `usesDSM`) is unchanged so carousel/interactive flows that rely on
				// DSM-for-own-devices keep working identically.
				let messageToSend = message
				if (isGroupOrStatus) {
					let groupSenderIdentity: string | undefined
					if (meLid && (await signalRepository.hasSenderKey({ group: destinationJid, meId: meLid }))) {
						groupSenderIdentity = meLid
					} else if (await signalRepository.hasSenderKey({ group: destinationJid, meId })) {
						groupSenderIdentity = meId
					}

					if (groupSenderIdentity) {
						try {
							const skdm = await signalRepository.getSenderKeyDistributionMessage({
								group: destinationJid,
								meId: groupSenderIdentity
							})
							messageToSend = {
								...message,
								senderKeyDistributionMessage: {
									groupId: destinationJid,
									axolotlSenderKeyDistributionMessage: skdm
								}
							}
						} catch (err) {
							// Best-effort: log and resend without SKDM rather than abort the retry
							logger.warn({ err, jid: destinationJid }, 'failed to build SKDM for retry, sending without it')
						}
					}
				}

				// Send DSM for all message types including carousel.
				// Mirrors the same `messageContextInfo` lift done on the initial-
				// fanout DSM build (line ~1198 — release PR #519 fix): Lottie
				// stickers wrap their `messageContextInfo` inside
				// `lottieStickerMessage.message`, so the retry-resend envelope
				// needs to lift it back to the DSM top-level just like the initial
				// send does. Without this, the sender's other devices receive the
				// retry without `messageSecret` / reporting token and the next
				// edit / msmsg reply can't be decrypted on those devices.
				// (audit thread 5 / coderabbit Major on release PR #521)
				const retryDsmContextInfo =
					messageToSend.lottieStickerMessage?.message?.messageContextInfo ?? messageToSend.messageContextInfo
				const usesDSM = isMe
				const encodedMessageToSend = usesDSM
					? encodeWAMessage({
							deviceSentMessage: {
								destinationJid,
								message: messageToSend
							},
							messageContextInfo: retryDsmContextInfo
						})
					: encodeWAMessage(messageToSend)

				const { type, ciphertext: encryptedContent } = await signalRepository.encryptMessage({
					data: encodedMessageToSend,
					jid: participant.jid
				})

				binaryNodeContent.push({
					tag: 'enc',
					attrs: {
						v: '2',
						type,
						...extraAttrs,
						count: participant.count.toString()
					},
					content: encryptedContent
				})
			}

			const stanza: BinaryNode = {
				tag: 'message',
				// Envelope attr order matches the captured W4B wire:
				// to, type, id, peer_recipient_*, verified_name, then extras.
				// WABinary encode writes attrs in insertion order.
				attrs: {
					to: destinationJid,
					type: getMessageType(message),
					id: msgId
				},
				content: binaryNodeContent
			}

			// Inject 'biz' node for interactive messages
			const buttonType = getButtonType(message)
			const isCatalog = isCatalogMessage(message)
			const isCarousel = isCarouselMessage(message)

			// Collect biz/bot nodes to append LAST (after tctoken/cstoken)
			// Stanza order: device-identity → reporting → participants → tctoken|cstoken → biz (when applicable)
			// Reference WA implementation includes biz node for carousel (native_flow v=9, name=mixed)
			const deferredNodes: BinaryNode[] = []

			// Inject biz node for interactive messages (including carousel — confirmed via reverse-engineering)
			if ((buttonType || isCarousel) && enableInteractiveMessages) {
				const startTime = Date.now()
				// When entering via isCarousel, buttonType may be undefined — default to 'native_flow'
				const effectiveButtonType = buttonType || 'native_flow'

				// Debug: Log message structure to diagnose list detection
				const interactiveMsg =
					message.interactiveMessage ||
					message.viewOnceMessage?.message?.interactiveMessage ||
					message.viewOnceMessageV2?.message?.interactiveMessage
				const listMsg =
					message.listMessage ||
					message.viewOnceMessage?.message?.listMessage ||
					message.viewOnceMessageV2?.message?.listMessage
				// For carousel messages, buttons are inside each card's nativeFlowMessage
				let nativeFlowButtons = interactiveMsg?.nativeFlowMessage?.buttons || []
				if (nativeFlowButtons.length === 0 && interactiveMsg?.carouselMessage?.cards?.length) {
					nativeFlowButtons = interactiveMsg.carouselMessage.cards.flatMap(
						(card: proto.Message.IInteractiveMessage) => card?.nativeFlowMessage?.buttons || []
					)
				}

				const isListDetected = isListNativeFlow(message)

				logger.info(
					{
						msgId,
						buttonType,
						to: destinationJid,
						hasListMessage: !!listMsg,
						hasInteractiveMessage: !!interactiveMsg,
						hasNativeFlow: !!interactiveMsg?.nativeFlowMessage,
						nativeFlowButtonNames: nativeFlowButtons.map(b => b?.name),
						isListDetected,
						isCatalog,
						isCarousel
					},
					'[Interactive] Preparing biz node'
				)

				// Track that we're sending an interactive message
				metrics.interactiveMessagesSent.inc({ type: effectiveButtonType })

				try {
					// Classify button types for native_flow name and bot node decisions
					const CTA_BUTTON_NAMES = new Set(['cta_url', 'cta_copy', 'cta_call'])
					const allButtonNames = nativeFlowButtons.map(b => b?.name).filter((name): name is string => Boolean(name))
					const hasCTA = allButtonNames.some((name: string) => CTA_BUTTON_NAMES.has(name))
					const hasQuickReply = allButtonNames.some((name: string) => name === 'quick_reply')
					const isCTAOnly = hasCTA && !hasQuickReply

					if (buttonType === 'list') {
						// A list of catalog products goes as the app sends it, with the type only
						// (smali `X/EjC.2`: `biz > list type="product_list"`); every other list keeps
						// the node it has always had.
						const isProductList = listMsg?.listType === proto.Message.ListMessage.ListType.PRODUCT_LIST
						deferredNodes.push({
							tag: 'biz',
							attrs: {},
							content: [
								{
									tag: 'list',
									attrs: isProductList
										? { type: 'product_list' }
										: {
												type: 'product_list',
												v: '2'
											}
								}
							]
						})
						logger.info(
							{ msgId, to: destinationJid, isProductList },
							isProductList
								? '[BIZ NODE] Injected biz > list (product_list)'
								: '[BIZ NODE] Injected biz > list (product_list, v=2)'
						)
					} else {
						// Legacy buttonsMessage uses the same outer business routing
						// contributor as the proven #710 wire shape. The message payload
						// remains legacy; only the stanza advertises the interactive route.
						const SPECIAL_FLOW_NAMES: Record<string, string> = {
							otp: 'otp',
							review_and_pay: 'payment_info',
							payment_info: 'payment_info',
							mpm: 'mpm',
							review_order: 'order_details'
						}
						const firstButtonName = allButtonNames[0] || ''
						const nativeFlowName = SPECIAL_FLOW_NAMES[firstButtonName] || 'mixed'

						logger.info(
							{ msgId, buttonNames: allButtonNames, hasCTA, hasQuickReply, isCTAOnly, nativeFlowName },
							'[BIZ NODE] Injected biz > interactive(native_flow, v=1) > native_flow(v=9, name=' + nativeFlowName + ')'
						)

						const interactiveType = 'native_flow'
						const bizContent: BinaryNode[] = [
							{
								tag: 'interactive',
								attrs: {
									type: interactiveType,
									v: '1'
								},
								content: [
									{
										tag: interactiveType,
										attrs: {
											v: '9',
											name: nativeFlowName
										}
									}
								]
							}
						]

						// quality_control inside biz — required for carousel rendering on Web.
						// Was experimentally extended to all native_flow / buttons messages
						// (commit 61e4b564e3) but reverted 2026-05-25 — extending it did
						// not fix Web rendering for buttons/CTA/list and may have triggered
						// a different Web pipeline. Keep carousel-only until we have CDP
						// evidence that other types benefit from this node.
						if (isCarousel) {
							const decisionId = randomBytes(20).toString('hex')
							bizContent.push({
								tag: 'quality_control',
								attrs: {
									decision_id: decisionId
								},
								content: [
									{
										tag: 'decision_source',
										attrs: {
											value: 'df'
										}
									}
								]
							})
							logger.info({ msgId, decisionId }, '[BIZ NODE] Added quality_control for carousel')
						}

						deferredNodes.push({
							tag: 'biz',
							attrs: {},
							content: bizContent
						})
					}

					// Native Flow buttons are business actions, not bot-authored messages.
					// Marking them with biz_bot=1 makes current Web/Desktop route them to
					// the AI/bot renderer. Legacy buttonsMessage uses the bot marker for
					// companion fanout, but stays out of Native Flow routing by omitting biz.
					const isPrivateUserChat =
						(isPnUser(destinationJid) || isLidUser(destinationJid) || destinationJid?.endsWith('@c.us')) &&
						!isJidBot(jid) &&
						!isJidBot(destinationJid)
					const isNativeFlowButtons = effectiveButtonType === 'native_flow'

					if (isPrivateUserChat && !isCarousel && !isCatalog && !isNativeFlowButtons) {
						deferredNodes.push({
							tag: 'bot',
							attrs: { biz_bot: '1' }
						})
						logger.info(
							{ msgId, to: destinationJid, buttonType: effectiveButtonType },
							'[BOT NODE] Added bot node (biz_bot=1)'
						)
					} else if (isNativeFlowButtons) {
						logger.debug(
							{ msgId, to: destinationJid, buttonType: effectiveButtonType },
							'[BOT NODE] Skipped for Native Flow buttons Web/Desktop compatibility'
						)
					} else if (isCarousel) {
						logger.debug({ msgId, to: destinationJid }, '[BOT NODE] Skipped — carousel message')
					} else if (isCatalog) {
						logger.debug({ msgId, to: destinationJid }, '[BOT NODE] Skipped — catalog message')
					}

					// Track success and latency after message is sent
					metrics.interactiveMessagesSuccess.inc({ type: effectiveButtonType })
					metrics.interactiveMessagesLatency.observe({ type: effectiveButtonType }, Date.now() - startTime)
				} catch (error) {
					logger.error({ error, msgId, buttonType: effectiveButtonType }, '[BIZ NODE] Failed to inject biz node')
					metrics.interactiveMessagesFailures.inc({ type: effectiveButtonType, reason: 'injection_failed' })
				}
			} else if (buttonType && !enableInteractiveMessages) {
				logger.warn(
					{ msgId, buttonType },
					'[Interactive] Message detected but feature disabled (enableInteractiveMessages=false)'
				)
				metrics.interactiveMessagesFailures.inc({ type: buttonType, reason: 'feature_disabled' })
			}

			if (metaAiPrompt) {
				if (metaAiBotNode) deferredNodes.push(metaAiBotNode)
			}

			// if the participant to send to is explicitly specified (generally retry recp)
			// ensure the message is only sent to that person
			// if a retry receipt is sent to everyone -- it'll fail decryption for everyone else who received the msg
			if (participant) {
				if (isJidGroup(destinationJid)) {
					stanza.attrs.to = destinationJid
					stanza.attrs.participant = participant.jid
				} else if (isSelfRetryParticipant(participant.jid, meId, meLid)) {
					stanza.attrs.to = participant.jid
					stanza.attrs.recipient = destinationJid
				} else {
					stanza.attrs.to = participant.jid
				}
			} else if (selfSendLid) {
				// Keep the outer address in the same domain as the participant fanout.
				// This applies to every normal content type, but only when sending to ourselves.
				stanza.attrs.to = selfSendLid
				logger.info(
					{ msgId, from: destinationJid, to: selfSendLid },
					'[SELF-SEND] Envelope addressing canonicalized to own LID (match participants)'
				)
			} else if (isCarousel) {
				// CARROUSEL FIX (Option B): keep the envelope `to` consistent with the
				// LID-canonicalized participants. canonicalizeCarouselRecipients converts the
				// participant/enc nodes to LID, but the envelope stayed PN — and a PN envelope
				// wrapping LID participant enc nodes is a mismatch the server rejects with
				// error 400. Resolve the envelope to the same LID; fall back to PN when no
				// mapping exists (in which case participants also stayed PN, so still consistent).
				// Normalize first so `@c.us` inputs also resolve — isAnyPnUser/getLIDForPN
				// reject raw `@c.us`, which sendMessage() can pass directly (Codex P1).
				const normalizedDest = jidNormalizedUser(destinationJid)
				const carouselLid = isAnyPnUser(normalizedDest) ? await getLIDForPN(normalizedDest) : null
				// Prefer the LID, then the normalized jid (so an `@c.us` envelope matches the
				// normalized participants), and finally the raw input — never an empty `to`, since
				// jidNormalizedUser returns '' for a malformed JID (would yield a 400) (Copilot #440).
				stanza.attrs.to = carouselLid || normalizedDest || destinationJid
				if (carouselLid) {
					logger.info(
						{ msgId, from: destinationJid, to: carouselLid },
						'[CAROUSEL] Envelope addressing canonicalized to LID (match participants)'
					)
				}
			} else {
				stanza.attrs.to = destinationJid
			}

			// A07 envelope attrs (`X/AbstractC29399Cur.A07`): identify the target
			// user in the OTHER addressing mode, only when the envelope targets a
			// primary device (bare user jid or explicit :0). LID target →
			// peer_recipient_pn (+ peer_recipient_username when known); PN target
			// → peer_recipient_lid. Mappings are resolved locally so a send never
			// waits on a LID lookup IQ; an unknown mapping omits the attr exactly
			// like the app's empty map.get() (captured wire: to='6274@lid' +
			// peer_recipient_pn='6667@s.whatsapp.net').
			const peerRecipientAttrs: BinaryNode['attrs'] = {}
			if (!participant && isPrimaryUserTargetJid(stanza.attrs.to)) {
				const targetUser = jidNormalizedUser(stanza.attrs.to)
				// A corrupt reverse mapping can resolve a REMOTE user to our own
				// identity (the self-send misclassification vector covered by the
				// stanza-assembly tests). Our own identity is only a valid
				// peer_recipient when the target itself is our account.
				const targetIsSelf = isOwnAccountJid([targetUser], authState.creds.me)
				if (isAnyLidUser(targetUser)) {
					// Best-effort, like the preflight lookups (direct-recipient.ts):
					// a key-store failure or a store teardown mid-send is treated as
					// an unknown mapping — envelope metadata never blocks the send.
					const peerPn = await getKnownPNForLID(targetUser).catch(() => null)
					if (peerPn && (targetIsSelf || !isOwnAccountJid([peerPn], authState.creds.me))) {
						peerRecipientAttrs.peer_recipient_pn = jidNormalizedUser(peerPn)
					}

					// A07 also names the peer's `@username` when the map knows it;
					// an unknown username omits the attr, like the app's empty map.
					const peerUsername = getKnownUsername(targetUser)
					if (peerUsername) {
						peerRecipientAttrs.peer_recipient_username = peerUsername
					}
				} else if (isAnyPnUser(targetUser)) {
					const peerLid = await getKnownLIDForPN(targetUser).catch(() => null)
					if (peerLid && (targetIsSelf || !isOwnAccountJid([peerLid], authState.creds.me))) {
						peerRecipientAttrs.peer_recipient_lid = jidNormalizedUser(peerLid)
					}
				}
			}

			// verified_name = the SENDER's own vname cert serial (ours), matching the
			// captured outbound envelope (serial only — no verified_level).
			const verifiedNameSerial = await getSelfVerifiedNameSerial()

			// Wire order: to, type, id, [participant/recipient], peer_recipient_*,
			// verified_name, then caller extras (category, push_priority, …).
			Object.assign(stanza.attrs, peerRecipientAttrs)
			if (verifiedNameSerial) {
				stanza.attrs.verified_name = verifiedNameSerial
			}

			const callerExtras = withoutReservedEnvelopeAttrs(additionalAttributes)
			if (Object.keys(callerExtras).length > 0) {
				Object.assign(stanza.attrs, callerExtras)
			}

			// Always include device-identity for carousel (reference WA stanza always has it)
			// — for companions. A primary never holds an ADV signed device identity,
			// and the APK omits the node for it (message builder gate `BLz()`), so the
			// stanza is sent without it (audit A15). Companion/QR keeps the historical
			// node byte-for-byte — including the empty-identity encoding when no
			// account is available yet — so its golden send stanzas never move.
			if ((shouldIncludeDeviceIdentity || isCarousel) && !isRegistrationSeededPrimary(authState.creds)) {
				;(stanza.content as BinaryNode[]).push({
					tag: 'device-identity',
					attrs: {},
					content: encodeSignedDeviceIdentity(authState.creds.account!, true)
				})

				logger.debug({ jid }, 'adding device identity')
			}

			// Lottie stickers (`{ lottieStickerMessage: { message: outer }}`) carry
			// their `messageContextInfo` INSIDE the wrap — read both spots so the
			// reporting-token attachment works the same for wrapped and unwrapped
			// stickers (audit thread 1 / chatgpt P2 on release PR #521).
			const reportingMessageSecret =
				reportingMessage?.lottieStickerMessage?.message?.messageContextInfo?.messageSecret ??
				reportingMessage?.messageContextInfo?.messageSecret

			if (
				!isNewsletter &&
				!isRetryResend &&
				reportingMessage &&
				reportingMessageSecret &&
				shouldIncludeReportingToken(reportingMessage)
			) {
				try {
					const encoded = encodeWAMessage(reportingMessage)
					const reportingKey: WAMessageKey = {
						id: msgId,
						fromMe: true,
						remoteJid: destinationJid,
						participant: participant?.jid
					}
					const reportingNode = await getMessageReportingToken(encoded, reportingMessage, reportingKey)
					if (reportingNode) {
						;(stanza.content as BinaryNode[]).push(reportingNode)
						logger.trace({ jid }, 'added reporting token to message')
					}
				} catch (error) {
					logger.warn({ jid, trace: (error as Error | null | undefined)?.stack }, 'failed to attach reporting token')
				}
			}

			// Peer messages put additionalNodes (e.g. <meta appdata='default'/>) BEFORE
			// the <enc> node — matches the captured SendPeerMessageJob wire
			// (<meta/><enc/>). Non-peer additionalNodes keep their slot after tctoken.
			if (isPeerMessage && additionalNodes && additionalNodes.length > 0) {
				;(stanza.content as BinaryNode[]).push(...additionalNodes)
			}

			// Per-device fanout goes after device-identity + reporting and before
			// tctoken/cstoken — the C84 contributor DAG (COMPANION_MODE_ADV and
			// GHS_REPORTING_TOKEN runBefore PARTICIPANTS) and the captured W4B wire
			// both give device-identity → reporting → participants.
			appendParticipantFanoutNode(binaryNodeContent, participants, isRetryResend, isPeerMessage)

			// Incoming tctoken lifecycle: read the newest valid PN/LID alias and attach it
			// only when present. The privacy IQ issued after send announces OUR token; it
			// does not fetch the contact's token. The latter arrives independently through
			// a `privacy_token` notification.
			// WA Web never attaches tctoken to peer (AppStateSync) messages — server
			const is1on1Send = !isGroup && !isRetryResend && !isStatus && !isNewsletter && !isPeerMessage && !metaAiPrompt

			const tcTokenAliases = is1on1Send
				? await resolveTcTokenAliases(destinationJid, { getLIDForPN, getPNForLID })
				: [destinationJid]
			const contactTcTokenData = is1on1Send ? await authState.keys.get('tctoken', tcTokenAliases) : {}
			const selectedToken = selectNewestUsableTcToken(
				tcTokenAliases.map(alias => [alias, contactTcTokenData[alias]] as const),
				tcTokenBucketPolicy
			)
			const tcTokenBuffer = selectedToken.entry?.token
			if (!selectedToken.usable && selectedToken.reason !== 'missing-token') {
				logger.debug(
					{
						jid: destinationJid,
						aliases: tcTokenAliases,
						reason: selectedToken.reason,
						action: 'send-without-tctoken'
					},
					'privacy-token lookup found no usable incoming token'
				)
			}

			if (tcTokenBuffer?.length) {
				;(stanza.content as BinaryNode[]).push({
					tag: 'tctoken',
					attrs: {},
					content: tcTokenBuffer
				})
				logTcToken('attached', { jid: destinationJid })
			} else if (
				is1on1Send &&
				isRegularUser(publicCanonicalJid) &&
				csTokenMode !== 'off' &&
				authState.creds.nctSalt?.length
			) {
				// No usable privacy token: sign the recipient LID with the account
				// salt the primary synced to us, in the privacy token's slot
				// (`X/C30120DHe.java`; see nct-token.ts). A PN envelope resolves the
				// LID from the local mapping only; without one nothing is added.
				// PSA and bots are not regular users and are never signed; the
				// check uses the public PN, since a bot's envelope may be its LID.
				const envelopeTo = stanza.attrs.to
				const recipientLid = isLidUser(envelopeTo)
					? envelopeTo
					: isPnUser(envelopeTo)
						? await getKnownLIDForPN(jidNormalizedUser(envelopeTo))
						: undefined
				const csTokenNode = buildCsTokenNode(
					recipientLid,
					authState.creds.nctSalt,
					csTokenMode,
					authState.creds.abProps?.values
				)
				if (csTokenNode) {
					;(stanza.content as BinaryNode[]).push(csTokenNode)
					logger.debug({ jid: envelopeTo, reason: selectedToken.reason }, 'attached cstoken')
				}
			}

			if (!isPeerMessage && additionalNodes && additionalNodes.length > 0) {
				;(stanza.content as BinaryNode[]).push(...additionalNodes)
			}

			// Append deferred biz/bot nodes LAST (after tctoken/cstoken + additionalNodes)
			// Stanza order: device-identity → reporting → participants → tctoken|cstoken → biz
			if (deferredNodes.length > 0) {
				;(stanza.content as BinaryNode[]).push(...deferredNodes)
			}

			// Unified send-summary log — shows EXACTLY what is sent for EVERY message type so it's
			// easy to validate (same style first added for the carousel): the REAL envelope `to`
			// (after any LID canonicalization), the addressing mode, the detected message kind,
			// and which top-level stanza nodes are present.
			{
				// Cheap gate first: only interactive / poll / view-once are worth a per-send INFO line
				// (low-volume). Plain text + regular media are skipped — so the heavier classification
				// and tag mapping below never run on the high-volume hot path (Copilot #444).
				const isViewOnce = !!(message.viewOnceMessage || message.viewOnceMessageV2)
				const core = message.viewOnceMessage?.message || message.viewOnceMessageV2?.message || message
				const isPoll = !!(core.pollCreationMessage || core.pollCreationMessageV2 || core.pollCreationMessageV3)

				if (!!buttonType || isCarousel || isViewOnce || isPoll) {
					const contentTags = Array.isArray(stanza.content) ? stanza.content.map((n: BinaryNode) => n.tag) : []
					const envelopeTo = stanza.attrs.to || destinationJid
					const addressing = isAnyLidUser(envelopeTo) ? 'LID' : 'PN'
					const kind = ((): string => {
						if (isCarousel) return 'carousel'
						if (buttonType === 'list') return 'list'
						if (buttonType) {
							if (message.buttonsMessage || core.buttonsMessage) return 'buttons:reply'
							const names = (core.interactiveMessage?.nativeFlowMessage?.buttons || []).map(b => b?.name)
							const hasCTA = names.some(n => n === 'cta_url' || n === 'cta_copy' || n === 'cta_call')
							const hasQR = names.some(n => n === 'quick_reply')
							if (hasCTA && hasQR) return 'buttons:mixed'
							if (hasCTA) return 'buttons:cta'
							if (hasQR) return 'buttons:reply'
							return `buttons:${buttonType}`
						}

						if (isPoll) return 'poll'
						if (core.imageMessage) return isViewOnce ? 'image(viewOnce)' : 'image'
						if (core.videoMessage) return isViewOnce ? 'video(viewOnce)' : 'video'
						if (core.audioMessage) return isViewOnce ? 'audio(viewOnce)' : 'audio'
						if (core.documentMessage) return isViewOnce ? 'document(viewOnce)' : 'document'
						return 'other'
					})()

					logger.info(
						{
							msgId,
							kind,
							envelopeTo,
							addressing,
							originalJid: destinationJid,
							viewOnce: isViewOnce,
							contentTags,
							nodes: {
								tctoken: contentTags.includes('tctoken'),
								biz: contentTags.includes('biz'),
								bot: contentTags.includes('bot'),
								deviceIdentity: contentTags.includes('device-identity'),
								qualityControl: isCarousel
							},
							participantDevices: participants.length
						},
						`[STANZA] Sending ${kind} → ${envelopeTo} (${addressing}) | nodes: [${contentTags.join(', ')}]`
					)
				}
			}

			logger.debug({ msgId }, `sending message to ${participants.length} devices`)

			// ======= PROTOBUF ROUNDTRIP TEST: Verify encoding preserves carousel =======
			if (isCarousel) {
				try {
					const encoded = proto.Message.encode(message).finish()
					const decoded = proto.Message.decode(encoded)
					const decodedInteractive = decoded.interactiveMessage || decoded.viewOnceMessage?.message?.interactiveMessage
					const cardsCount = decodedInteractive?.carouselMessage?.cards?.length || 0
					const card0 = decodedInteractive?.carouselMessage?.cards?.[0]
					const card0Header = card0?.header

					logger.info(
						{
							msgId,
							encodedSize: encoded.length,
							messageKeys: Object.keys(message),
							hasInteractive: !!message.interactiveMessage,
							hasViewOnce: !!message.viewOnceMessage,
							hasCarouselAfterDecode: !!decodedInteractive?.carouselMessage,
							cardsCount,
							card0Title: card0Header?.title,
							card0HasImage: !!card0Header?.imageMessage,
							card0Buttons: card0?.nativeFlowMessage?.buttons?.length || 0,
							messageVersion: decodedInteractive?.carouselMessage?.messageVersion
						},
						'[ROUNDTRIP] Protobuf encode→decode verification'
					)
				} catch (err) {
					logger.error({ msgId, err: (err as Error).message }, '[ROUNDTRIP] Failed to verify protobuf encoding')
				}
			}

			// ======= PROTOCOL INTERCEPTOR: Dump complete stanza for debugging =======
			if (buttonType || isCarousel) {
				const dumpBinaryNode = (node: BinaryNode, indent = 0): string => {
					if (!node) return ''
					const pad = '  '.repeat(indent)
					const tag = node.tag || '?'
					const filteredAttrs = ([, v]: [string, unknown]) => v !== undefined && v !== null
					const attrEntries = node.attrs ? Object.entries(node.attrs).filter(filteredAttrs) : []
					const attrStr = attrEntries.length > 0 ? ' ' + attrEntries.map(([k, v]) => `${k}="${v}"`).join(' ') : ''

					if (!node.content) return `${pad}<${tag}${attrStr}/>`

					if (Buffer.isBuffer(node.content) || node.content instanceof Uint8Array) {
						return `${pad}<${tag}${attrStr}>[binary ${node.content.length} bytes]</${tag}>`
					}

					if (Array.isArray(node.content)) {
						const children = node.content.map((c: BinaryNode) => dumpBinaryNode(c, indent + 1)).join('\n')
						return `${pad}<${tag}${attrStr}>\n${children}\n${pad}</${tag}>`
					}

					return `${pad}<${tag}${attrStr}>${String(node.content).slice(0, 100)}</${tag}>`
				}

				logger.debug(
					{
						msgId,
						to: destinationJid,
						buttonType: buttonType || 'carousel',
						stanzaXML: '\n' + dumpBinaryNode(stanza)
					},
					'[PROTOCOL-DUMP] Stanza structure before send'
				)
			}
			// ======= END PROTOCOL INTERCEPTOR =======

			// Stage the plaintext before transmission. A companion can return a retry
			// receipt while sendNode is still awaiting the server ACK; caching after the
			// await leaves that receipt with no payload to re-encrypt.
			if (isRetryResend) {
				await captureProtocolWire(config.protocolWireCapture, 'direct_retry', stanza, logger)
			}

			// Mark retry and peer-recovery stanzas before the wire guard sees
			// them. A 1:1 retry has the same wire shape as a fresh message and
			// must not be re-classified by the central sendNode guard.
			if (isRetryResend || isPeerMessage) markNativeAndroidIntegrityCleared(stanza)

			if (is1on1Send && isRegularUser(destinationJid) && !additionalAttributes?.edit) {
				tcTokenAckEligibility.remember(
					[...tcTokenAliases, destinationJid, publicCanonicalJid],
					msgId,
					publicCanonicalJid
				)
			}

			try {
				await transmitWithRetryPayload({
					manager: messageRetryManager,
					to: jidNormalizedUser(destinationJid),
					id: msgId,
					message,
					isDirectRetry: Boolean(participant),
					liveLocationDuration,
					requestedJid,
					canonicalJid: publicCanonicalJid,
					transmit: () => sendNode(stanza)
				})
			} catch (error) {
				if (is1on1Send && isRegularUser(destinationJid) && !additionalAttributes?.edit) {
					tcTokenAckEligibility.discard([...tcTokenAliases, destinationJid, publicCanonicalJid], msgId)
				}

				throw error
			}

			if (!isRetryResend) {
				emitMessageDeliveryState(
					ev,
					{
						key: {
							remoteJid: publicCanonicalJid,
							remoteJidAlt: isAnyLidUser(destinationJid) ? destinationJid : undefined,
							fromMe: true,
							id: msgId
						},
						state: 'accepted',
						requestedJid,
						canonicalJid: publicCanonicalJid,
						wireJid: destinationJid
					},
					logger
				)
			}

			const msgType = getMessageTypeLabel(message)

			// Log with [BAILEYS] prefix and normalized content type.
			logMessageSent(msgId, destinationJid, undefined, msgType)

			// Record message sent metric
			recordMessageSent(msgType)

			// Track session activity for cleanup (all target JIDs)
			if (sessionActivityTracker) {
				// Record activity for destination JID
				sessionActivityTracker.recordActivity(destinationJid)

				// For groups, also record activity for all participants who received the message
				if (isGroup || isStatus) {
					for (const device of devices) {
						sessionActivityTracker.recordActivity(device.jid)
					}
				}
			}
		}

		if (_isInteractiveSendBypass) {
			logger.info(
				{
					msgId,
					kind: isCarouselMessage(message) ? 'carousel' : getButtonType(message),
					isGroup,
					isStatus,
					isNewsletter
				},
				'[relayMessage] WORKAROUND ACTIVE: bypassing outer transaction(meId) for interactive 1-on-1 send'
			)
			await runSendBody()
		} else {
			await authState.keys.transaction(runSendBody, meId)
		}

		return msgId
	}

	const relayMessage = (...args: Parameters<typeof relayMessageUnsafe>) =>
		runWithSocketOperation(() => relayMessageUnsafe(...args))

	/** Copies the group fan-out count pinned by relayMessage onto the sent WAMessage. */
	const attachRelayedRecipientCount = (msg: WAMessage) => {
		const recipientCount = takeRelayedRecipientCount(msg.message)
		if (recipientCount !== null) msg.recipientCount = recipientCount
	}

	const getMessageType = (message: proto.IMessage) => {
		const normalizedMessage = normalizeMessageContent(message)
		if (!normalizedMessage) return 'text'

		if (normalizedMessage.reactionMessage || normalizedMessage.encReactionMessage) {
			return 'reaction'
		}

		if (
			normalizedMessage.pollCreationMessage ||
			normalizedMessage.pollCreationMessageV2 ||
			normalizedMessage.pollCreationMessageV3 ||
			normalizedMessage.pollUpdateMessage
		) {
			return 'poll'
		}

		// Android (DJJ) types an RSVP like the event it answers.
		if (normalizedMessage.eventMessage || normalizedMessage.encEventResponseMessage) {
			return 'event'
		}

		// Android (DJJ) sends every message that is not a text message (DIV) as
		// media; the album root (C1AK) has no media of its own.
		if (normalizedMessage.albumMessage) {
			return 'media'
		}

		if (getMediaType(normalizedMessage) !== '') {
			return 'media'
		}

		return 'text'
	}

	const getMediaType = (message: proto.IMessage) => {
		return getRelayMediaType(message)
	}

	const issuePrivacyTokens = async (jids: string[], timestamp?: number, timeoutMs?: number): Promise<BinaryNode> => {
		return tcTokenLifecycle.issue(jids, timestamp, timeoutMs)
	}

	const enqueuePrivacyTokens = async (jids: string[], timestamp?: number, timeoutMs?: number): Promise<void> => {
		return tcTokenLifecycle.enqueue(jids, timestamp, timeoutMs)
	}

	/** @deprecated This IQ issues our token; use `issuePrivacyTokens`. */
	const getPrivacyTokens = issuePrivacyTokens

	const rawWaUploadToServer = getWAUploadToServer(config, refreshMediaConn)

	// Best-effort `media_job` mirror (media.db): the mobile client tracks an
	// in-flight media transfer as a transient row — INSERT on start, DELETE on
	// completion, keyed by (uuid, job_type). InfiniteAPI uploads inline, so we
	// mirror the same lifecycle around each upload: generate a client uuid,
	// INSERT before the transfer, DELETE in `finally` (success OR failure). Only
	// job_type=1 (upload) — the flow InfiniteAPI drives. A mirror failure never
	// affects the upload (fallback = the raw upload runs regardless).
	let mediaJobBackend: MediaJobBackend | undefined
	if (config.multiDbStore) {
		try {
			mediaJobBackend = new MediaJobBackend((config.multiDbStore as MultiDbSqliteStore).handle('media.db'))
		} catch (err) {
			// A bad handle / failed `prepare` must not break socket setup — the
			// mirror is best-effort; uploads keep working without it.
			logger.warn({ err }, 'media.db backend init failed — media_job mirror disabled')
		}
	}

	const waUploadToServer: typeof rawWaUploadToServer = mediaJobBackend
		? async (filePath, opts) => {
				const uuid = randomUUID()
				try {
					mediaJobBackend.insertUpload({ uuid })
				} catch (err) {
					logger.debug({ err }, 'media_job mirror: insert failed (ignored)')
				}

				try {
					return await rawWaUploadToServer(filePath, opts)
				} finally {
					try {
						mediaJobBackend.deleteUpload(uuid)
					} catch (err) {
						logger.debug({ err }, 'media_job mirror: delete failed (ignored)')
					}
				}
			}
		: rawWaUploadToServer

	const waitForMsgMediaUpdate = bindWaitForEvent(ev, 'messages.media-update')
	// The phone may never answer a media retry: without a limit the caller and
	// this listener wait for as long as the socket lives.
	const MEDIA_RETRY_TIMEOUT_MS = 60_000

	// Release per-socket caches on close to prevent leaks (adapted from #2191). Only close+flush
	// caches we created ourselves — never a consumer-provided cache (it may be reused across
	// reconnects). NodeCache.close() only stops the check-period timer; flushAll() also drops the
	// entries, which matters because we deliberately keep the event emitter alive, so any consumer
	// reference to the old socket would otherwise pin every cached entry until GC.
	registerSocketEndHandler(() => {
		if (!config.userDevicesCache) {
			void userDevicesCache.close?.()
			void userDevicesCache.flushAll?.()
		}

		messageRetryManager?.clear()
		tcTokenAckEligibility.clear()

		// media_job is transient (INSERT before an upload, DELETE in `finally`).
		// If the socket dies between those — a crash mid-transfer — the row is
		// orphaned. Wipe on socket end so a reconnect doesn't inherit stale
		// in-flight rows (best-effort; a raw-upload path has no rows to leak).
		try {
			mediaJobBackend?.clear()
		} catch (err) {
			logger.debug({ err }, 'media_job mirror: clear on socket end failed (ignored)')
		}
	})

	/**
	 * Our identity as author of our own quoted message. When the key does not say
	 * how the quoted chat addresses us, the relay's own routing decides: a group's
	 * addressing mode (default 'lid' when the metadata cannot be read), or for a
	 * direct chat the peer's known LID (`resolveDirectRecipientWireJid` routes a
	 * PN chat over LID whenever a mapping exists). The group metadata is selected
	 * exactly as `relayMessage` selects it, so quote and stanza agree.
	 */
	const resolveQuotedSelfJidForSend = async (
		quoted: WAMessage,
		useCachedGroupMetadata: boolean | undefined
	): Promise<string | undefined> => {
		const meLid = authState.creds.me?.lid
		const quotedKey = quoted.key
		if (!quotedKey?.fromMe || !meLid) {
			return undefined
		}

		const fromKey = resolveQuotedSelfJid(quotedKey, meLid)
		const chatJid = quotedKey.remoteJid
		if (fromKey || quotedKey.addressingMode === 'pn' || !chatJid) {
			return fromKey
		}

		if (isJidGroup(chatJid)) {
			let addressingMode: string | undefined
			try {
				// relayMessage: the cache only when not disabled (`useCachedGroupMetadata !== false`)
				// and only if it holds a participant list; otherwise fresh metadata.
				let metadata =
					useCachedGroupMetadata !== false && cachedGroupMetadata ? await cachedGroupMetadata(chatJid) : undefined
				if (!metadata || !Array.isArray(metadata.participants)) {
					metadata = await groupMetadata(chatJid)
				}

				addressingMode = metadata?.addressingMode
			} catch (error) {
				logger.debug({ error, chatJid }, 'quoted group addressing mode unavailable; using the relay default')
			}

			return resolveQuotedSelfJid(quotedKey, meLid, addressingMode || 'lid')
		}

		if (isAnyPnUser(chatJid)) {
			let peerLid: string | null | undefined
			try {
				peerLid = await getLIDForPN(jidNormalizedUser(chatJid))
			} catch (error) {
				logger.debug({ error, chatJid }, 'quoted direct chat LID mapping unavailable; keeping the PN author')
			}

			return resolveQuotedSelfJid(quotedKey, meLid, isAnyLidUser(peerLid || undefined) ? 'lid' : 'pn')
		}

		return fromKey
	}

	const messageSocket = {
		...sock,
		getGroupReceiptAggregate: (key: WAMessageKey) => groupReceiptAggregates.get(key),
		/** Trusted adapter API; arbitrary message JSON is deliberately never ingested as proof. */
		observeGroupRecipientEvidence,
		getOutboundPolicyState,
		getColdOutboundReadiness,
		userDevicesCache,
		devicesMutex,
		issuePrivacyTokens,
		enqueuePrivacyTokens,
		consumeTcTokenAckEligibility: tcTokenAckEligibility.consume.bind(tcTokenAckEligibility),
		claimTcTokenAckEligibility: tcTokenAckEligibility.claim.bind(tcTokenAckEligibility),
		releaseTcTokenAckEligibility: tcTokenAckEligibility.release.bind(tcTokenAckEligibility),
		getPrivacyTokens,
		assertSessions,
		relayMessage,
		sendReceipt,
		sendReceipts,
		readMessages,
		refreshMediaConn,
		// Upstream #2432: expose the per-socket media host so test/download
		// helpers (and any consumer doing manual downloads via
		// `downloadContentFromMessage`) can pass it as `opts.host`. Function
		// (not getter) so the spread in chats.ts preserves the live closure binding.
		getMediaHost: () => mediaHost,
		waUploadToServer,
		/**
		 * Media transfers currently in flight (the transient `media.db.media_job`
		 * mirror). Empty in steady state — a row exists only while an upload is
		 * running. Returns `[]` when no multi-db store is configured or on error
		 * (fallback: the consumer has no in-progress view, same as legacy).
		 */
		getMediaUploadsInProgress: () => {
			try {
				return mediaJobBackend?.listInProgress() ?? []
			} catch {
				return []
			}
		},
		fetchPrivacySettings,
		sendPeerDataOperationMessage,
		sendContactRefreshRequest,
		createParticipantNodes,
		getUSyncDevices,
		messageRetryManager,
		updateMemberLabel,
		updateMediaMessage: async (message: WAMessage, options?: { timeoutMs?: number; signal?: AbortSignal }) => {
			const content = assertMediaContent(message.message)
			const mediaKey = content.mediaKey
			if (!mediaKey) {
				throw new Boom('Missing media key for update', { statusCode: 400 })
			}

			const meId = authState.creds.me!.id
			const node = encryptMediaRetryRequest(message.key, mediaKey, meId)

			let error: Error | undefined = undefined
			await Promise.all([
				sendNode(node),
				waitForMsgMediaUpdate(
					async update => {
						const result = update.find(c => c.key.id === message.key.id)
						if (result) {
							if (result.error) {
								error = result.error
							} else {
								try {
									const media = decryptMediaRetryData(result.media!, mediaKey, result.key.id!)
									if (media.result !== proto.MediaRetryNotification.ResultType.SUCCESS) {
										const resultStr = proto.MediaRetryNotification.ResultType[media.result!]
										throw new Boom(`Media re-upload failed by device (${resultStr})`, {
											data: media,
											statusCode: getStatusCodeForMediaRetry(media.result!) || 404
										})
									}

									content.directPath = media.directPath
									// Upstream #2432: route the rebuilt URL through this socket's
									// `mediaHost` so a regional CDN host published in media_conn is
									// honored. Defaults to `DEF_MEDIA_HOST` until media_conn refresh,
									// preserving the historical URL shape for the default case.
									content.url = getUrlFromDirectPath(content.directPath!, mediaHost)

									logger.debug({ directPath: media.directPath, key: result.key }, 'media update successful')
								} catch (err) {
									error = err as Error
								}
							}

							return true
						}
					},
					options?.timeoutMs ?? MEDIA_RETRY_TIMEOUT_MS,
					options?.signal
				)
			])

			if (error) {
				throw error
			}

			ev.emit('messages.update', [{ key: message.key, update: { message: message.message } }])

			return message
		},

		/**
		 * Send an album message (multiple images/videos grouped together)
		 *
		 * @param jid - The recipient JID
		 * @param album - Album configuration with media items
		 * @param options - Additional message generation options
		 * @returns Complete result with status of each media item
		 *
		 * @example
		 * ```typescript
		 * const result = await sock.sendAlbumMessage('1234567890@s.whatsapp.net', {
		 *   medias: [
		 *     { image: { url: './photo1.jpg' }, caption: 'First photo' },
		 *     { image: { url: './photo2.jpg' }, caption: 'Second photo' },
		 *     { video: { url: './video.mp4' }, caption: 'A video' }
		 *   ],
		 *   delay: 'adaptive', // or fixed ms like 500
		 *   retryCount: 3,
		 *   continueOnFailure: true
		 * })
		 *
		 * if (!result.success) {
		 *   console.log('Failed items:', result.failedIndices)
		 * }
		 * ```
		 */
		sendAlbumMessage: async (
			jid: string,
			album: AlbumMessageOptions,
			options: MiscMessageGenerationOptions = {}
		): Promise<AlbumSendResult> => {
			// Run before generating/uploading any album media. relayMessage keeps
			// the second guard immediately before encryption/transmission.
			if (!isJidNewsletter(jid)) assertNativeAndroidIntegrityReady?.('message')
			const startTime = Date.now()
			const userJid = authState.creds.me!.id

			const { medias, delay: delayConfig = 'adaptive', retryCount = 3, continueOnFailure = true } = album

			// Validation (also done in generateWAMessageContent, but double-check here)
			if (!medias || medias.length < 2) {
				throw new Boom('Album must have at least 2 media items', { statusCode: 400 })
			}

			if (medias.length > 10) {
				throw new Boom('Album cannot have more than 10 media items (WhatsApp limit)', { statusCode: 400 })
			}

			// Count media types for album root
			// Use hasNonNullishProperty for consistency with generateWAMessageContent validation
			const imageCount = medias.filter(m => hasNonNullishProperty(m as AnyMessageContent, 'image')).length
			const videoCount = medias.filter(m => hasNonNullishProperty(m as AnyMessageContent, 'video')).length

			logger.info(
				{ jid, totalItems: medias.length, imageCount, videoCount, delayConfig, retryCount },
				'Starting album message send'
			)

			// Generate album root message first (with counts of expected media)
			const albumRootMsg = await generateWAMessage(
				jid,
				{
					album: { medias, delay: delayConfig, retryCount, continueOnFailure }
				},
				{
					logger,
					userJid,
					getUrlInfo: text =>
						getUrlInfo(text, {
							thumbnailWidth: linkPreviewImageThumbnailWidth,
							fetchOpts: { timeout: 3_000, ...(httpRequestOptions || {}) },
							logger,
							uploadImage: generateHighQualityLinkPreview ? waUploadToServer : undefined
						}),
					upload: waUploadToServer,
					mediaCache: config.mediaCache,
					// Don't spread options here to avoid messageId collision
					timestamp: options.timestamp,
					quoted: options.quoted,
					ephemeralExpiration: options.ephemeralExpiration,
					mediaUploadTimeoutMs: options.mediaUploadTimeoutMs
				}
			)

			const albumKey = albumRootMsg.key
			albumRootMsg.senderSource = currentClientSenderSource()

			// CRITICAL: Relay album root message to server first
			// Without this, child media items reference a non-existent album key
			await relayMessage(jid, albumRootMsg.message!, {
				messageId: albumRootMsg.key.id!,
				useCachedGroupMetadata: options.useCachedGroupMetadata,
				onResolvedRecipient: ({ canonicalJid, wireJid }) => {
					albumRootMsg.key.remoteJid = canonicalJid
					if (isAnyLidUser(wireJid)) albumRootMsg.key.remoteJidAlt = wireJid
				}
			})
			attachRelayedRecipientCount(albumRootMsg)

			// Emit own event for album root if configured
			// Stage 9 (upstream #2579) hybrid: wrap fire-and-forget in `runDetached`
			// for structured error logging; PRESERVE InfiniteAPI's custom mutex-key
			// logic (remoteJid || id fallback) so concurrent emits for the same
			// chat serialize under one mutex. Upstream wraps a single site without
			// the fallback — we keep ours because album emit can be invoked
			// without remoteJid in retry/recovery paths.
			if (config.emitOwnEvents) {
				process.nextTick(() =>
					runDetached(
						() => {
							let mutexKey = albumRootMsg.key.remoteJid
							if (!mutexKey) {
								logger.warn(
									{ msgId: albumRootMsg.key.id },
									'Missing remoteJid in albumRootMsg, using msg.key.id as fallback'
								)
								mutexKey = albumRootMsg.key.id || 'unknown'
							}

							return messageMutex.mutex(mutexKey, () => upsertMessage(albumRootMsg, 'append'))
						},
						logger,
						{ op: 'emitOwnEvents.upsertMessage.album', msgId: albumRootMsg.key.id }
					)
				)
			}

			logger.debug({ albumKeyId: albumKey.id }, 'Album root message relayed')

			const results: AlbumMediaResult[] = []

			/**
			 * Calculate adaptive delay based on media characteristics
			 * Videos get more delay (2x), later items get slightly more delay,
			 * plus random jitter to prevent predictable patterns
			 */
			const calculateAdaptiveDelay = (media: AlbumMediaItem, index: number): number => {
				const baseDelay = 500 // Base delay in ms

				// Videos get more delay
				const isVideo = 'video' in media
				const mediaTypeMultiplier = isVideo ? 2.0 : 1.0

				// Later items in album get slightly more delay (cumulative load)
				const positionMultiplier = 1 + index * 0.1

				// Add some jitter to prevent predictable patterns
				const jitter = Math.random() * 200

				return Math.round(baseDelay * mediaTypeMultiplier * positionMultiplier + jitter)
			}

			/**
			 * Get delay for this media item
			 */
			const getDelay = (media: AlbumMediaItem, index: number): number => {
				if (delayConfig === 'adaptive') {
					return calculateAdaptiveDelay(media, index)
				}

				return delayConfig
			}

			/**
			 * Send a single media item with retry logic
			 */
			const sendMediaWithRetry = async (media: AlbumMediaItem, index: number): Promise<AlbumMediaResult> => {
				const itemStartTime = Date.now()
				let lastError: Error | undefined
				let attempts = 0

				for (let attempt = 0; attempt <= retryCount; attempt++) {
					attempts = attempt + 1
					try {
						// Generate message for this media item
						// NOTE: Each item needs its own unique messageId, so we don't spread options.messageId
						const mediaMsg = await generateWAMessage(jid, media as AnyMessageContent, {
							logger,
							userJid,
							getUrlInfo: text =>
								getUrlInfo(text, {
									thumbnailWidth: linkPreviewImageThumbnailWidth,
									fetchOpts: { timeout: 3_000, ...(httpRequestOptions || {}) },
									logger,
									uploadImage: generateHighQualityLinkPreview ? waUploadToServer : undefined
								}),
							upload: waUploadToServer,
							mediaCache: config.mediaCache,
							// Don't spread ...options to avoid messageId collision
							// Each item gets a fresh ID from generateWAMessage
							timestamp: options.timestamp,
							quoted: options.quoted,
							ephemeralExpiration: options.ephemeralExpiration,
							mediaUploadTimeoutMs: options.mediaUploadTimeoutMs
						})
						mediaMsg.senderSource = currentClientSenderSource()

						// Attach to parent album via messageAssociation (correct proto structure)
						// Uses AssociationType.MEDIA_ALBUM and parentMessageKey as per WhatsApp protocol
						if (!mediaMsg.message) {
							throw new Boom('Missing message content for album media item')
						}

						if (!mediaMsg.message.messageContextInfo) {
							mediaMsg.message.messageContextInfo = {}
						}

						mediaMsg.message.messageContextInfo.messageAssociation = {
							associationType: proto.MessageAssociation.AssociationType.MEDIA_ALBUM,
							parentMessageKey: albumKey
						}

						// Relay the message
						await relayMessage(jid, mediaMsg.message, {
							messageId: mediaMsg.key.id!,
							useCachedGroupMetadata: options.useCachedGroupMetadata,
							onResolvedRecipient: ({ canonicalJid, wireJid }) => {
								mediaMsg.key.remoteJid = canonicalJid
								if (isAnyLidUser(wireJid)) mediaMsg.key.remoteJidAlt = wireJid
							}
						})
						attachRelayedRecipientCount(mediaMsg)

						// Emit own event if configured
						// Stage 9 hybrid: runDetached for structured logging + preserve mutex-key fallback
						if (config.emitOwnEvents) {
							process.nextTick(() =>
								runDetached(
									() => {
										let mutexKey = mediaMsg.key.remoteJid
										if (!mutexKey) {
											logger.warn(
												{ msgId: mediaMsg.key.id },
												'Missing remoteJid in mediaMsg, using msg.key.id as fallback'
											)
											mutexKey = mediaMsg.key.id || 'unknown'
										}

										return messageMutex.mutex(mutexKey, () => upsertMessage(mediaMsg, 'append'))
									},
									logger,
									{ op: 'emitOwnEvents.upsertMessage.media', msgId: mediaMsg.key.id }
								)
							)
						}

						logger.debug({ index, msgId: mediaMsg.key.id, attempts }, 'Album media item sent successfully')

						return {
							index,
							success: true,
							message: mediaMsg,
							retryAttempts: attempts,
							latencyMs: Date.now() - itemStartTime
						}
					} catch (error) {
						lastError = error as Error
						logger.warn(
							{ index, attempt: attempts, error: lastError.message },
							'Album media item send failed, will retry'
						)

						// Exponential backoff for retries
						if (attempt < retryCount) {
							const backoffDelay = Math.min(1000 * Math.pow(2, attempt), 10000)
							await new Promise(resolve => setTimeout(resolve, backoffDelay))
						}
					}
				}

				// All retries exhausted
				logger.error({ index, attempts, error: lastError?.message }, 'Album media item failed after all retries')

				return {
					index,
					success: false,
					error: lastError,
					retryAttempts: attempts,
					latencyMs: Date.now() - itemStartTime
				}
			}

			// Send each media item sequentially
			for (let i = 0; i < medias.length; i++) {
				const media = medias[i]!

				const result = await sendMediaWithRetry(media, i)
				results.push(result)

				// Check if we should stop on failure
				if (!result.success && !continueOnFailure) {
					logger.warn(
						{ index: i, totalItems: medias.length },
						'Album send stopped due to failure (continueOnFailure=false)'
					)
					break
				}

				// Apply delay before next item (except for last item)
				if (i < medias.length - 1) {
					const delay = getDelay(media, i)
					logger.trace({ index: i, delayMs: delay }, 'Waiting before next album item')
					await new Promise(resolve => setTimeout(resolve, delay))
				}
			}

			// Calculate final results
			const attemptedItems = results.length
			const stoppedEarly = attemptedItems < medias.length
			const successCount = results.filter(r => r.success).length
			const failedCount = results.filter(r => !r.success).length
			const failedIndices = results.filter(r => !r.success).map(r => r.index)
			const totalLatencyMs = Date.now() - startTime

			const finalResult: AlbumSendResult = {
				albumKey,
				results,
				totalItems: medias.length,
				attemptedItems,
				successCount,
				failedCount,
				failedIndices,
				success: failedCount === 0 && !stoppedEarly,
				stoppedEarly,
				totalLatencyMs
			}

			logger.info(
				{
					albumKeyId: albumKey.id,
					totalItems: medias.length,
					attemptedItems,
					successCount,
					failedCount,
					stoppedEarly,
					totalLatencyMs
				},
				'Album message send completed'
			)

			return finalResult
		},

		sendMessage: async (jid: string, content: AnyMessageContent, options: MiscMessageGenerationOptions = {}) => {
			// Check for album misuse - must use sendAlbumMessage instead
			if (typeof content === 'object' && 'album' in content) {
				throw new Boom(
					'Cannot send album messages with sendMessage(). Use sendAlbumMessage() instead, ' +
						'which properly sends the album root and individual media items.',
					{ statusCode: 400 }
				)
			}

			// Fail before link fetches, media upload or message generation. The
			// relay guard remains authoritative for races after this preflight.
			if (!isJidNewsletter(jid)) assertNativeAndroidIntegrityReady?.('message')

			const userJid = authState.creds.me!.id

			// Best-effort upgrade: plain text + URL → imageMessage + caption
			// when destination is a newsletter (no-op for other JIDs).
			// We thread this through `effectiveContent` rather than reassigning
			// `content`, so TypeScript can still narrow the original union for
			// the `disappearingMessagesInChat` / `delete` branches below.
			let effectiveContent: AnyMessageContent = await tryUpgradeNewsletterLinkToImage(jid, content)
			effectiveContent = await prepareMessageSecretCryptoContent(effectiveContent, userJid)

			if (
				typeof content === 'object' &&
				'disappearingMessagesInChat' in content &&
				typeof content['disappearingMessagesInChat'] !== 'undefined' &&
				isJidGroup(jid)
			) {
				const { disappearingMessagesInChat } = content
				const value =
					typeof disappearingMessagesInChat === 'boolean'
						? disappearingMessagesInChat
							? WA_DEFAULT_EPHEMERAL
							: 0
						: disappearingMessagesInChat
				await groupToggleEphemeral(jid, value)
			} else {
				let metaAiMetadata: WAMessage['metaAi']
				const callerMetaAiPrepared = options.onMetaAiPrepared
				const messageOptions: typeof options = resolveMetaAiPrompt(jid, options.metaAi)
					? {
							...options,
							onMetaAiPrepared: metadata => {
								metaAiMetadata = metadata
								callerMetaAiPrepared?.(metadata)
							}
						}
					: options
				const quotedSelfJid = messageOptions.quoted
					? await resolveQuotedSelfJidForSend(messageOptions.quoted, options.useCachedGroupMetadata)
					: undefined
				const fullMsg = await generateWAMessage(jid, effectiveContent, {
					logger,
					userJid,
					quotedSelfJid,
					getUrlInfo: text =>
						getUrlInfo(text, {
							thumbnailWidth: linkPreviewImageThumbnailWidth,
							fetchOpts: {
								timeout: 3_000,
								...(httpRequestOptions || {})
							},
							logger,
							uploadImage: generateHighQualityLinkPreview ? waUploadToServer : undefined
						}),
					//TODO: CACHE
					getProfilePicUrl: sock.profilePictureUrl,
					getCallLink: sock.createCallLink,
					upload: waUploadToServer,
					mediaCache: config.mediaCache,
					options: config.options,
					messageId: generateMessageIDV2(sock.user?.id),
					...messageOptions
				})
				fullMsg.senderSource = currentClientSenderSource()
				const isEventMsg = 'event' in content && !!content.event
				const isEventResponseMsg = 'eventResponse' in content && !!content.eventResponse
				const isDeleteMsg = 'delete' in content && !!content.delete
				const isEditMsg = 'edit' in content && !!content.edit
				const isPinMsg = 'pin' in content && !!content.pin
				const isPollMessage = 'poll' in content && !!content.poll
				const additionalAttributes: BinaryNodeAttributes = {}
				const additionalNodes: BinaryNode[] = []
				// required for delete
				if (isDeleteMsg) {
					// someone else's message in a g.us, temp or interop.g.us group is deleted as an admin (edit="8")
					additionalAttributes.edit = getRevokeStanzaEdit(content.delete)
				} else if (isEditMsg) {
					additionalAttributes.edit = '1'
				} else if (isPinMsg) {
					additionalAttributes.edit = '2'
				} else if (isPollMessage) {
					additionalNodes.push({
						tag: 'meta',
						attrs: {
							polltype: 'creation'
						}
					} as BinaryNode)
				} else if (isEventMsg) {
					additionalNodes.push({
						tag: 'meta',
						attrs: {
							event_type: 'creation'
						}
					} as BinaryNode)
				} else if (isEventResponseMsg) {
					// Android's event-response send path (C6YE) tags the stanza the same way.
					additionalNodes.push({
						tag: 'meta',
						attrs: {
							event_type: 'response'
						}
					} as BinaryNode)
				}

				await relayMessage(jid, fullMsg.message!, {
					messageId: fullMsg.key.id!,
					useCachedGroupMetadata: options.useCachedGroupMetadata,
					metaAi: messageOptions.metaAi,
					onMetaAiPrepared: messageOptions.onMetaAiPrepared,
					additionalAttributes,
					statusJidList: options.statusJidList,
					additionalNodes,
					onResolvedRecipient: ({ canonicalJid, wireJid }) => {
						fullMsg.key.remoteJid = canonicalJid
						if (isAnyLidUser(wireJid)) fullMsg.key.remoteJidAlt = wireJid
					}
				})
				if (metaAiMetadata) fullMsg.metaAi = metaAiMetadata
				// The result and the own event carry the edit attribute the stanza was sent
				// with, as a sibling device decodes it (WAMessage.stanzaEdit).
				if (additionalAttributes.edit) fullMsg.stanzaEdit = additionalAttributes.edit
				attachRelayedRecipientCount(fullMsg)

				// A SENT sticker becomes "recent" (mobile parity).
				// Best-effort; never blocks the send (relay already happened).
				const sentSticker = fullMsg.message?.stickerMessage
				if (sendStickersBackend && sentSticker?.fileSha256) {
					try {
						const sentTs = sentSticker.stickerSentTs ? toNumber(sentSticker.stickerSentTs) : Date.now()
						sendStickersBackend.upsertRecent({
							plaintextHash: Buffer.from(sentSticker.fileSha256).toString('base64'),
							// entry_weight: newest-first ordering; WA's real weighting algo
							// isn't exposed, so we approximate with the send timestamp.
							entryWeight: sentTs,
							lastStickerSentTs: sentTs,
							url: sentSticker.url ?? null,
							encHash: sentSticker.fileEncSha256 ? Buffer.from(sentSticker.fileEncSha256).toString('base64') : null,
							mediaKey: sentSticker.mediaKey ? Buffer.from(sentSticker.mediaKey).toString('base64') : null,
							directPath: sentSticker.directPath ?? null,
							mimetype: sentSticker.mimetype ?? null,
							fileSize: sentSticker.fileLength ? toNumber(sentSticker.fileLength) : null,
							width: sentSticker.width ?? null,
							height: sentSticker.height ?? null,
							isLottie: sentSticker.isLottie ? 1 : 0
						})
					} catch (err) {
						logger.debug({ err }, 'recent-sticker mirror failed (best-effort)')
					}
				}

				// Stage 9 hybrid: runDetached for structured logging + preserve mutex-key fallback
				if (config.emitOwnEvents) {
					process.nextTick(() =>
						runDetached(
							() => {
								let mutexKey = fullMsg.key.remoteJid
								if (!mutexKey) {
									logger.warn({ msgId: fullMsg.key.id }, 'Missing remoteJid in fullMsg, using msg.key.id as fallback')
									mutexKey = fullMsg.key.id || 'unknown'
								}

								return messageMutex.mutex(mutexKey, () => upsertMessage(fullMsg, 'append'))
							},
							logger,
							{ op: 'emitOwnEvents.upsertMessage.fullMsg', msgId: fullMsg.key.id }
						)
					)
				}

				return fullMsg
			}
		},
		/**
		 * Sends a Meta AI prompt using the stable motor-level contract expected
		 * by HTTP gateways and SDKs. Advanced callers can still use sendMessage()
		 * with `metaAi` options; this method validates and normalizes the result.
		 */
		sendMetaAi: async (request: MetaAiSendRequest) => {
			// The alias reaches the connected account type's Meta AI: Consumer "Meta AI",
			// Business "Business assistant" (`META_AI_BOTS`).
			const normalized = normalizeMetaAiSendRequest(request, resolveAccountMetaAiVariant(authState.creds))
			let metaAiMetadata: WAMessage['metaAi'] | undefined
			const message = await sendMessage(
				normalized.to,
				{ text: normalized.text },
				{
					metaAi: normalized.options,
					onMetaAiPrepared: metadata => {
						metaAiMetadata = metadata
					}
				}
			)

			if (!message) {
				throw new Boom('Meta AI prompt message was not produced', { statusCode: 500 })
			}

			if (!metaAiMetadata) {
				throw new Boom('Meta AI prompt metadata was not produced', { statusCode: 500 })
			}

			const preparedMetadata = metaAiMetadata as MetaAiPromptMetadata

			return buildMetaAiSendResult(message, preparedMetadata)
		},
		/**
		 * Sends a live-location message (`liveLocationMessage`) and mirrors the
		 * `from_me=1` share into `location.db` with the real `expires`, unless
		 * msgstore.db already holds the message deleted (then nothing is recorded).
		 * Duration is carried as `<enc duration="…">`, matching Android. Earlier
		 * revisions omitted that transport attribute, so the server acknowledged
		 * the bare protobuf without establishing a usable live-location share.
		 */
		sendLiveLocation: (jid: string, location: LiveLocationSendOptions, options: MiscMessageGenerationOptions = {}) =>
			runWithSocketOperation(async () => {
				assertNativeAndroidIntegrityReady?.('message')
				const userJid = assertMeId(authState.creds)
				assertCanStartLiveLocation(jidDecode(userJid)?.device)
				const durationSecs = validateLiveLocationSendOptions(location)

				const messageTimestampMs = options.timestamp?.getTime() ?? Date.now()
				const content: proto.IMessage = {
					liveLocationMessage: {
						degreesLatitude: location.degreesLatitude,
						degreesLongitude: location.degreesLongitude,
						caption: location.comment ?? location.caption,
						// Android's FMessageLiveLocationSerializer writes only
						// latitude, longitude, thumbnail, caption and the allocated
						// sequence into the initial message. Accuracy/speed/bearing
						// belong to encrypted update notifications.
						sequenceNumber: location.sequenceNumber ?? nextLiveLocationSequenceNumber(),
						jpegThumbnail: location.jpegThumbnail
					}
				}

				const fullMsg = generateWAMessageFromContent(jid, content, {
					userJid,
					messageId: generateMessageIDV2(sock.user?.id),
					...options
				})
				fullMsg.senderSource = currentClientSenderSource()
				fullMsg.duration = durationSecs
				// Store adapters commonly persist IMessage as JSON. This gateway-only
				// property survives restart/getMessage while protobuf encoding ignores
				// unknown fields, allowing retry receipts to restore the <enc duration>.
				;(fullMsg.message as proto.IMessage & { liveLocationDuration?: number }).liveLocationDuration = durationSecs

				// Keep the initial message addressed to the conversation. Android
				// canonicalizes PN to LID only inside SendLiveLocationKeyJob.
				await relayMessage(jidNormalizedUser(jid), fullMsg.message!, {
					messageId: fullMsg.key.id!,
					useCachedGroupMetadata: options.useCachedGroupMetadata,
					statusJidList: options.statusJidList,
					liveLocationDuration: durationSecs,
					onResolvedRecipient: ({ canonicalJid, wireJid }) => {
						fullMsg.key.remoteJid = canonicalJid
						if (isAnyLidUser(wireJid)) fullMsg.key.remoteJidAlt = wireJid
					}
				})
				attachRelayedRecipientCount(fullMsg)

				// Match the Android job order: enqueue the initial live-location
				// message first, then distribute the durable location@broadcast
				// fast-ratchet sender key to the recipient primary devices.
				try {
					await sendLiveLocationKeyDistribution(jid)
				} catch (err) {
					// The conversation message was already accepted by relayMessage.
					// Do not report a total send failure (which invites callers to
					// duplicate it); surface the precise partial failure and return
					// the accepted message just like the other post-relay mirrors.
					logger.warn(
						{ err, jid, msgId: fullMsg.key.id, stage: 'post-relay-key-distribution' },
						'live location message was relayed, but sender-key distribution failed'
					)
				}

				// Best-effort from_me=1 mirror — never blocks the send. Android stores
				// one location_sharer row per recipient/resource.
				if (sendLocationBackend) {
					try {
						let remoteResources: string[]
						if (isJidGroup(jid)) {
							const metadata = await groupMetadata(jid)
							remoteResources = metadata.participants
								.map(participant => jidNormalizedUser(participant.id))
								.filter(resource => !areJidsSameUser(resource, userJid))
						} else {
							remoteResources = [jidNormalizedUser(jid)]
						}

						// No await from here to the last write: the deletion check and the
						// location.db writes run in one turn. A delete-for-me (its tombstone),
						// or a revoke of a stored row, committed during the awaits above is
						// seen here; one committed after the writes finds the share and ends it.
						const deletedUnder = [
							...new Set([jidNormalizedUser(jid), fullMsg.key.remoteJid, fullMsg.key.remoteJidAlt])
						].find(chatJid => !!chatJid && !!sendMessageStore?.isMessageKeyDeleted(chatJid, true, fullMsg.key.id!))
						if (deletedUnder) {
							logger.info(
								{ jid, msgId: fullMsg.key.id, deletedUnder, stage: 'post-relay-location-share' },
								'live location message was relayed but deleted before its share was recorded; location.db left unchanged'
							)
						} else {
							sendLocationBackend.upsertLocationCache({
								jid: jidNormalizedUser(userJid),
								latitude: location.degreesLatitude,
								longitude: location.degreesLongitude,
								accuracy: location.accuracyInMeters ?? 0,
								speed: location.speedInMps ?? 0,
								bearing: location.degreesClockwiseFromMagneticNorth ?? 0,
								locationTs: messageTimestampMs
							})
							for (const remoteResource of [...new Set(remoteResources)].filter(resource => !!resource)) {
								sendLocationBackend.upsertLocationSharer({
									remoteJid: jidNormalizedUser(jid),
									fromMe: 1,
									remoteResource,
									expires: messageTimestampMs + durationSecs * 1000,
									messageId: fullMsg.key.id!
								})
							}
						}
					} catch (err) {
						logger.debug({ err, jid }, 'location.db sent-live-location mirror failed (best-effort)')
					}
				}

				if (config.emitOwnEvents) {
					process.nextTick(() =>
						runDetached(
							() =>
								messageMutex.mutex(fullMsg.key.remoteJid || fullMsg.key.id || 'unknown', () =>
									upsertMessage(fullMsg, 'append')
								),
							logger,
							{ op: 'emitOwnEvents.upsertMessage.liveLocation', msgId: fullMsg.key.id }
						)
					)
				}

				return fullMsg
			})
	}

	const sendMessage = messageSocket.sendMessage
	socketGroupReceiptAggregates.set(messageSocket, groupReceiptAggregates)
	socketGroupAggregateQueues.set(messageSocket, groupAggregateQueue)
	return messageSocket
}
