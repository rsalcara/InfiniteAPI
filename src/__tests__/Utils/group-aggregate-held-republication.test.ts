import { jest } from '@jest/globals'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { setImmediate as nextTurn } from 'timers'
import type { GroupReceiptAggregate, WAMessageKey } from '../../Types/Message'
import { makeEventBuffer } from '../../Utils/event-buffer'
import { GroupAggregateQueue } from '../../Utils/group-aggregate-queue'
import { GROUP_AGGREGATE_RETENTION_MS, GroupReceiptAggregateStore } from '../../Utils/group-receipt-aggregate'
import type { ILogger } from '../../Utils/logger'
import { MSGSTORE_SCHEMA } from '../../Utils/multi-db-sqlite/schemas/msgstore'
import type { SqliteDbLike } from '../../Utils/multi-db-sqlite/types'
import { openSqliteDatabase } from '../../Utils/sqlite-driver'

const drivers =
	Number(process.versions.node.split('.')[0]) >= 22
		? (['better-sqlite3', 'node:sqlite'] as const)
		: (['better-sqlite3'] as const)
const modes = [...drivers, 'memory'] as const

const SELF_PN = '5511990000000@s.whatsapp.net'
const SELF_LID = '990000000000001@lid'
const SELF = [SELF_PN, SELF_LID]
const GROUP = '120363400000000001@g.us'
const lid = (i: number) => `${700_000 + i}@lid`
const pn = (i: number) => `55119${String(i).padStart(8, '0')}@s.whatsapp.net`
const key = (id: string): WAMessageKey => ({ remoteJid: GROUP, fromMe: true, id })
const proof = (recipientCount: number) => ({
	source: 'message_recipient_count' as const,
	recipientCount,
	authoritative: true,
	observedAt: 1
})
const turn = () => new Promise<void>(resolve => nextTurn(resolve))

/** Runs queue turns until nothing is scheduled or retrying for a few consecutive turns. */
const drain = async (queue: GroupAggregateQueue) => {
	let quiet = 0
	for (let i = 0; i < 100_000; i++) {
		await turn()
		const state = queue.diagnostics()
		if (state.scheduled || state.retrying) quiet = 0
		else if (++quiet > 3) return
	}

	throw new Error('queue never became idle')
}

const recorder = () => {
	const published: GroupReceiptAggregate[] = []
	const errors: unknown[] = []
	return {
		published,
		errors,
		publish: (aggregate: GroupReceiptAggregate) => published.push(aggregate),
		onError: (error: unknown) => errors.push(error)
	}
}

/** The socket's event buffer as the queue sees it: buffering, and a flush counter. */
const eventBuffer = () => {
	let buffering = false
	let flushes = 0
	return {
		buffer: { isBuffering: () => buffering, flushCount: () => flushes },
		start: () => {
			buffering = true
		},
		flush: () => {
			buffering = false
			flushes++
		}
	}
}

const silentLogger = (): ILogger =>
	({
		level: 'silent',
		child: () => silentLogger(),
		trace: () => {},
		debug: () => {},
		info: () => {},
		warn: () => {},
		error: () => {},
		fatal: () => {}
	}) as unknown as ILogger

const brief = (aggregate: GroupReceiptAggregate | undefined) =>
	aggregate && { evidenceState: aggregate.evidenceState, allRead: aggregate.allRead, readCount: aggregate.readCount }

for (const mode of modes) {
	describe(`group aggregate republication at a held publication (${mode})`, () => {
		let dir: string
		let db: SqliteDbLike | undefined
		let queue: GroupAggregateQueue | undefined
		const open = async () => {
			if (mode === 'memory') return undefined
			const opened = (await openSqliteDatabase(join(dir, 'msgstore.db'), undefined, { driver: mode })) as SqliteDbLike
			opened.pragma('journal_mode = WAL')
			opened.exec(MSGSTORE_SCHEMA)
			return opened
		}

		beforeEach(async () => {
			dir = await mkdtemp(join(tmpdir(), 'group-aggregate-held-'))
			db = await open()
		})
		afterEach(async () => {
			queue?.stop()
			queue = undefined
			db?.close()
			await rm(dir, { recursive: true, force: true })
		})

		type Kind = 'targeted' | 'invalidation' | 'conflict'
		const expectedState = (kind: Kind) =>
			kind === 'conflict'
				? { evidenceState: 'conflict', allRead: null, readCount: 2 }
				: { evidenceState: 'authoritative', allRead: true, readCount: 2 }

		/**
		 * K (2 recipients: one LID and one PN reader) is published, then a receipt of K is handled
		 * while the event buffer buffers (its publication is held) and, in the same window, an alias
		 * change of K's LID reader starts a republication pass that reaches K.
		 */
		const passAtHeldKey = async (ledger: GroupReceiptAggregateStore, kind: Kind) => {
			const K = key(`HELD-${kind}`)
			const buffer = eventBuffer()
			const first = recorder()
			queue = new GroupAggregateQueue(ledger, first.publish, first.onError, { eventBuffer: buffer.buffer })
			ledger.observeEvidence(K, proof(2))
			ledger.ingestReceipt(K, lid(1), 'read')
			ledger.ingestReceipt(K, pn(2), 'read')
			if (kind === 'conflict') queue.aliases([{ lid: lid(1), pn: pn(1) }])
			queue.publication(K)
			await drain(queue)
			// What the consumer believes before the change.
			expect(brief(first.published.at(-1))).toEqual(
				kind === 'conflict'
					? { evidenceState: 'authoritative', allRead: true, readCount: 2 }
					: { evidenceState: 'unknown', allRead: null, readCount: 2 }
			)
			const seen = first.published.length
			buffer.start()
			queue.publication(K)
			if (kind === 'invalidation')
				// Applied by another owner (its LID row is stamped), with a self-LID alias change: the
				// account-level invalidation's full pass from the first key covers and completes that row.
				ledger.applyAliasBatch([
					{ lid: lid(1), pn: pn(1) },
					{ lid: SELF_LID, pn: SELF_PN }
				])
			else queue.aliases([{ lid: lid(1), pn: kind === 'conflict' ? pn(9) : pn(1) }])
			for (let i = 0; i < 50 && ledger.get(K).evidenceState !== expectedState(kind).evidenceState; i++) await turn()
			expect(brief(ledger.get(K))).toEqual(expectedState(kind))
			await drain(queue)
			// The pass defers K: nothing of K is emitted before the flush, and nothing is completed.
			expect(first.published).toHaveLength(seen)
			expect(queue.diagnostics()).toMatchObject({ held: 1 })
			if (kind === 'invalidation')
				expect(ledger.aliasRepublication().completed).not.toBe(ledger.aliasInvalidationVersion())
			else expect(ledger.pendingTargetedRepublication(10)).toEqual([lid(1)])
			return { K, buffer, first }
		}

		for (const kind of ['targeted', 'invalidation', 'conflict'] as const)
			it(`republishes K on the next queue after a close while its ${kind} pass deferred K's held publication`, async () => {
				const ledger = new GroupReceiptAggregateStore(db, SELF)
				const { K, first } = await passAtHeldKey(ledger, kind)
				// Close before the buffer flushes: the held publication is dropped with the queue.
				queue!.stop()

				const second = recorder()
				queue = new GroupAggregateQueue(
					mode === 'memory' ? ledger : new GroupReceiptAggregateStore(db, SELF),
					second.publish,
					second.onError
				)
				await drain(queue)
				expect(brief(second.published.filter(aggregate => aggregate.key.id === K.id).at(-1))).toEqual(
					expectedState(kind)
				)
				queue.stop()
				// The pass the second queue completed is not replayed by a later one.
				const third = recorder()
				queue = new GroupAggregateQueue(
					mode === 'memory' ? ledger : new GroupReceiptAggregateStore(db, SELF),
					third.publish,
					third.onError
				)
				await drain(queue)
				expect(third.published).toEqual([])
				expect([...first.errors, ...second.errors, ...third.errors]).toEqual([])
			})

		if (mode !== 'memory')
			for (const kind of ['targeted', 'conflict'] as const)
				it(`republishes K after a crash while its ${kind} pass deferred K's held publication`, async () => {
					const { K } = await passAtHeldKey(new GroupReceiptAggregateStore(db, SELF), kind)
					const crashed = queue!
					// Crash: the process loses its connection and its queue memory; no teardown code runs.
					db!.close()
					db = await open()
					try {
						const second = recorder()
						queue = new GroupAggregateQueue(new GroupReceiptAggregateStore(db, SELF), second.publish, second.onError)
						await drain(queue)
						expect(brief(second.published.filter(aggregate => aggregate.key.id === K.id).at(-1))).toEqual(
							expectedState(kind)
						)
						expect(second.errors).toEqual([])
					} finally {
						crashed.stop()
					}
				})

		it('publishes the held key once after the flush, through the pass that deferred it, and then completes the pass', async () => {
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			const { K, buffer, first } = await passAtHeldKey(ledger, 'targeted')
			const seen = first.published.length
			buffer.flush()
			queue!.eventsDelivered()
			await drain(queue!)
			expect(first.published.slice(seen).map(brief)).toEqual([expectedState('targeted')])
			expect(first.published.at(-1)!.key).toEqual(K)
			expect(ledger.pendingTargetedRepublication(10)).toEqual([])
			expect(queue!.diagnostics()).toMatchObject({ held: 0, backlog: 0 })
			expect(first.errors).toEqual([])
		})

		it('returns the publication released to a pass that deferred its only key to the backlog when a new invalidation replaces the pass', async () => {
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			const { K, buffer, first } = await passAtHeldKey(ledger, 'targeted')
			const seen = first.published.length
			// In one turn: the flush hands K to the pass that deferred it, then a new invalidation replaces it.
			buffer.flush()
			ledger.applyAliasBatch([{ lid: SELF_LID, pn: SELF_PN }])
			queue!.eventsDelivered()
			await drain(queue!)
			const ofK = first.published.slice(seen).filter(aggregate => aggregate.key.id === K.id)
			expect(ofK.length).toBeGreaterThanOrEqual(1)
			expect(brief(ofK.at(-1))).toEqual(expectedState('targeted'))
			expect(ledger.aliasRepublication().completed).toBe(ledger.aliasInvalidationVersion())
			expect(ledger.pendingTargetedRepublication(10)).toEqual([])
			expect(first.errors).toEqual([])
		})

		/**
		 * `count` keys, each with K's two readers, are published; then a receipt of key `held` is
		 * handled while the event buffer buffers (its publication is held) and, in the same window, an
		 * alias change of the LID reader starts a pass over every key. The pass goes on past the held
		 * key: every other key is published before the flush, the held one is not, and the pass neither
		 * completes nor records a resume point past the held key.
		 */
		const passPastHeldKey = async (ledger: GroupReceiptAggregateStore, kind: Kind, count: number, held: number) => {
			const keys = Array.from({ length: count }, (_, i) => key(`PASS-${kind}-${String(i).padStart(3, '0')}`))
			const K = keys[held]!
			const buffer = eventBuffer()
			const first = recorder()
			queue = new GroupAggregateQueue(ledger, first.publish, first.onError, { eventBuffer: buffer.buffer })
			for (const k of keys) {
				ledger.observeEvidence(k, proof(2))
				ledger.ingestReceipt(k, lid(1), 'read')
				ledger.ingestReceipt(k, pn(2), 'read')
			}

			if (kind === 'conflict') queue.aliases([{ lid: lid(1), pn: pn(1) }])
			await drain(queue)
			const seen = first.published.length
			buffer.start()
			queue.publication(K)
			if (kind === 'invalidation')
				ledger.applyAliasBatch([
					{ lid: lid(1), pn: pn(1) },
					{ lid: SELF_LID, pn: SELF_PN }
				])
			else queue.aliases([{ lid: lid(1), pn: kind === 'conflict' ? pn(9) : pn(1) }])
			await drain(queue)
			const during = first.published.slice(seen)
			expect(new Set(during.map(aggregate => aggregate.key.id))).toEqual(
				new Set(keys.filter(k => k !== K).map(k => k.id))
			)
			for (const aggregate of during) expect(brief(aggregate)).toEqual(expectedState(kind))
			expect(queue.diagnostics()).toMatchObject({ held: 1 })
			if (kind === 'invalidation') {
				const { completed, resume } = ledger.aliasRepublication()
				expect(completed).not.toBe(ledger.aliasInvalidationVersion())
				// The resume points recorded every 64 keys before the pass reached K stand; none past it.
				const recorded = Math.floor(held / 64) * 64
				expect(resume?.after.id).toBe(recorded ? keys[recorded - 1]!.id : undefined)
			} else expect(ledger.pendingTargetedRepublication(10)).toEqual([lid(1)])
			return { K, buffer, first }
		}

		// 130 keys and K at index 70: an invalidation pass records its first resume point (after 64
		// keys) before it reaches K, and would record the next one past K.
		for (const kind of ['targeted', 'invalidation', 'conflict'] as const) {
			it(`publishes the other keys of a ${kind} pass before the flush and republishes the held key on the next queue after a close`, async () => {
				const ledger = new GroupReceiptAggregateStore(db, SELF)
				const { K, first } = await passPastHeldKey(ledger, kind, 130, 70)
				queue!.stop()

				const second = recorder()
				queue = new GroupAggregateQueue(
					mode === 'memory' ? ledger : new GroupReceiptAggregateStore(db, SELF),
					second.publish,
					second.onError
				)
				await drain(queue)
				expect(brief(second.published.filter(aggregate => aggregate.key.id === K.id).at(-1))).toEqual(
					expectedState(kind)
				)
				queue.stop()
				const third = recorder()
				queue = new GroupAggregateQueue(
					mode === 'memory' ? ledger : new GroupReceiptAggregateStore(db, SELF),
					third.publish,
					third.onError
				)
				await drain(queue)
				expect(third.published).toEqual([])
				expect([...first.errors, ...second.errors, ...third.errors]).toEqual([])
			})

			if (mode !== 'memory')
				it(`republishes the held key after a crash while its ${kind} pass went on past it`, async () => {
					const { K } = await passPastHeldKey(new GroupReceiptAggregateStore(db, SELF), kind, 130, 70)
					const crashed = queue!
					db!.close()
					db = await open()
					try {
						const second = recorder()
						queue = new GroupAggregateQueue(new GroupReceiptAggregateStore(db, SELF), second.publish, second.onError)
						await drain(queue)
						expect(brief(second.published.filter(aggregate => aggregate.key.id === K.id).at(-1))).toEqual(
							expectedState(kind)
						)
						expect(second.errors).toEqual([])
					} finally {
						crashed.stop()
					}
				})

			it(`publishes the held key once after the flush and then completes the ${kind} pass that went on past it`, async () => {
				const ledger = new GroupReceiptAggregateStore(db, SELF)
				const { K, buffer, first } = await passPastHeldKey(ledger, kind, 130, 70)
				const seen = first.published.length
				buffer.flush()
				queue!.eventsDelivered()
				await drain(queue!)
				expect(first.published.slice(seen).map(aggregate => aggregate.key.id)).toEqual([K.id])
				expect(brief(first.published.at(-1))).toEqual(expectedState(kind))
				if (kind === 'invalidation')
					expect(ledger.aliasRepublication()).toEqual({ completed: ledger.aliasInvalidationVersion() })
				else expect(ledger.pendingTargetedRepublication(10)).toEqual([])
				expect(queue!.diagnostics()).toMatchObject({ held: 0, backlog: 0 })
				expect(first.errors).toEqual([])
			})
		}

		it('returns the publication released to a pass that went on past it when a new invalidation replaces the pass', async () => {
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			const { K, buffer, first } = await passPastHeldKey(ledger, 'targeted', 130, 70)
			const seen = first.published.length
			buffer.flush()
			ledger.applyAliasBatch([{ lid: SELF_LID, pn: SELF_PN }])
			queue!.eventsDelivered()
			await drain(queue!)
			const ofK = first.published.slice(seen).filter(aggregate => aggregate.key.id === K.id)
			expect(ofK.length).toBeGreaterThanOrEqual(1)
			expect(brief(ofK.at(-1))).toEqual(expectedState('targeted'))
			expect(ledger.aliasRepublication()).toEqual({ completed: ledger.aliasInvalidationVersion() })
			expect(ledger.pendingTargetedRepublication(10)).toEqual([])
			expect(queue!.diagnostics()).toMatchObject({ held: 0, backlog: 0 })
			expect(first.errors).toEqual([])
		})

		it('publishes the other keys of a pass while a never-flushed real event buffer holds one key until its timeout', async () => {
			jest.useFakeTimers()
			const ev = makeEventBuffer(silentLogger(), { enableAdaptiveTimeout: false, bufferTimeoutMs: 3000 })
			let stopWake = () => {}

			try {
				const ledger = new GroupReceiptAggregateStore(db, SELF)
				const keys = Array.from({ length: 20 }, (_, i) => key(`NEVER-FLUSHED-${String(i).padStart(2, '0')}`))
				for (const k of keys) {
					ledger.observeEvidence(k, proof(2))
					ledger.ingestReceipt(k, lid(1), 'read')
					ledger.ingestReceipt(k, pn(2), 'read')
				}

				const first = recorder()
				const wake = { isBuffering: () => ev.isBuffering(), flushCount: () => ev.getStatistics().totalFlushes }
				queue = new GroupAggregateQueue(ledger, first.publish, first.onError, { eventBuffer: wake })
				const live = queue
				stopWake = ev.process(() => live.eventsDelivered())
				await jest.advanceTimersByTimeAsync(100)
				// A buffered scope that is never flushed by its caller: only the buffer's timeout ends it.
				ev.buffer()
				ev.emit('message-receipt.update', [{ key: keys[0]!, receipt: { userJid: pn(3), readTimestamp: 1 } }])
				queue.publication(keys[0]!)
				queue.aliases([{ lid: lid(1), pn: pn(1) }])
				await jest.advanceTimersByTimeAsync(1000)
				expect(ev.isBuffering()).toBe(true)
				expect(first.published.map(aggregate => aggregate.key.id).sort()).toEqual(keys.slice(1).map(k => k.id))
				for (const aggregate of first.published) expect(brief(aggregate)).toEqual(expectedState('targeted'))
				expect(ledger.pendingTargetedRepublication(10)).toEqual([lid(1)])
				await jest.advanceTimersByTimeAsync(2100)
				expect(ev.getStatistics()).toMatchObject({ totalFlushes: 1, forcedFlushes: 1 })
				expect(first.published.slice(19).map(aggregate => aggregate.key.id)).toEqual([keys[0]!.id])
				expect(brief(first.published.at(-1))).toEqual(expectedState('targeted'))
				expect(ledger.pendingTargetedRepublication(10)).toEqual([])
				expect(first.errors).toEqual([])
			} finally {
				stopWake()
				queue?.stop()
				ev.destroy()
				jest.useRealTimers()
			}
		})

		it('waits again for a held key the flush released to the pass when it is held again before the pass publishes it', async () => {
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			const { K, buffer, first } = await passPastHeldKey(ledger, 'targeted', 3, 1)
			const seen = first.published.length
			// The pass's first read of K after the flush fails (transient): K stays with the pass.
			const get = jest.spyOn(ledger, 'get').mockImplementationOnce(() => {
				throw new Error('transient read fault')
			})
			try {
				buffer.flush()
				queue!.eventsDelivered()
				for (let i = 0; i < 50 && !get.mock.calls.length; i++) await turn()
				expect(get).toHaveBeenCalledTimes(1)
				// A new receipt of K is handled while the buffer buffers again, before the retry.
				buffer.start()
				queue!.publication(K)
				await drain(queue!)
				expect(first.published).toHaveLength(seen)
				expect(ledger.pendingTargetedRepublication(10)).toEqual([lid(1)])
				expect(queue!.diagnostics()).toMatchObject({ held: 1 })
				buffer.flush()
				queue!.eventsDelivered()
				await drain(queue!)
			} finally {
				get.mockRestore()
			}

			expect(first.published.slice(seen).map(aggregate => aggregate.key.id)).toEqual([K.id])
			expect(brief(first.published.at(-1))).toEqual(expectedState('targeted'))
			expect(ledger.pendingTargetedRepublication(10)).toEqual([])
			expect(queue!.diagnostics()).toMatchObject({ held: 0, backlog: 0 })
			expect(first.errors).toEqual([expect.objectContaining({ message: 'transient read fault' })])
		})

		it('publishes a key the flush released to the pass once when it is requested again without buffering before the pass publishes it', async () => {
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			const { K, buffer, first } = await passPastHeldKey(ledger, 'targeted', 3, 1)
			const seen = first.published.length
			// The pass's first read of K after the flush fails (transient): K stays with the pass.
			const get = jest.spyOn(ledger, 'get').mockImplementationOnce(() => {
				throw new Error('transient read fault')
			})
			try {
				buffer.flush()
				queue!.eventsDelivered()
				for (let i = 0; i < 50 && !get.mock.calls.length; i++) await turn()
				expect(get).toHaveBeenCalledTimes(1)
				// The key released to the pass still counts as a pending publication.
				expect(queue!.diagnostics()).toMatchObject({ held: 0, backlog: 1 })
				// A new receipt of K is handled without buffering: the pass's later read covers it.
				ledger.ingestReceipt(K, pn(3), 'read')
				queue!.publication(K)
				expect(queue!.diagnostics()).toMatchObject({ held: 0, backlog: 1 })
				await drain(queue!)
			} finally {
				get.mockRestore()
			}

			expect(first.published.slice(seen).map(aggregate => aggregate.key.id)).toEqual([K.id])
			expect(brief(first.published.at(-1))).toEqual({ evidenceState: 'authoritative', allRead: true, readCount: 3 })
			expect(ledger.pendingTargetedRepublication(10)).toEqual([])
			expect(queue!.diagnostics()).toMatchObject({ held: 0, backlog: 0 })
			expect(first.errors).toEqual([expect.objectContaining({ message: 'transient read fault' })])
		})

		it('counts the deferred keys the flush released to the pass in the publication bound and in the backlog', async () => {
			const max = 8
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			const keys = Array.from({ length: 2 * max }, (_, i) => key(`BOUND-${String(i).padStart(2, '0')}`))
			for (const k of keys) {
				ledger.observeEvidence(k, proof(2))
				ledger.ingestReceipt(k, lid(1), 'read')
				ledger.ingestReceipt(k, pn(2), 'read')
			}

			const buffer = eventBuffer()
			const first = recorder()
			queue = new GroupAggregateQueue(ledger, first.publish, first.onError, {
				maxPendingPublications: max,
				eventBuffer: buffer.buffer
			})
			await drain(queue)
			// The first `max` keys are held, and an account-level invalidation's full pass defers all of them.
			buffer.start()
			for (const k of keys.slice(0, max)) queue.publication(k)
			ledger.applyAliasBatch([
				{ lid: lid(1), pn: pn(1) },
				{ lid: SELF_LID, pn: SELF_PN }
			])
			await drain(queue)
			expect(new Set(first.published.map(aggregate => aggregate.key.id))).toEqual(
				new Set(keys.slice(max).map(k => k.id))
			)
			expect(queue.diagnostics()).toMatchObject({ backlog: max, held: max, degraded: false })
			// The flush hands all of them to the pass, which publishes one per stream step.
			const seen = first.published.length
			buffer.flush()
			queue.eventsDelivered()
			for (let i = 0; i < 50 && first.published.length === seen; i++) await turn()
			expect(first.published).toHaveLength(seen + 1)
			// The other max - 1 still wait for their publication through the pass.
			expect(queue.diagnostics()).toMatchObject({ backlog: max - 1, held: 0, degraded: false })
			// The next buffered window: one more held publication fits, the next ones degrade instead.
			buffer.start()
			for (const k of keys.slice(max)) queue.publication(k)
			expect(queue.diagnostics()).toMatchObject({ backlog: max, held: 1, degraded: true })
			expect(first.errors).toEqual([expect.objectContaining({ code: 'GROUP_AGGREGATE_BACKLOG_DEGRADED' })])
			buffer.flush()
			queue.eventsDelivered()
			await drain(queue)
			for (const k of keys)
				expect(brief(first.published.filter(aggregate => aggregate.key.id === k.id).at(-1))).toEqual(
					brief(ledger.get(k))
				)
			expect(ledger.aliasRepublication()).toEqual({ completed: ledger.aliasInvalidationVersion() })
			expect(queue.diagnostics()).toMatchObject({ backlog: 0, held: 0, degraded: false })
			expect(first.errors).toHaveLength(1)
		})
	})
}

for (const driver of drivers) {
	describe(`group aggregate inbox written by another owner (${driver})`, () => {
		let dir: string
		let db: SqliteDbLike
		const queues: GroupAggregateQueue[] = []
		const extra: SqliteDbLike[] = []
		const open = async () => {
			const opened = (await openSqliteDatabase(join(dir, 'msgstore.db'), undefined, { driver })) as SqliteDbLike
			opened.pragma('journal_mode = WAL')
			opened.exec(MSGSTORE_SCHEMA)
			return opened
		}

		beforeEach(async () => {
			dir = await mkdtemp(join(tmpdir(), 'group-aggregate-late-inbox-'))
			db = await open()
		})
		afterEach(async () => {
			for (const queue of queues.splice(0)) queue.stop()
			for (const other of extra.splice(0)) other.close()
			db.close()
			await rm(dir, { recursive: true, force: true })
		})

		/** An old socket's queue resolved K's LID reader, then stopped; a new queue drained everything. */
		const reconnected = async () => {
			const K = key('LATE')
			const oldLedger = new GroupReceiptAggregateStore(db, SELF)
			const old = new GroupAggregateQueue(
				oldLedger,
				() => {},
				() => {}
			)
			queues.push(old)
			oldLedger.observeEvidence(K, proof(2))
			oldLedger.ingestReceipt(K, lid(1), 'read')
			oldLedger.ingestReceipt(K, pn(2), 'read')
			old.aliases([{ lid: lid(1), pn: pn(1) }])
			await drain(old)
			old.stop()
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			const live = recorder()
			const queue = new GroupAggregateQueue(ledger, live.publish, live.onError)
			queues.push(queue)
			await drain(queue)
			expect(brief(ledger.get(K))).toEqual({ evidenceState: 'authoritative', allRead: true, readCount: 2 })
			return { K, old, ledger, queue, live }
		}

		it('applies a pair the stopped old queue writes into the inbox after the new queue drained it', async () => {
			const { K, old, ledger, queue, live } = await reconnected()
			// The old socket's deferred Signal/LID drain commits a conflicting pair: its listener
			// still writes the durable inbox. No new pair and no reconnect follow.
			old.aliases([{ lid: lid(1), pn: pn(9) }])
			expect(ledger.pendingAliases()).toEqual([{ lid: lid(1), pn: pn(9) }])
			for (let i = 0; i < 200 && ledger.get(K).evidenceState !== 'conflict'; i++) await turn()
			await drain(queue)
			expect(brief(ledger.get(K))).toEqual({ evidenceState: 'conflict', allRead: null, readCount: 2 })
			expect(brief(live.published.filter(aggregate => aggregate.key.id === K.id).at(-1))).toEqual({
				evidenceState: 'conflict',
				allRead: null,
				readCount: 2
			})
			expect(ledger.pendingAliases()).toEqual([])
			expect(live.errors).toEqual([])
		})

		it('applies an inbox row written through another handle of the database at the next retention slice', async () => {
			const { K, ledger, queue, live } = await reconnected()
			const other = await open()
			extra.push(other)
			// Another handle's capture notifies nobody on this handle.
			expect(new GroupReceiptAggregateStore(other, SELF).captureAliases([{ lid: lid(1), pn: pn(9) }])).toBe(1)
			await drain(queue)
			expect(ledger.get(K).evidenceState).toBe('authoritative')
			// Any key write (here an unrelated receipt) leads to a slice before the queue goes idle.
			ledger.ingestReceipt(key('OTHER'), pn(5), 'read')
			for (let i = 0; i < 200 && ledger.get(K).evidenceState !== 'conflict'; i++) await turn()
			await drain(queue)
			expect(brief(live.published.filter(aggregate => aggregate.key.id === K.id).at(-1))).toEqual({
				evidenceState: 'conflict',
				allRead: null,
				readCount: 2
			})
			expect(ledger.pendingAliases()).toEqual([])
			expect(live.errors).toEqual([])
		})
	})

	describe(`group aggregate self identities that cannot be persisted (${driver})`, () => {
		let dir: string
		let db: SqliteDbLike
		let queue: GroupAggregateQueue | undefined
		afterEach(async () => {
			queue?.stop()
			queue = undefined
			jest.useRealTimers()
			db.close()
			await rm(dir, { recursive: true, force: true })
		})

		it('reports a non-transient persistence failure at a decreasing rate and keeps running retention', async () => {
			const start = 1_800_000_000_000
			jest.useFakeTimers({ now: start })
			dir = await mkdtemp(join(tmpdir(), 'group-aggregate-self-fault-'))
			db = (await openSqliteDatabase(join(dir, 'msgstore.db'), undefined, { driver })) as SqliteDbLike
			db.pragma('journal_mode = WAL')
			db.exec(MSGSTORE_SCHEMA)
			const other = (await openSqliteDatabase(join(dir, 'msgstore.db'), undefined, { driver })) as SqliteDbLike
			db.pragma('busy_timeout = 0')
			other.exec('BEGIN IMMEDIATE')
			let ledger: GroupReceiptAggregateStore
			try {
				// Lock contention: the constructor defers the self identities to the first slice.
				ledger = new GroupReceiptAggregateStore(db, SELF)
			} finally {
				other.exec('ROLLBACK')
				other.close()
			}

			const selfRows = () =>
				(
					db.prepare("SELECT COUNT(*) AS count FROM engine_group_aggregate_meta WHERE name GLOB 'self_*'").get() as {
						count: number
					}
				).count
			const retained = (id: string) => !!db.prepare('SELECT 1 FROM engine_group_aggregate_touch WHERE key_id=?').get(id)
			// Then a fault that is not lock contention refuses exactly those writes.
			db.exec(
				"CREATE TRIGGER reject_self BEFORE INSERT ON engine_group_aggregate_meta WHEN NEW.name GLOB 'self_*' BEGIN SELECT RAISE(ABORT, 'self identity write refused'); END"
			)
			ledger.ingestReceipt(key('AGED'), pn(1), 'read')
			jest.setSystemTime(start + GROUP_AGGREGATE_RETENTION_MS + 60_000)
			const errors: unknown[] = []
			queue = new GroupAggregateQueue(
				ledger,
				() => {},
				error => errors.push(error)
			)
			// Ten minutes of steady traffic: one receipt per second, each followed by an idle slice.
			for (let second = 0; second < 600; second++) {
				ledger.ingestReceipt(key('TRAFFIC'), pn(2 + (second % 50)), 'read')
				await jest.advanceTimersByTimeAsync(1000)
			}

			// Retention is not held behind the failing persistence: the aged key is retired.
			expect(retained('AGED')).toBe(false)
			expect(retained('TRAFFIC')).toBe(true)
			// One report per attempt, attempts 1 s, 2 s, 4 s ... apart: about 10 in 10 minutes, not one per slice.
			expect(errors.length).toBeGreaterThanOrEqual(5)
			expect(errors.length).toBeLessThanOrEqual(11)
			for (const error of errors) expect(error).toMatchObject({ code: 'GROUP_AGGREGATE_SELF_IDENTITIES_NOT_PERSISTED' })
			expect(selfRows()).toBe(0)

			// Once the fault is gone, the next slice after the retry delay persists them.
			db.exec('DROP TRIGGER reject_self')
			await jest.advanceTimersByTimeAsync(1_100_000)
			ledger.ingestReceipt(key('TRAFFIC'), pn(60), 'read')
			await jest.advanceTimersByTimeAsync(100)
			expect(selfRows()).toBe(2)
			const reported = errors.length
			for (let minute = 0; minute < 60; minute++) {
				ledger.ingestReceipt(key('TRAFFIC'), pn(61 + minute), 'read')
				await jest.advanceTimersByTimeAsync(60_000)
			}

			expect(errors).toHaveLength(reported)
		})
	})
}
