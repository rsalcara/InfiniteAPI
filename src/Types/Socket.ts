import type { Agent } from 'https'
import type { URL } from 'url'
import { proto } from '../../WAProto/index.js'
import type { CatalogGraphqlTransport } from '../Utils/business-graphql'
import type { InboundDecryptJournal } from '../Utils/inbound-decrypt-journal'
import type { ILogger } from '../Utils/logger'
import type { AuthenticationState, LIDMapping, SignalAuthState, TransactionCapabilityOptions } from './Auth'
import type { GroupMetadata } from './GroupMetadata'
import { type MediaConnInfo, type MessageAdmissionInfo, type WAMessage, type WAMessageKey } from './Message'
import type { SessionCleanupConfig } from './SessionCleanup'
import type { SignalRepositoryWithLIDStore } from './Signal'
import type { ReachoutTimelockRemediationConfig } from './State'
import type { ConnectionTransportProfile, NativeAndroidTransportConfig } from './Transport'

export type WAVersion = [number, number, number]
export type WABrowserDescription = [string, string, string]
export type FetchDispatcher = { dispatch: (...args: never[]) => unknown }
export type HttpRequestAgent = Agent | FetchDispatcher

export type ProtocolWireCapture = {
	kind: 'direct_retry' | 'legacy_group_create'
	node: import('../WABinary').BinaryNode
	encoded: Buffer
	capturedAt: number
}

export type CacheStore = {
	/** get a cached key and change the stats */
	get<T>(key: string): Promise<T> | T | undefined
	/** set a key in the cache */
	set<T>(key: string, value: T): Promise<void> | void | number | boolean
	/** delete a key from the cache */
	del(key: string): void | Promise<void> | number | boolean
	/** flush all data */
	flushAll(): void | Promise<void>
	/** release resources (e.g. stop the TTL check interval) on socket close */
	close?: () => void | Promise<void>
}

export type PossiblyExtendedCacheStore = CacheStore & {
	mget?: <T>(keys: string[]) => Promise<Record<string, T | undefined>>
	mset?: <T>(entries: { key: string; value: T }[]) => Promise<void> | void | number | boolean
	mdel?: (keys: string[]) => void | Promise<void> | number | boolean
}

export type PatchedMessageWithRecipientJID = proto.IMessage & { recipientJid?: string }

/**
 * Declares that one instance expects every WhatsApp egress path to use the
 * same externally managed proxy route. This object contains observability
 * metadata only; credentials remain in the concrete agents/proxy config.
 */
export type ProxyRoutePolicy = {
	mode: 'full'
	/** Public egress IP measured by the consumer's proxy health check. */
	expectedEgressIp?: string
	/** Non-secret provider label used in diagnostics. */
	provider?: string
	/** Non-secret sticky-session/route identifier used in diagnostics. */
	routeId?: string
	/** ISO-8601 timestamp of the external egress verification. */
	verifiedAt?: string
}

export type SocketConnectionTrigger = 'instance_create' | 'new_pairing' | 'restart' | 'reconnect'

/**
 * Result of the official-client start-chat trust lookup.
 *
 * The provider is intentionally opaque to the socket: it must obtain these
 * values from an eligible first-party client/bridge. InfiniteAPI never
 * derives an integrity signal, creates a privacy token, or treats a local
 * contact row as proof of trust.
 */
export type StartChatTrustSignals = {
	isSenderSuspicious?: boolean
	isSenderNewAccount?: boolean
	createdTs?: number
}

export type StartChatTrustSignalsError =
	| 'provider-timeout'
	| 'provider-invalid-response'
	| 'provider-unavailable'
	| 'observer-timeout-or-error'

export type StartChatTrustSignalsState = {
	/** Full recipient JID requested by the caller; emitted for consumer-controlled telemetry. */
	jid: string
	useCase: 'CHAT_FMX'
	status: 'known' | 'unknown' | 'unavailable'
	observedAt: number
	signals?: StartChatTrustSignals
	error?: StartChatTrustSignalsError
}

export type StartChatTrustSignalsProvider = (request: {
	jid: string
	useCase: 'CHAT_FMX'
	/** Public phone-number identity supplied by direct-recipient preflight when available. */
	pnJid?: string
	/** Aborted when the lookup exceeds the socket deadline or the socket closes. */
	signal?: AbortSignal
}) => Promise<StartChatTrustSignals>

export type PhoneNumberClassification = 'mobile' | 'landline' | 'legacy-mobile' | 'unknown'

export type PhoneValidationCandidate = {
	/** Exact caller-supplied digits; the motor never inserts or removes digits. */
	phone: string
	exists: boolean
	/** Canonical WhatsApp PN JID, present only for an existing candidate. */
	jid?: string
	/** Local metadata classification; existence is determined only by WhatsApp. */
	classification: PhoneNumberClassification
}

export type PhoneValidationResult = {
	/** Exact caller-supplied digits after removing non-digit characters. */
	normalizedPhone: string
	/** Non-null only after WhatsApp confirmed exactly one existing candidate. */
	acceptedJid: string | null
	candidates: PhoneValidationCandidate[]
	/** Identifies which metadata source classified the candidates. */
	classificationSource: string
}

export type SocketConfig = {
	/** Stable consumer instance identifier included in auth-state diagnostics. */
	instanceId?: string
	/** Optional tenant/organization identifier included in structured diagnostics. */
	organizationId?: string
	/** Fail-closed full-route proxy policy and non-secret audit metadata. */
	proxyRoute?: ProxyRoutePolicy
	/** Consumer-declared reason for creating this socket, used only in structured diagnostics. */
	connectionTrigger?: SocketConnectionTrigger
	/**
	 * Selects the Android first-chat lookup source. Omitted follows the
	 * transport: `native` for `native_android`, otherwise `off`. Web never
	 * performs this Android query. This is not related to the separate
	 * SafetyNet/GPIA providers.
	 */
	startChatTrustSignalsMode?: 'off' | 'native'
	/**
	 * First-contact `<cstoken>` (NCT) on 1:1 sends that carry no usable privacy
	 * token. Omitted (default) is `ab-prop`, which reproduces the Android app
	 * exactly: the token goes out only with AB prop 24941 on (the app's own
	 * gate, `X.C30120DHe`). `salt` is the coverage opt-in: it attaches the
	 * token whenever the account has a salt (synced from the primary, or minted
	 * by the fallback if enabled), ignoring the AB prop. `off` never sends it
	 * (rollback).
	 */
	csTokenMode?: 'off' | 'ab-prop' | 'salt'
	/**
	 * Gate for a new 1:1 chat (recipient never gave us a privacy token).
	 * `legacy` (default) blocks only a restriction the server reported (active
	 * reachout timelock or exhausted quota). `policy` also blocks while the
	 * timelock or quota is unknown (the app always knows them). `strict` also
	 * requires the message to carry a `<cstoken>`. `getColdOutboundReadiness()`
	 * reports these checks in any mode.
	 */
	coldOutboundMode?: 'strict' | 'policy' | 'legacy'
	/**
	 * NCT-salt fallback (engine behavior, not app behavior): when a paired
	 * account never got its salt from the primary — no history bootstrap and
	 * no `nct_salt_sync` mutation, e.g. the primary was offline at pairing —
	 * `mint` (opt-in) serves one: it publishes a SET `nct_salt_sync` mutation
	 * and stores the salt, so every device of the account signs the same
	 * `<cstoken>`. Omitted (default) is `off`, which reproduces the app
	 * exactly: a companion never creates a salt (`NctSaltProvider.A00` returns
	 * null when `registration_device_id > 0`), it waits for the primary's push
	 * and sends without `<cstoken>` when none arrived. Enable `mint` only where
	 * a `<cstoken>` must go out even though the primary never delivered a salt
	 * (a minted salt is not the account's real one, so its token can diverge
	 * from the primary's).
	 */
	nctSaltFallback?: 'mint' | 'off'
	/**
	 * The catalog as the Android app sends it (its GraphQL catalog). `'app'` uses
	 * the engine's transport (`makeAppCatalogGraphqlTransport`: own catalog with
	 * the account's Business user token, other businesses with the app token,
	 * mutations on graph.facebook.com); a function replaces it. When set,
	 * `getCatalog`, `getCollections`, `productCreate`, `productUpdate` and
	 * `productDelete` build the app's variables and go through it — falling back
	 * to the `w:biz:catalog` IQs when the account holds no token — and the
	 * GraphQL-only operations (catalog creation, collections, visibility, appeal,
	 * report, cart) become available. When unset everything uses the IQs and the
	 * GraphQL-only operations answer 501.
	 */
	catalogGraphql?: CatalogGraphqlTransport | 'app'
	/**
	 * Controls what happens when the optional start-chat lookup is unavailable.
	 * `observe` preserves existing send behavior; `require-known` is intended
	 * for controlled validation environments only and is rejected when
	 * `NODE_ENV=production`.
	 */
	startChatTrustSignalsPolicy?: 'observe' | 'require-known'
	/** Receives start-chat state, including the full requested JID, for durable application telemetry. */
	onStartChatTrustSignals?: (state: StartChatTrustSignalsState) => void | Promise<void>
	/** Transport profile. Web remains the stable default. */
	transportProfile: ConnectionTransportProfile
	/** Required only when transportProfile is native_android. */
	nativeAndroid?: NativeAndroidTransportConfig
	/** Server AB-prop overrides for trusted-contact token bucket policy. */
	tcTokenAbProps?: Partial<{
		tctoken_duration: number
		tctoken_num_buckets: number
		tctoken_duration_sender: number
		tctoken_num_buckets_sender: number
	}>
	/** Mobile-compatible per-user token contribution for participant fanout. */
	tcTokenFanout?: Partial<{
		/**
		 * Attach the per-participant `<privacy>` trusted-contact token on group
		 * create/add. The app has NO on/off AB gate for this (`C14210ki` attaches
		 * whenever a fresh local token exists; prop 15491 in `C0l1.A0P` only
		 * switches the LID lookup path). Defaults to `true` to match the app; set
		 * `false` to opt out.
		 */
		enabled: boolean
		/** Per-stanza participant cap for the token lookup. Defaults to the 2000-user limit. */
		maxUsers: number
	}>
	/** Opt-in pre-send capture for protocol forensics. Payloads may contain ciphertext or user metadata. */
	protocolWireCapture?: (capture: ProtocolWireCapture) => void | Promise<void>
	/** the WS url to connect to WA */
	waWebSocketUrl: string | URL
	/** Fails the connection if the socket times out in this interval */
	connectTimeoutMs: number
	/** Default timeout for queries, undefined for no timeout */
	defaultQueryTimeoutMs: number | undefined
	/**
	 * Experimental, disabled-by-default BIZ_QUALITY remediation support.
	 * This exposes an explicit API only; it never changes the normal message path.
	 */
	experimentalReachoutTimelockRemediation?: ReachoutTimelockRemediationConfig
	/** ping-pong interval for WS connection */
	keepAliveIntervalMs: number
	/** should baileys use the mobile api instead of the multi device api
	 * @deprecated This feature has been removed
	 */
	mobile?: boolean
	/** proxy agent */
	agent?: Agent
	/** logger */
	logger: ILogger
	/** version to connect with */
	version: WAVersion
	/**
	 * Interval in milliseconds to check for new WhatsApp Web versions.
	 * When a new version is detected, it will be used on the next reconnection.
	 * Set to 0 to disable periodic checks.
	 *
	 * Note: This option is only used by `makeWASocketAutoVersion()`.
	 * The standard `makeWASocket()` does not perform automatic version checks.
	 *
	 * @default 21600000 (6 hours)
	 */
	versionCheckIntervalMs: number
	/** override browser config */
	browser: WABrowserDescription
	/**
	 * Initial pushName carried in the registration ClientPayload.
	 * Used by mock servers (e2e harness) for deterministic phone assignment.
	 * Upstream #2432.
	 */
	pushName?: string
	/**
	 * Agent used for WhatsApp HTTP traffic, media uploads and internal media,
	 * history-sync and app-state downloads. It is propagated into `options`.
	 */
	fetchAgent?: HttpRequestAgent
	/** should the QR be printed in the terminal
	 * @deprecated This feature has been removed
	 */
	printQRInTerminal?: boolean
	/** should events be emitted for actions done by this socket connection */
	emitOwnEvents: boolean
	/** custom upload hosts to upload media to */
	customUploadHosts: MediaConnInfo['hosts']
	/** time to wait between sending new retry requests */
	retryRequestDelayMs: number
	/** max retry count */
	maxMsgRetryCount: number
	/** time to wait for the generation of the next QR in ms */
	qrTimeout?: number
	/** provide an auth state object to maintain the auth state */
	auth: AuthenticationState
	/** manage history processing with this control; by default will sync up everything */
	shouldSyncHistoryMessage: (msg: proto.Message.IHistorySyncNotification) => boolean
	/** transaction capability options for SignalKeyStore */
	transactionOpts: TransactionCapabilityOptions
	/** marks the client as online whenever the socket successfully connects */
	markOnlineOnConnect: boolean
	/**
	 * send the inbound delivery receipt only AFTER the message has been persisted
	 * (W4B parity: the app writes the message to msgstore, then confirms delivery).
	 * Defaults to true. Set false to restore the legacy confirm-then-persist order. */
	receiptAfterPersist?: boolean
	/**
	 * Durable admission of an inbound message before it is confirmed to the server.
	 *
	 * Awaited inside the per-chat handler, after decrypt and message-secret
	 * hydration and before the delivery receipt and the transport ACK, for every
	 * successfully decrypted `<message>` stanza (including newsletters, which are
	 * confirmed by the ACK alone, and peer messages).
	 *
	 * - `info.phase === 'ready'`: the message as `messages.upsert` will carry it.
	 * - `info.phase === 'pending-envelope'`: an encrypted comment/reaction whose
	 *   parent is unknown. It is held in memory (not emitted); when the parent
	 *   arrives the decrypted child is admitted again, same key, as `ready`, and only
	 *   then emitted. Keep the pending envelope until a `ready` admission replaces it:
	 *   the in-memory hold does not survive a restart.
	 *
	 * A message admitted as `ready` also reaches `messages.upsert`; deduplicate by key
	 * and phase. If the hook rejects, nothing is confirmed: the stanza is NACKed
	 * like any other handling error and `messages.upsert` is not emitted for it. A
	 * rejected `ready` admission of a replayed child is logged and the child is not
	 * emitted. While the hook is pending, later messages of the same chat wait.
	 *
	 * This runs after the Signal session has advanced. With an inbound decrypt
	 * journal active (see `inboundDecryptJournal` for the default), the plaintext was
	 * journaled no later than that advance committed, so a stanza NACKed here is
	 * answered from the journal when the server redelivers it. Without a journal, it
	 * may not decrypt again.
	 *
	 * The same message can be admitted more than once: besides server redeliveries,
	 * with the atomic journal (the default with a SQLite auth state's own journal,
	 * see `inboundDecryptJournalMode`) a row not yet retired, for example because the
	 * process stopped between admission and the success ACK, is replayed locally
	 * through this hook when a later connection opens (up to
	 * `inboundDecryptJournalRecoveryLimit` rows). Admission must be idempotent per
	 * key and phase.
	 *
	 * When set, the delivery receipt always waits for admission, even with
	 * `receiptAfterPersist: false`.
	 *
	 * A REVOKE is admitted before processMessage applies it, and whether or not
	 * the engine will apply it: `msg.normalizedRevokeTargetKey` is only the
	 * resolved target, also on a revoke the engine refuses (another author's
	 * revoke of a message of ours, of someone else's message that is not a bot's,
	 * or an admin revoke without `edit="8"`). `msg.revokeAuthorization` carries the
	 * engine's verdict, computed before this hook with the same rule processMessage
	 * applies; derive a revoke from an admitted message only when it says
	 * `authorized: true`. A verdict with `basis: 'claimed-author'` was reached
	 * without a stored target, on the author the target key names: it is
	 * provisional. When the consumer's `getMessage` returns the original,
	 * processMessage emits the REVOKE update at once with that same verdict, and
	 * only the consumer, which holds the original, can confirm the author: apply it
	 * only if the author it stored for that message is the claimed one (the target
	 * key's `participant`, or the revoke's own author when the target key names
	 * none; see `RevokeAuthorization`). Otherwise the revoke waits as an orphan, and
	 * the engine decides again when the target arrives, emitting the update (with
	 * the new verdict) only if that target's author is the revoke's author or a
	 * bot. The REVOKE update carries the verdict it was emitted on
	 * (`update.revokeAuthorization`).
	 *
	 * Not called for decrypt failures (CIPHERTEXT stubs, peer included), malformed
	 * or undecryptable message-secret envelopes (dropped, as before), stanzas
	 * acknowledged without content (CTWA placeholder, unavailable fanout),
	 * notifications or calls.
	 */
	admitMessage?: (msg: WAMessage, info: MessageAdmissionInfo) => Promise<void>
	/**
	 * Plaintext journal for inbound Signal decrypts (A51-01). Each decrypt stores
	 * its plaintext before the ratchet advance commits; a redelivered stanza whose
	 * ciphertext no longer decrypts (the advance committed, the stanza was never
	 * confirmed) is answered from it; entries are deleted after the success ACK.
	 *
	 * Defaults to the auth key adapter's own journal when its atomic capability is
	 * available, otherwise the multiDbStore journal or none. Custom journals use
	 * ordered-before-key persistence. `false` disables it.
	 */
	inboundDecryptJournal?: InboundDecryptJournal | false
	/**
	 * Atomic requires this key adapter's journal capability; incompatible settings fail closed.
	 *
	 * The atomic journal (explicit, or the default with the adapter's own journal) also needs a
	 * connection whose `journal_mode` has crash recovery: with MEMORY on a database file, or OFF,
	 * `makeSocket` throws `InboundDecryptDurabilityError` before connecting. If a caller sharing
	 * the handle changes the mode later, each atomic commit is refused with that error at once,
	 * without retries, and the stanza is NACKed (500) for the server to redeliver, unconfirmed.
	 * `'ordered'` does not need it.
	 */
	inboundDecryptJournalMode?: 'ordered' | 'atomic'
	/** Maximum pending journal rows recovered on connection open (default 256, maximum 4096). Zero disables local recovery. */
	inboundDecryptJournalRecoveryLimit?: number
	/**
	 * Age after which the journal's `prune`, run on socket start in every journal
	 * mode, drops the rows no local replay can use (default 30 days): rows without
	 * a restart envelope (written by older builds), rows written by the ordered
	 * path (not committed with the Signal state, never replayed locally) and rows
	 * released after a confirmed outcome, kept until then for an exact-cipher
	 * server redelivery. Unreleased atomic rows with an envelope, pending or
	 * excluded by the account binding, are never age-pruned.
	 */
	inboundDecryptJournalRetentionMs?: number
	/** alphanumeric country code (USA -> US) for the number used */
	countryCode: string
	/** provide a cache to store media, so does not have to be re-uploaded */
	mediaCache?: CacheStore
	/**
	 * map to store the retry counts for failed messages;
	 * used to determine whether to retry a message or not */
	msgRetryCounterCache?: CacheStore
	/** provide a cache to store a user's device list */
	userDevicesCache?: PossiblyExtendedCacheStore
	/** cache to store call offers */
	callOfferCache?: CacheStore
	/** cache to track placeholder resends */
	placeholderResendCache?: CacheStore
	/** width for link preview images */
	linkPreviewImageThumbnailWidth: number
	/**
	 * When a plain-text message containing a URL is sent to a newsletter
	 * (channel), automatically upgrade it to an `imageMessage` with the
	 * page's og:image as media and the original text as caption.
	 *
	 * Empirically (Frida SQLite hook on WA Business 2.26.21.75, 2026-06-05)
	 * the official channel client never generates a link preview for text
	 * sent to a channel — it sends as `message_type=0` (plain text) every
	 * time, so the preview is always omitted. Channels run by news outlets
	 * (g1 was the reference: full-resolution 1547×864 JPEG with caption +
	 * URL in `text_data`) work around this by composing the message as an
	 * imageMessage themselves. This config does that automatically.
	 *
	 * Set to `false` to keep the legacy behavior of falling back to
	 * `extendedTextMessage` with a small `urlInfo` thumbnail (which lands
	 * blurry on the channel UI because it gets upscaled to full width).
	 *
	 * The upgrade is best-effort: if og:image is missing, unreachable, or
	 * times out, the send continues as a regular text message. Only newsletter
	 * JIDs trigger this; 1:1 and group sends are untouched.
	 *
	 * @default true
	 */
	autoImageFromLinkInNewsletter?: boolean
	/** Should Baileys ask the phone for full history, will be received async */
	syncFullHistory: boolean
	/** Should baileys fire init queries automatically, default true */
	fireInitQueries: boolean
	/**
	 * generate a high quality link preview,
	 * entails uploading the jpegThumbnail to WA
	 * */
	generateHighQualityLinkPreview: boolean

	/** Enable automatic session recreation for failed messages */
	enableAutoSessionRecreation: boolean

	/** Enable recent message caching for retry handling */
	enableRecentMessageCache: boolean

	/**
	 * Enable automatic recovery of Click-to-WhatsApp (CTWA) ads messages.
	 *
	 * When enabled, messages from Facebook/Instagram ads that arrive as
	 * "placeholder messages" (Message absent from node) will be automatically
	 * recovered by requesting resend from the primary phone device.
	 *
	 * This is necessary because Meta's ads endpoint doesn't encrypt messages
	 * for linked devices - they only arrive on the primary phone.
	 *
	 * @default true
	 * @see https://github.com/WhiskeySockets/Baileys/issues/1723
	 */
	enableCTWARecovery: boolean

	/**
	 * Enable interactive messages (buttons, lists, templates, carousel).
	 * When true, injects biz/bot binary nodes required by WhatsApp.
	 * @default true
	 */
	enableInteractiveMessages: boolean

	/**
	 * Refuse to send messages into "admins only" groups (announce === true,
	 * i.e. closed communities / announcement groups) when this account is NOT
	 * an admin of that group.
	 *
	 * WhatsApp's server already rejects non-admin sends into announcement
	 * groups, so this does not change what reaches recipients — but enabling it:
	 *   1. fails fast locally (throws a 403 Boom) instead of emitting a stanza
	 *      the server will bounce, which reduces the rejection volume that gets
	 *      accounts flagged/banned, and
	 *   2. prevents this socket from being abused as a bulk-spam relay into
	 *      locked communities ("disparo em comunidade trancada").
	 *
	 * The guard only blocks on a POSITIVE determination: if our own identity is
	 * found in the group's participant list and is not an admin. If our identity
	 * cannot be found (e.g. stale/partial cached metadata), the send is allowed
	 * so legitimate admin sends are never broken by incomplete data.
	 *
	 * @default true
	 */
	enforceAnnounceAdmin?: boolean

	/**
	 * Detect the "promote → blast → demote/leave" abuse pattern used to spam
	 * announcement groups / locked communities: a colluding or compromised admin
	 * promotes an account, that account sends messages while temporarily admin,
	 * then is demoted or leaves so it later looks like a "non-admin sent this".
	 *
	 * When enabled, the socket watches participant promote/demote/remove events
	 * (and counts messages the promoted account sent in between) and, when a
	 * promotion is reversed within `adminPromoteDemoteWindowMs`, logs a
	 * `[SECURITY]` warning and emits a `security.admin-abuse-suspected` event
	 * identifying BOTH the promoted account and the admin who promoted it.
	 *
	 * @default true
	 */
	detectAdminPromoteDemoteAbuse?: boolean

	/**
	 * Time window (ms) within which a promotion followed by a demote/remove of
	 * the same account is treated as suspicious by `detectAdminPromoteDemoteAbuse`.
	 *
	 * @default 900000 (15 minutes)
	 */
	adminPromoteDemoteWindowMs?: number

	/**
	 * When true, clears the `routingInfo` stored in credentials before connecting.
	 *
	 * `routingInfo` is a hint that directs the socket to reconnect to the same
	 * WhatsApp edge server used in the previous session. After a code update or
	 * server-side configuration change, the old edge server may retain stale state
	 * (throttling, queued messages, etc.) that causes persistent slowness even with
	 * fresh code — only solvable by re-scanning the QR code.
	 *
	 * Setting this to `true` forces WhatsApp to assign a fresh edge server on the
	 * next connection, equivalent to the clean state you get after a QR re-scan,
	 * but without invalidating the session or Signal keys.
	 *
	 * Recommended usage: enable this option in your `startSock()` call right after
	 * deploying a new version, then disable it on subsequent reconnections.
	 *
	 * @default true
	 */
	clearRoutingInfoOnStart: boolean

	/**
	 * Returns if a jid should be ignored,
	 * no event for that jid will be triggered.
	 * Messages from that jid will also not be decrypted
	 * */
	shouldIgnoreJid: (jid: string) => boolean | undefined

	/**
	 * Optionally patch the message before sending out
	 * */
	patchMessageBeforeSending: (
		msg: proto.IMessage,
		recipientJids?: string[]
	) =>
		| Promise<PatchedMessageWithRecipientJID[] | PatchedMessageWithRecipientJID>
		| PatchedMessageWithRecipientJID[]
		| PatchedMessageWithRecipientJID

	/** verify app state MACs */
	appStateMacVerification: {
		patch: boolean
		snapshot: boolean
	}

	/** options for HTTP fetch requests */
	options: RequestInit
	/**
	 * fetch a message from your store
	 * implement this so that messages failed to send
	 * (solves the "this message can take a while" issue) can be retried
	 * */
	getMessage: (key: WAMessageKey) => Promise<proto.IMessage | undefined>

	/** cached group metadata, use to prevent redundant requests to WA & speed up msg sending */
	cachedGroupMetadata: (jid: string) => Promise<GroupMetadata | undefined>

	makeSignalRepository: (
		auth: SignalAuthState,
		logger: ILogger,
		pnToLIDFunc?: (jids: string[]) => Promise<LIDMapping[] | undefined>,
		// `any` here intentionally — the concrete option shape is owned by
		// `LibSignalRepositoryOptions` in `../Signal/libsignal.ts`, and the
		// import cycle would bloat the public Types surface. The runtime
		// makeLibSignalRepository validates the field it actually uses
		// (`multiDbStore`) — extra fields are ignored.
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		options?: any
	) => SignalRepositoryWithLIDStore

	/**
	 * Optional multi-DB SQLite store (`MultiDbSqliteStore`).
	 *
	 * Wired automatically the moment this field is set (no other config
	 * needed):
	 *   - **LID mapping** — `LIDMappingStore` persists `'lid-mapping'` rows
	 *     into `msgstore.db.jid_map` (typed) instead of opaque key-value
	 *     rows on the shared signal key store. Cache, coalescing, retry,
	 *     and statistics on top of the store are unchanged.
	 *   - **Message store** — `message`/`chat`/`receipt_user`/
	 *     `receipt_device`/`message_media`/`message_add_on`/`message_poll`/
	 *     `message_location`/`message_vcard` mirror every real inbound
	 *     message (see `chats.ts`'s `messageStoreBackend`/`addOnBackend`).
	 *   - **User device cache** (`UserDeviceCacheSqliteAdapter` →
	 *     `userDevicesCache`), **retry counter**
	 *     (`MsgRetryCounterSqliteAdapter` → `msgRetryCounterCache`), and
	 *     **Bad MAC quarantine** (`createMessageQuarantineRecorder` →
	 *     `onMessageQuarantine`) — injected by `Socket/index.ts`'s
	 *     `wireRemainingMsgstoreAdapters` only when the matching slot below
	 *     is still unset, so passing your own adapter for any of the three
	 *     (e.g. a Redis-backed cache) always wins.
	 *
	 * Trusted Contact tokens are not inferred from this option: the
	 * multi-db auth-state exposes its own authoritative capability through
	 * `authState.keys.trustedContactTokens`. This prevents a store supplied
	 * only for unrelated mirrors from silently changing token persistence.
	 * App-state sync (`AppStateBackend`) remains explicitly caller-wired.
	 *
	 * The default (`undefined`) keeps the legacy behavior end-to-end.
	 *
	 * Typed as `unknown` to avoid forcing every importer of `SocketConfig`
	 * to resolve `better-sqlite3` types. The runtime expectation is a
	 * `MultiDbSqliteStore` instance from `Utils/multi-db-sqlite`.
	 */
	multiDbStore?: unknown

	/**
	 * Optional hook invoked when an inbound stanza permanently
	 * fails Signal Protocol decryption (Bad MAC / corrupted session, retries
	 * exhausted). Mirrors WhatsApp Android's own `msgstore.message_quarantine`
	 * table: the raw ciphertext + stanza survive so they can be inspected or
	 * replayed after a fresh session is established, instead of being dropped
	 * silently on the floor as InfiniteAPI does today.
	 *
	 * Wire `createMessageQuarantineRecorder({ store })` from
	 * `Utils/multi-db-sqlite` to persist into `msgstore.db`. A plain callback
	 * (not the `unknown`-typed store pattern above) because the only contract
	 * `decode-wa-message.ts` needs is "record this event" — it never touches
	 * the underlying backend.
	 *
	 * Additive/opt-in: when omitted (the default), behavior is unchanged —
	 * failed decrypts are logged and dropped exactly as before. A caller on
	 * `useMultiFileAuthState` / `useSqliteAuthState` (single-bank) that never
	 * sets this sees zero behavior change.
	 */
	onMessageQuarantine?: (record: {
		chatJid: string
		keyId: string
		fromMe: boolean
		senderJid?: string
		originalProtobuf?: Uint8Array
		serializedStanza?: Uint8Array
		failureReason?: string
	}) => void

	// === Listener Limits (Memory Leak Prevention) ===

	/**
	 * Max WebSocket event listeners (default: 20)
	 * Calculation: 8 core WS events + 10 dynamic listeners + 2 buffer slots
	 * WARNING: Setting to 0 disables limit and allows potential memory leaks!
	 */
	maxWebSocketListeners?: number

	/**
	 * Max SocketClient event listeners (default: 50)
	 * Calculation: 20 core events + 20 dynamic listeners + 10 buffer slots
	 * WARNING: Setting to 0 disables limit and allows potential memory leaks!
	 */
	maxSocketClientListeners?: number

	// === Unified Session Telemetry ===

	/**
	 * Enable unified_session telemetry to reduce detection of unofficial clients.
	 *
	 * When enabled, sends time-based session identifiers that mimic official
	 * WhatsApp Web client behavior. This may help reduce "Your account may be
	 * at risk" warnings, though effectiveness is not guaranteed.
	 *
	 * Telemetry is sent at specific trigger points:
	 * - After successful login
	 * - After successful pairing
	 * - When sending 'available' presence
	 *
	 * Can also be controlled via environment variable:
	 * BAILEYS_UNIFIED_SESSION_ENABLED=true|false
	 *
	 * @default true
	 * @see https://github.com/tulir/whatsmeow/pull/1057
	 * @see https://github.com/WhiskeySockets/Baileys/pull/2294
	 */
	enableUnifiedSession?: boolean

	/** Session cleanup configuration (optional, partial overrides merged with defaults) */
	sessionCleanupConfig?: Partial<SessionCleanupConfig>

	/**
	 * CompanionContactAutoHealer — local-only replay of contact syncd mutations
	 * (1:1 with the app's hourly heal task; never sends anything on the wire).
	 * Fail-closed: BOTH knobs must be set to turn it on — `enabled: true` (the
	 * app's master config switch, default false here) AND `intervalHours > 0`
	 * (the app's heal-window interval; 0 or absent = disabled). No single
	 * field can enable the healer by itself.
	 */
	contactAutoHealConfig?: {
		enabled?: boolean
		intervalHours?: number
	}

	/**
	 * Optional phone metadata provider for classifyPhoneNumber.
	 * When absent, the motor loads the countries.tsv from the configured path
	 * (or falls back to classifying everything as 'unknown').
	 */
	phoneMetadataProvider?: import('../Utils/phone-metadata-provider').PhoneMetadataProvider

	/**
	 * Optional rate limiter for phone validation. When absent, the motor
	 * creates an in-process singleton. Inject a distributed limiter (e.g. Redis)
	 * for multi-worker deployments.
	 */
	phoneValidationRateLimiter?: {
		consume(key: string): Promise<{ allowed: boolean; retryAfterSeconds: number; scope?: 'number' | 'tenant' }>
		consumeMany(keys: string[]): Promise<{ allowed: boolean; retryAfterSeconds: number; scope?: 'number' | 'tenant' }>
	}
}
