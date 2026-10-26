/* @ts-ignore */
import { createHash } from 'crypto'
import * as libsignal from 'libsignal'
import { LRUCache } from 'lru-cache'
import type {
	LIDMapping,
	RecordRef,
	SignalAuthState,
	SignalKeyStoreWithRecordTransaction,
	SignalKeyStoreWithTransaction
} from '../Types'
import type { BaileysEventEmitter } from '../Types/Events'
import type { SignalRepositoryWithLIDStore } from '../Types/Signal'
import { generateSignalPubKey } from '../Utils'
import type { ILogger } from '../Utils/logger'
import { isKnownBotFbid } from '../Utils/meta-ai-addressing'
import { createLIDMappingStoreWithSqlite } from '../Utils/multi-db-sqlite/factories'
import { metrics } from '../Utils/prometheus-metrics.js'
import { withLibsignalDiagnosticCapture } from '../Utils/suppress-libsignal-logs'
import { isAnyLidUser, isAnyPnUser, isJidMetaAI, jidDecode, transferDevice, WAJIDDomains } from '../WABinary'
import type { SenderKeyStore } from './Group/group_cipher'
import { SenderKeyName } from './Group/sender-key-name'
import { SenderKeyRecord } from './Group/sender-key-record'
import { GroupCipher, GroupSessionBuilder, SenderKeyDistributionMessage } from './Group'
import { LIDMappingStore } from './lid-mapping'
import { reconcileMigratedSession } from './session-reconcile'

/**
 * Stage 3 (upstream #2573): module-scope PN→LID resolver for signal-protocol
 * address strings (`user[_domainType].device` form).
 *
 * Lifted from `signalStorage()`'s closure so the repository methods can
 * pre-resolve BEFORE acquiring `transactWith` locks. Without pre-resolution
 * `transactWith` would lock the raw PN id while `loadSession` /
 * `storeSession` / `saveIdentity` internally re-resolve to the LID form —
 * two callers would each think they're touching different records while
 * actually mutating the same underlying row.
 *
 * Same PN→LID mapping lookup as the closure-bound `resolveLIDSignalAddress`
 * inside `signalStorage()`, with one intentional difference in error handling:
 * this helper returns `id` unchanged on a malformed signal address (no `.`
 * separator, empty deviceId), whereas the closure version throws on a missing
 * deviceId. Both code paths fall through to the standard lookup for well-formed
 * input — the divergence only matters for malformed input, where this helper
 * degrades gracefully rather than failing the surrounding `transactWith`.
 *
 * A bot is addressed by its FBID `@bot` JID, as the app keys its session (recipient type 3, Business
 * `X/AbstractC28492ChL.java:70-75`): it has no PN/LID pair, so its address is returned as it is.
 * Its address has a phone's shape (`fbid.device`), so a bot the app knows (`isKnownBotFbid`) is
 * returned here, and the repository's entry points take the address of any `@bot` JID as it is,
 * without calling this resolver (`isJidMetaAI`): the JID of each call decides, and nothing is
 * remembered that could change how a phone with the same digits resolves later (PR #56 review).
 */
async function resolveSignalAddressId(
	id: string,
	lidMapping: LIDMappingStore,
	{ localOnly = false }: { localOnly?: boolean } = {}
): Promise<string> {
	if (!id.includes('.')) return id

	const [deviceId, device] = id.split('.')
	if (!deviceId) return id

	const [user, domainType_] = deviceId.split('_')
	const domainType = parseInt(domainType_ || '0')

	if (domainType === WAJIDDomains.LID || domainType === WAJIDDomains.HOSTED_LID) return id
	if (domainType === WAJIDDomains.WHATSAPP && isKnownBotFbid(user!)) return id

	const pnJid = `${user!}${device !== '0' ? `:${device}` : ''}@${domainType === WAJIDDomains.HOSTED ? 'hosted' : 's.whatsapp.net'}`
	// `localOnly` (decrypt/receive path, audit R8): never fire a USync on a
	// miss. Without a locally known mapping no session can have been migrated
	// to the LID, so the PN address is the one that holds the session.
	const lidForPN = localOnly ? await lidMapping.getKnownLIDForPN(pnJid) : await lidMapping.getLIDForPN(pnJid)
	if (lidForPN) {
		const lidAddr = jidToSignalProtocolAddress(lidForPN)
		return lidAddr.toString()
	}

	return id
}

/** The resolver Signal storage uses, for tests of its bot and PN/LID cases. */
export const resolveSignalAddressIdForTests = resolveSignalAddressId

/**
 * How many times an encrypt follows its session address moving (a PN/LID pair stored while it
 * waited for the lock) before it gives up. A move needs a new mapping, so a second attempt
 * normally succeeds.
 */
const ENCRYPT_ADDRESS_ATTEMPTS = 3

// NOTE: Console.log suppression has been moved to src/index.ts
// to ensure it runs BEFORE libsignal is loaded

// ============================================
// Identity Key Detection Constants
// ============================================

/** Cache TTL for identity keys - 30 minutes */
const IDENTITY_KEY_CACHE_TTL = 30 * 60 * 1000

/** Maximum number of identity keys to cache */
const IDENTITY_KEY_CACHE_MAX = 1000

/** Curve25519 public key type byte (0x05) */
const CURVE25519_KEY_TYPE = 0x05

/** Expected length of a Curve25519 public key with type byte */
const IDENTITY_KEY_LENGTH = 33

/** PreKeyWhisperMessage version 3 */
const PREKEY_MSG_VERSION = 3

// ============================================
// Identity Key Types
// ============================================

/**
 * Result of identity key save operation
 */
export interface IdentitySaveResult {
	/**
	 * Whether the identity key changed from a previous known value.
	 * - true: Key changed (contact reinstalled WhatsApp or switched devices)
	 * - false: Key is new (first contact) OR unchanged (same key as before)
	 * Use `isNew` to distinguish between new and unchanged cases.
	 */
	changed: boolean
	/** Whether this is a new contact (first time seeing their key) */
	isNew: boolean
	/** Fingerprint of the previous key (only present if changed === true) */
	previousFingerprint?: string
	/** SHA-256 fingerprint of the current/new key (64 hex characters) */
	currentFingerprint: string
}

/**
 * Options for makeLibSignalRepository
 */
export interface LibSignalRepositoryOptions {
	/** Event emitter for broadcasting identity changes */
	ev?: BaileysEventEmitter
	/**
	 * Optional multi-DB SQLite store. When supplied, the LID mapping
	 * persistence routes through the typed `jid` + `jid_map` tables in
	 * `msgstore.db` instead of opaque key-value rows on the shared signal
	 * key store. All in-memory caching, coalescing, retry, statistics, and
	 * metrics on top remain identical.
	 *
	 * Default (`undefined`): legacy behavior — `auth.keys` carries the
	 * `'lid-mapping'` rows as before.
	 *
	 * Typed as `unknown` here to avoid forcing every importer of
	 * `LibSignalRepositoryOptions` to resolve the SQLite types. The runtime
	 * expectation is `MultiDbSqliteStore` from `../Utils/multi-db-sqlite`.
	 */
	multiDbStore?: unknown
}

// ============================================
// Identity Key Utility Functions
// ============================================

/**
 * Generate a SHA-256 fingerprint of an identity key
 * This is used to display to users for verification
 * Returns full 64-character hex string (256 bits) for cryptographic consistency
 *
 * @param key - The identity key bytes
 * @returns Full SHA-256 hex string fingerprint (64 characters)
 */
function generateKeyFingerprint(key: Uint8Array): string {
	return createHash('sha256').update(key).digest('hex')
}

/**
 * Extract identity key from a PreKeyWhisperMessage
 *
 * The PreKeyWhisperMessage format (version 3):
 * - Byte 0: Version byte (high nibble = current version, low nibble = 3)
 * - Bytes 1+: Protobuf-encoded PreKeySignalMessage
 *
 * Per libsignal's spec (WhisperTextProtocol.proto, PreKeySignalMessage):
 *   field 1: preKeyId       (uint32, varint, wireType 0)
 *   field 2: baseKey        (bytes 33, wireType 2)
 *   field 3: identityKey    (bytes 33, wireType 2)  ← what we want
 *   field 4: message        (bytes, wireType 2)
 *   field 5: registrationId (uint32, varint, wireType 0)
 *   field 6: signedPreKeyId (uint32, varint, wireType 0)
 *
 * Earlier code looked for `fieldNumber === 5` here (audit SIG-A1) — that's
 * `registrationId`, which is a varint, not a 33-byte key. Combined with the
 * `wireType === 2` filter the function never matched anything and always
 * returned `undefined`. Net effect: identity-change detection in
 * `decryptMessage` (and the resulting `identity.changed` event +
 * reinstall-triggered session cleanup) was dead code in production.
 *
 * We manually parse the protobuf to extract identityKey without depending on
 * the full protobuf library, making this compatible with any Signal implementation.
 *
 * @param ciphertext - The raw PreKeyWhisperMessage bytes
 * @param logger - Logger for debug output
 * @returns The identity key bytes or undefined if extraction fails
 */
function extractIdentityFromPkmsg(ciphertext: Uint8Array, logger?: ILogger): Uint8Array | undefined {
	const timer = metrics.signalIdentityKeyOperations?.startTimer({ operation: 'extract' })

	try {
		// Minimum size: 1 byte version + at least 34 bytes for minimal protobuf with identity key
		if (!ciphertext || ciphertext.length < 35) {
			logger?.debug({ length: ciphertext?.length }, 'Ciphertext too short for identity extraction')
			return undefined
		}

		const version = ciphertext[0]!
		// Version byte format: high nibble = current version, low nibble = message type (3 = PreKey)
		const messageType = version & 0x0f
		if (messageType !== PREKEY_MSG_VERSION) {
			logger?.debug({ version, messageType }, 'Not a PreKeyWhisperMessage (version 3)')
			return undefined
		}

		// Parse protobuf manually - we're looking for field 5 (identityKey)
		// Protobuf wire format: varint tag (field_number << 3 | wire_type), then value
		// Wire type 2 = length-delimited (used for bytes)
		let offset = 1 // Skip version byte

		while (offset < ciphertext.length) {
			// Read tag varint
			const tagResult = readVarint(ciphertext, offset)
			if (!tagResult) break

			const tag = tagResult.value
			offset = tagResult.nextOffset

			const fieldNumber = tag >> 3
			const wireType = tag & 0x07

			if (wireType === 2) {
				// Length-delimited field
				const lengthResult = readVarint(ciphertext, offset)
				if (!lengthResult) break

				const length = lengthResult.value
				offset = lengthResult.nextOffset

				// Field 3 is identityKey — see comment block above for spec ref.
				// (audit SIG-A1: was `fieldNumber === 5` which is registrationId, varint.)
				if (fieldNumber === 3) {
					// Validate key length
					// eslint-disable-next-line max-depth
					if (length !== IDENTITY_KEY_LENGTH) {
						logger?.debug({ length, expected: IDENTITY_KEY_LENGTH }, 'Invalid identity key length')
						return undefined
					}

					// eslint-disable-next-line max-depth
					if (offset + length > ciphertext.length) {
						logger?.debug('Identity key extends beyond ciphertext bounds')
						return undefined
					}

					const identityKey = ciphertext.slice(offset, offset + length)

					// Validate key type byte (must be 0x05 for Curve25519)
					// eslint-disable-next-line max-depth
					if (identityKey[0] !== CURVE25519_KEY_TYPE) {
						logger?.debug({ type: identityKey[0], expected: CURVE25519_KEY_TYPE }, 'Invalid identity key type')
						return undefined
					}

					return new Uint8Array(identityKey)
				}

				offset += length
				// Bounds check after skipping field
				if (offset > ciphertext.length) {
					logger?.debug(
						{ offset, length: ciphertext.length },
						'Offset exceeds ciphertext bounds after length-delimited field'
					)
					break
				}
			} else if (wireType === 0) {
				// Varint
				const varintResult = readVarint(ciphertext, offset)
				if (!varintResult) break
				offset = varintResult.nextOffset
			} else if (wireType === 1) {
				// 64-bit fixed
				offset += 8
				if (offset > ciphertext.length) break
			} else if (wireType === 5) {
				// 32-bit fixed
				offset += 4
				if (offset > ciphertext.length) break
			} else {
				// Unknown wire type, cannot continue
				logger?.debug({ wireType }, 'Unknown wire type in protobuf')
				break
			}
		}

		logger?.debug('Identity key field not found in PreKeyWhisperMessage')
		return undefined
	} catch (error) {
		logger?.debug({ error: (error as Error).message }, 'Failed to extract identity from pkmsg')
		return undefined
	} finally {
		timer?.()
	}
}

/**
 * Read a varint from a buffer
 *
 * @param buffer - The buffer to read from
 * @param offset - Starting offset
 * @returns Object with value and nextOffset, or undefined if invalid
 */
function readVarint(buffer: Uint8Array, offset: number): { value: number; nextOffset: number } | undefined {
	let result = 0
	let shift = 0

	while (offset < buffer.length) {
		const byte = buffer[offset]!
		// On byte 5 (shift === 28) only the low 4 bits can fit inside a
		// 32-bit varint — the top 4 bits would land at positions 32–35 and
		// silently fall off the uint32. `>>> 0` masks the overflow without
		// signalling it, so a crafted payload could encode a value
		// arbitrarily larger than 2³² – 1 and still parse cleanly. Reject
		// it the same way the 6-byte case is rejected by the `shift >= 35`
		// guard below.
		if (shift === 28 && (byte & 0xf0) !== 0) return undefined
		result |= (byte & 0x7f) << shift

		offset++
		if ((byte & 0x80) === 0) {
			return { value: result >>> 0, nextOffset: offset } // >>> 0 ensures unsigned
		}

		shift += 7
		// Reject once shift would reach 35 — NOT just exceed it. The 5
		// valid byte shifts are 0, 7, 14, 21, 28. After processing byte 4
		// (`shift` was 28), this increment makes `shift = 35`. With a
		// `shift > 35` guard, byte 5 would still be read on the next loop
		// iteration and `(byte & 0x7f) << 35` would silently fold into
		// `<< 3` because JS `<<` is modulo-32 on the right operand —
		// producing a corrupt value that the outer `>>> 0` would happily
		// accept as a valid uint32, neutralising the
		// `extractIdentityFromPkmsg` field-3 (identityKey) parse on
		// crafted pkmsg payloads.
		if (shift >= 35) {
			// Varint too long (max 5 bytes for 32-bit)
			// This could indicate a malformed or malicious message
			// Caller should log this condition at debug level
			return undefined
		}
	}

	// Incomplete varint - buffer ended before termination byte
	return undefined
}

export function makeLibSignalRepository(
	auth: SignalAuthState,
	logger: ILogger,
	pnToLIDFunc?: (jids: string[]) => Promise<LIDMapping[] | undefined>,
	options?: LibSignalRepositoryOptions
): SignalRepositoryWithLIDStore {
	const { ev } = options || {}

	// PR #457 round-3 (CodeRabbit Minor): runtime guard MOVED to the top of
	// this function. Previously sat after setInterval() — if the guard
	// threw, the minute-interval and identityKeyCache were already allocated
	// and leaked (unref'd timer + LRU pinned in closure). Failing fast
	// before any long-lived resource exists eliminates the startup leak.
	//
	// Stage 2 (upstream #2572): Baileys' `addTransactionCapability` returns a
	// store with `transactWith` implemented. `SignalAuthState.keys` is typed
	// `SignalKeyStore | SignalKeyStoreWithTransaction` (transactWith OPTIONAL).
	// A legacy store reaching here would silently fail at the first migrated
	// path with a confusing "transactWith is not a function" TypeError. The
	// guard surfaces the contract violation immediately with a clear message.
	const keysCandidate = auth.keys as Partial<SignalKeyStoreWithRecordTransaction>
	if (typeof keysCandidate.transactWith !== 'function') {
		throw new Error(
			'makeLibSignalRepository: auth.keys is missing the `transactWith` method. ' +
				'Wrap your storage with `addTransactionCapability()` so it returns a ' +
				'`SignalKeyStoreWithRecordTransaction` (Stage 2 record-scoped API).'
		)
	}

	// Integration: if a multi-DB SQLite store was supplied, route
	// LID mapping persistence through `msgstore.jid_map` (typed) instead of
	// opaque `'lid-mapping'` rows on the shared key store. The LIDMappingStore
	// itself is unchanged — its LRU cache, request coalescing, retry,
	// statistics, and metrics layers all sit on top of the proxied key store.
	//
	// The factory is imported statically (not lazily) because this file is
	// ESM (`"type": "module"` in package.json), so a CommonJS-style
	// `require()` would throw at runtime. The factory module re-exports only
	// pure TS symbols — `better-sqlite3` is not actually loaded unless
	// `createLIDMappingStoreWithSqlite` is reached, and `multiDbStore` is
	// only present when the caller has already opened a MultiDbSqliteStore
	// (which is when better-sqlite3 was loaded by the auth-state adapter).
	let lidMapping: LIDMappingStore
	if (options?.multiDbStore) {
		lidMapping = createLIDMappingStoreWithSqlite({
			innerKeys: auth.keys as SignalKeyStoreWithTransaction,
			// Boundary cast: public type is `unknown` so consumers of this
			// module's options don't have a hard dep on the SQLite types.
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			store: options.multiDbStore as any,
			logger,
			pnToLIDFunc
		})
	} else {
		lidMapping = new LIDMappingStore(auth.keys as SignalKeyStoreWithTransaction, logger, pnToLIDFunc)
	}

	// Identity key cache to avoid repeated storage reads
	const identityKeyCache = new LRUCache<string, Uint8Array>({
		max: IDENTITY_KEY_CACHE_MAX,
		ttl: IDENTITY_KEY_CACHE_TTL,
		ttlAutopurge: true,
		updateAgeOnGet: true
	})

	// Update cache size metric periodically
	const cacheMetricsInterval = setInterval(() => {
		metrics.signalIdentityKeyCacheSize?.set(identityKeyCache.size)
	}, 60000) // Every minute

	// Allow process to exit even with interval active (prevents blocking in short-lived scripts/tests)
	if (typeof cacheMetricsInterval.unref === 'function') {
		cacheMetricsInterval.unref()
	}

	const storage = signalStorage(auth, lidMapping, identityKeyCache, ev, logger)

	/**
	 * Stage 3 (upstream #2573): wrap the shared `storage` adapter with a
	 * pinned resolver. The wrapper intercepts `loadSession` / `storeSession` /
	 * `saveIdentity` calls — when the caller-passed `id` matches `rawAddr`,
	 * we substitute `wireJid` instead of letting the inner adapter re-resolve.
	 *
	 * Closes the TOCTOU on resolved-address divergence: `decryptMessage`
	 * pre-resolves `wireJid` ONCE, acquires `transactWith` locks on it,
	 * then uses the pinned storage so all subsequent reads/writes for that
	 * `addr` land on the locked row even if a parallel migration mutates
	 * the underlying PN→LID mapping mid-flight.
	 *
	 * Wrapper approach (vs. upstream's per-call `signalStorage()` instance):
	 * we preserve InfiniteAPI's pendingPreKeyDeletions Map + identityKeyCache
	 * shared state across all callers (they live in the outer `storage`
	 * closure). Recreating signalStorage per call would split that state.
	 */
	const pinResolutionForStorage = (rawAddr: string, wireJid: string): ExtendedSignalStorage => {
		// PR #461 review (Copilot): avoid `{...storage}` spread on a hot path
		// (every decrypt). Prototype-delegated wrapper iterates ZERO props and
		// allocates a single new object with 3 method overrides. Other storage
		// methods (loadIdentityKey, loadPreKey, etc.) resolve via prototype
		// chain to the shared `storage` instance — safe because none of
		// storage's methods rely on `this` (they all close over captured
		// variables from `signalStorage()`'s closure).
		//
		// `wireJid` is passed as PRE-RESOLVED (audit R8): re-resolving it inside
		// storage would let a PN `wireJid` (local miss) fire a USync from the
		// decrypt path, and would also let a mapping stored mid-flight move the
		// write off the locked row — the drift this pin exists to prevent.
		const pinned = Object.create(storage) as ExtendedSignalStorage
		pinned.loadSession = (id: string) => (id === rawAddr ? storage.loadSession(wireJid, true) : storage.loadSession(id))
		pinned.storeSession = (id: string, sess: libsignal.SessionRecord) =>
			id === rawAddr ? storage.storeSession(wireJid, sess, true) : storage.storeSession(id, sess)
		pinned.saveIdentity = (id: string, identityKey: Uint8Array) =>
			id === rawAddr ? storage.saveIdentity(wireJid, identityKey, true) : storage.saveIdentity(id, identityKey)
		return pinned
	}

	const parsedKeys = auth.keys as SignalKeyStoreWithRecordTransaction
	const migratedSessionCache = new LRUCache<string, true>({
		// Audit memory MEM-005 — sem `max`, lru-cache v11 só expira por TTL
		// (3 dias). Em contas business com churn alto, isso acumula entries
		// `${user}.${device}` por dias antes do TTL kick-in. `max: 5000` cobre
		// folgadamente ~2500 contatos × 2 devices típicos sem perder hit-rate.
		max: 5000,
		ttl: 3 * 24 * 60 * 60 * 1000, // 3 days
		ttlAutopurge: true,
		updateAgeOnGet: true
	})

	// Cache for device-list DB reads in migrateSession.
	// The device list changes rarely (new linked device), so a 5-minute TTL avoids
	// a DB round-trip on every incoming LID message without risking stale state:
	// new devices are picked up at most 5 minutes late (still migrated via their own
	// decrypt transaction when the session is first used).
	const deviceListCache = new LRUCache<string, string[]>({
		max: 500,
		ttl: 5 * 60 * 1000, // 5 minutes
		ttlAutopurge: true
	})

	// In-flight deduplication map for migrateSession: if N concurrent callers arrive
	// for the same PN user before the first migration completes, they all share one
	// Promise instead of each spawning their own DB transactions.
	const migrationInFlight = new Map<string, Promise<{ migrated: number; skipped: number; total: number }>>()

	// Resolve PN JID to its canonical LID JID for transaction locking.
	// This prevents PN/LID race conditions where concurrent operations for the
	// same logical contact acquire different mutex locks because one uses PN
	// and the other uses LID. (Aligned with WABA behavior — all operations use LID internally.)
	const resolveCanonicalJid = async (jid: string): Promise<string> => {
		if (isAnyLidUser(jid)) {
			return jid
		}

		if (isAnyPnUser(jid)) {
			const lid = await lidMapping.getLIDForPN(jid)
			if (lid) {
				return lid
			}
		}

		return jid
	}

	/**
	 * Shared by `encryptGroupMessage` and `getSenderKeyDistributionMessage`:
	 * ensure a SenderKeyRecord exists for `(group, meId)` and build the SKDM.
	 * Avoids the previous duplication between encrypt and retry-resend paths.
	 */
	const ensureSenderKeyAndCreateSkdm = async (group: string, meId: string) => {
		const senderName = jidToSignalSenderKeyName(group, meId)
		const senderNameStr = senderName.toString()
		const { [senderNameStr]: senderKey } = await auth.keys.get('sender-key', [senderNameStr])
		if (!senderKey) {
			await storage.storeSenderKey(senderName, new SenderKeyRecord())
		}

		const skdm = await new GroupSessionBuilder(storage).create(senderName)
		return { senderName, skdm }
	}

	const repository: SignalRepositoryWithLIDStore = {
		decryptGroupMessage({ group, authorJid, msg, onDecrypted }) {
			const senderName = jidToSignalSenderKeyName(group, authorJid)
			const cipher = new GroupCipher(storage, senderName)

			// Stage 2 (upstream #2572): record-scoped lock on the actual sender-key
			// being decrypted, not the synthetic group jid. Concurrent decrypts of
			// different sender-keys in the same group now run in parallel.
			return parsedKeys.transactWith({ records: [{ type: 'sender-key', id: senderName.toString() }] }, async () => {
				const plaintext = await cipher.decrypt(msg)
				// Before the sender-key advance commits (A51-01 journal).
				await onDecrypted?.(plaintext)
				return plaintext
			})
		},
		async processSenderKeyDistributionMessage({ item, authorJid, isJournalReplay = false }) {
			const builder = new GroupSessionBuilder(storage)
			if (!item.groupId) {
				throw new Error('Group ID is required for sender key distribution message')
			}

			const senderName = jidToSignalSenderKeyName(item.groupId, authorJid)
			const senderNameStr = senderName.toString()

			const senderMsg = new SenderKeyDistributionMessage(
				null,
				null,
				null,
				null,
				item.axolotlSenderKeyDistributionMessage
			)

			// Stage 2 (upstream #2572): removed the previous pre-lock
			// `auth.keys.get('sender-key', ...) + conditional storeSenderKey`
			// block. It was redundant (the same check + write runs inside the
			// transactWith below) AND unsafe — a concurrent writer could commit
			// a populated record between our pre-lock read and our pre-lock
			// write, which we'd then clobber with an empty SenderKeyRecord.
			// All initialization now happens atomically under the per-record lock.
			return parsedKeys.transactWith({ records: [{ type: 'sender-key', id: senderNameStr }] }, async () => {
				const { [senderNameStr]: senderKey } = await auth.keys.get('sender-key', [senderNameStr])
				if (!senderKey) {
					await storage.storeSenderKey(senderName, new SenderKeyRecord())
				} else if (isJournalReplay) {
					const existing = SenderKeyRecord.deserialize(senderKey).getSenderKeyState(senderMsg.getId())
					// Only proven journal replays suppress stale duplicate states; fresh
					// distributions retain the builder's normal append/repair behavior.
					if (
						existing &&
						existing.getSenderChainKey().getIteration() >= senderMsg.getIteration() &&
						Buffer.from(existing.getSigningKeyPublic()).equals(Buffer.from(senderMsg.getSignatureKey()))
					)
						return
				}

				await builder.process(senderName, senderMsg)
			})
		},
		async decryptMessage({ jid, type, ciphertext, onDecrypted }) {
			const addr = jidToSignalProtocolAddress(jid)
			const addrStr = addr.toString()

			// Stage 3 (upstream #2573 H1): pre-resolve wire JID ONCE so the
			// identity save AND the decrypt itself land on the SAME storage row,
			// and the lock scope below pins both. Without pre-resolution
			// `loadSession`/`storeSession`/`saveIdentity` each independently
			// re-resolve via lidMapping — if a mapping change lands between
			// our pre-resolve (for the lock) and any of those internal calls,
			// the actual row can drift away from the locked record.
			//
			// Uses the module-scope `resolveSignalAddressId` (Stage 3 vocabulary)
			// directly on the signal address string — same end result as upstream
			// and as our older `resolveCanonicalJid(jid)` + `jidToSignalProtocolAddress`
			// pipeline, but expressed as a single signal-level call so the same
			// helper is reused inside `pinResolutionForStorage` below.
			//
			// Receive path: local mapping lookup only (audit R8). Decrypt must not
			// emit a USync IQ; the pinned storage below makes this the ONLY PN->LID
			// resolution during the decrypt (loadSession/storeSession/saveIdentity
			// all reuse `wireJid`).
			const wireJid = isJidMetaAI(jid)
				? addrStr
				: await resolveSignalAddressId(addrStr, lidMapping, { localOnly: true })

			// Pin the resolver for every internal storage call so they all hit `wireJid`.
			const pinnedStorage = pinResolutionForStorage(addrStr, wireJid)
			const session = new libsignal.SessionCipher(pinnedStorage, addr)

			// Stage 3 H1: include `identity-key:wireJid` in the lock scope so the
			// pkmsg identity-save (now folded INSIDE the same transactWith) and
			// the decrypt share both session AND identity-key locks. Previously
			// the identity save ran BEFORE the per-jid transaction opened — a
			// concurrent encrypt for the same jid could load the stale session
			// under its own meId-keyed lock and commit it back over the cleared
			// one (H1 race).
			const records: RecordRef[] = [
				{ type: 'session', id: wireJid },
				{ type: 'identity-key', id: wireJid }
			]
			return parsedKeys.transactWith({ records }, async () => {
				// H1: identity save now happens INSIDE the tx scope.
				if (type === 'pkmsg') {
					const identityKey = extractIdentityFromPkmsg(ciphertext, logger)
					if (identityKey) {
						try {
							const saveResult = await pinnedStorage.saveIdentity(addrStr, identityKey)
							if (saveResult.changed) {
								logger.info(
									{
										jid,
										addr: addrStr,
										previousFingerprint: saveResult.previousFingerprint,
										newFingerprint: saveResult.currentFingerprint
									},
									'Identity key changed - contact may have reinstalled WhatsApp, session will be re-established'
								)
							} else if (saveResult.isNew) {
								logger.debug(
									{ jid, addr: addrStr, fingerprint: saveResult.currentFingerprint },
									'New contact identity key saved (Trust On First Use)'
								)
							}
						} catch (error) {
							// Log but don't fail decryption — identity tracking is best-effort.
							logger.warn({ jid, error: (error as Error).message }, 'Failed to save identity key during decryption')
						}
					}
				}

				const result = await withLibsignalDiagnosticCapture(async () => {
					if (type === 'pkmsg') {
						return session.decryptPreKeyWhisperMessage(ciphertext)
					}

					return session.decryptWhisperMessage(ciphertext)
				})

				// Before the session advance commits (A51-01 journal).
				await onDecrypted?.(result)
				return result
			})
		},

		async encryptMessage({ jid, data, useLegacyLock }) {
			const addr = jidToSignalProtocolAddress(jid)
			const rawAddr = addr.toString()
			// A bot's `@bot` address is used as it is, on the legacy path below too (see
			// `resolveSignalAddressId`); PR #56 review.
			const isBot = isJidMetaAI(jid)
			const cipher = new libsignal.SessionCipher(isBot ? pinResolutionForStorage(rawAddr, rawAddr) : storage, addr)

			// WORKAROUND (Stage 2 #2572 regression — 2026-05-25): direct legacy
			// text-only buttons set `useLegacyLock` to preserve their proven
			// companion fanout shape. Skip the record-scoped transactional wrap;
			// relayMessage also bypasses its broad outer transaction for direct
			// interactive sends, while the socket-level per-JID encryption mutex
			// still serializes writes to each recipient session in this process.
			//
			// Why: master (pre-Stage-2) had the H0 bypass bug — nested
			// `transaction(work, key)` calls ALWAYS reused the outer ctx
			// without acquiring an inner lock, regardless of whether the
			// inner key differed. Buttons / CTA / list rendering on Web
			// historically relied on that behavior. Stage 2 closed H0:
			// nested transaction with a different key now acquires its own
			// LockManager mutex (correct) — but for the multi-device fanout
			// pattern (Promise.all of per-device encrypts inside one outer
			// meId tx), this lock acquisition correlates with WhatsApp Web
			// failing to render the resulting message.
			//
			// Calling `cipher.encrypt(data)` directly (no inner wrap) mirrors the
			// legacy button behavior observed to render across phone and linked
			// clients. This intentionally gives up the multi-record atomic commit
			// for that narrow path; do not broaden it without wire and concurrency
			// validation.
			//
			// Non-interactive paths (text / media / poll / peer) keep
			// Stage 2's transactWith — they don't exhibit the rendering
			// regression and benefit from H10's per-jid decrypt
			// serialization companion.
			if (useLegacyLock) {
				logger.info(
					{ jid },
					'[encryptMessage] WORKAROUND ACTIVE: running without inner tx wrap for legacy reply buttons'
				)
				const { type: sigType, body } = await cipher.encrypt(data)
				const type = sigType === 3 ? 'pkmsg' : 'msg'
				return { type, ciphertext: Buffer.from(body, 'binary') }
			}

			// InfiniteAPI hybrid (Stage 2 #2572 + nosso PN/LID race fix):
			// same pattern as decryptMessage — the address resolution runs BEFORE we
			// lock, so parallel encrypts to the same logical contact via PN vs LID
			// variants serialize under one session record. It is the storage's own
			// resolution (`resolveSignalAddressId`: PN→LID, a bot `@bot` address as
			// it is), since the pinned storage below skips it (re-audit F55-R3-01).
			let wireAddr = isBot ? rawAddr : await resolveSignalAddressId(rawAddr, lidMapping)
			for (let attempt = 1; ; attempt++) {
				const locked = wireAddr
				const outcome = await parsedKeys.transactWith({ records: [{ type: 'session', id: locked }] }, async () => {
					// A pair stored while this encrypt waited for the lock moved the
					// contact's session to the LID row, and the migration may already have
					// copied it there: encrypting on the row resolved before would advance a
					// copy nothing uses any more and leave the LID one to send the same
					// message key again (re-audit F55-R3-02). Local lookup only: the
					// resolution above already ran any USync.
					const current = isBot ? locked : await resolveSignalAddressId(rawAddr, lidMapping, { localOnly: true })
					if (current !== locked) return { moved: current }
					// Load and store on the row the lock covers (re-audit F55-R2-02), as
					// decryptMessage pins its storage: the plain storage resolves on every
					// call, so a pair stored between the encrypt's load and its store moved
					// the write to the LID row, which this lock does not cover and the
					// handoff does not track.
					const pinnedCipher = new libsignal.SessionCipher(pinResolutionForStorage(rawAddr, locked), addr)
					const { type: sigType, body } = await pinnedCipher.encrypt(data)
					const type: 'pkmsg' | 'msg' = sigType === 3 ? 'pkmsg' : 'msg'
					return { encrypted: { type, ciphertext: Buffer.from(body, 'binary') } }
				})
				if (outcome.encrypted) return outcome.encrypted
				if (attempt >= ENCRYPT_ADDRESS_ATTEMPTS) {
					throw new Error(`encryptMessage: the session address of ${jid} kept moving while waiting for its lock`)
				}

				wireAddr = outcome.moved!
			}
		},

		async encryptGroupMessage({ group, meId, data }) {
			// Stage 2 (upstream #2572): hoist senderName computation out of the
			// transaction so the record id is known before lock acquisition.
			// Lock per (group, meId) sender-key instead of the synthetic group jid —
			// concurrent encrypts for different group/meId pairs run in parallel.
			const senderName = jidToSignalSenderKeyName(group, meId)
			return parsedKeys.transactWith({ records: [{ type: 'sender-key', id: senderName.toString() }] }, async () => {
				const { skdm } = await ensureSenderKeyAndCreateSkdm(group, meId)
				const ciphertext = await new GroupCipher(storage, senderName).encrypt(data)
				return { ciphertext, senderKeyDistributionMessage: skdm.serialize() }
			})
		},

		async getSenderKeyDistributionMessage({ group, meId }) {
			// Stage 2: same record-scoped pattern as encryptGroupMessage.
			const senderName = jidToSignalSenderKeyName(group, meId)
			return parsedKeys.transactWith({ records: [{ type: 'sender-key', id: senderName.toString() }] }, async () => {
				const { skdm } = await ensureSenderKeyAndCreateSkdm(group, meId)
				return skdm.serialize()
			})
		},

		async hasSenderKey({ group, meId }) {
			const senderName = jidToSignalSenderKeyName(group, meId).toString()
			const { [senderName]: key } = await auth.keys.get('sender-key', [senderName])
			return !!key
		},

		async getSessionInfo(jid) {
			const addr = jidToSignalProtocolAddress(jid).toString()
			const session = (await storage.loadSession(addr, isJidMetaAI(jid))) as {
				getOpenSession?: () => { indexInfo?: { baseKey?: Buffer }; registrationId?: number } | undefined
			} | null
			if (!session) {
				return null
			}

			const open = session.getOpenSession?.()
			const baseKey = open?.indexInfo?.baseKey
			const registrationId = open?.registrationId
			if (!baseKey || typeof registrationId !== 'number') {
				return null
			}

			return { baseKey: new Uint8Array(baseKey), registrationId }
		},

		async injectE2ESession({ jid, session }) {
			logger.trace({ jid }, 'injecting E2EE session')
			// PR #457 round-1 fix (Codex P1 + Copilot + CodeRabbit — 3 bots
			// convergem): use the canonical (PN→LID resolved) address as the
			// record lock id. `signalStorage.loadSession`/`storeSession`
			// canonicalize PN→LID before touching storage, so a PN JID with a
			// known mapping mutates `session.<lidAddr>` even when our cipher
			// holds the PN address. Without this hybrid, a concurrent encrypt
			// for the same logical contact (now using canonical addr in its
			// lock) would NOT serialize against this injection.
			const addr = jidToSignalProtocolAddress(jid)
			const canonicalJid = await resolveCanonicalJid(jid)
			const canonicalAddr = jidToSignalProtocolAddress(canonicalJid).toString()
			// A bot's `@bot` address is used as it is (see `resolveSignalAddressId`).
			const builderStorage = isJidMetaAI(jid) ? pinResolutionForStorage(addr.toString(), addr.toString()) : storage
			const cipher = new libsignal.SessionBuilder(builderStorage, addr)
			return parsedKeys.transactWith({ records: [{ type: 'session', id: canonicalAddr }] }, async () => {
				// libsignal runtime accepts an absent prekey (initOutgoing checks `device.preKey && ...`)
				// but the bundled .d.ts marks it required. Retry-receipt bundles can legitimately
				// omit the one-time key — cast through unknown so TS lets us pass session through.
				await cipher.initOutgoing(session as unknown as Parameters<typeof cipher.initOutgoing>[0])
			})
		},
		jidToSignalProtocolAddress(jid) {
			return jidToSignalProtocolAddress(jid).toString()
		},

		// Optimized direct access to LID mapping store
		lidMapping,

		async validateSession(jid: string) {
			try {
				const addr = jidToSignalProtocolAddress(jid)
				const session = await storage.loadSession(addr.toString(), isJidMetaAI(jid))

				if (!session) {
					return { exists: false, reason: 'no session' }
				}

				if (!session.haveOpenSession()) {
					return { exists: false, reason: 'no open session' }
				}

				return { exists: true }
			} catch (error) {
				return { exists: false, reason: 'validation error' }
			}
		},

		async deleteSession(jids: string[]) {
			if (!jids.length) return

			// PR #457 round-1 fix (Codex P1 + Copilot + CodeRabbit — 3 bots
			// convergem): canonicalize each JID's address before locking AND
			// before writing. `signalStorage` resolves PN→LID at the storage
			// boundary, so an uncanonicalized delete on a PN JID would (a)
			// lock `session.<pnAddr>` while concurrent encrypt/decrypt for
			// the same logical contact locks `session.<lidAddr>` (race), AND
			// (b) potentially leave the actual canonical LID session intact
			// because the write goes to the canonical record via storage's
			// own resolution. Lock + write both on canonical addr aligns
			// with encrypt/decrypt/injectE2ESession.
			const sessionUpdates: { [key: string]: null } = {}
			const sessionAddrs: string[] = []
			for (const jid of jids) {
				const canonicalJid = await resolveCanonicalJid(jid)
				const canonicalAddr = jidToSignalProtocolAddress(canonicalJid).toString()
				sessionUpdates[canonicalAddr] = null
				sessionAddrs.push(canonicalAddr)
			}

			// Stage 2 H4 fix (upstream #2572): lock the ACTUAL per-jid session
			// records being deleted, not the synthetic `delete-N-sessions`
			// string. Now serializes correctly against concurrent
			// encrypt/decrypt transactions on any of these jids — a delete
			// can no longer race past an in-flight encrypt that's still
			// reading the same session.
			return parsedKeys.transactWith({ records: sessionAddrs.map(id => ({ type: 'session', id })) }, async () => {
				await auth.keys.set({ session: sessionUpdates })
			})
		},

		// Release in-memory caches and timers on socket close (adapted from #2191). Uses our own
		// lidMapping.destroy() (UAF-safe) rather than upstream's simpler close().
		//
		// CRITICAL: cacheMetricsInterval must be cleared here. Its callback closure pins this entire
		// repository (every LRU cache + lidMapping) in memory. On reconnect the consumer builds a
		// fresh repository, so a stale interval would keep the OLD one alive forever — the dominant
		// source of the gradual memory growth seen across many daily reconnects.
		async close() {
			clearInterval(cacheMetricsInterval)
			await storage.clearPendingPreKeyDeletions()
			identityKeyCache.clear()
			deviceListCache.clear()
			migrationInFlight.clear()
			migratedSessionCache.clear()
			return lidMapping.destroy()
		},
		waitForClose: () => lidMapping.waitForDestroy(),

		/**
		 * Migrates each device's open PN session to its LID address, keeping the
		 * PN one. The prefetch (`existingSessions`, before the `transactWith`
		 * lock) only discovers the devices with a PN session and builds the lock
		 * scope (device-list + every PN/LID session pair). The PN and LID records
		 * are read again under those locks, through the transaction (re-audit
		 * F55-01), so a version an open send or receive handed off is the one
		 * used, and the LID row takes `reconcileMigratedSession` of the two
		 * (re-audit F55-R2-01): the PN record when the LID holds no open session,
		 * else what either copy consumed or sent, so neither a LID session that
		 * predates the pair nor one that went on after an earlier migration loses
		 * anything to the other.
		 *
		 * Remaining limit (PR #457 round-3): the device set is the prefetch's. A
		 * PN session created between the prefetch and the locks is not migrated
		 * this round; the next migration call for the user (after
		 * `migrationInFlight` settles) re-prefetches and catches it, unless an
		 * empty prefetch already cached the device as migrated
		 * (`migratedSessionCache`), in which case the LID address establishes its
		 * own session when first used.
		 *
		 * Mitigations preserved by InfiniteAPI:
		 * - `migrationInFlight` Map dedups concurrent callers for the SAME
		 *   user, so the typical "two LID messages arrive at once" pattern
		 *   only computes one snapshot.
		 * - `migratedSessionCache` (3-day TTL) makes subsequent calls cheap
		 *   and the cache is populated INSIDE the transaction (caching only
		 *   committed state).
		 */
		async migrateSession(
			fromJid: string,
			toJid: string
		): Promise<{ migrated: number; skipped: number; total: number }> {
			// TODO: use usync to handle this entire mess
			if (!fromJid || !isAnyLidUser(toJid)) return { migrated: 0, skipped: 0, total: 0 }

			// Only support PN to LID migration
			if (!isAnyPnUser(fromJid)) {
				return { migrated: 0, skipped: 0, total: 1 }
			}

			const decoded1 = jidDecode(fromJid)
			if (!decoded1) {
				logger.warn({ fromJid }, 'bulkDeviceMigration: failed to decode fromJid, aborting migration')
				return { migrated: 0, skipped: 0, total: 0 }
			}

			const { user } = decoded1

			// In-flight deduplication: if a migration is already running for this PN user,
			// return the existing Promise. The check+set is synchronous (before any await)
			// so it is safe in Node.js's single-threaded model.
			const inFlight = migrationInFlight.get(user)
			if (inFlight) {
				logger.trace({ fromJid }, 'migrateSession: reusing in-flight migration for same user')
				return inFlight
			}

			const migrationPromise = (async (): Promise<{ migrated: number; skipped: number; total: number }> => {
				// Get user's device list — use in-memory cache to avoid a DB round-trip on
				// every incoming LID message. Cache is invalidated after 5 minutes.
				// We use undefined to mean "not yet checked" and [] to mean "checked, no devices
				// found" so that DB misses are also cached and don't cause a per-message lookup.
				let userDevices: string[] | undefined = deviceListCache.get(user)
				if (userDevices === undefined) {
					logger.debug({ fromJid }, 'bulk device migration - loading all user devices from DB')
					const result = await parsedKeys.get('device-list', [user])
					userDevices = result[user] ?? []
					deviceListCache.set(user, userDevices)
				} else {
					logger.trace({ fromJid, deviceCount: userDevices.length }, 'bulk device migration - device list from cache')
				}

				if (userDevices.length === 0) {
					return { migrated: 0, skipped: 0, total: 0 }
				}

				// Work on a copy so we don't mutate the cached array
				userDevices = [...userDevices]

				const { device: fromDevice } = decoded1
				const fromDeviceStr = fromDevice?.toString() || '0'
				if (!userDevices.includes(fromDeviceStr)) {
					userDevices.push(fromDeviceStr)
				}

				// Filter out cached devices before database fetch
				const uncachedDevices = userDevices.filter(device => {
					const deviceKey = `${user}.${device}`
					return !migratedSessionCache.has(deviceKey)
				})

				// All devices already confirmed as migrated — skip DB lookups entirely
				if (uncachedDevices.length === 0) {
					logger.debug(
						{ fromJid, totalDevices: userDevices.length },
						'bulk device migration - all devices already cached, skipping'
					)
					return { migrated: 0, skipped: 0, total: userDevices.length }
				}

				// Bulk check session existence only for uncached devices.
				//
				// PR #457 round-2 (CodeRabbit Major): build session keys via the
				// canonical `jidToSignalProtocolAddress().toString()` instead of
				// the manual `${user}.${device}` format. For most devices these
				// are identical, BUT hosted device 99 (`${user}:99@hosted`)
				// produces `${user}_hosted.99` — manual format would miss it
				// because the storage key includes the domain prefix.
				// Pre-existing bug surfaced by Stage 2 (records must use same
				// canonical format as locks); aligning prefetch keys eliminates
				// the mismatch entirely.
				const deviceSessionKeyMap = new Map<string, string>() // sessionKey → originating JID
				const deviceSessionKeys: string[] = []
				for (const device of uncachedDevices) {
					const deviceNum = parseInt(device)
					const jid =
						deviceNum === 99
							? `${user}:99@hosted`
							: deviceNum === 0
								? `${user}@s.whatsapp.net`
								: `${user}:${deviceNum}@s.whatsapp.net`
					const sessionKey = jidToSignalProtocolAddress(jid).toString()
					deviceSessionKeyMap.set(sessionKey, jid)
					deviceSessionKeys.push(sessionKey)
				}

				const existingSessions = await parsedKeys.get('session', deviceSessionKeys)

				// Step 3: Convert existing sessions to JIDs (only migrate sessions that exist).
				// PR #457 round-2: use the deviceSessionKeyMap to recover the JID we
				// used to build each sessionKey — handles both canonical-format keys
				// (hosted: `${user}_hosted.99`) and plain (`${user}.${device}`) uniformly.
				const deviceJids: string[] = []
				for (const [sessionKey, sessionData] of Object.entries(existingSessions)) {
					if (sessionData) {
						const originalJid = deviceSessionKeyMap.get(sessionKey)
						if (originalJid) {
							deviceJids.push(originalJid)
						}
					}
				}

				logger.debug(
					{
						fromJid,
						totalDevices: userDevices.length,
						devicesWithSessions: deviceJids.length,
						devices: deviceJids
					},
					'bulk device migration complete - all user devices processed'
				)

				// No PN-format sessions found: all devices are already migrated to LID addressing.
				// Cache them now so subsequent messages skip redundant DB lookups entirely.
				if (deviceJids.length === 0) {
					for (const device of uncachedDevices) {
						migratedSessionCache.set(`${user}.${device}`, true)
					}

					return { migrated: 0, skipped: 0, total: userDevices.length }
				}

				// Stage 2 H4 hybrid (upstream #2572 + InfiniteAPI migration caches):
				// HOIST migrationOps computation OUT of the transaction so the
				// record scope is known before lock acquisition. Upstream Stage 2
				// requires this because `transactWith` needs the records list
				// declared up-front (so LockManager can sort+dedupe before locking).
				//
				// Preserved from InfiniteAPI: deviceListCache, migrationInFlight,
				// migratedSessionCache, existingSessions reuse, uncachedDevices
				// filter, early-exit caching of fully-migrated users. The Stage 2
				// upstream version has NONE of these — they're our perf custom and
				// the hoist here is non-invasive (moves dataflow up, doesn't change
				// semantics).
				type MigrationOp = {
					fromJid: string
					toJid: string
					pnUser: string
					lidUser: string
					deviceId: number
					fromAddr: libsignal.ProtocolAddress
					toAddr: libsignal.ProtocolAddress
				}

				const migrationOps: MigrationOp[] = deviceJids.map(jid => {
					const lidWithDevice = transferDevice(jid, toJid)
					const fromDecoded = jidDecode(jid)
					const toDecoded = jidDecode(lidWithDevice)
					if (!fromDecoded || !toDecoded) {
						throw new Error(`Failed to decode JID during migration: ${jid} -> ${lidWithDevice}`)
					}

					return {
						fromJid: jid,
						toJid: lidWithDevice,
						pnUser: fromDecoded.user,
						lidUser: toDecoded.user,
						deviceId: fromDecoded.device || 0,
						fromAddr: jidToSignalProtocolAddress(jid),
						toAddr: jidToSignalProtocolAddress(lidWithDevice)
					}
				})

				// Stage 2 H4 fix: lock scope is the actual device-list + every PN/LID
				// session pair we're touching. Replaces the synthetic
				// `migrate-N-sessions-X` key. Now serializes correctly against
				// concurrent decryptMessage/encryptMessage transactions on any of
				// these session addresses — a migration can no longer race past an
				// in-flight encrypt that's reading the same session.
				const migrationRecords: RecordRef[] = [
					{ type: 'device-list', id: user },
					...migrationOps.flatMap(op => [
						{ type: 'session' as const, id: op.fromAddr.toString() },
						{ type: 'session' as const, id: op.toAddr.toString() }
					])
				]

				return parsedKeys.transactWith(
					{ records: migrationRecords },
					async (): Promise<{ migrated: number; skipped: number; total: number }> => {
						const totalOps = migrationOps.length
						let migratedCount = 0

						// Lock, then read, then decide (re-audit F55-01). The sessions are read
						// here, under the migration's locks and through its transaction, so a
						// version an open send or receive handed off (auth-utils
						// `handedOffRecords`) is the one copied: `existingSessions`, read before
						// the locks, only chose the devices and the lock scope. Copying that
						// earlier read let a send open across the migration leave the LID copy
						// one ratchet step behind, so the next message to the LID reused a
						// message key the peer had consumed, and a receive open across it left a
						// consumed inbound ciphertext acceptable again.
						const sessions = await parsedKeys.get('session', [
							...new Set(migrationOps.flatMap(op => [op.fromAddr.toString(), op.toAddr.toString()]))
						])

						// Prepare bulk session updates (PN → LID)
						const sessionUpdates: { [key: string]: Uint8Array | null } = {}

						for (const op of migrationOps) {
							const lidAddrStr = op.toAddr.toString()
							// Once the pair is known every encrypt and decrypt of the contact uses
							// the LID row (resolveSignalAddressId) and the PN one stays where it
							// was. Neither copy wins by itself (re-audit F55-R2-01): a LID row that
							// predates the pair may lack what the PN copy consumed, and a PN row
							// left behind by an earlier migration lacks what the LID went on to do,
							// so the LID row takes the reconciliation of both
							// (reconcileMigratedSession): a copy of the PN record when the LID holds
							// no session, else everything either copy consumed or sent, with a
							// session the two copies forked kept closed in both branches (re-audit
							// F55-R3-03).
							// WABA retains both PN and LID sessions during migration to avoid
							// No Session errors if messages arrive via PN before migration completes.
							const decision = reconcileMigratedSession(sessions[op.fromAddr.toString()], sessions[lidAddrStr])
							if (decision.outcome !== 'copied' && decision.outcome !== 'merged') continue
							if (decision.outcome === 'merged' && decision.forked) {
								logger.warn(
									{ fromJid: op.fromJid, toJid: op.toJid },
									'migrateSession: the PN and LID copies of a session sent on separate ratchet steps; both kept closed, the next send starts a new session'
								)
							} else if (decision.outcome === 'merged') {
								logger.info(
									{ fromJid: op.fromJid, toJid: op.toJid },
									'migrateSession: reconciled the PN and LID copies of a session'
								)
							}

							sessionUpdates[lidAddrStr] = decision.record
							migratedCount++
						}

						// Single bulk session update for all migrations
						if (Object.keys(sessionUpdates).length > 0) {
							await parsedKeys.set({ session: sessionUpdates })
							logger.debug({ migratedSessions: migratedCount }, 'bulk session migration complete')
						}

						// Cache ALL processed devices (migrated, skipped, or closed-session) to prevent
						// redundant DB lookups on subsequent messages from the same contact.
						for (const op of migrationOps) {
							migratedSessionCache.set(`${op.pnUser}.${op.deviceId}`, true)
						}

						const skippedCount = totalOps - migratedCount
						return { migrated: migratedCount, skipped: skippedCount, total: totalOps }
					}
				)
			})()

			migrationInFlight.set(user, migrationPromise)
			// `void` marks this finally chain as intentionally fire-and-forget.
			// The original `migrationPromise` returned below is the awaited
			// reference; this auxiliary chain only services the inFlight
			// cleanup. Without `void`, no-floating-promises flags it (PR #451
			// CodeRabbit lint nit).
			void migrationPromise.finally(() => migrationInFlight.delete(user))
			return migrationPromise
		}
	}

	return repository
}

const jidToSignalProtocolAddress = (jid: string): libsignal.ProtocolAddress => {
	const decoded = jidDecode(jid)
	if (!decoded) {
		throw new Error(`Failed to decode JID: "${jid}"`)
	}

	const { user, device, server, domainType } = decoded

	if (!user) {
		throw new Error(
			`JID decoded but user is empty: "${jid}" -> user: "${user}", server: "${server}", device: ${device}`
		)
	}

	const signalUser = domainType !== WAJIDDomains.WHATSAPP ? `${user}_${domainType}` : user
	const finalDevice = device || 0

	if (device === 99 && decoded.server !== 'hosted' && decoded.server !== 'hosted.lid') {
		throw new Error('Unexpected non-hosted device JID with device 99. This ID seems invalid. ID:' + jid)
	}

	return new libsignal.ProtocolAddress(signalUser, finalDevice)
}

const jidToSignalSenderKeyName = (group: string, user: string): SenderKeyName => {
	return new SenderKeyName(group, jidToSignalProtocolAddress(user))
}

/**
 * Extended SignalStorage with identity key management
 * This type adds identity key operations to the standard Signal storage
 */
type ExtendedSignalStorage = SenderKeyStore &
	libsignal.SignalStorage & {
		/**
		 * Load identity key for a contact
		 * @param id - Signal protocol address string
		 * @returns Identity key bytes or undefined if not found
		 */
		loadIdentityKey(id: string): Promise<Uint8Array | undefined>

		/**
		 * Save/update identity key for a contact
		 * Handles Trust On First Use (TOFU) and change detection
		 *
		 * @param id - Signal protocol address string
		 * @param identityKey - The identity key bytes (33 bytes with type prefix)
		 * @returns Result indicating if key changed, is new, and fingerprints
		 */
		saveIdentity(id: string, identityKey: Uint8Array, preResolved?: boolean): Promise<IdentitySaveResult>

		/**
		 * Session I/O with an optional `preResolved` flag: when true, `id` is
		 * already the wire address (pinned by `decryptMessage`) and is used
		 * as-is, without a second PN->LID lookup. libsignal never passes it.
		 */
		loadSession(id: string, preResolved?: boolean): Promise<libsignal.SessionRecord | null | undefined>
		storeSession(id: string, session: libsignal.SessionRecord, preResolved?: boolean): Promise<void>

		/** Cancel pending PreKey deletion timers (5-min grace window) — called on socket close so the
		 * Map entries stop pinning the storage closure across reconnects. */
		clearPendingPreKeyDeletions(): Promise<void>
	}

function signalStorage(
	{ creds, keys }: SignalAuthState,
	lidMapping: LIDMappingStore,
	identityKeyCache: LRUCache<string, Uint8Array>,
	ev?: BaileysEventEmitter,
	logger?: ILogger
): ExtendedSignalStorage {
	const transactionalKeys = keys as SignalKeyStoreWithRecordTransaction
	// Shared function to resolve PN signal address to LID if mapping exists.
	// Delegates to the module-level `resolveSignalAddressId` so the two
	// resolvers can't drift apart. The previous local copy threw on a
	// missing deviceId (after a leading `.`); the module helper returns `id`
	// unchanged for the same input. Both are safe — `transactWith` upstream
	// re-validates the address shape — but converging fixes the TOCTOU the
	// wrapper was originally written to close.
	const resolveLIDSignalAddress = (id: string): Promise<string> => resolveSignalAddressId(id, lidMapping)

	// Delayed PreKey deletion: grace period to handle race conditions
	// where two pkmsg with the same preKeyId arrive nearly simultaneously.
	// WABA deletes immediately (33ms), but we add a 5-min grace period
	// because we can't handle "Invalid PreKey ID" errors at the native level.
	//
	// INTENTIONAL DIVERGENCE FROM SIGNAL SPEC (audit P2-SIG-04):
	// Signal's spec requires one-time prekeys be deleted on FIRST decrypt to
	// guarantee forward secrecy — within the grace window, a captured prekey
	// could in theory be reused to decrypt a replayed `pkmsg`. We accept
	// that tradeoff because dropping a duplicate inbound `pkmsg` (the WABA
	// behaviour) would land in libsignal's native code as "Invalid PreKey
	// ID" and crash the worker before our retry loop can intervene. The
	// risk is bounded: an attacker would need to (1) capture the original
	// `pkmsg`, (2) replay it within 5 min, (3) have a stale device session
	// the receiver hasn't yet promoted. End-to-end recipients still verify
	// the signed prekey + identity binding, so reusing the one-time prekey
	// doesn't yield a session takeover.
	const PREKEY_GRACE_PERIOD_MS = 5 * 60 * 1000 // 5 minutes
	const pendingPreKeyDeletions = new Map<string, ReturnType<typeof setTimeout>>()

	return {
		/**
		 * Flush pending PreKey deletions on socket close.
		 *
		 * PR #451 cubic-dev finding (P2): the previous implementation only
		 * cancelled the 5-minute grace timers without running the actual
		 * `keys.set({ 'pre-key': { [id]: null } })` they were scheduled to
		 * perform. Consumed prekeys would then linger in persistent auth
		 * storage across the close → reconnect cycle (and grow without bound
		 * over many reconnects, defeating the leak-prevention work from
		 * PR #448).
		 *
		 * The flush is best-effort. The grace period exists to handle the
		 * race where two pkmsg arrive with the same preKeyId nearly
		 * simultaneously, but during socket close no new pkmsg can arrive
		 * (decryption path is dormant), so collapsing the wait is safe. If
		 * the keystore is being torn down concurrently the .catch swallows
		 * the failure — same contract the timer body itself used.
		 */
		clearPendingPreKeyDeletions: async () => {
			// Collect all pending deletions, then issue ONE keys.set instead of
			// N (PR #451 CodeRabbit quick-win). For SQL-backed stores this
			// collapses N round-trips + N lock acquisitions into 1 and gives
			// the batch atomic semantics. Same swallow contract as before —
			// keystore may be destroyed concurrently with close, that's fine.
			const deletions: Record<number, null> = {}
			for (const [keyId, timer] of pendingPreKeyDeletions) {
				clearTimeout(timer)
				deletions[Number(keyId)] = null
			}

			if (Object.keys(deletions).length > 0) {
				await transactionalKeys
					.runOutsideTransaction(() => Promise.resolve().then(() => keys.set({ 'pre-key': deletions })))
					.catch(error => {
						logger?.warn({ error, count: Object.keys(deletions).length }, 'failed to flush consumed prekeys')
					})
			}

			pendingPreKeyDeletions.clear()
		},
		loadSession: async (id: string, preResolved = false) => {
			try {
				const wireJid = preResolved ? id : await resolveLIDSignalAddress(id)
				const { [wireJid]: sess } = await keys.get('session', [wireJid])

				if (sess) {
					return libsignal.SessionRecord.deserialize(sess)
				}
			} catch (e) {
				// Audit SILENT-003 — antes `return null` silencioso engolia
				// corrupção de session record, falhas em resolveLIDSignalAddress,
				// erros de deserialize. Tudo virava "sessão ausente" → Signal
				// recriava sessão silenciosamente → Bad MAC no destinatário.
				// `warn` permite diagnosticar quando essa classe de falha
				// dispara recriação de sessão indesejada.
				logger?.warn({ id, err: (e as Error)?.message }, 'loadSession failed, treating as missing')
				return null
			}

			return null
		},
		storeSession: async (id: string, session: libsignal.SessionRecord, preResolved = false) => {
			const wireJid = preResolved ? id : await resolveLIDSignalAddress(id)
			await keys.set({ session: { [wireJid]: session.serialize() } })
		},
		/**
		 * Trust check called by libsignal on every encrypt / decrypt /
		 * initOutgoing. Returning `false` would throw "Untrusted identity"
		 * at the native level and HARD-BLOCK the operation.
		 *
		 * audit SIG-A2 — earlier this was `return true` unconditionally,
		 * which is fine as a TOFU rule (trust on first use) but leaves zero
		 * audit trail when a known peer's identity actually changes — and
		 * SIG-A1 (the dead `extractIdentityFromPkmsg`) meant the upstream
		 * `identity.changed` event never fired either. With SIG-A1 fixed,
		 * we now have a working identity-change signal in `saveIdentity`.
		 *
		 * Strategy here: still TRUST (return true) to avoid breakage when a
		 * peer legitimately reinstalls WhatsApp, but log a WARN on key
		 * divergence so an operator can correlate it with abuse signals.
		 * A future PR can promote this to a configurable strict-mode that
		 * REJECTS unknown changes for high-security deployments.
		 */
		isTrustedIdentity: (id: string, identityKey: Uint8Array): boolean => {
			// libsignal's `isTrustedIdentity` is a SYNC predicate (it's called
			// from native code paths that don't await). We therefore can't
			// reach `keys.get('identity-key', ...)` here — that's async.
			// The next-best signal is the in-memory LRU populated by
			// `loadIdentityKey` / `saveIdentity`. A cache hit lets us log a
			// WARN when the wire's identity diverges from what we knew last;
			// a miss falls through to the TOFU default (trust). A future PR
			// can promote this to strict-mode rejection when the WARN fires.
			try {
				// `saveIdentity` AND `loadIdentityKey` both populate the cache
				// under BOTH the raw `id` AND the resolved `wireJid` spelling
				// (after the audit-thread-11 fix). So a single get(id) lookup
				// catches every entry written through either path.
				const cached = identityKeyCache.get(id)
				if (identityKey?.length === cached?.length) {
					let diverged = false
					for (let i = 0; i < cached.length; i++) {
						if (cached[i] !== identityKey[i]) {
							diverged = true
							break
						}
					}

					if (diverged) {
						logger?.warn(
							{
								id,
								oldFingerprint: generateKeyFingerprint(cached),
								newFingerprint: generateKeyFingerprint(identityKey)
							},
							'isTrustedIdentity: peer identity key CHANGED (still trusted — TOFU). Audit correlation: SIG-A2'
						)
					}
				}
			} catch (err) {
				logger?.debug({ err, id }, 'isTrustedIdentity: cache check failed')
			}

			return true
		},
		loadPreKey: async (id: number | string) => {
			const keyId = id.toString()
			const { [keyId]: key } = await keys.get('pre-key', [keyId])
			if (key) {
				return {
					privKey: Buffer.from(key.private),
					pubKey: Buffer.from(key.public)
				}
			}
		},
		removePreKey: (id: number) => {
			const scheduleDeletion = () => {
				const keyId = id.toString()
				const existing = pendingPreKeyDeletions.get(keyId)
				if (existing) clearTimeout(existing)

				const timer = setTimeout(() => {
					pendingPreKeyDeletions.delete(keyId)
					void transactionalKeys
						.runOutsideTransaction(() => Promise.resolve().then(() => keys.set({ 'pre-key': { [id]: null } })))
						.catch(error => {
							logger?.warn({ error, keyId }, 'failed to delete consumed prekey')
						})
				}, PREKEY_GRACE_PERIOD_MS)
				if (typeof timer.unref === 'function') timer.unref()
				pendingPreKeyDeletions.set(keyId, timer)
			}

			// libsignal calls removePreKey before the journal callback. Scheduling
			// only after commit keeps abort/close from deleting an unused prekey.
			if (transactionalKeys.isInTransaction()) transactionalKeys.afterCommit(scheduleDeletion)
			else scheduleDeletion()
		},
		loadSignedPreKey: () => {
			const key = creds.signedPreKey
			return {
				privKey: Buffer.from(key.keyPair.private),
				pubKey: Buffer.from(key.keyPair.public)
			}
		},
		loadSenderKey: async (senderKeyName: SenderKeyName) => {
			const keyId = senderKeyName.toString()
			const { [keyId]: key } = await keys.get('sender-key', [keyId])
			if (key) {
				return SenderKeyRecord.deserialize(key)
			}

			return new SenderKeyRecord()
		},
		storeSenderKey: async (senderKeyName: SenderKeyName, key: SenderKeyRecord) => {
			const keyId = senderKeyName.toString()
			const serialized = JSON.stringify(key.serialize())
			await keys.set({ 'sender-key': { [keyId]: Buffer.from(serialized, 'utf-8') } })
		},
		getOurRegistrationId: () => creds.registrationId,
		getOurIdentity: () => {
			const { signedIdentityKey } = creds
			return {
				privKey: Buffer.from(signedIdentityKey.private),
				pubKey: Buffer.from(generateSignalPubKey(signedIdentityKey.public))
			}
		},

		// ============================================
		// Identity Key Management (NEW)
		// ============================================

		/**
		 * Load identity key for a contact from cache or storage
		 */
		loadIdentityKey: async (id: string): Promise<Uint8Array | undefined> => {
			const timer = metrics.signalIdentityKeyOperations?.startTimer({ operation: 'load' })

			try {
				const wireJid = await resolveLIDSignalAddress(id)

				// Check cache first. (audit P2-SIG-02 TODO: the LRU lives
				// OUTSIDE the per-record `transactWith` lock. A concurrent
				// `saveIdentity` for the same wireJid can populate the cache
				// with the in-flight new value before the storage write
				// commits — a torn read window for the duration of the
				// transaction. The cache should be invalidated under the same
				// `records: [{type:'identity-key', id:wireJid}]` lock or moved
				// inside the transaction. Documenting; out of scope for the
				// current PR because it requires reworking the cache's
				// lifecycle and the surrounding metrics, not a one-line fix.)
				const cached = identityKeyCache.get(wireJid)
				if (cached) {
					metrics.signalIdentityKeyCacheHits?.inc()
					return cached
				}

				metrics.signalIdentityKeyCacheMisses?.inc()

				// Load from storage. (audit P2-SIG-03) `saveIdentity` writes
				// the key under BOTH the resolved `wireJid` AND the original
				// `id` so a future lookup via either spelling finds it. The
				// reverse used to only read via wireJid — meaning if the
				// PN→LID mapping was deleted between save and load, the
				// stored key under the PN was invisible. We fall back to the
				// original id when wireJid lookup misses, matching the dual
				// write.
				const lookupKeys = wireJid !== id ? [wireJid, id] : [wireJid]
				const stored = await keys.get('identity-key', lookupKeys)
				const key = stored[wireJid] ?? stored[id]

				if (key) {
					// Populate cache under BOTH spellings — matches the dual
					// write in `saveIdentity`. Earlier this only cached the
					// resolved `wireJid`, leaving `isTrustedIdentity(id)`'s
					// sync cache lookup with a miss when called with the raw
					// `id` before any save had happened. (audit thread 11)
					identityKeyCache.set(wireJid, key)
					if (wireJid !== id) {
						identityKeyCache.set(id, key)
					}

					return key
				}

				return undefined
			} finally {
				timer?.()
			}
		},

		/**
		 * Save identity key for a contact with change detection
		 * Implements Trust On First Use (TOFU) and emits events on changes
		 *
		 * Stage 3 (upstream #2573 H3 local): the read+compare+write below is
		 * now wrapped in `transactWith({ records: [session, identity-key] })`
		 * so the whole sequence is atomic w.r.t. concurrent decrypts /
		 * identity-saves for the same `wireJid`. Re-entry is safe: when
		 * called from inside `decryptMessage`'s outer transactWith (which
		 * already holds these same record locks), `transactWith` detects the
		 * locks in `existing.heldLocks` and bypasses re-acquisition.
		 */
		saveIdentity: async (id: string, identityKey: Uint8Array, preResolved = false): Promise<IdentitySaveResult> => {
			const timer = metrics.signalIdentityKeyOperations?.startTimer({ operation: 'save' })

			try {
				// PR #459 Copilot round-3: keep ALL awaits that can throw inside
				// the try block so the Prometheus timer is always closed in
				// `finally`. Previously `resolveLIDSignalAddress` and its inner
				// `lidMapping.getLIDForPN` ran before the try — a throw there
				// would leak the timer.
				const wireJid = preResolved ? id : await resolveLIDSignalAddress(id)
				const parsedKeys = keys as SignalKeyStoreWithRecordTransaction

				const records: RecordRef[] = [
					{ type: 'session', id: wireJid },
					{ type: 'identity-key', id: wireJid }
				]

				return await parsedKeys.transactWith({ records }, async () => {
					const currentFingerprint = generateKeyFingerprint(identityKey)

					// Load existing key (from cache or storage)
					const { [wireJid]: existingKey } = await keys.get('identity-key', [wireJid])

					// Check if keys match
					const keysMatch =
						existingKey?.length === identityKey.length && existingKey.every((byte, i) => byte === identityKey[i])

					if (existingKey && !keysMatch) {
						// IDENTITY KEY CHANGED - contact reinstalled WhatsApp or switched devices
						const previousFingerprint = generateKeyFingerprint(existingKey)

						// Delete old session and save new identity key atomically.
						// Store identity in BOTH LID and PN addresses (WABA stores in both
						// recipient_account_type=0 and type=1 with CONFLICT_REPLACE).
						const identityUpdates: Record<string, Uint8Array> = { [wireJid]: identityKey }
						if (wireJid !== id) {
							identityUpdates[id] = identityKey
						}

						await keys.set({
							session: { [wireJid]: null },
							'identity-key': identityUpdates
						})

						// Update cache for both addresses
						identityKeyCache.set(wireJid, identityKey)
						if (wireJid !== id) {
							identityKeyCache.set(id, identityKey)
						}

						// Record metrics
						metrics.signalIdentityChanges?.inc({ type: 'changed' })

						// Emit event for application to notify user
						if (ev) {
							ev.emit('identity.changed', {
								jid: wireJid,
								previousKeyFingerprint: previousFingerprint,
								newKeyFingerprint: currentFingerprint,
								timestamp: Date.now(),
								isNewContact: false
							})
						}

						logger?.warn(
							{
								event: 'identity_key_changed',
								jid: wireJid,
								previousFingerprint,
								newFingerprint: currentFingerprint
							},
							'Contact identity key changed - security code changed'
						)

						return {
							changed: true,
							isNew: false,
							previousFingerprint,
							currentFingerprint
						}
					}

					if (!existingKey) {
						// NEW CONTACT - Trust On First Use (TOFU)
						// Store in both LID and PN addresses (aligned with WABA dual identity storage)
						const identityUpdates: Record<string, Uint8Array> = { [wireJid]: identityKey }
						if (wireJid !== id) {
							identityUpdates[id] = identityKey
						}

						await keys.set({ 'identity-key': identityUpdates })

						// Update cache for both addresses
						identityKeyCache.set(wireJid, identityKey)
						if (wireJid !== id) {
							identityKeyCache.set(id, identityKey)
						}

						// Record metrics
						metrics.signalIdentityChanges?.inc({ type: 'new' })

						// Emit event for new contact
						if (ev) {
							ev.emit('identity.changed', {
								jid: wireJid,
								previousKeyFingerprint: null,
								newKeyFingerprint: currentFingerprint,
								timestamp: Date.now(),
								isNewContact: true
							})
						}

						return {
							changed: false,
							isNew: true,
							currentFingerprint
						}
					}

					// Key unchanged
					return {
						changed: false,
						isNew: false,
						currentFingerprint
					}
				})
			} finally {
				timer?.()
			}
		}
	}
}
