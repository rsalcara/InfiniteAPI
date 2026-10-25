import { jest } from '@jest/globals'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { setImmediate as nextTurn } from 'timers'
import type { GroupReceiptAggregate, WAMessageKey } from '../../Types/Message'
import { GroupAggregateQueue } from '../../Utils/group-aggregate-queue'
import {
	GROUP_AGGREGATE_MAX_TARGETED_REPUBLICATION_LIDS,
	GroupReceiptAggregateStore
} from '../../Utils/group-receipt-aggregate'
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
const GROUP_A = '120363400000000001@g.us'
const GROUP_B = '120363400000000002@g.us'
const lid = (i: number) => `${700_000 + i}@lid`
const pn = (i: number) => `55119${String(i).padStart(8, '0')}@s.whatsapp.net`
const keyIn = (chat: string, i: number): WAMessageKey => ({
	remoteJid: chat,
	fromMe: true,
	id: `K${String(i).padStart(5, '0')}`
})
const turn = () => new Promise<void>(resolve => nextTurn(resolve))

/** Runs queue turns until nothing is scheduled or retrying for a few consecutive turns. */
const drain = async (queue: GroupAggregateQueue) => {
	let quiet = 0
	for (let i = 0; i < 500_000; i++) {
		await turn()
		const state = queue.diagnostics()
		if (state.scheduled || state.retrying) quiet = 0
		else if (++quiet > 3) return
	}

	throw new Error('queue never became idle')
}

/** What the socket receipt hook does for one LID receipt whose PN the mapping store resolved. */
const hookReceipt = (
	ledger: GroupReceiptAggregateStore,
	queue: GroupAggregateQueue,
	key: WAMessageKey,
	member: number,
	kind: 'delivery' | 'read'
) => {
	ledger.ingestReceipt(key, lid(member), kind)
	queue.publication(key)
	queue.aliases([{ lid: lid(member), pn: pn(member) }])
}

for (const mode of modes) {
	describe(`group aggregate alias amplification (${mode})`, () => {
		let dir: string | undefined
		let db: SqliteDbLike | undefined
		let queue: GroupAggregateQueue | undefined
		const open = async () => {
			if (mode === 'memory') return undefined
			const opened = (await openSqliteDatabase(join(dir!, 'msgstore.db'), undefined, { driver: mode })) as SqliteDbLike
			opened.pragma('journal_mode = WAL')
			opened.pragma('synchronous = NORMAL')
			opened.exec(MSGSTORE_SCHEMA)
			return opened
		}

		beforeEach(async () => {
			dir = await mkdtemp(join(tmpdir(), 'group-alias-amplification-'))
			db = await open()
		})
		afterEach(async () => {
			queue?.stop()
			queue = undefined
			jest.restoreAllMocks()
			db?.close()
			await rm(dir!, { recursive: true, force: true })
		})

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

		it('republishes only the receipt key when already-applied aliases repeat on every receipt', async () => {
			const KEYS = 200
			const MEMBERS = 40
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			const sink = recorder()
			queue = new GroupAggregateQueue(ledger, sink.publish, sink.onError)
			for (let k = 0; k < KEYS; k++)
				for (let m = 0; m < MEMBERS; m++) ledger.ingestReceipt(keyIn(GROUP_A, k), lid(m), 'read')
			// Unrelated group whose members' aliases are also known.
			for (let k = 0; k < 50; k++) ledger.ingestReceipt(keyIn(GROUP_B, k), lid(10_000 + (k % 5)), 'read')
			queue.aliases(Array.from({ length: MEMBERS }, (_, m) => ({ lid: lid(m), pn: pn(m) })))
			queue.aliases(Array.from({ length: 5 }, (_, m) => ({ lid: lid(10_000 + m), pn: pn(10_000 + m) })))
			queue.aliases([{ lid: SELF_LID, pn: SELF_PN }])
			await drain(queue)
			const version = ledger.aliasInvalidationVersion()
			sink.published.length = 0
			const apply = jest.spyOn(ledger, 'applyAliasBatch')

			// One new message: every member delivers and reads it; the hook re-offers each known alias.
			const fresh = keyIn(GROUP_A, KEYS)
			let receipts = 0
			for (const kind of ['delivery', 'read'] as const)
				for (let m = 0; m < MEMBERS; m++) {
					hookReceipt(ledger, queue, fresh, m, kind)
					if (++receipts % 10 === 0) await turn()
				}

			await drain(queue)
			expect(sink.errors).toEqual([])
			expect(new Set(sink.published.map(aggregate => aggregate.key.id))).toEqual(new Set([fresh.id]))
			// Coalesced: at most one publication per burst of receipts between turns, never per retained key.
			expect(sink.published.length).toBeLessThanOrEqual(receipts / 10 + 1)
			expect(sink.published.at(-1)).toMatchObject({ key: fresh, readCount: MEMBERS, deliveredCount: MEMBERS })
			// Unchanged pairs never reach alias reconciliation and never invalidate the ledger.
			expect(apply).not.toHaveBeenCalled()
			expect(ledger.pendingAliases()).toEqual([])
			expect(ledger.aliasInvalidationVersion()).toBe(version)
		}, 120_000)

		it('does not widen to unrelated groups when more than 256 known members receipt one message', async () => {
			const MEMBERS = 600
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			const sink = recorder()
			queue = new GroupAggregateQueue(ledger, sink.publish, sink.onError)
			for (let k = 0; k < 300; k++) ledger.ingestReceipt(keyIn(GROUP_B, k), lid(10_000 + (k % 5)), 'read')
			queue.aliases(Array.from({ length: MEMBERS }, (_, m) => ({ lid: lid(m), pn: pn(m) })))
			await drain(queue)
			sink.published.length = 0

			const fresh = keyIn(GROUP_A, 0)
			for (let m = 0; m < MEMBERS; m++) hookReceipt(ledger, queue, fresh, m, 'read')
			await drain(queue)
			expect(sink.errors).toEqual([])
			expect(sink.published.filter(aggregate => aggregate.key.remoteJid === GROUP_B)).toEqual([])
			expect(sink.published.at(-1)).toMatchObject({ key: fresh, readCount: MEMBERS })
		}, 120_000)

		it('applies more than 256 real alias changes through targeted passes, never a full pass', async () => {
			const MEMBERS = 600
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			const sink = recorder()
			queue = new GroupAggregateQueue(ledger, sink.publish, sink.onError)
			const fresh = keyIn(GROUP_A, 0)
			ledger.observeEvidence(fresh, {
				source: 'message_recipient_count',
				recipientCount: MEMBERS,
				authoritative: true,
				observedAt: 1
			})
			for (let m = 0; m < MEMBERS; m++) ledger.ingestReceipt(fresh, lid(m), 'read')
			for (let k = 0; k < 300; k++) ledger.ingestReceipt(keyIn(GROUP_B, k), lid(10_000 + (k % 5)), 'read')
			await drain(queue)
			sink.published.length = 0
			const allKeys = jest.spyOn(ledger, 'allKeys')

			// Every member's alias is learned at once: 600 changed LIDs referenced by the same key.
			queue.aliases(Array.from({ length: MEMBERS }, (_, m) => ({ lid: lid(m), pn: pn(m) })))
			await drain(queue)
			expect(sink.errors).toEqual([])
			expect(allKeys).not.toHaveBeenCalled()
			expect(sink.published.filter(aggregate => aggregate.key.remoteJid === GROUP_B)).toEqual([])
			// Each targeted pass (one or more alias batches, at most 256 LIDs) republishes the key once.
			expect(sink.published.length).toBeGreaterThanOrEqual(1)
			expect(sink.published.length).toBeLessThanOrEqual(Math.ceil(MEMBERS / 64))
			expect(ledger.pendingAliases()).toEqual([])
			expect(sink.published.at(-1)).toMatchObject({
				key: fresh,
				readCount: MEMBERS,
				evidenceState: 'authoritative',
				allRead: true
			})
		}, 120_000)

		it('republishes each key referencing a changed alias once, and nothing for repeated deliveries', async () => {
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			const sink = recorder()
			queue = new GroupAggregateQueue(ledger, sink.publish, sink.onError)
			const target = lid(1)
			for (let k = 0; k < 50; k++) {
				ledger.ingestReceipt(keyIn(GROUP_A, k), target, 'read')
				ledger.ingestReceipt(keyIn(GROUP_B, k), lid(2), 'read')
			}

			await drain(queue)
			sink.published.length = 0
			queue.aliases([{ lid: target, pn: pn(1) }])
			await drain(queue)
			const ids = sink.published.map(aggregate => `${aggregate.key.remoteJid}/${aggregate.key.id}`)
			expect(ids.sort()).toEqual(Array.from({ length: 50 }, (_, k) => `${GROUP_A}/${keyIn(GROUP_A, k).id}`).sort())

			// The same pair again, from the hook, committed events and duplicates: no further publication.
			sink.published.length = 0
			for (let i = 0; i < 100; i++) {
				queue.aliases([{ lid: target, pn: pn(1) }])
				if (i % 7 === 0) await turn()
			}

			await drain(queue)
			expect(sink.published).toEqual([])
			// A real change of the same LID is again a targeted republication of exactly those keys.
			queue.aliases([{ lid: target, pn: pn(99) }])
			await drain(queue)
			expect(sink.published).toHaveLength(50)
			for (const aggregate of sink.published)
				expect(aggregate).toMatchObject({ key: { remoteJid: GROUP_A }, evidenceState: 'conflict' })
			expect(sink.errors).toEqual([])
		})

		it('reports from an alias batch only LIDs whose state changed and that a retained key references', () => {
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			ledger.ingestReceipt(keyIn(GROUP_A, 0), lid(1), 'read')
			ledger.observeEvidence(keyIn(GROUP_A, 1), {
				source: 'message_recipient_count',
				recipientCount: 1,
				authoritative: true,
				observedAt: 1,
				recipientJids: [lid(2)]
			})
			expect(ledger.applyAliasBatch([{ lid: lid(1), pn: pn(1) }]).sort()).toEqual([lid(1)])
			expect(ledger.applyAliasBatch([{ lid: lid(1), pn: pn(1) }])).toEqual([])
			// An unreferenced LID changes alias state but affects no retained key.
			expect(ledger.applyAliasBatch([{ lid: lid(3), pn: pn(3) }])).toEqual([])
			expect(
				ledger
					.applyAliasBatch([
						{ lid: lid(1), pn: pn(9) },
						{ lid: lid(2), pn: pn(2) }
					])
					.sort()
			).toEqual([lid(1), lid(2)])
			// A conflict tombstone is sticky: another PN changes nothing.
			expect(ledger.applyAliasBatch([{ lid: lid(1), pn: pn(10) }])).toEqual([])
			expect(ledger.get(keyIn(GROUP_A, 0))).toMatchObject({ evidenceState: 'conflict' })
		})

		it('does not republish on a new queue after a previous queue completed the invalidation pass', async () => {
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			for (let k = 0; k < 150; k++) ledger.ingestReceipt(keyIn(GROUP_A, k), lid(k % 7), 'read')
			const first = recorder()
			queue = new GroupAggregateQueue(ledger, first.publish, first.onError)
			// A self-LID mapping change is an account-level invalidation: one full republication.
			queue.aliases([{ lid: SELF_LID, pn: SELF_PN }])
			await drain(queue)
			expect(ledger.aliasInvalidationVersion()).toBeGreaterThan(0)
			expect(new Set(first.published.map(aggregate => aggregate.key.id)).size).toBe(150)
			queue.stop()

			// Reconnect: a new owner and queue on the same ledger.
			const reopened = mode === 'memory' ? ledger : new GroupReceiptAggregateStore(db, SELF)
			const second = recorder()
			queue = new GroupAggregateQueue(reopened, second.publish, second.onError)
			await drain(queue)
			expect(second.published).toEqual([])
			expect([...first.errors, ...second.errors]).toEqual([])
		})

		it('resumes an interrupted invalidation pass after its last confirmed page instead of starting over', async () => {
			const KEYS = 300
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			for (let k = 0; k < KEYS; k++) ledger.ingestReceipt(keyIn(GROUP_A, k), lid(k % 7), 'read')
			const first = recorder()
			queue = new GroupAggregateQueue(ledger, first.publish, first.onError)
			queue.aliases([{ lid: SELF_LID, pn: SELF_PN }])
			for (let i = 0; i < 100_000 && new Set(first.published.map(a => a.key.id)).size < 100; i++) await turn()
			queue.stop()
			const firstIds = new Set(first.published.map(aggregate => aggregate.key.id))
			expect(firstIds.size).toBeGreaterThanOrEqual(100)
			expect(firstIds.size).toBeLessThan(KEYS)

			const reopened = mode === 'memory' ? ledger : new GroupReceiptAggregateStore(db, SELF)
			const second = recorder()
			queue = new GroupAggregateQueue(reopened, second.publish, second.onError)
			await drain(queue)
			const secondIds = second.published.map(aggregate => aggregate.key.id!)
			// The resumed pass covers every key the first one did not reach ...
			for (let k = 0; k < KEYS; k++) {
				const { id } = keyIn(GROUP_A, k)
				expect({ id, covered: firstIds.has(id) || secondIds.includes(id!) }).toEqual({ id, covered: true })
			}

			// ... and replays at most one 64-key page of what the first pass already confirmed.
			expect(secondIds).not.toContain(keyIn(GROUP_A, 0).id)
			expect(secondIds.length).toBeLessThanOrEqual(KEYS - firstIds.size + 64)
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

		/**
		 * One key with a trusted count of 2 and receipts from `lid(1)` and `pn(2)`. With `resolve` the
		 * alias of lid(1) is learned (unknown -> authoritative); with `conflict` a known alias is
		 * contradicted (authoritative -> conflict). Returns once the batch is applied, before the
		 * targeted pass published the key.
		 */
		const appliedBeforeItsPass = async (ledger: GroupReceiptAggregateStore, scenario: 'resolve' | 'conflict') => {
			const k = keyIn(GROUP_A, 1)
			ledger.observeEvidence(k, {
				source: 'message_recipient_count',
				recipientCount: 2,
				authoritative: true,
				observedAt: 1
			})
			ledger.ingestReceipt(k, lid(1), 'read')
			ledger.ingestReceipt(k, pn(2), 'read')
			const first = recorder()
			queue = new GroupAggregateQueue(ledger, first.publish, first.onError)
			if (scenario === 'conflict') queue.aliases([{ lid: lid(1), pn: pn(1) }])
			queue.publication(k)
			await drain(queue)
			// What the consumer believes before the change.
			expect(first.published.at(-1)).toMatchObject({
				key: k,
				evidenceState: scenario === 'conflict' ? 'authoritative' : 'unknown',
				allRead: scenario === 'conflict' ? true : null
			})
			const expected = scenario === 'conflict' ? 'conflict' : 'authoritative'
			const seen = first.published.length
			// The mapping store commits a pair that changes the alias of one of k's receipt users.
			queue.aliases([{ lid: lid(1), pn: scenario === 'conflict' ? pn(9) : pn(1) }])
			for (let i = 0; i < 50 && ledger.get(k).evidenceState !== expected; i++) await turn()
			expect(ledger.get(k)).toMatchObject({ evidenceState: expected })
			// Applied, but its targeted pass has not published k yet.
			expect(first.published).toHaveLength(seen)
			expect(ledger.pendingAliases()).toEqual([])
			return { k, expected, first }
		}

		for (const scenario of ['resolve', 'conflict'] as const)
			it(`republishes a ${scenario} alias change to a new queue when the queue closes between the apply and its pass`, async () => {
				const ledger = new GroupReceiptAggregateStore(db, SELF)
				const { k, expected, first } = await appliedBeforeItsPass(ledger, scenario)
				queue!.stop()

				const second = recorder()
				queue = new GroupAggregateQueue(
					mode === 'memory' ? ledger : new GroupReceiptAggregateStore(db, SELF),
					second.publish,
					second.onError
				)
				await drain(queue)
				expect(second.published.filter(aggregate => aggregate.key.id === k.id).at(-1)).toMatchObject({
					key: k,
					evidenceState: expected,
					allRead: expected === 'authoritative' ? true : null
				})
				queue.stop()

				// The completed pass is not replayed by a later queue.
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
			it('republishes a conflicting alias change after a crash between the apply and its pass', async () => {
				const ledger = new GroupReceiptAggregateStore(db, SELF)
				const { k, first } = await appliedBeforeItsPass(ledger, 'conflict')
				const crashed = queue!
				// Crash: the process loses its connection and its queue memory; no teardown code runs.
				db!.close()
				db = await open()
				try {
					await new Promise(resolve => setTimeout(resolve, 20))
					const second = recorder()
					queue = new GroupAggregateQueue(new GroupReceiptAggregateStore(db, SELF), second.publish, second.onError)
					await drain(queue)
					expect(second.published.filter(aggregate => aggregate.key.id === k.id)).toEqual([
						expect.objectContaining({ key: k, evidenceState: 'conflict', allRead: null, recipientCount: null })
					])
					expect(second.errors).toEqual([])
					// Nothing the crashed queue did after the crash reached its consumer.
					expect(first.published.filter(aggregate => aggregate.evidenceState === 'conflict')).toEqual([])
				} finally {
					crashed.stop()
				}
			})

		it('lets a full pass from the first key complete the targeted republication it covered', async () => {
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			for (let k = 0; k < 20; k++) ledger.ingestReceipt(keyIn(GROUP_A, k), lid(1), 'read')
			const first = recorder()
			queue = new GroupAggregateQueue(ledger, first.publish, first.onError)
			// One batch changes a member alias (targeted) and the self-LID alias (full pass).
			queue.aliases([
				{ lid: lid(1), pn: pn(1) },
				{ lid: SELF_LID, pn: SELF_PN }
			])
			await drain(queue)
			expect(new Set(first.published.map(aggregate => aggregate.key.id)).size).toBe(20)
			expect(ledger.pendingTargetedRepublication(10)).toEqual([])
			queue.stop()

			const second = recorder()
			queue = new GroupAggregateQueue(
				mode === 'memory' ? ledger : new GroupReceiptAggregateStore(db, SELF),
				second.publish,
				second.onError
			)
			await drain(queue)
			expect(second.published).toEqual([])
			expect([...first.errors, ...second.errors]).toEqual([])
		})

		it('bounds pending targeted republication by turning an overflow into one full pass', () => {
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			const LIDS = GROUP_AGGREGATE_MAX_TARGETED_REPUBLICATION_LIDS + 64
			// Two keys (4096 receipt users each at most) reference every LID.
			for (let m = 0; m < LIDS; m++) ledger.ingestReceipt(keyIn(GROUP_A, m % 2), lid(m), 'read')
			const version = ledger.aliasInvalidationVersion()
			// No queue runs, so nothing completes: every applied batch adds its LIDs.
			for (let m = 0; m < LIDS; m += 64)
				ledger.applyAliasBatch(Array.from({ length: 64 }, (_, i) => ({ lid: lid(m + i), pn: pn(m + i) })))
			expect(ledger.aliasInvalidationVersion()).toBeGreaterThan(version)
			// The overflow dropped the covered rows; only batches after it remain pending.
			expect(ledger.pendingTargetedRepublication(LIDS).length).toBeLessThanOrEqual(64)
		})

		it("keeps a newer owner's invalidation progress when an older owner records or completes its pass", () => {
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			const at = (i: number) => keyIn(GROUP_A, i)
			// Owner B republishes version 6 and records its progress.
			ledger.recordAliasRepublication(6, at(100))
			// Owner A, still on version 4, records progress and then completes.
			ledger.recordAliasRepublication(4, at(10))
			expect(ledger.aliasRepublication()).toEqual({ completed: 0, resume: { version: 6, after: at(100) } })
			ledger.recordAliasRepublication(4)
			expect(ledger.aliasRepublication()).toEqual({ completed: 4, resume: { version: 6, after: at(100) } })
			// B completes; A's late completion never moves the completed version back.
			ledger.recordAliasRepublication(6)
			ledger.recordAliasRepublication(4)
			expect(ledger.aliasRepublication()).toEqual({ completed: 6 })
			// Progress of an already completed version is obsolete.
			ledger.recordAliasRepublication(5, at(3))
			expect(ledger.aliasRepublication()).toEqual({ completed: 6 })
			ledger.recordAliasRepublication(7, at(1))
			ledger.recordAliasRepublication(7, at(2))
			expect(ledger.aliasRepublication()).toEqual({ completed: 6, resume: { version: 7, after: at(2) } })
		})

		it('keeps a LID changed again during its targeted pass pending for another pass', async () => {
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			for (let k = 0; k < 130; k++) ledger.ingestReceipt(keyIn(GROUP_A, k), lid(1), 'read')
			const first = recorder()
			queue = new GroupAggregateQueue(ledger, first.publish, first.onError)
			await drain(queue)
			queue.aliases([{ lid: lid(1), pn: pn(1) }])
			// Let the pass publish part of the keys, then change the same LID again mid-pass.
			for (let i = 0; i < 100_000 && first.published.length < 40; i++) await turn()
			expect(first.published.length).toBeLessThan(130)
			ledger.applyAliasBatch([{ lid: lid(1), pn: pn(2) }])
			const midPass = first.published.length
			// The running pass ends without covering the second change for its first keys; close then.
			for (let i = 0; i < 100_000 && first.published.length < 130; i++) await turn()
			queue.stop()
			expect(first.published.slice(0, midPass).every(aggregate => aggregate.evidenceState !== 'conflict')).toBe(true)

			const second = recorder()
			queue = new GroupAggregateQueue(
				mode === 'memory' ? ledger : new GroupReceiptAggregateStore(db, SELF),
				second.publish,
				second.onError
			)
			await drain(queue)
			// Every key is republished with the second change (a sticky conflict) after the restart.
			expect(new Set(second.published.map(aggregate => aggregate.key.id)).size).toBe(130)
			for (const aggregate of second.published) expect(aggregate).toMatchObject({ evidenceState: 'conflict' })
			expect([...first.errors, ...second.errors]).toEqual([])
		})
	})
}
