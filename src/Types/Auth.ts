import type { proto } from '../../WAProto/index.js'
import type { InboundDecryptJournal, InboundDecryptJournalEntry } from '../Utils/inbound-decrypt-journal'
import type { AppStateSyncDevice, AppStateSyncKeyStore } from './AppStateSync'
import type { AuthStateStorageMetadata } from './AuthCapabilities'
import type { Contact } from './Contact'
import type { HistorySyncStore } from './HistorySync'
import type { MinimalMessage } from './Message'
import type { PersistedNativeAndroidIdentity, PersistedWebTransportIdentity } from './Transport'

export type KeyPair = { public: Uint8Array; private: Uint8Array }
export type SignedKeyPair = {
	keyPair: KeyPair
	signature: Uint8Array
	keyId: number
	timestampS?: number
}

export type ProtocolAddress = {
	name: string // jid
	deviceId: number
}
export type SignalIdentity = {
	identifier: ProtocolAddress
	identifierKey: Uint8Array
}

export type LIDMapping = {
	pn: string
	lid: string
}

/**
 * Canonical (Meta) user credential minted by the pairing server and delivered
 * in the pair-success `encryption-metadata` box (or resolved from its nonce
 * via the REST/MEX exchange — see `Utils/canonical-credentials.ts`).
 * `accessToken` authenticates the `create_flow` GraphQL mint that produces
 * the account-scoped flow ids used by `galaxy_message` forms; `fbid`/`deviceId`
 * fill the nonce→token exchange; `nonce` is kept for refreshes.
 */
export type CanonicalCredential = {
	/** Graph/FB user access token — the `access_token` of create_flow. */
	accessToken?: string
	/** Canonical ent nonce (server_cache trades can refresh without it). */
	nonce?: string
	/** Facebook user id — exact decimal digits (kept as string past 2^53). */
	fbid?: string
	/** Companion device id from the pair-success box. */
	deviceId?: number
	/** Stable per-registration trace id (official `canonical_ent_registration_trace_id`). */
	registrationTraceId?: string
}

export type LTHashState = {
	version: number
	hash: Buffer
	indexValueMap: {
		[indexMacBase64: string]: { valueMac: Uint8Array | Buffer }
	}
}

export type SignalCreds = {
	readonly signedIdentityKey: KeyPair
	readonly signedPreKey: SignedKeyPair
	readonly registrationId: number
}

export type AccountSettings = {
	/** unarchive chats when a new message is received */
	unarchiveChats: boolean
	/** the default mode to start new conversations with */
	defaultDisappearingMode?: Pick<proto.IConversation, 'ephemeralExpiration' | 'ephemeralSettingTimestamp'>
}

export type AuthenticationCreds = SignalCreds & {
	readonly noiseKey: KeyPair
	readonly pairingEphemeralKeyPair: KeyPair
	advSecretKey: string

	me?: Contact
	account?: proto.IADVSignedDeviceIdentity
	signalIdentities?: SignalIdentity[]
	myAppStateKeyId?: string
	firstUnuploadedPreKeyId: number
	nextPreKeyId: number

	lastAccountSyncTimestamp?: number
	platform?: string

	processedHistoryMessages: MinimalMessage[]
	/** number of times history & app state has been synced */
	accountSyncCounter: number
	accountSettings: AccountSettings
	registered: boolean
	pairingCode: string | undefined
	lastPropHash: string | undefined
	/**
	 * Native-flow (`galaxy_message`) form ids this account is known to own,
	 * most-recent-first. Populated by `sock.createFlowForm()`/`ensureFlowForm()`
	 * (zero-touch minting via `create_flow`) and by automatic capture of the
	 * account's OWN form sends (live + history sync). This is the per-instance
	 * resolution for a send that does not carry an explicit id. See
	 * `Utils/flow-message.ts` and `Utils/flow-create.ts`.
	 */
	flowFormIds?: string[]
	/**
	 * Flow ids minted by `ensureFlowForm()` keyed by the SHA-256 of the form
	 * definition (title, message, fields, trigger, country). A send only reuses
	 * an id whose form is byte-for-byte the requested one; any other definition
	 * mints a new flow, so the recipient always gets the requested fields.
	 */
	flowFormIdsBySignature?: Record<string, string>
	/**
	 * BP (Business Platform) access token — the `EAAG…` graph.facebook.com token
	 * `create_flow` actually consumes, minted from `canonicalCredential` via
	 * BPAccessTokenAndSessionCookiesMutation. Cached here and re-minted when
	 * create_flow rejects it. See `Utils/bp-access-token.ts`.
	 */
	bpAccessToken?: {
		accessToken: string
		sessionCookies?: string
		expiresAt?: number
	}
	/**
	 * Canonical (Meta) credential used to mint flow ids — captured from the
	 * pair-success box and/or resolved in the background (nonce → token).
	 * Absent on legacy sessions or when every resolution path failed; minting
	 * then falls back to the official app's static token. See
	 * `Utils/canonical-credentials.ts`.
	 */
	canonicalCredential?: CanonicalCredential
	/**
	 * Tracked server AB props from the `abt` fetches, kept with `lastPropHash`
	 * like the app's ab_props store (see `Utils/ab-props.ts`).
	 */
	abProps?: { tracked: string[]; values: { [code: string]: string } }
	/**
	 * Account NCT salt: delivered by the primary (initial history bootstrap or
	 * a SET `nct_salt_sync` mutation), or minted locally by the engine fallback
	 * — `nctSaltSource` tells which. The app's companion never creates one.
	 */
	nctSalt?: Uint8Array
	/** Set once the one-time NCT salt backfill read `regular_high` (see `chats.ts`). */
	nctSaltBackfilled?: boolean
	/**
	 * Where the salt came from: `'primary'` for any delivery of the account's
	 * real salt, `'local'` for the engine's fallback mint. A genuine salt
	 * always wins over a local one; the local one is a stopgap until delivery.
	 */
	nctSaltSource?: 'primary' | 'local'
	/**
	 * Serial of this account's verified-name certificate (the `serial` attr of
	 * the `w:biz` `<verified_name>` response, blob-overridden — `X/DIX.C7i`).
	 * Stamped as the `verified_name` envelope attribute on sends the way W4B
	 * does. Absent for regular accounts without a vname certificate.
	 */
	verifiedNameSerial?: string
	/**
	 * Local blocklist v2 and the server digest it matches, like the app's
	 * `BlockListManager` set plus `block_list_v2_dhash` (`X/C1TA.java:203`).
	 * `dhash` is dropped whenever the list may have drifted, so the next
	 * blocklist GET asks for the full list (see `Utils/blocklist-dhash.ts`).
	 */
	blocklist?: { jids: string[]; dhash?: string }
	routingInfo: Buffer | undefined
	additionalData?: unknown
	/**
	 * Durable protocol marker and complete device identity for native-Android
	 * sessions. Absent means the established Web session format.
	 */
	nativeAndroidIdentity?: PersistedNativeAndroidIdentity
	/** Durable Web preset/browser identity. Added lazily to legacy sessions. */
	webTransportIdentity?: PersistedWebTransportIdentity
}

export type SignalDataTypeMap = {
	'pre-key': KeyPair
	session: Uint8Array
	'sender-key': Uint8Array
	'sender-key-memory': { [jid: string]: boolean }
	'app-state-sync-key': proto.Message.IAppStateSyncKeyData
	'app-state-sync-version': LTHashState
	'lid-mapping': string
	'device-list': string[]
	/** Full App State peer-device identities; separate from libsignal's numeric device-list. */
	'app-state-device-list': AppStateSyncDevice[]
	tctoken: { token: Buffer; timestamp?: string; senderTimestamp?: number; realIssueTimestamp?: number | null }
	'tctoken-job': {
		canonicalJid: string
		requestedJid: string
		aliases: string[]
		issueTimestamp: number
		state: 'pending' | 'in_flight' | 'retry' | 'terminal'
		attemptCount: number
		nextRetryAt: number
		leaseUntil: number
		timeoutMs: number
		createdAt: number
		updatedAt: number
		lastStatus?: number
		lastError?: string
	}
	/** Identity key for Signal Protocol - used for detecting contact reinstalls */
	'identity-key': Uint8Array
	/**
	 * Eight-chain sender-key state used by Android live-location updates.
	 * Every auth adapter persists this through its existing key-store path;
	 * multi-db additionally retains signal_kv as the compatibility fallback.
	 */
	'fast-ratchet-sender-key': {
		senderKeyId: number
		iteration: number
		chainKeys: Buffer[]
		signingPublic: Buffer
		signingPrivate: Buffer
	}
}

export type SignalDataSet = { [T in keyof SignalDataTypeMap]?: { [id: string]: SignalDataTypeMap[T] | null } }

/** Names of the typed records a {@link SignalKeyStore} holds. */
export type SignalDataType = keyof SignalDataTypeMap

/** Identifies one (type, id) record in the key store — the unit of locking. */
export type RecordRef = {
	type: SignalDataType
	id: string
}

/**
 * Internal capability exposed by auth-state adapters that make the relational
 * Trusted Contacts tables authoritative for `tctoken` values. Socket code uses
 * this capability instead of inferring authority from `SocketConfig.multiDbStore`,
 * which may be configured only for unrelated mirrors/caches.
 */
export type TrustedContactTokenStore = {
	readonly authoritative: true
	listIncoming(): Array<{ jid: string; timestamp: number }>
	listSent(): Array<{ jid: string; timestamp: number }>
	compareAndPrune(jid: string, expectedTimestamp: number, expectedToken: Uint8Array): Promise<boolean>
	compareAndPruneSent(jid: string, expectedTimestamp: number): Promise<boolean>
}

/**
 * Authoritative per-key upload state exposed by auth adapters backed by the
 * typed `prekeys` table. Socket code must use this capability instead of
 * opening an arbitrary `SocketConfig.multiDbStore` as though it owned the
 * auth-state cursor.
 */
export type PrekeyUploadStore = {
	readonly authoritative: true
	reserveUploadRange(fromId: number, toId: number, timestampSec: number): number
	commitUpload(fromId: number, toId: number, timestampSec: number): void
	countUnsent(): number
	firstUnsentId(): number | null
	nextGeneratedId(): number | null
	markDirectDistribution(prekeyId: number, timestampSec?: number): boolean
	isDirectDistribution(prekeyId: number): boolean
}

type Awaitable<T> = T | Promise<T>

/** Options of the write that commits a key-store transaction (`set`, `inboundDecryptPersistence.commit`). */
export type SignalKeyWriteOptions = {
	/**
	 * The store's {@link SignalKeyStore.clearGeneration} when the transaction began. A store that
	 * reports clear generations refuses the write with `AuthKeysClearedError`, before writing
	 * anything, when it was cleared since: state staged before a `clear()` is never written after it.
	 */
	clearGeneration?: number
}

export type SignalKeyStore = {
	get<T extends keyof SignalDataTypeMap>(type: T, ids: string[]): Awaitable<{ [id: string]: SignalDataTypeMap[T] }>
	set(data: SignalDataSet, options?: SignalKeyWriteOptions): Awaitable<void>
	/** Owned by this exact adapter; commits Signal state and journal on one connection. */
	inboundDecryptPersistence?: {
		readonly journal: InboundDecryptJournal
		/**
		 * Throws the `InboundDecryptDurabilityError` that `commit` would refuse with
		 * when the connection's journal mode has no crash recovery. Only reads the
		 * connection (`commit` still raises `synchronous`). `makeSocket` calls it when
		 * the socket would use the atomic journal, so that configuration fails before
		 * connecting.
		 */
		assertCrashRecoverable?(): void
		commit(
			mutations: SignalDataSet,
			entries: readonly InboundDecryptJournalEntry[],
			options?: SignalKeyWriteOptions
		): Awaitable<void>
	}
	/** clear all the data in the store */
	clear?(): Awaitable<void>
	/**
	 * A number that changes, synchronously, when `clear()` of this store instance begins (also when
	 * an interrupted clear is completed). `addTransactionCapability` reads it when a transaction
	 * begins and passes it to the write that commits the transaction ({@link SignalKeyWriteOptions}),
	 * which the store refuses once the number changed. Optional: without it, or through a wrapper
	 * that does not forward it and the write options, a transaction staged before a clear can still
	 * be written after it. A clear through another store instance or process over the same files is
	 * not seen.
	 */
	clearGeneration?(): number
	/**
	 * Enumerate every (id, value) pair for a type. Optional so existing user-implemented
	 * stores keep compiling; required by future auth-state migration / bulk operations
	 * (Stage 5+ in the upstream concurrency rewrite — not yet ported to InfiniteAPI).
	 * Adapters should stream rather than buffer the whole result set into memory.
	 */
	list?<T extends keyof SignalDataTypeMap>(type: T): AsyncIterable<readonly [id: string, value: SignalDataTypeMap[T]]>
	/**
	 * Ids-only fast path for enumeration. Optional. Adapters that can satisfy this
	 * without reading values (e.g. SQL `SELECT id`) should implement it; callers that
	 * need values can still fall back to `list`.
	 */
	listIds?<T extends keyof SignalDataTypeMap>(type: T): AsyncIterable<string>
	/** Present only when this exact key store owns authoritative relational tctokens. */
	trustedContactTokens?: TrustedContactTokenStore
	/** Present only when this exact key store owns authoritative typed prekeys. */
	prekeyUploads?: PrekeyUploadStore
}

/**
 * Scope declaration for {@link SignalKeyStoreWithTransaction.transactWith}.
 *
 * The records list names the (type, id) pairs the transaction's TOP-LEVEL
 * `transactWith` call will read or write. Locks at this level are acquired
 * in a deterministic sorted order via the LockManager, so two transactions
 * with overlapping top-level scope acquired in opposite orders cannot
 * deadlock against each other.
 *
 * Deadlock-freedom contract — PR #457 round-3 clarification (Copilot doc fix):
 *
 *   ✅ Two CONCURRENT top-level transactWith calls with the same record set
 *      (or any overlapping pair) declared up-front: cannot deadlock.
 *
 *   ⚠️  Nested transactWith INSIDE another transactWith (the Stage 2 H0
 *      closure permits this) extends the held scope at runtime. If two
 *      concurrent top-level callers each later nest a transactWith that
 *      acquires records IN OPPOSITE ORDERS not visible at the top-level
 *      scope, deadlock is theoretically possible. Mitigations: declare the
 *      full record set at the outer level when feasible, or ensure nested
 *      scopes are subsets of the outer scope (which makes them no-op
 *      acquisitions via heldLocks re-entry).
 *
 *   ⚠️  Mixing `transaction()` (legacy, `__legacy__` namespace) with
 *      `transactWith()` in opposite orders across two concurrent callers
 *      can deadlock. InfiniteAPI enforces ONE direction by convention:
 *      legacy `transaction(meId)` is OUTER, transactWith is INNER. Never
 *      call `transaction()` from inside a `transactWith()`.
 *
 * Stage 2 (upstream #2572) addition.
 */
export type TransactionScope = {
	records: readonly RecordRef[]
}

export type SignalKeyStoreWithTransaction = SignalKeyStore & {
	isInTransaction: () => boolean
	/** Stage a journal entry in the active outermost transaction; never writes independently. */
	stageInboundDecrypt?: (entry: InboundDecryptJournalEntry) => void
	/**
	 * Runs work without inheriting the current AsyncLocalStorage transaction.
	 * Required for deferred callbacks (timers/socket cleanup) that must start a
	 * fresh durable write after the transaction that scheduled them is sealed.
	 */
	runOutsideTransaction?<T>(work: () => Promise<T>): Promise<T>
	/**
	 * Register work that runs only after the outermost durable commit succeeds,
	 * while the transaction's locks are still held. This is for side effects
	 * that must observe committed state without opening a race window before a
	 * competing transaction starts. Throws when called outside a transaction.
	 */
	afterCommit?: (work: () => Awaitable<void>) => void
	/**
	 * True when `set({ 'lid-mapping': … })` writes its own durable table at call
	 * time instead of joining the surrounding transaction (the multi-db-sqlite
	 * jid_map wrapper writes msgstore.db directly). Mapping observers must then
	 * follow that physical write, not the commit of an unrelated transaction.
	 */
	immediateLidMappingWrites?: boolean
	/**
	 * @deprecated Use {@link SignalKeyStoreWithRecordTransaction.transactWith}
	 * (available on stores built via Baileys' `addTransactionCapability`),
	 * which acquires record-identifier-keyed locks rather than a single
	 * caller-chosen string key. Scheduled for removal in v8.
	 *
	 * Stage 2 fixed the nested-bypass behavior (H0): re-entering this method
	 * with a key not already held by an outer transaction now acquires its
	 * own lock instead of silently sharing the outer's lock. Same-key nested
	 * calls still bypass (re-entry safety).
	 */
	transaction<T>(exec: () => Promise<T>, key: string): Promise<T>
	/**
	 * Optional record-scoped transaction surface. Added in Stage 2 as an
	 * additive capability — existing user-implemented stores that only
	 * provide `transaction()` keep compiling. Baileys' own
	 * `addTransactionCapability` returns a store that implements it; internal
	 * callers narrow to {@link SignalKeyStoreWithRecordTransaction} when
	 * they need a non-optional surface.
	 */
	transactWith?<T>(scope: TransactionScope, work: () => Promise<T>): Promise<T>
	/**
	 * Cleanup hook called on socket close. Returns Promise so the caller can
	 * await graceful drainage of in-flight transactions before tearing down
	 * dependent resources (preKeyManager, etc.). PR #453 CodeRabbit fix —
	 * widened from `() => void` to support the active-transaction drain loop
	 * in `addTransactionCapability.destroy()`.
	 */
	destroy?: () => Awaitable<void>
}

/**
 * Variant of {@link SignalKeyStoreWithTransaction} that requires
 * `transactWith`. Baileys' own `addTransactionCapability` returns this
 * concrete shape, so internal call sites (`libsignal`, `messages-send`, etc.)
 * get the precise method signature without null-checking the optional
 * `transactWith` field on every call.
 *
 * Third-party stores can opt in by implementing this interface explicitly
 * when they're ready for the record-scoped API. Stores that only implement
 * the legacy `transaction()` continue to satisfy
 * {@link SignalKeyStoreWithTransaction}.
 *
 * Stage 2 (upstream #2572) addition.
 */
export type SignalKeyStoreWithRecordTransaction = SignalKeyStoreWithTransaction & {
	transactWith<T>(scope: TransactionScope, work: () => Promise<T>): Promise<T>
	afterCommit(work: () => Awaitable<void>): void
	runOutsideTransaction<T>(work: () => Promise<T>): Promise<T>
}

export type TransactionCapabilityOptions = {
	maxCommitRetries: number
	delayBetweenTriesMs: number
}

export type SignalAuthState = {
	creds: SignalCreds
	keys: SignalKeyStore | SignalKeyStoreWithTransaction
}

export type StartChatTrustSignalsRecord = {
	jid: string
	isSenderSuspicious?: boolean
	isSenderNewAccount?: boolean
	/** Local observation time; Android stores this as `created_ts`. */
	observedAt: number
}

export type StartChatTrustSignalsSnapshot = {
	records: StartChatTrustSignalsRecord[]
}

export type StartChatTrustSignalsStore = {
	save: (record: StartChatTrustSignalsRecord) => void | Promise<void>
	get?: (jid: string) => StartChatTrustSignalsRecord | null | Promise<StartChatTrustSignalsRecord | null>
	/** Optional migration support. Built-in auth adapters always provide it. */
	exportState?: () => StartChatTrustSignalsSnapshot | Promise<StartChatTrustSignalsSnapshot>
	/** Optional migration support. Built-in auth adapters always provide it. */
	importState?: (snapshot: StartChatTrustSignalsSnapshot) => Promise<{ records: number }> | { records: number }
	/** Optional reset support used by adapters with an explicit observation document. */
	clear?: () => void | Promise<void>
}

export type AuthenticationState = {
	creds: AuthenticationCreds
	keys: SignalKeyStore
	/** Durable history-sync work queue. Built-in auth adapters always provide it. */
	historySync?: HistorySyncStore
	/** Durable app-state missing-key/request lifecycle. Built-in auth adapters always provide it. */
	appStateSyncKeys?: AppStateSyncKeyStore
	/** Durable first-chat trust-signal observation store. Optional for custom auth adapters. */
	startChatTrustSignals?: StartChatTrustSignalsStore
	/** Optional capability declaration supplied by auth-state adapters. */
	storage?: AuthStateStorageMetadata
}
