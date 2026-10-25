import type { GroupReceiptAggregate, WAMessageKey } from '../Types/Message'
import type {
	GroupAggregateKeyCursor,
	GroupAggregateKeyStep,
	GroupReceiptAggregateStore
} from './group-receipt-aggregate'

type Mapping = { lid: string; pn: string }
/** A key whose aggregate read fails this many times in a row is skipped, not retried forever. */
export const GROUP_AGGREGATE_MAX_KEY_READ_FAILURES = 8
/**
 * Distinct keys pending individual publication: the backlog, the publications held for the event
 * buffer, and the deferred keys a flush handed to the republication pass. Beyond this, further
 * publications coalesce into one ledger republication scan (every retained key) instead of growing
 * memory.
 */
export const GROUP_AGGREGATE_MAX_PENDING_PUBLICATIONS = 10_000
/**
 * Index page refills (each a single-index SEARCH of at most 64 rows) one targeted republication
 * turn may run. Bounds per-turn work independently of how many LIDs the stream merges.
 */
export const GROUP_AGGREGATE_STREAM_PAGE_BUDGET = 8
/**
 * Changed LIDs one targeted republication pass merges. Alias batches pause while this many wait for
 * a pass (backpressure: the durable inbox or the memory pending map holds the rest), so a targeted
 * change never widens to a full scan of unrelated keys.
 */
const MAX_PENDING_LIDS = 256
/** Keys of an invalidation pass between persisted resume points. */
const REPUBLICATION_CHECKPOINT = 64
/** Committed ledger key writes between retention slices under sustained traffic. */
const MAINTENANCE_WRITE_INTERVAL = 64
const MAX_RETRY_DELAY_MS = 1000
const MIN_RETENTION_WAKE_MS = 1000
const MAX_RETENTION_WAKE_MS = 86_400_000
const RETENTION_FAULT_WAKE_MS = 60_000
/** Fallback re-check of publications held for the event buffer when no flush wakes the queue. */
const HELD_PUBLICATION_POLL_MS = 50
const keyId = (key: WAMessageKey) => JSON.stringify([key.remoteJid, key.fromMe, key.id])

/** Work classes served round-robin, one bounded unit per event-loop turn. */
const WORK = ['publication', 'stream', 'alias', 'maintenance'] as const
type Work = (typeof WORK)[number]
type ReadClass = 'publication' | 'stream'
type Stream = {
	full: boolean
	lids: string[]
	/** Invalidation version this full pass republishes; absent for backlog and targeted passes. */
	version?: number
	/** Keys handled since this invalidation pass last recorded a resume point. */
	sinceRecord: number
	iterator?: Generator<WAMessageKey>
	merge?: GroupAggregateKeyCursor
	/** The key this pass handles next; kept after a failed read, so the same key is retried. */
	key?: WAMessageKey
	/** The last key the cursor returned (handled, or deferred in {@link waiting}). */
	after?: WAMessageKey
	/** The cursor returned its last key; the pass completes once no deferred key is left. */
	exhausted?: boolean
	/**
	 * Keys this pass reached while their publication was held for the event buffer. The pass goes
	 * on with the next keys, but it records no resume point and does not complete while any
	 * deferred key (here or in {@link released}) is left.
	 */
	waiting?: Map<string, WAMessageKey>
	/**
	 * Deferred keys whose held publication a flush handed to this pass: published next, once for both.
	 * Disjoint from the backlog and the held publications, and counted with them as pending
	 * publications ({@link GROUP_AGGREGATE_MAX_PENDING_PUBLICATIONS}, `diagnostics().backlog`).
	 */
	released?: Map<string, WAMessageKey>
	/** Targeted pass: the stamp of each LID's pending republication, read before its first key. */
	tokens?: Map<string, number>
	/** Full pass from the first key: the targeted republication stamp read before its first key. */
	through?: number
}

/**
 * The socket event buffer. While it buffers, events emitted before a publication (the legacy
 * receipt) are held; a publication requested then waits until the flush counter has advanced.
 */
export type GroupAggregateEventBuffer = {
	isBuffering(): boolean
	flushCount(): number
}

export type GroupAggregateQueueOptions = {
	/** Defaults to {@link GROUP_AGGREGATE_MAX_PENDING_PUBLICATIONS}. */
	maxPendingPublications?: number
	/**
	 * Publications requested while this buffer buffers are emitted only after its next flush, so a
	 * legacy event emitted (and buffered) before them is delivered first.
	 */
	eventBuffer?: GroupAggregateEventBuffer
}

export type GroupAggregateQueueDiagnostics = {
	/** A turn is queued on the event loop. */
	scheduled: boolean
	/** A failed work class is waiting on its unref'd backoff timer. */
	retrying: boolean
	/** Wall-clock time of the armed unref'd age-retention wakeup, if any. */
	retentionWakeAt?: number
	/**
	 * Distinct keys pending individual publication: the backlog, the {@link held} ones, and the
	 * deferred keys a flush handed to the republication pass.
	 */
	backlog: number
	/** Keys whose publication waits for the event buffer to flush. */
	held: number
	/** Publications overflowed and are covered by a pending or running ledger republication scan. */
	degraded: boolean
}

/**
 * Only publication/reconciliation is deferred; receipt ingest remains durable before returning.
 * Each turn runs one bounded unit of the next work class that has runnable work (publication,
 * republication stream, alias batch, retention slice), so no class can starve another. A failing
 * class backs off on its own timer without holding the others.
 */
export class GroupAggregateQueue {
	private timer?: ReturnType<typeof setImmediate>
	private retryTimer?: ReturnType<typeof setTimeout>
	private retryAt?: number
	private retentionTimer?: ReturnType<typeof setTimeout>
	private retentionWakeAt?: number
	private heldTimer?: ReturnType<typeof setTimeout>
	private stopped = false
	private readonly keys = new Map<string, WAMessageKey>()
	/** Publications waiting for an event-buffer flush, in non-decreasing flush-counter order. */
	private readonly held = new Map<string, { key: WAMessageKey; flushes: number }>()
	/** The ledger may hold targeted republication left by an earlier queue (close or crash). */
	private recoveryDue = true
	/** Memory ledgers only (durable ledgers keep their inbox in SQLite), coalesced per LID. */
	private readonly mappings = new Map<string, string>()
	private stream?: Stream
	private nextFull = false
	private readonly nextLids = new Set<string>()
	private degraded = false
	private aliasesPending = true
	private invalidationUnchecked = true
	private maintenanceDue: boolean
	private writes = 0
	/** Invalidation version this queue has republished or is republishing; unset before the first check. */
	private observedVersion?: number
	private nextWork = 0
	private readonly backoff: Record<Work, { until: number; delay: number }> = {
		publication: { until: 0, delay: 10 },
		stream: { until: 0, delay: 10 },
		alias: { until: 0, delay: 10 },
		maintenance: { until: 0, delay: 10 }
	}
	private readonly readFailures: Record<ReadClass, { id?: string; count: number }> = {
		publication: { count: 0 },
		stream: { count: 0 }
	}
	private readonly maxPending: number
	private readonly eventBuffer?: GroupAggregateEventBuffer
	private readonly unsubscribe: () => void
	private readonly unsubscribeInbox: () => void
	constructor(
		private readonly ledger: GroupReceiptAggregateStore,
		private readonly publish: (aggregate: GroupReceiptAggregate) => void,
		private readonly onError: (error: unknown) => void,
		options: GroupAggregateQueueOptions = {}
	) {
		const maxPending = options.maxPendingPublications ?? GROUP_AGGREGATE_MAX_PENDING_PUBLICATIONS
		if (!Number.isSafeInteger(maxPending) || maxPending < 1)
			throw new RangeError('maxPendingPublications must be a positive integer')
		this.maxPending = maxPending
		this.eventBuffer = options.eventBuffer
		// A restart may find aged or over-cap keys before any new traffic.
		this.maintenanceDue = ledger.isDurable
		this.unsubscribe = ledger.onKeyWrite(() => this.keyWritten())
		// Another owner of this database (an older socket's stopped queue, during its teardown drain)
		// may write the inbox after this queue drained it.
		this.unsubscribeInbox = ledger.onAliasCapture(() => this.inboxWritten())
		this.schedule()
	}

	/**
	 * Captures alias candidates. Only pairs that can still change alias state are kept (durable
	 * ledgers write them to their inbox; memory ledgers retain them here until applied), so a known
	 * mapping offered again on every receipt schedules no work. After {@link stop} a durable ledger
	 * still writes the inbox (a mapping committed while the socket closes is durable state the next
	 * queue applies; a live queue on the same database handle is woken by that write) but this queue
	 * schedules nothing; a memory ledger drops them.
	 */
	aliases(mappings: Mapping[]): void {
		if (this.ledger.isDurable) {
			if (!this.ledger.captureAliases(mappings) || this.stopped) return
		} else {
			if (this.stopped) return
			const fresh = this.ledger.unappliedAliases(mappings)
			if (!fresh.size) return
			for (const [lid, pn] of fresh) {
				const prior = this.mappings.get(lid)
				this.mappings.set(lid, prior !== undefined && prior !== pn ? '' : pn)
			}
		}

		this.aliasesPending = true
		this.schedule()
	}
	/**
	 * Requests one publication of `key`'s current aggregate. While the event buffer buffers, the key
	 * is held until the buffer's flush counter advances (the flush delivers the legacy events emitted
	 * before this request). A republication pass that reaches a held key defers it and goes on with
	 * its next keys; the flush hands the held publication to the pass, which then publishes the key
	 * once, for both. While a deferred key is left the pass records no resume point and does not
	 * complete (targeted rows, invalidation record), so nothing durable gets past a key whose
	 * publication is still held. A key handed to the pass and requested again before the pass
	 * publishes it is deferred again while the buffer buffers (until that flush as well); otherwise
	 * the pass's later read covers the request.
	 */
	publication(key: WAMessageKey): void {
		if (this.stopped) return
		const id = keyId(key)
		const released = this.stream?.released
		if (this.eventBuffer?.isBuffering()) {
			const flushes = this.eventBuffer.flushCount()
			if (released?.delete(id)) {
				// Still counted: it moves from the pass's released keys back to its deferred, held ones.
				;(this.stream!.waiting ??= new Map()).set(id, key)
				this.held.set(id, { key, flushes })
			} else if (this.held.delete(id) || this.keys.delete(id) || this.pending() < this.maxPending)
				this.held.set(id, { key, flushes })
			else this.overflow()
		} else if (!this.keys.has(id) && !this.held.has(id) && !released?.has(id)) {
			if (this.pending() < this.maxPending) this.keys.set(id, key)
			else this.overflow()
		}

		this.schedule()
	}
	/** The event buffer delivered events (a flush, or an unbuffered event): re-check held publications. */
	eventsDelivered(): void {
		if (this.held.size) this.schedule()
	}
	diagnostics(): GroupAggregateQueueDiagnostics {
		return {
			scheduled: !!this.timer,
			retrying: !!this.retryTimer,
			retentionWakeAt: this.retentionWakeAt,
			backlog: this.pending(),
			held: this.held.size,
			degraded: this.degraded
		}
	}
	/** Distinct keys pending individual publication: the three sets are disjoint. */
	private pending(): number {
		return this.keys.size + this.held.size + (this.stream?.released?.size ?? 0)
	}
	/**
	 * Moves held publications whose buffered events have been flushed into the backlog. Those the
	 * republication pass deferred go to that pass instead: it reads and emits each such key once.
	 */
	private releaseHeld(): void {
		if (!this.held.size) return
		const flushes = this.eventBuffer?.flushCount() ?? Infinity
		const stream = this.stream
		for (const [id, entry] of this.held) {
			if (entry.flushes >= flushes) break
			this.held.delete(id)
			if (stream?.waiting?.delete(id)) (stream.released ??= new Map()).set(id, entry.key)
			else this.keys.set(id, entry.key)
		}
	}
	/**
	 * A pass replaced before it published the held publications released to it returns them to the
	 * backlog: they are in neither the backlog nor the held publications, and were already counted
	 * as pending, so the bound is unchanged. Its deferred keys still held stay held, and their flush
	 * moves them to the backlog (or to the new pass, if it deferred them too).
	 */
	private returnReleased(stream: Stream | undefined): void {
		const released = stream?.released
		if (!stream || !released?.size) return
		stream.released = undefined
		for (const [id, key] of released) this.keys.set(id, key)
	}
	/** The ledger, not this backlog, is the source of truth: a later full scan republishes every retained key. */
	private overflow(): void {
		this.requestFull()
		if (this.degraded) return
		this.degraded = true
		this.reportError(
			Object.assign(
				new Error(
					`group aggregate publication backlog reached ${this.maxPending} keys; coalescing further publications into a ledger republication scan`
				),
				{ code: 'GROUP_AGGREGATE_BACKLOG_DEGRADED' }
			)
		)
	}
	private keyWritten(): void {
		if (this.stopped || !this.ledger.isDurable) return
		if (++this.writes >= MAINTENANCE_WRITE_INTERVAL) this.maintenanceDue = true
		this.schedule()
	}
	private inboxWritten(): void {
		if (this.stopped) return
		this.aliasesPending = true
		this.schedule()
	}
	private schedule(): void {
		if (!this.stopped && !this.timer) this.timer = setImmediate(() => this.turn())
	}
	private reportError(error: unknown): void {
		try {
			this.onError(error)
		} catch {
			// Error observers must not break queue recovery or teardown.
		}
	}
	private emit(aggregate: GroupReceiptAggregate): void {
		try {
			this.publish(aggregate)
		} catch (error) {
			// Publication is best-effort: retry reads, not arbitrary listener side effects.
			this.reportError(error)
		}
	}
	/**
	 * Transient read faults are rethrown so the class backs off and retries the same key. A key
	 * that keeps failing is skipped with a reported error, so one unreadable aggregate cannot hold
	 * every later publication behind it.
	 */
	private read(work: ReadClass, key: WAMessageKey): GroupReceiptAggregate | undefined {
		const id = keyId(key)
		const failures = this.readFailures[work]
		try {
			const aggregate = this.ledger.get(key)
			if (failures.id === id) {
				failures.id = undefined
				failures.count = 0
			}

			return aggregate
		} catch (error) {
			if (failures.id !== id) {
				failures.id = id
				failures.count = 0
			}

			if (++failures.count < GROUP_AGGREGATE_MAX_KEY_READ_FAILURES) throw error
			failures.id = undefined
			failures.count = 0
			this.reportError(
				Object.assign(
					new Error(
						`group aggregate publication skipped after ${GROUP_AGGREGATE_MAX_KEY_READ_FAILURES} consecutive read failures`
					),
					{ cause: error, key }
				)
			)
			return undefined
		}
	}
	private requestFull(): void {
		this.nextFull = true
		this.nextLids.clear()
	}
	private requestLids(lids: string[]): void {
		if (this.nextFull) return
		for (const lid of lids) this.nextLids.add(lid)
	}
	/**
	 * Account-level identity changed: restart one full pass from the start; it subsumes queued
	 * passes. On the first check a new queue republishes only an invalidation whose full pass never
	 * completed on this ledger (by any owner), resuming after that pass's last recorded key; an
	 * invalidation that was already fully republished schedules nothing.
	 */
	private checkInvalidation(): void {
		const version = this.ledger.aliasInvalidationVersion()
		// The version counts as observed only once its pass started: a failed start is retried.
		if (this.observedVersion === undefined) {
			const { completed, resume } = this.ledger.aliasRepublication()
			if (version !== completed)
				this.startInvalidationPass(version, resume?.version === version ? resume.after : undefined)
		} else if (version !== this.observedVersion) this.startInvalidationPass(version)
		this.observedVersion = version
		this.invalidationUnchecked = false
	}
	private startInvalidationPass(version: number, after?: WAMessageKey): void {
		this.returnReleased(this.stream)
		// A resumed pass does not cover keys before its resume point: keep queued passes for those.
		if (after) {
			this.stream = { full: true, lids: [], version, sinceRecord: 0, after }
			return
		}

		this.stream = {
			full: true,
			lids: [],
			version,
			sinceRecord: 0,
			through: this.ledger.targetedRepublicationSequence()
		}
		this.nextFull = false
		this.nextLids.clear()
	}
	/**
	 * Targeted republication still pending in the ledger (an earlier queue applied the alias but
	 * closed or crashed before its pass finished) joins the next targeted pass, one bounded page
	 * at a time while pages come back full.
	 */
	private recoverTargeted(): void {
		const pending = this.ledger.pendingTargetedRepublication(MAX_PENDING_LIDS)
		for (const lid of pending) {
			if (this.nextLids.size >= MAX_PENDING_LIDS) break
			this.nextLids.add(lid)
		}

		this.recoveryDue = pending.length >= MAX_PENDING_LIDS
	}
	/** Best effort: a failed completion keeps the rows, so a later queue replays those keys. */
	private completeTargeted(stream: Stream): void {
		try {
			if (stream.tokens?.size) this.ledger.completeTargetedRepublication(stream.tokens)
			if (stream.through !== undefined) this.ledger.completeTargetedRepublicationThrough(stream.through)
		} catch (error) {
			// The rows stay for the next queue; reloading them here could repeat the same failing pass.
			this.recoveryDue = false
			this.reportError(error)
		}
	}
	/** Best effort: a lost resume point only makes a later owner replay part of the pass. */
	private recordRepublication(stream: Stream, after?: WAMessageKey): void {
		try {
			this.ledger.recordAliasRepublication(stream.version!, after)
		} catch (error) {
			this.reportError(error)
		}
	}
	private hasWork(work: Work): boolean {
		switch (work) {
			case 'publication':
				return this.keys.size > 0
			case 'stream':
				if (this.stream) {
					// A pass that handled every other key waits for its deferred keys: the flush that releases
					// one hands it to the pass (delivery wake or poll), and the last one lets it complete.
					const { key, exhausted, waiting, released } = this.stream
					return !!key || !exhausted || !!released?.size || !waiting?.size
				}

				return this.nextFull || this.nextLids.size > 0 || this.recoveryDue || this.invalidationUnchecked
			case 'alias':
				// Backpressure: hold further batches while a full targeted set waits for its pass.
				if (this.nextLids.size >= MAX_PENDING_LIDS) return false
				return this.ledger.isDurable ? this.aliasesPending : this.mappings.size > 0
			case 'maintenance':
				return this.maintenanceDue
		}
	}
	/** Runs one bounded unit; false when the class turned out to have nothing to do. */
	private run(work: Work): boolean {
		switch (work) {
			case 'publication': {
				const [id, key] = this.keys.entries().next().value!
				const aggregate = this.read('publication', key)
				this.keys.delete(id)
				this.backoff.publication.delay = 10
				if (aggregate) this.emit(aggregate)
				return true
			}

			case 'stream':
				return this.streamStep()
			case 'alias':
				return this.applyAliases()
			case 'maintenance':
				this.writes = 0
				this.maintenanceDue = this.ledger.maintain()
				this.backoff.maintenance.delay = 10
				// It may have persisted deferred self identities, which can bump the invalidation version.
				this.invalidationUnchecked = true
				// One LIMIT 1 probe per slice: an inbox row written through another handle of this database
				// (no capture notification reaches this queue) is still applied.
				if (this.ledger.isDurable && !this.aliasesPending) this.aliasesPending = this.ledger.hasPendingAliases()
				return true
		}
	}
	/** Starts the next targeted pass over at most 256 queued LIDs (recovered ones included), if any. */
	private startTargetedPass(): void {
		if (this.recoveryDue && this.nextLids.size < MAX_PENDING_LIDS) this.recoverTargeted()
		if (!this.nextLids.size) return
		const lids: string[] = []
		for (const lid of this.nextLids) {
			if (lids.length >= MAX_PENDING_LIDS) break
			lids.push(lid)
		}

		// Read before the first key: a change stamped later is not covered by this pass.
		const tokens = this.ledger.targetedRepublicationTokens(lids)
		for (const lid of lids) this.nextLids.delete(lid)
		this.stream = { full: false, lids, sinceRecord: 0, tokens }
	}
	private streamStep(): boolean {
		if (!this.stream) {
			if (this.nextFull) {
				const through = this.ledger.targetedRepublicationSequence()
				this.stream = { full: true, lids: [], sinceRecord: 0, through }
				this.nextFull = false
				this.nextLids.clear()
			} else this.startTargetedPass()
		}

		const stream = this.stream
		if (!stream) return false
		// A deferred key whose held publication the flush released: publish it, once for both.
		const released = stream.released?.entries().next().value
		if (released) {
			// Never held: one requested again while the buffer buffers went back to the deferred keys.
			const [id, key] = released
			const aggregate = this.read('stream', key)
			stream.released!.delete(id)
			if (aggregate) this.emit(aggregate)
			this.handled(stream)
			return true
		}

		if (!stream.key && !stream.exhausted) {
			let step: GroupAggregateKeyStep
			try {
				if (stream.full) {
					// One primary-key page of at most 64 keys per refill.
					stream.iterator ??= this.ledger.allKeys(stream.after)
					const next = stream.iterator.next()
					step = next.done ? { done: true } : { key: next.value }
				} else {
					stream.merge ??= this.ledger.affectedKeyCursor(stream.lids, stream.after)
					step = stream.merge.next(GROUP_AGGREGATE_STREAM_PAGE_BUDGET)
				}
			} catch (error) {
				// A failed refill discards the cursor. Resume after the last key it returned (handled or
				// deferred); successful earlier pages must not replay or reset failure backoff.
				stream.iterator = undefined
				stream.merge = undefined
				throw error
			}

			// Refill budget spent for this turn: continue on a later turn.
			if ('pending' in step) return true
			if ('done' in step) {
				stream.exhausted = true
				// Deferred keys left: the pass completes after the flush that releases the last one.
				if (stream.waiting?.size || stream.released?.size) return true
			} else stream.key = step.key
		}

		if (stream.key) {
			const id = keyId(stream.key)
			if (this.held.has(id)) {
				// Defer a held key: emitting it now would precede its buffered legacy event. The pass goes
				// on, but records nothing durable past it until the flush hands it back (releaseHeld).
				;(stream.waiting ??= new Map()).set(id, stream.key)
				stream.after = stream.key
				stream.key = undefined
				return true
			}

			const aggregate = this.read('stream', stream.key)
			stream.after = stream.key
			stream.key = undefined
			if (aggregate) this.emit(aggregate)
			this.handled(stream)
			return true
		}

		// The cursor is exhausted: complete once every deferred key has been handled too.
		if (stream.waiting?.size) return false
		this.stream = undefined
		this.backoff.stream.delay = 10
		if (stream.version !== undefined) this.recordRepublication(stream)
		this.completeTargeted(stream)
		// A pass from the start covers every overflowed key. A resumed pass does not, but any
		// overflow keeps nextFull set, so degradation then ends only with the next full pass.
		if (stream.full && !this.nextFull) this.degraded = false
		return true
	}
	/**
	 * An invalidation pass records a resume point every 64 handled keys, but only while it has no
	 * deferred key: every key up to {@link Stream.after} has then been handled (published, or
	 * skipped after repeated read failures).
	 */
	private handled(stream: Stream): void {
		if (stream.version === undefined || ++stream.sinceRecord < REPUBLICATION_CHECKPOINT) return
		if (stream.waiting?.size || stream.released?.size) return
		stream.sinceRecord = 0
		this.recordRepublication(stream, stream.after)
	}
	private applyAliases(): boolean {
		const durable = this.ledger.isDurable
		let mappings: Mapping[]
		if (durable) mappings = this.ledger.pendingAliases()
		else {
			// Take only the oldest 64 entries: never copy the whole pending map per turn.
			mappings = []
			for (const [lid, pn] of this.mappings) {
				if (mappings.length === 64) break
				mappings.push({ lid, pn })
			}
		}

		if (!mappings.length) {
			this.aliasesPending = false
			return false
		}

		const lids = this.ledger.applyAliasBatch(mappings)
		if (durable) this.aliasesPending = mappings.length >= 64
		else for (const { lid } of mappings) this.mappings.delete(lid)
		this.backoff.alias.delay = 10
		this.requestLids(lids)
		// The batch may have changed account-level state (self-LID alias, history loss) without
		// returning a LID: check the invalidation version on the next turn.
		this.invalidationUnchecked = true
		return true
	}
	private fail(work: Work, error: unknown): void {
		this.reportError(error)
		const backoff = this.backoff[work]
		backoff.until = Date.now() + backoff.delay
		backoff.delay = Math.min(backoff.delay * 2, MAX_RETRY_DELAY_MS)
	}
	private turn(): void {
		this.timer = undefined
		if (this.stopped) return
		this.releaseHeld()
		const now = Date.now()
		if (this.backoff.stream.until <= now) {
			try {
				this.checkInvalidation()
			} catch (error) {
				this.invalidationUnchecked = true
				this.fail('stream', error)
			}
		}

		for (let offset = 0; offset < WORK.length && !this.stopped; offset++) {
			const index = (this.nextWork + offset) % WORK.length
			const work = WORK[index]!
			if (this.backoff[work].until > now || !this.hasWork(work)) continue
			this.nextWork = (index + 1) % WORK.length
			try {
				if (this.run(work)) break
			} catch (error) {
				this.fail(work, error)
				break
			}
		}

		this.settle()
	}
	/** Schedule the next turn, a backoff wakeup, or (when nothing is runnable) the retention wakeup. */
	private settle(): void {
		if (this.stopped) return
		const now = Date.now()
		let runnable = false
		let blockedUntil = Infinity
		for (const work of WORK) {
			if (!this.hasWork(work)) continue
			if (this.backoff[work].until > now) blockedUntil = Math.min(blockedUntil, this.backoff[work].until)
			else runnable = true
		}

		// Idle flush: writes since the last slice get one before the queue waits.
		if (!runnable && this.writes > 0 && !this.maintenanceDue && this.backoff.maintenance.until <= now) {
			this.maintenanceDue = true
			runnable = true
		}

		if (runnable) return this.schedule()
		if (blockedUntil !== Infinity) this.armRetry(blockedUntil)
		if (this.held.size) this.armHeldPoll()
		this.armRetention()
	}
	/** Held publications normally wake on the buffer's next delivered events; this is the fallback. */
	private armHeldPoll(): void {
		if (this.heldTimer) return
		this.heldTimer = setTimeout(() => {
			this.heldTimer = undefined
			this.schedule()
		}, HELD_PUBLICATION_POLL_MS)
		this.heldTimer.unref()
	}
	private armRetry(at: number): void {
		if (this.retryTimer && this.retryAt! <= at) return
		if (this.retryTimer) clearTimeout(this.retryTimer)
		this.retryAt = at
		this.retryTimer = setTimeout(
			() => {
				this.retryTimer = undefined
				this.retryAt = undefined
				this.schedule()
			},
			Math.max(at - Date.now(), 0)
		)
		this.retryTimer.unref()
	}
	/** Age retention must not depend on new traffic: wake when the oldest retained key expires. */
	private armRetention(): void {
		if (!this.ledger.isDurable || this.retentionTimer) return
		let wakeAt: number | undefined
		try {
			wakeAt = this.ledger.nextRetentionAt()
		} catch (error) {
			this.reportError(error)
			wakeAt = Date.now() + RETENTION_FAULT_WAKE_MS
		}

		if (wakeAt === undefined) return
		const delay = Math.min(Math.max(wakeAt - Date.now(), MIN_RETENTION_WAKE_MS), MAX_RETENTION_WAKE_MS)
		this.retentionWakeAt = Date.now() + delay
		this.retentionTimer = setTimeout(() => {
			this.retentionTimer = undefined
			this.retentionWakeAt = undefined
			this.maintenanceDue = true
			this.schedule()
		}, delay)
		this.retentionTimer.unref()
	}
	stop(): void {
		this.stopped = true
		this.unsubscribe()
		this.unsubscribeInbox()
		if (this.timer) clearImmediate(this.timer)
		if (this.retryTimer) clearTimeout(this.retryTimer)
		if (this.retentionTimer) clearTimeout(this.retentionTimer)
		if (this.heldTimer) clearTimeout(this.heldTimer)
		this.heldTimer = undefined
		this.timer = undefined
		this.retryTimer = undefined
		this.retryAt = undefined
		this.retentionTimer = undefined
		this.retentionWakeAt = undefined
		this.keys.clear()
		this.held.clear()
		this.mappings.clear()
		this.stream = undefined
		this.nextFull = false
		this.nextLids.clear()
		this.degraded = false
		this.maintenanceDue = false
		this.writes = 0
		for (const failures of Object.values(this.readFailures)) {
			failures.id = undefined
			failures.count = 0
		}
	}
}

export const socketGroupAggregateQueues = new WeakMap<object, GroupAggregateQueue>()
