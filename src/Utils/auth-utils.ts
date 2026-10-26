import NodeCache from '@cacheable/node-cache'
import { Boom } from '@hapi/boom'
import { AsyncLocalStorage } from 'async_hooks'
import { Mutex } from 'async-mutex'
import { randomBytes } from 'crypto'
import { DEFAULT_CACHE_MAX_KEYS, DEFAULT_CACHE_TTLS } from '../Defaults'
import type {
	AuthenticationCreds,
	CacheStore,
	RecordRef,
	SignalDataSet,
	SignalDataTypeMap,
	SignalKeyStore,
	SignalKeyStoreWithRecordTransaction,
	SignalKeyWriteOptions,
	TransactionCapabilityOptions,
	TransactionScope
} from '../Types'
import { safeCacheSet as sharedSafeCacheSet } from './cache-utils'
import { Curve, signedKeyPair } from './crypto'
import { BufferJSON, delay, generateRegistrationId } from './generics'
import type { InboundDecryptJournalEntry } from './inbound-decrypt-journal'
import { makeLockManager } from './lock-manager'
import type { ILogger } from './logger'
import { PreKeyManager } from './pre-key-manager'
import { isExpectedSocketTeardownError } from './socket-teardown'

/**
 * Transaction context stored in AsyncLocalStorage.
 *
 * Stage 2 (upstream #2572) additions:
 * - `heldLocks` tracks every `${namespace}\0${id}` lock acquired in the outer
 *   scope (synthetic `__legacy__` namespace for the deprecated
 *   `transaction(work, key)` API, record-typed namespaces for `transactWith`).
 *   Inner calls consult this map to skip re-acquisition of a lock already held
 *   by the same async context — preserves re-entry safety while closing the
 *   H0 bypass for genuinely new lock keys.
 * - `sealed` set after `work()` resolves; further writes from detached async
 *   (setImmediate, process.nextTick, unawaited promises) become no-ops with
 *   a structured warn instead of silently mutating already-committed state
 *   (M5 hardening).
 *
 * PR #457 round-1 (cubic P1 defensive): heldLocks is a Map<key, refcount>
 * rather than a Set. Refcount semantics matter under parallel nested calls
 * that share the same AsyncLocalStorage context — Set's "single entry" model
 * lets the first finally() delete a key still in use by a sibling branch.
 * Refcount-aware delete only removes the entry when count drops to zero, so
 * a sibling that observed the held lock continues to see it until ITS own
 * acquisition releases.
 *
 * Not triggered by current InfiniteAPI code (libsignal calls are sequential,
 * no Promise.all of transactWith inside same outer ctx). Defensive guard for
 * future code paths that might do parallel branches.
 */
interface TransactionContext {
	cache: SignalDataSet
	mutations: SignalDataSet
	journalEntries: InboundDecryptJournalEntry[]
	dbQueries: number
	heldLocks: Map<string, number>
	sealed: boolean
	afterCommitCallbacks: Array<() => void | Promise<void>>
	/** The store's clear generation when the transaction began (see {@link SignalKeyStore.clearGeneration}). */
	clearGeneration: number | undefined
	/** Records this transaction handed off when a nested scope released their lock (see `handOffRecord`). */
	handedOff: Set<string>
	/** Handed-off records a later commit already wrote: this transaction's commit leaves them out. */
	superseded: Set<string>
}

/** Increment refcount for a lock key. Returns the new count. */
const heldLocksAcquire = (heldLocks: Map<string, number>, lockKey: string): number => {
	const next = (heldLocks.get(lockKey) ?? 0) + 1
	heldLocks.set(lockKey, next)
	return next
}

/** Decrement refcount, removing the entry when it drops to zero. */
const heldLocksRelease = (heldLocks: Map<string, number>, lockKey: string): void => {
	const cur = heldLocks.get(lockKey)
	if (cur === undefined) return
	if (cur <= 1) {
		heldLocks.delete(lockKey)
	} else {
		heldLocks.set(lockKey, cur - 1)
	}
}

/**
 * Synthetic namespace for the deprecated legacy `transaction(work, key)` API.
 * `__legacy__` is reserved — no real {@link SignalDataType} can collide with it.
 */
const LEGACY_NAMESPACE = '__legacy__'

/**
 * Build the canonical heldLocks key. Uses `\0` (NUL) separator so a namespace
 * or id containing a space can't collide (e.g. `{namespace:'session', id:'a b'}`
 * vs `{namespace:'session a', id:'b'}` both produce `'session a b'` with a
 * space separator, letting the inner-scope re-entry check bypass acquisition
 * for a record that isn't really held). NUL cannot appear in a valid
 * {@link SignalDataType} or in our synthetic namespaces, so the encoding is
 * one-to-one (Stage 2 CodeRabbit round 2 P1 fix).
 */
const lockKeyForRef = (namespace: string, id: string): string => `${namespace}\0${id}`
const lockKeyForRecord = (r: RecordRef): string => lockKeyForRef(r.type, r.id)

/** One type's bucket of a {@link SignalDataSet}, indexed by a runtime type name. */
const typeBucket = (set: SignalDataSet, type: string) =>
	(set as { [type: string]: { [id: string]: unknown } | undefined })[type]

/** Whether `set` stages a value (or a deletion) for the record. */
const hasStaged = (set: SignalDataSet, type: string, id: string) => {
	const bucket = typeBucket(set, type)
	return !!bucket && Object.prototype.hasOwnProperty.call(bucket, id)
}

/**
 * Thrown before anything is written when a SQLite auth adapter's connection
 * cannot make an atomic inbound journal commit crash-atomic and durable: its
 * `journal_mode` has no crash recovery (MEMORY on a database file, or OFF), or
 * `synchronous` did not rise to FULL. It is a property of the connection, the
 * same on every attempt, so it is not retried: {@link addTransactionCapability}
 * and the decrypt retry pass it on at once.
 *
 * `keys.inboundDecryptPersistence.commit` of `useSqliteAuthState` and
 * `useMultiDbSqliteAuthState` throws it. `makeSocket` throws it too, before
 * connecting, when the socket would use the atomic journal (explicitly or by
 * default) and the connection's journal mode already has no crash recovery. A
 * refusal while receiving leaves the stanza unconfirmed: it is NACKed (500) for
 * the server to redeliver. Use a journal mode with crash recovery (WAL, the
 * default; DELETE, TRUNCATE or PERSIST), or `inboundDecryptJournalMode: 'ordered'`.
 *
 * Defined here, with the commit retry that recognizes it: the adapters already
 * import this module.
 */
export class InboundDecryptDurabilityError extends Error {
	readonly code = 'ERR_INBOUND_DECRYPT_DURABILITY'

	constructor(
		/** What the connection lacks. */
		readonly requirement: 'journal_mode' | 'synchronous',
		/** The connection's journal mode when `requirement` is `'journal_mode'`. */
		readonly journalMode?: string
	) {
		super(
			requirement === 'journal_mode'
				? 'atomic inbound journal requires a journal_mode with crash recovery (wal, delete, truncate or persist); ' +
						`the connection uses '${journalMode}'. Use one of those modes, or inboundDecryptJournalMode: 'ordered'`
				: 'atomic inbound journal requires synchronous=FULL, and the level did not take effect on this connection'
		)
		this.name = 'InboundDecryptDurabilityError'
	}
}

/**
 * Thrown, before anything is written, by the commit write of a transaction that began before
 * `keys.clear()` of a store reporting {@link SignalKeyStore.clearGeneration} (both SQLite auth
 * adapters): the Signal state and journal rows it staged belong to the cleared keys. Not retried,
 * since the generation never returns. A receive refused this way leaves its stanza unconfirmed.
 */
export class AuthKeysClearedError extends Error {
	readonly code = 'ERR_AUTH_KEYS_CLEARED'

	constructor(
		/** The store's clear generation when the transaction began. */
		readonly expectedGeneration: number,
		/** The store's clear generation when the write was attempted. */
		readonly currentGeneration: number
	) {
		super('auth keys were cleared after this transaction began; its staged Signal state and journal were not written')
		this.name = 'AuthKeysClearedError'
	}
}

/** Refuses a commit write staged under an earlier clear generation (see {@link AuthKeysClearedError}). */
export const assertClearGeneration = (options: SignalKeyWriteOptions | undefined, currentGeneration: number) => {
	const expected = options?.clearGeneration
	if (expected !== undefined && expected !== currentGeneration)
		throw new AuthKeysClearedError(expected, currentGeneration)
}

/**
 * Adds caching capability to a SignalKeyStore
 * @param store the store to add caching to
 * @param logger to log trace events
 * @param _cache cache store to use
 */
export function makeCacheableSignalKeyStore(
	store: SignalKeyStore,
	logger?: ILogger,
	_cache?: CacheStore
): SignalKeyStore {
	const cache =
		_cache ||
		new NodeCache<SignalDataTypeMap[keyof SignalDataTypeMap]>({
			stdTTL: DEFAULT_CACHE_TTLS.SIGNAL_STORE, // 5 minutes
			useClones: false,
			deleteOnExpire: true,
			// Audit memory MEM-006 — sem `maxKeys`, NodeCache aceita entries
			// ilimitadas até o TTL (5min) expirar. Em history sync inicial
			// com milhares de chaves Signal (pre-keys, sessions, sender-keys),
			// o cache cresce livremente durante a janela e fragmenta o V8
			// heap — RSS pós-sync não retorna ao baseline. `maxKeys: 10_000`
			// é consistente com `DEFAULT_CACHE_MAX_KEYS.SIGNAL_STORE` usado
			// nos LRUCache equivalentes do fork.
			maxKeys: DEFAULT_CACHE_MAX_KEYS.SIGNAL_STORE
		})

	// Mutex retained to serialize `clear()` against itself ONLY. Port of
	// upstream PR #2593 (`perf(auth): remove global mutex from cacheable
	// signal key store`) adapted for our fork:
	//
	//   - get() and set() no longer serialize through this mutex. Upstream's
	//     argument holds: the cache is a read-through / write-through layer
	//     and the durable store IS the source of truth. The worst a race can
	//     do is trigger a redundant `store.get` for the same missing id
	//     (idempotent) or have two writers repopulate the same entry with the
	//     same value. Serializing every signal key access through one lock
	//     created contention on hot paths (decrypt fan-out, group sender
	//     keys, pre-key reads) for no correctness benefit.
	//
	//   - Read-modify-write that genuinely requires serialization (pre-key
	//     consumption, transactional batches) is handled by
	//     `addTransactionCapability` below using `makeLockManager()`
	//     per-record locks — already in our tree as the Stage 1 (upstream
	//     #2571) port. The previously-stale note on `set()` claiming
	//     "Stage 1 not yet ported" was out of date and has been removed.
	//
	//   - `clear()` still acquires this mutex, but the scope of that
	//     protection is narrow: it ONLY serializes `clear()` against another
	//     concurrent `clear()`. It does NOT exclude `get()`/`set()` because
	//     those no longer acquire the mutex — i.e. a concurrent set() CAN
	//     interleave between `cache.flushAll()` and `store.clear?.()` here.
	//     That race is the same one upstream PR #2593 accepts by removing
	//     the mutex entirely. We keep it for the cheaper guarantee:
	//     `clear()` callers (destroy, disconnect) shouldn't double-fire and
	//     undo each other's `store.clear?.()` half-way through a flushAll.
	//     The benefit is modest; the cost (contention against the rare
	//     clear() path) is near-zero, so the mutex stays as a defensive
	//     scaffold against double-clear interleaving — not as a barrier
	//     against concurrent get/set.
	//
	// The other invariants this file depends on are unchanged and do NOT
	// rely on a global lock:
	//
	//   - H6 closure (#2574 port): set() awaits `store.set` BEFORE touching
	//     the cache. If store throws, the cache stays untouched. Ordering is
	//     local to each set() call.
	//   - Stage 5 null tombstone (#2575 port): null values are evicted in
	//     set() and filtered as miss in get(). Pure per-call logic.
	//   - safeCacheSet (BOT-001): swallows ECACHEFULL with debug log so
	//     cache saturation never propagates as a fake store failure.
	const cacheMutex = new Mutex()

	// When the store reports clear generations, entries are keyed by the generation they were read
	// or committed under (generation 0 keeps the plain key), so nothing cached before a `clear()` of
	// the store (also one that bypassed this wrapper) is served after it. Older entries are flushed,
	// best-effort, once a change of generation is seen; correctness does not depend on that flush.
	const clearGeneration = store.clearGeneration ? () => store.clearGeneration!() : undefined
	let seenGeneration = clearGeneration?.()
	const followClears = async (): Promise<number | undefined> => {
		const generation = clearGeneration?.()
		if (generation !== seenGeneration) {
			seenGeneration = generation
			try {
				await cache.flushAll()
			} catch (err) {
				logger?.warn({ err }, 'signal key cache flush after a store clear failed; older entries stay unreachable')
			}
		}

		return generation
	}

	function getUniqueId(type: string, id: string, generation = clearGeneration?.()) {
		return generation ? `${generation}:${type}.${id}` : `${type}.${id}`
	}

	/**
	 * Audit BOT-001 — `@cacheable/node-cache` default export (`NodeCache`,
	 * versão síncrona) LANÇA `Cache max keys amount exceeded` (linha 278 do
	 * dist) quando `store.size >= maxKeys`. NÃO é eviction LRU como o
	 * `lru-cache` v11. Sem este wrapper, o throw propaga pra dentro do
	 * caller de `signalStore.get()`/`set()` mesmo o durable store já ter
	 * persistido com sucesso — Signal interpreta como falha de read/write
	 * e mensagens param de ser entregues em sessões com >10k Signal keys
	 * distintas dentro da janela de TTL (history sync inicial de conta
	 * business). Tornar o cache write best-effort: durable store é a
	 * fonte de verdade; cache miss no próximo read recupera natural.
	 */
	// PR #490 review (Cubic P3): delegate to the shared `safeCacheSet` in
	// `cache-utils.ts` instead of carrying a divergent local copy. Wrapper
	// preserves the original signature (just `key` + `value`) so the 2
	// callsites below don't have to thread `cache`, `logger`, and the
	// context label every time.
	async function safeCacheSet(key: string, value: SignalDataTypeMap[keyof SignalDataTypeMap]) {
		await sharedSafeCacheSet(cache, key, value, logger, 'signalCache')
	}

	let cacheDisabled = false
	const publish = async (data: SignalDataSet, generation: number | undefined) => {
		for (const type in data) {
			for (const id in data[type as keyof SignalDataTypeMap]) {
				const value = data[type as keyof SignalDataTypeMap]![id]
				const key = getUniqueId(type, id, generation)
				await cache.del(key)
				if (value !== null && value !== undefined) await cache.set(key, value)
			}
		}
	}

	return {
		inboundDecryptPersistence: store.inboundDecryptPersistence
			? {
					journal: store.inboundDecryptPersistence.journal,
					...(store.inboundDecryptPersistence.assertCrashRecoverable && {
						assertCrashRecoverable: () => store.inboundDecryptPersistence!.assertCrashRecoverable!()
					}),
					commit: async (data, entries, options) => {
						const generation = options?.clearGeneration ?? (await followClears())
						await store.inboundDecryptPersistence!.commit(data, entries, options)
						// Failure cannot cause a recommit or expose an old cached ratchet.
						try {
							await publish(data, generation)
						} catch (err) {
							cacheDisabled = true
							logger?.warn({ err }, 'journal commit cache publication failed; wrapper cache disabled')
						}
					}
				}
			: undefined,
		trustedContactTokens: store.trustedContactTokens
			? {
					authoritative: true,
					listIncoming: () => store.trustedContactTokens!.listIncoming(),
					listSent: () => store.trustedContactTokens!.listSent(),
					compareAndPrune: async (jid, expectedTimestamp, expectedToken) => {
						const pruned = await store.trustedContactTokens!.compareAndPrune(jid, expectedTimestamp, expectedToken)
						if (pruned) await cache.del(getUniqueId('tctoken', jid))
						return pruned
					},
					compareAndPruneSent: async (jid, expectedTimestamp) => {
						const pruned = await store.trustedContactTokens!.compareAndPruneSent(jid, expectedTimestamp)
						if (pruned) await cache.del(getUniqueId('tctoken', jid))
						return pruned
					}
				}
			: undefined,
		prekeyUploads: store.prekeyUploads,
		...(clearGeneration && { clearGeneration }),
		async get(type, ids) {
			if (cacheDisabled) return store.get(type, ids)
			const generation = await followClears()
			const data: { [_: string]: SignalDataTypeMap[typeof type] } = {}
			const idsToFetch: string[] = []

			for (const id of ids) {
				const item = cacheDisabled
					? undefined
					: await cache.get<SignalDataTypeMap[typeof type] | null>(getUniqueId(type, id, generation))
				// Stage 5 null tombstone fix (adapted from upstream #2575):
				// `null` is the SignalDataSet delete sentinel. A cached `null`
				// must be treated as a miss — `get` returns "absent" by
				// omitting the id, not "present with value null". Without
				// this filter, libsignal would observe tombstones.
				if (typeof item !== 'undefined' && item !== null) {
					data[id] = item as SignalDataTypeMap[typeof type]
				} else {
					idsToFetch.push(id)
				}
			}

			if (idsToFetch.length) {
				logger?.trace({ items: idsToFetch.length }, 'loading from store')
				const fetched = await store.get(type, idsToFetch)
				for (const id of idsToFetch) {
					const item = fetched[id]
					// Treat null/undefined uniformly — only populate `data` and the
					// cache when there's a real value. Caching `null` would
					// re-introduce the tombstone-as-cache-hit bug for the next
					// reader within TTL.
					if (item !== null && item !== undefined) {
						data[id] = item
						// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
						await safeCacheSet(getUniqueId(type, id, generation), item as SignalDataTypeMap[keyof SignalDataTypeMap])
					}
				}
			}

			return data
		},
		async set(data, options) {
			// H6 closure (adapted from upstream #2574):
			// Durable write FIRST; cache update only after success. If `store.set`
			// throws, the cache stays untouched and subsequent `get` reads return
			// the previous committed value (or fall back to the store), never an
			// unpersisted one that would linger until TTL expiry.
			//
			// The store-first ordering is local to this call and does NOT need a
			// global mutex to hold: a concurrent set() for a DIFFERENT key/type
			// is unaffected (cache is per-key), and concurrent sets to the SAME
			// key are serialized by `addTransactionCapability`'s per-record
			// `LockManager` whenever they originate inside a transaction (which
			// libsignal's pre-key / session / sender-key writes always do).
			const generation = options?.clearGeneration ?? (await followClears())
			await store.set(data, options)

			let keys = 0
			for (const type in data) {
				for (const id in data[type as keyof SignalDataTypeMap]) {
					const value = data[type as keyof SignalDataTypeMap]![id]
					// Stage 5 null tombstone fix (adapted from upstream #2575):
					// `null` is the delete sentinel — evict rather than caching
					// `null`. Otherwise the read path (post-tombstone filter)
					// would treat the slot as a cache hit and short-circuit the
					// store lookup, masking later writes from sibling adapters
					// until TTL expiry.
					if (value === null || value === undefined) {
						await cache.del(getUniqueId(type, id, generation))
					} else {
						await safeCacheSet(getUniqueId(type, id, generation), value)
					}

					keys += 1
				}
			}

			logger?.trace({ keys }, 'updated cache')
		},
		async clear() {
			// Deliberate deviation from upstream PR #2593: `clear()` continues
			// to acquire `cacheMutex`. The lock here ONLY serializes `clear()`
			// against another concurrent `clear()` — it does NOT exclude
			// `get()`/`set()` (those no longer acquire the mutex, so they may
			// still interleave between `cache.flushAll()` and `store.clear?.()`
			// below). That get/set interleaving race is the same one upstream
			// accepts. The benefit we keep is narrower: when two `clear()`
			// callers fire concurrently (destroy + disconnect overlap, for
			// example), one must complete its full flushAll + store.clear?.()
			// pair before the other starts, so the second clear doesn't observe
			// a half-flushed cache or double-call the store's clear method.
			// `clear()` is invoked only on lifecycle teardown — the contention
			// cost of this narrow lock is essentially zero.
			return cacheMutex.runExclusive(async () => {
				await cache.flushAll()
				await store.clear?.()
			})
		},
		// Stage 1 (upstream #2571): enumeration cannot be satisfied from the sparse
		// in-memory cache — pass through to the underlying store. Bypasses the cache
		// mutex deliberately: a long-running enumeration must not block point
		// reads/writes for the duration of a full-store walk.
		...(store.list
			? {
					list: <T extends keyof SignalDataTypeMap>(type: T) => store.list!(type)
				}
			: {}),
		...(store.listIds
			? {
					listIds: <T extends keyof SignalDataTypeMap>(type: T) => store.listIds!(type)
				}
			: {})
	}
}

/**
 * Adds DB-like transaction capability to the SignalKeyStore
 * Uses AsyncLocalStorage for automatic context management
 * @param state the key store to apply this capability to
 * @param logger logger to log events
 * @returns SignalKeyStore with transaction capability
 */
export const addTransactionCapability = (
	state: SignalKeyStore,
	logger: ILogger,
	{ maxCommitRetries, delayBetweenTriesMs }: TransactionCapabilityOptions
): SignalKeyStoreWithRecordTransaction => {
	const txStorage = new AsyncLocalStorage<TransactionContext>()
	let txStorageDisabled = false

	// This AsyncLocalStorage belongs to one auth-key capability. Disable it only
	// after the last transaction has settled; a timed-out destroy() may leave a
	// transaction running, so its finally block completes the cleanup later.
	const disableTxStorageIfDrained = () => {
		if (txStorageDisabled || !destroyed || activeTransactions !== 0 || activeDirectWrites !== 0) return
		txStorage.disable()
		txStorageDisabled = true
	}

	/**
	 * Single canonical lock primitive (Stage 1 — upstream #2571). Replaces the
	 * previous bespoke `keyQueues` (Map<string, PQueue>) + `txMutexes` +
	 * `txMutexRefCounts` + `acquireTxMutexRef`/`releaseTxMutexRef` quartet.
	 * LockManager wraps `makeKeyedMutex` (which already does identity-checked
	 * refcount cleanup), so the M3 race the manual refcount missed is closed.
	 */
	const locks = makeLockManager()

	/**
	 * Records whose latest version is still uncommitted after their lock was released (F02).
	 *
	 * A nested record scope (each encrypt of a send, inside the send's outer transaction) releases
	 * its record lock when it returns, but the outer transaction writes the record only at its
	 * outermost commit. Until then the record's latest version exists only in that transaction's
	 * staged mutations, and the store still holds an older one. The scope hands the record off when
	 * it releases the lock: lock key -> the open transactions holding staged versions of it, oldest
	 * first, each one read from the one before it under the record lock. Then:
	 *
	 * - another transaction that reads the record reads the newest handed-off version, not the
	 *   stored one (`get`), so a receive builds on the send's advance instead of replacing it;
	 * - a commit that writes the record supersedes every older version: their transactions' commits
	 *   leave the record out instead of writing an older copy over newer state. A transaction that
	 *   did not hand the record off (a receive, a session delete) wrote the newest version, so it
	 *   supersedes them all; a newer handed-off version stays, for its own commit to write;
	 * - a scope that newly locks a record drops its transaction's copy unless that copy is the
	 *   newest version (`refreshLockedRecord`), so a read taken without the lock (the send's
	 *   session check before its encrypt) is not encrypted from and written back.
	 *
	 * No lock is held longer than before. The map is empty while no such transaction is open.
	 */
	const handedOffRecords = new Map<string, TransactionContext[]>()

	/** Removes `ctx` from a record's handed-off versions. */
	const dropHandedOff = (key: string, ctx: TransactionContext) => {
		const versions = handedOffRecords.get(key)
		const index = versions ? versions.indexOf(ctx) : -1
		if (index < 0) return
		versions!.splice(index, 1)
		if (!versions!.length) handedOffRecords.delete(key)
	}

	/**
	 * The transaction holding the newest handed-off version of a record. Versions no longer staged,
	 * or staged under an earlier clear generation, are dropped on the way.
	 */
	const newestHandedOff = (key: string, type: string, id: string): TransactionContext | undefined => {
		const versions = handedOffRecords.get(key)
		while (versions?.length) {
			const owner = versions[versions.length - 1]!
			if (hasStaged(owner.mutations, type, id) && owner.clearGeneration === state.clearGeneration?.()) return owner
			versions.pop()
			if (!versions.length) handedOffRecords.delete(key)
		}

		return undefined
	}

	/** Hands off a record a nested scope of `ctx` releases, when `ctx` has a staged write to it. */
	const handOffRecord = (ctx: TransactionContext, record: RecordRef) => {
		if (ctx.sealed || !hasStaged(ctx.mutations, record.type, record.id)) return
		const key = lockKeyForRecord(record)
		dropHandedOff(key, ctx)
		const versions = handedOffRecords.get(key)
		if (versions) versions.push(ctx)
		else handedOffRecords.set(key, [ctx])
		ctx.handedOff.add(key)
		ctx.superseded.delete(key)
	}

	/**
	 * Before a scope of `ctx` works under a record lock it just took: keeps `ctx`'s copy of the record
	 * only when it is the newest version (the newest handed off, or written by `ctx` without the lock
	 * while no version is handed off and none superseded it); otherwise drops it, so the scope reads
	 * the record again and a staged copy that a newer version replaced is not committed.
	 */
	const refreshLockedRecord = (ctx: TransactionContext, record: RecordRef) => {
		// A detached scope after the seal cannot write, and the commit may be reading the mutations.
		if (ctx.sealed) return
		const key = lockKeyForRecord(record)
		const newest = newestHandedOff(key, record.type, record.id)
		if (newest === ctx) return
		const staged = hasStaged(ctx.mutations, record.type, record.id)
		if (newest === undefined && staged && !ctx.superseded.has(key)) return
		delete typeBucket(ctx.cache, record.type)?.[record.id]
		if (staged) delete typeBucket(ctx.mutations, record.type)![record.id]
		dropHandedOff(key, ctx)
		ctx.superseded.delete(key)
	}

	/** Copies into `ctx`'s view the newest version of a record another open transaction handed off. */
	const readHandedOff = (ctx: TransactionContext, type: keyof SignalDataTypeMap, id: string): boolean => {
		const newest = newestHandedOff(lockKeyForRef(type, id), type, id)
		if (!newest || newest === ctx) return false
		typeBucket(ctx.cache, type)![id] = typeBucket(newest.mutations, type)![id]
		return true
	}

	/**
	 * After `ctx` wrote `written`: every handed-off version older than what it wrote is superseded
	 * (all of them when `ctx` did not hand the record off), and its own is durable.
	 */
	const settleHandedOffRecords = (ctx: TransactionContext, written: SignalDataSet) => {
		if (handedOffRecords.size === 0) return
		for (const type in written) {
			for (const id in written[type as keyof SignalDataTypeMap]) {
				const key = lockKeyForRef(type, id)
				const versions = handedOffRecords.get(key)
				if (!versions) continue
				const own = versions.indexOf(ctx)
				for (const owner of versions.splice(0, own < 0 ? versions.length : own + 1)) {
					if (owner !== ctx) owner.superseded.add(key)
				}

				if (!versions.length) handedOffRecords.delete(key)
			}
		}
	}

	/** At the end of an outermost transaction, committed or not: withdraws what it still hands off. */
	const withdrawHandedOffRecords = (ctx: TransactionContext) => {
		for (const key of ctx.handedOff) dropHandedOff(key, ctx)
	}

	/** The staged mutations to write: all of them, less the records a later commit superseded. */
	const unsupersededMutations = (ctx: TransactionContext): SignalDataSet | undefined => {
		if (ctx.superseded.size === 0) return ctx.mutations
		const mutations: SignalDataSet = {}
		let records = 0
		for (const type in ctx.mutations) {
			const bucket = typeBucket(ctx.mutations, type)!
			for (const id in bucket) {
				if (ctx.superseded.has(lockKeyForRef(type, id))) continue
				const target = typeBucket(mutations, type) ?? ((mutations as { [type: string]: object })[type] = {})
				;(target as { [id: string]: unknown })[id] = bucket[id]
				records++
			}
		}

		return records ? mutations : undefined
	}

	const newTransactionContext = (heldLocks: Map<string, number>): TransactionContext => ({
		cache: {},
		mutations: {},
		journalEntries: [],
		dbQueries: 0,
		heldLocks,
		sealed: false,
		afterCommitCallbacks: [],
		clearGeneration: state.clearGeneration?.(),
		handedOff: new Set(),
		superseded: new Set()
	})

	// Pre-key manager for specialized operations
	const preKeyManager = new PreKeyManager(state, logger)

	// Destroyed flag — InfiniteAPI defensive guard, preserved from pre-Stage-1.
	// Prevents new transactions from starting after `destroy()` is called.
	let destroyed = false

	/**
	 * Active-transaction counter (PR #453 CodeRabbit Major fix).
	 *
	 * Tracks how many `transaction(work, key)` invocations are currently
	 * past the destroyed-flag check and have not yet finished. `destroy()`
	 * waits for this to reach 0 before calling `preKeyManager.destroy()`,
	 * so an in-flight transaction never finds the prekey manager torn down
	 * under it.
	 *
	 * The counter races safely with `destroyed`: a new caller that races
	 * past `destroyed === false` will be observed by `destroy()` via this
	 * counter and waited for. Subsequent callers see `destroyed === true`
	 * and throw before incrementing.
	 */
	let activeTransactions = 0
	let activeDirectWrites = 0

	/**
	 * Check if currently in a transaction
	 */
	function isInTransaction(): boolean {
		return !!txStorage.getStore()
	}

	/**
	 * Commit transaction with retries.
	 *
	 * PR #453 CodeRabbit CRITICAL fix: acquire `__type__` locks for every
	 * mutation type before `state.set`. Without this, a tx commit raced
	 * against concurrent non-tx pre-key deletes — the non-tx path validated
	 * deletions against one snapshot while this commit landed on a different
	 * one, reopening the H2 atomicity hole for tx-vs-non-tx traffic.
	 *
	 * `LockManager.withLocks` sorts + dedupes the ref list so acquiring
	 * `[{__type__, sender-key}, {__type__, pre-key}]` and the symmetric
	 * `[{__type__, pre-key}, {__type__, sender-key}]` from two concurrent
	 * commits cannot deadlock.
	 *
	 * An {@link InboundDecryptDurabilityError} or {@link AuthKeysClearedError} is
	 * rethrown on the attempt that raised it, without a warn or a wait: every
	 * attempt is refused the same way, and the transaction's record locks stay
	 * held until this returns.
	 *
	 * Records a later commit superseded (see `handedOffRecords`) are left out,
	 * decided inside the per-type locks of each attempt, which every commit of
	 * those types takes.
	 */
	async function commitWithRetry(ctx: TransactionContext): Promise<void> {
		const entries = ctx.journalEntries
		if (Object.keys(ctx.mutations).length === 0 && entries.length === 0) {
			logger.trace('no mutations in transaction')
			return
		}

		const lockRefs = (Object.keys(ctx.mutations) as Array<keyof SignalDataTypeMap>).map(type => ({
			namespace: '__type__',
			id: type
		}))
		const options: SignalKeyWriteOptions | undefined =
			ctx.clearGeneration === undefined ? undefined : { clearGeneration: ctx.clearGeneration }

		logger.trace('committing transaction')

		for (let attempt = 0; attempt < maxCommitRetries; attempt++) {
			try {
				await locks.withLocks(lockRefs, async () => {
					const mutations = unsupersededMutations(ctx)
					if (entries.length) await state.inboundDecryptPersistence!.commit(mutations ?? {}, entries, options)
					else if (mutations) await state.set(mutations, options)
					if (mutations) settleHandedOffRecords(ctx, mutations)
				})
				logger.trace({ mutationCount: Object.keys(ctx.mutations).length }, 'committed transaction')
				return
			} catch (error) {
				if (error instanceof InboundDecryptDurabilityError || error instanceof AuthKeysClearedError) throw error
				const retriesLeft = maxCommitRetries - attempt - 1
				logger.warn(`failed to commit mutations, retries left=${retriesLeft}`)

				if (retriesLeft === 0) {
					throw error
				}

				await delay(delayBetweenTriesMs)
			}
		}
	}

	return {
		inboundDecryptPersistence: state.inboundDecryptPersistence,
		stageInboundDecrypt: state.inboundDecryptPersistence
			? entry => {
					const ctx = txStorage.getStore()
					if (!ctx || ctx.sealed) throw new Error('journal staging requires an active transaction')
					ctx.journalEntries.push({
						...entry,
						plaintext: new Uint8Array(entry.plaintext),
						stanza: entry.stanza
							? JSON.parse(JSON.stringify(entry.stanza, BufferJSON.replacer), BufferJSON.reviver)
							: undefined
					})
				}
			: undefined,
		trustedContactTokens: state.trustedContactTokens,
		prekeyUploads: state.prekeyUploads,
		get: async (type, ids) => {
			const ctx = txStorage.getStore()

			if (!ctx) {
				// No transaction - direct read without exclusive lock for concurrency
				return state.get(type, ids)
			}

			// In transaction - check cache first
			const cached = ctx.cache[type] || {}
			const missing = ids.filter(id => !(id in cached))

			if (missing.length > 0) {
				ctx.cache[type] = ctx.cache[type] || {}
				// A version another open transaction handed off is newer than the stored one.
				const fromStore = handedOffRecords.size ? missing.filter(id => !readHandedOff(ctx, type, id)) : missing
				if (fromStore.length > 0) {
					ctx.dbQueries++
					logger.trace({ type, count: fromStore.length }, 'fetching missing keys in transaction')

					// Per-type read serialization, same semantic as before but routed
					// through the canonical LockManager instead of a private mutex map.
					const fetched = await locks.withLock({ namespace: '__type__', id: type }, () => state.get(type, fromStore))

					// Update cache
					Object.assign(ctx.cache[type]!, fetched)
				}
			}

			// Return requested ids from cache
			const result: { [key: string]: SignalDataTypeMap[typeof type] } = {}
			for (const id of ids) {
				const value = ctx.cache[type]?.[id]
				if (value !== undefined && value !== null) {
					result[id] = value
				}
			}

			return result
		},

		set: async data => {
			const ctx = txStorage.getStore()

			if (!ctx) {
				// Once teardown starts, AsyncLocalStorage is eventually disabled.
				// Reject writes that arrive without an active transaction so a
				// detached callback cannot bypass lifecycle guards and mutate the
				// backing store after the capability has been destroyed.
				if (destroyed) {
					logger.warn({ types: Object.keys(data) }, 'transaction capability destroyed; ignoring detached write')
					return
				}

				// Direct writes are admitted work too: they can pass the guard and
				// then wait on a per-type lock while destroy() is starting. Count
				// them so teardown cannot disable the context or destroy the
				// pre-key manager underneath an admitted write.
				activeDirectWrites++
				try {
					// No transaction — hold one per-type lock across validate + write so
					// pre-key deletion validation reads the same store state that the
					// write will observe (H2 fix from upstream #2571). Previously
					// `validateDeletions()` and `state.set()` ran under separate queues,
					// allowing a concurrent writer to flip the existence state between
					// our read and our write.
					const types = Object.keys(data) as Array<keyof SignalDataTypeMap>
					await Promise.all(
						types.map(type =>
							locks.withLock({ namespace: '__type__', id: type }, async () => {
								if (type === 'pre-key') {
									await preKeyManager.validateDeletions(data, type)
								}

								// `validateDeletions` may have removed every entry from
								// the bucket (e.g. all targeted ids were already gone).
								// Skip the durable write in that case — no work to do,
								// and writing `{ 'pre-key': {} }` is a wasteful no-op
								// against the storage adapter.
								const bucket = data[type]
								if (!bucket || Object.keys(bucket).length === 0) return

								const typeData = { [type]: bucket } as SignalDataSet
								await state.set(typeData)
							})
						)
					)
				} finally {
					activeDirectWrites--
					disableTxStorageIfDrained()
				}

				return
			}

			// M5 hardening (Stage 2 — upstream #2572): detached async
			// (setImmediate, process.nextTick, unawaited promises) inherits
			// the AsyncLocalStorage context. After the outer work() resolves
			// the context is sealed; writes from such orphaned callbacks
			// become no-ops with a structured warn rather than silently
			// mutating already-committed state.
			if (ctx.sealed) {
				logger.warn({ types: Object.keys(data) }, 'transaction context is sealed; ignoring detached write (M5 guard)')
				return
			}

			// In transaction - update cache and mutations
			logger.trace({ types: Object.keys(data) }, 'caching in transaction')

			for (const key_ in data) {
				const key = key_ as keyof SignalDataTypeMap

				// Ensure structures exist (indexed by a union key, so write through
				// a type-erased view of the per-type buckets)
				const cacheByType = ctx.cache as { [type: string]: object | undefined }
				const mutationsByType = ctx.mutations as { [type: string]: object | undefined }
				cacheByType[key] = cacheByType[key] || {}
				mutationsByType[key] = mutationsByType[key] || {}

				// Special handling for pre-keys
				if (key === 'pre-key') {
					await preKeyManager.processOperations(data, key, ctx.cache, ctx.mutations, true)
				} else {
					// Normal key types
					Object.assign(ctx.cache[key]!, data[key])
					Object.assign(ctx.mutations[key]!, data[key])
					// A write after a supersede is a new version this transaction commits.
					if (ctx.superseded.size) {
						for (const id in data[key]) ctx.superseded.delete(lockKeyForRef(key, id))
					}
				}
			}
		},

		isInTransaction,

		runOutsideTransaction: <T>(work: () => Promise<T>): Promise<T> => txStorage.exit(work),

		afterCommit: work => {
			const ctx = txStorage.getStore()
			if (!ctx || ctx.sealed) {
				throw new Error('afterCommit must be registered inside an active transaction')
			}

			ctx.afterCommitCallbacks.push(work)
		},

		/**
		 * @deprecated Stage 2 (upstream #2572) — use `transactWith({ records }, work)`
		 * for record-scoped locking with deadlock-free multi-acquire. The legacy
		 * key-based API is preserved for back-compat but lacks the explicit scope
		 * and same-context re-entry semantics of `transactWith`.
		 *
		 * H0 closure: re-entering with a key not already held by the outer scope
		 * now acquires its own lock instead of silently sharing the outer's. Same-
		 * key nested calls still bypass (re-entry safety).
		 *
		 * Known limitation — cross-API nesting order (PR #457 CodeRabbit
		 * theoretical): mixing `transaction()` and `transactWith()` in opposite
		 * acquisition orders across two concurrent callers can theoretically
		 * deadlock (caller A holds legacy → wants record; caller B holds record
		 * → wants legacy). InfiniteAPI codebase enforces ONE direction in
		 * practice: legacy `transaction(meId)` is the OUTER tx (only used in
		 * messages-send and a few send-path callers), and `transactWith` is
		 * INNER (libsignal). No code path calls `transaction()` from inside a
		 * `transactWith()`. Documented here so future contributors don't
		 * introduce inverse nesting; if such a pattern is needed, add a
		 * canonical sort across namespaces or split the locks.
		 */
		transaction: async (work, key) => {
			const lockKey = lockKeyForRef(LEGACY_NAMESPACE, key)
			const existing = txStorage.getStore()

			// Re-entry on a lock the outer scope already holds: bypass to avoid
			// self-deadlock. Different keys, however, must acquire their own lock
			// (the H0 closure — the unconditional bypass was the bug).
			if (existing?.heldLocks.has(lockKey)) {
				// Same-ctx re-entry: refcount up, run work, refcount down.
				// Set-based code would have skipped both add/delete; refcount
				// Map needs both so a sibling branch that observed the held
				// lock keeps seeing it until its own decrement.
				logger.trace({ key }, 'reusing held legacy lock')
				heldLocksAcquire(existing.heldLocks, lockKey)
				try {
					return await work()
				} finally {
					heldLocksRelease(existing.heldLocks, lockKey)
				}
			}

			return locks.withLock({ namespace: LEGACY_NAMESPACE, id: key }, async () => {
				// CRITICAL (InfiniteAPI preservation, PR #453): check destroyed flag
				// INSIDE the lock to prevent race between `destroy()` and a concurrent
				// new transaction. Atomic check-and-execute: if we hold the lock, the
				// destroy() observer either already saw destroyed=true (this throws),
				// or hasn't run yet (we proceed, destroy() will wait via active counter).
				//
				// PR #457 round-2 (CodeRabbit Critical): only reject brand-new
				// TOP-LEVEL entries. If we're nested inside an outer tx that
				// passed the destroyed check at its own entry, draining must
				// let us finish — otherwise destroy() racing an outer tx
				// before it reaches an inner call would abort in-flight work
				// instead of draining it normally. `existing` (outer ctx)
				// presence means we're nested.
				if (destroyed && !existing) {
					throw new Error('Transaction capability destroyed - cannot initiate new transactions')
				}

				// PR #453 CodeRabbit Major fix: increment ACTIVE counter while
				// destroyed is still false. `destroy()` waits for this to reach 0
				// before tearing down preKeyManager.
				activeTransactions++

				if (existing) {
					// Nested under an outer transaction we're now properly locked
					// against. Share the outer's mutation accumulator so all writes
					// commit together at the outermost level.
					heldLocksAcquire(existing.heldLocks, lockKey)
					try {
						return await work()
					} finally {
						heldLocksRelease(existing.heldLocks, lockKey)
						activeTransactions--
						disableTxStorageIfDrained()
					}
				}

				const ctx = newTransactionContext(new Map([[lockKey, 1]]))

				logger.trace('entering transaction')
				let committed = false

				try {
					const result = await txStorage.run(ctx, work)
					ctx.sealed = true
					await commitWithRetry(ctx)
					committed = true
					for (const afterCommit of ctx.afterCommitCallbacks) await afterCommit()
					logger.trace({ dbQueries: ctx.dbQueries }, 'transaction completed')
					return result
				} catch (err) {
					ctx.sealed = true
					const message = committed
						? 'transaction post-commit callback failed; durable mutations remain committed'
						: 'transaction failed, rolling back'

					if (isExpectedSocketTeardownError(err)) {
						logger.debug({ err }, message)
					} else {
						logger.error({ err }, message)
					}

					throw err
				} finally {
					withdrawHandedOffRecords(ctx)
					activeTransactions--
					disableTxStorageIfDrained()
				}
			})
		},

		/**
		 * Stage 2 (upstream #2572) — record-scoped transaction API.
		 *
		 * Acquires locks on every `(type, id)` pair in `scope.records` via
		 * `LockManager.withLocks` (sorted+deduped — deadlock-free against
		 * concurrent overlapping scopes). On success, all mutations commit
		 * atomically in a single `state.set`. On throw, mutations are
		 * discarded (rollback).
		 *
		 * Re-entry: if the outer scope already holds some of the requested
		 * record locks, only the new ones are acquired (no self-deadlock,
		 * still serializes against external callers).
		 *
		 * InfiniteAPI preservation: same `destroyed` check + `activeTransactions`
		 * counter as `transaction()` so PR #453's drain semantics in
		 * `destroy()` cover BOTH transaction surfaces.
		 *
		 * Known limitation (PR #457 round-3 CodeRabbit Major heavy lift) —
		 * SEQUENTIAL nested calls only. The "re-entry skip" optimization (only
		 * acquire newLockKeys, share heldLocks with outer) is safe when nested
		 * `transactWith` invocations are SEQUENTIAL within the same async
		 * context (the common case: libsignal calls into encryptMessage which
		 * calls into another transactWith).
		 *
		 * It is NOT safe when two SIBLING transactWith calls in the same outer
		 * ctx run via `Promise.all([transactWith({X}), transactWith({X})])`:
		 * - Branch A acquires LockManager mutex for X, adds to heldLocks
		 * - Branch B sees heldLocks has X, skips acquire (but doesn't HOLD
		 *   the LockManager mutex)
		 * - Branch A finishes first, LockManager mutex released
		 * - Branch B still running with no real mutex protection
		 *
		 * Refcount heldLocks (PR #457 round-1) covers the heldLocks tracking
		 * but cannot extend the underlying LockManager lease beyond branch A's
		 * `withLocks()` callback.
		 *
		 * InfiniteAPI code paths NEVER do `Promise.all` of transactWith inside
		 * the same outer ctx — libsignal calls are sequential. Documented here
		 * so future code doesn't introduce parallel sibling patterns. If
		 * needed, the correct pattern is to either declare the union scope at
		 * the outer transactWith, OR have each branch be its own top-level
		 * transactWith.
		 */
		transactWith: async <T>(scope: TransactionScope, work: () => Promise<T>): Promise<T> => {
			const existing = txStorage.getStore()

			// Determine which records still need a lock — outer scope may already
			// hold some, in which case re-acquisition would self-deadlock.
			const needsAcquire = scope.records.filter(r => !existing?.heldLocks.has(lockKeyForRecord(r)))
			const newLockKeys = needsAcquire.map(lockKeyForRecord)
			const lockRefs = needsAcquire.map(r => ({ namespace: r.type, id: r.id }))

			return locks.withLocks(lockRefs, async () => {
				// InfiniteAPI preservation (PR #453): same destroyed check that
				// `transaction()` uses, so socket close drains transactWith too.
				//
				// PR #457 round-2 (CodeRabbit Critical): same as `transaction()`
				// above — only reject brand-new top-level entries, allow nested
				// to drain. `existing` presence means we're inside an outer tx
				// that already passed the destroyed check.
				if (destroyed && !existing) {
					throw new Error('Transaction capability destroyed - cannot initiate new transactions')
				}

				activeTransactions++

				if (existing) {
					// Nested transactWith — share outer's ctx, refcount-up the
					// newly held locks so deeper nesting sees them as held. The
					// locks are released when this scope returns, before the
					// outermost commit, so the records it wrote are handed off
					// (see `handedOffRecords`).
					for (const k of newLockKeys) heldLocksAcquire(existing.heldLocks, k)
					for (const record of needsAcquire) refreshLockedRecord(existing, record)
					try {
						return await work()
					} finally {
						for (const record of needsAcquire) handOffRecord(existing, record)
						for (const k of newLockKeys) heldLocksRelease(existing.heldLocks, k)
						activeTransactions--
						disableTxStorageIfDrained()
					}
				}

				const ctx = newTransactionContext(new Map(newLockKeys.map(k => [k, 1] as [string, number])))

				logger.trace({ records: scope.records.length }, 'entering transactWith')
				let committed = false

				try {
					const result = await txStorage.run(ctx, work)
					ctx.sealed = true
					await commitWithRetry(ctx)
					committed = true
					for (const afterCommit of ctx.afterCommitCallbacks) await afterCommit()
					logger.trace({ dbQueries: ctx.dbQueries }, 'transactWith completed')
					return result
				} catch (err) {
					ctx.sealed = true
					// trace, not error: the caller re-throws and ALWAYS logs the failure
					// with the message context attached (key/sender/decryptionJid). This
					// site has none of that context — it would just duplicate the stack
					// without anything actionable on top.
					logger.trace(
						{ err: err instanceof Error ? err.message : String(err) },
						committed
							? 'transactWith post-commit callback failed; durable mutations remain committed'
							: 'transactWith rolled back'
					)
					throw err
				} finally {
					withdrawHandedOffRecords(ctx)
					activeTransactions--
					disableTxStorageIfDrained()
				}
			})
		},

		/**
		 * Cleanup transaction capability resources.
		 *
		 * Stage 1 (upstream #2571) collapsed the bespoke `keyQueues` +
		 * `txMutexes` + `txMutexRefCounts` quartet into one {@link LockManager}.
		 * LockManager handles its own refcount-based cleanup via the underlying
		 * `makeKeyedMutex`, so we no longer need to iterate live mutexes or
		 * clear queue handles here.
		 *
		 * InfiniteAPI preservation: the `destroyed` flag is still set first to
		 * block new transactions (`transaction()` checks it inside the lock).
		 * `preKeyManager.destroy()` is still called to signal the prekey
		 * manager that no further work should be accepted. Any transactions
		 * already in-flight when `destroy()` runs will complete normally; the
		 * LockManager + GC reclaim the lock state once they finish.
		 *
		 * Trade-off from the pre-Stage-1 behavior: we lose the "❌ Cannot
		 * destroy resources - transactions still active!" diagnostic log
		 * (LockManager doesn't expose the held-keys list). In production this
		 * fired rarely and was informational, not load-bearing.
		 */
		destroy: async () => {
			if (destroyed) return
			destroyed = true

			// PR #453 CodeRabbit Major fix: wait for in-flight transactions to
			// drain BEFORE tearing down preKeyManager. Each `transaction()`
			// invocation increments `activeTransactions` AFTER passing the
			// destroyed-flag check; we wait here until that counter reaches 0
			// so no tx is left holding a torn-down preKeyManager reference.
			//
			// New callers that race in see destroyed=true at the check above
			// and throw before incrementing, so the counter monotonically
			// decreases once `destroyed` flips.
			//
			// PR #453 round-2 (CodeRabbit + Copilot + cubic — 3 bots concordaram):
			// the drain wait MUST be bounded. Now that `socket.ts:1073` awaits
			// `keys.destroy?.()`, an unbounded wait would hang socket shutdown
			// forever if a transaction got stuck (network freeze, external
			// deadlock).
			//
			// PR #453 round-3 (cubic P2 follow-up): the cap MUST account for
			// `commitWithRetry`'s legitimate retry budget — a healthy tx can
			// burn `maxCommitRetries * delayBetweenTriesMs` (defaults: 10 ×
			// 1000ms = 10s) waiting between retries. A fixed 5s cap would
			// abort still-healthy transactions whose commits are merely
			// retrying. Derive the cap from the retry budget + 2s slack for
			// the actual state.set work, with a 5s floor for tiny configs.
			//
			// On timeout: log warn with the outstanding count and proceed with
			// teardown anyway (better a torn-down preKeyManager error in a
			// stuck tx than a hung shutdown that prevents reconnect).
			const MAX_DRAIN_WAIT_MS = Math.max(5_000, maxCommitRetries * delayBetweenTriesMs + 2_000)
			const startedAt = Date.now()
			// PR #453 round-4 (Copilot): throttle the trace log. Without this,
			// a 10ms poll + trace-level logging would emit ~MAX_DRAIN_WAIT_MS/10
			// entries (e.g. 1200 at 12s cap) per close. Log only when the
			// counter changes OR every 500ms — whichever comes first — so
			// trace-enabled environments don't drown in noise during shutdown.
			let lastLoggedCount = -1
			let lastLoggedAt = 0
			while (activeTransactions > 0 || activeDirectWrites > 0) {
				if (Date.now() - startedAt >= MAX_DRAIN_WAIT_MS) {
					logger.warn(
						{ activeTransactions, activeDirectWrites, waitedMs: MAX_DRAIN_WAIT_MS },
						'destroy: drain wait timed out — proceeding with teardown'
					)
					break
				}

				const now = Date.now()
				const activeOperations = activeTransactions + activeDirectWrites
				if (activeOperations !== lastLoggedCount || now - lastLoggedAt >= 500) {
					logger.trace(
						{ activeTransactions, activeDirectWrites },
						'destroy: waiting for in-flight auth operations to drain'
					)
					lastLoggedCount = activeOperations
					lastLoggedAt = now
				}

				await delay(10)
			}

			preKeyManager.destroy()
			disableTxStorageIfDrained()
			logger.debug('Transaction capability destroyed')
		},

		// Stage 1 (upstream #2571) enumeration pass-throughs. Transactions over
		// `list` would require a holistic snapshot the cache layer can't
		// provide — these reads bypass the per-key tx cache by design. Stage 5's
		// adapters implement these; pre-existing user stores without `list`
		// simply omit these methods (they're optional on the interface).
		...(state.list
			? {
					list: <T extends keyof SignalDataTypeMap>(type: T) => state.list!(type)
				}
			: {}),
		...(state.listIds
			? {
					listIds: <T extends keyof SignalDataTypeMap>(type: T) => state.listIds!(type)
				}
			: {})
	}
}

/**
 * Pure helper que devolve `creds.me.id` ou lança `Boom 401` se a socket
 * ainda não autenticou. Mantém o uso DRY em vez de espalhar checks inline
 * (`creds.me?.id` || throw) por messages-send e callers que pré-supõem
 * autenticação concluída. Port parcial de upstream `798f2a93b9` (PR #1892).
 */
export const assertMeId = (creds: AuthenticationCreds): string => {
	const id = creds.me?.id
	if (!id) {
		throw new Boom('Cannot proceed: socket is not authenticated yet (creds.me.id is missing)', { statusCode: 401 })
	}

	return id
}

export const initAuthCreds = (): AuthenticationCreds => {
	const identityKey = Curve.generateKeyPair()
	return {
		noiseKey: Curve.generateKeyPair(),
		pairingEphemeralKeyPair: Curve.generateKeyPair(),
		signedIdentityKey: identityKey,
		signedPreKey: signedKeyPair(identityKey, 1),
		registrationId: generateRegistrationId(),
		advSecretKey: randomBytes(32).toString('base64'),
		processedHistoryMessages: [],
		nextPreKeyId: 1,
		firstUnuploadedPreKeyId: 1,
		accountSyncCounter: 0,
		accountSettings: {
			unarchiveChats: false
		},
		registered: false,
		pairingCode: undefined,
		lastPropHash: undefined,
		routingInfo: undefined,
		additionalData: undefined
	}
}
