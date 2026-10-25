import { jest } from '@jest/globals'
import { setImmediate as nextTurn } from 'timers'
import type { GroupReceiptAggregate, GroupRecipientEvidence } from '../../Types/Message'
import { GroupAggregateQueue } from '../../Utils/group-aggregate-queue'
import { GroupReceiptAggregateStore } from '../../Utils/group-receipt-aggregate'
import { MSGSTORE_SCHEMA } from '../../Utils/multi-db-sqlite/schemas/msgstore'
import type { SqliteDbLike } from '../../Utils/multi-db-sqlite/types'
import { openSqliteDatabase } from '../../Utils/sqlite-driver'

const drivers =
	Number(process.versions.node.split('.')[0]) >= 22
		? (['better-sqlite3', 'node:sqlite'] as const)
		: (['better-sqlite3'] as const)

const SELF = ['5511990000000@s.whatsapp.net', '990000000000001@lid']
const key = (id: string) => ({ remoteJid: '120123@g.us', fromMe: true, id })
const proof = (recipientCount: number): GroupRecipientEvidence => ({
	source: 'message_recipient_count',
	recipientCount,
	authoritative: true,
	observedAt: 1
})
const senderSnapshot = (): GroupRecipientEvidence => ({
	source: 'sender_snapshot',
	recipientCount: null,
	authoritative: false,
	observedAt: Date.now(),
	reason: 'group_metadata_not_message_audience_proof'
})
const wait = () => new Promise<void>(resolve => nextTurn(resolve))
const count = (db: SqliteDbLike, table: string) =>
	(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count
const COMPANION_TABLES = [
	'engine_group_aggregate_touch',
	'engine_group_recipient_evidence',
	'engine_group_receipt_state',
	'engine_group_evidence_lid'
]

for (const driver of drivers) {
	describe(`group aggregate queue scheduling (${driver})`, () => {
		let db: SqliteDbLike
		let ledger: GroupReceiptAggregateStore
		let queue: GroupAggregateQueue | undefined
		beforeEach(async () => {
			db = (await openSqliteDatabase(':memory:', undefined, { driver })) as SqliteDbLike
			db.exec(MSGSTORE_SCHEMA)
			ledger = new GroupReceiptAggregateStore(db, SELF)
		})
		afterEach(() => {
			queue?.stop()
			queue = undefined
			jest.restoreAllMocks()
			jest.useRealTimers()
			db.close()
		})

		it('applies a pending alias within a bounded number of turns under one publication before every turn', async () => {
			const subject = key('alias-subject')
			ledger.observeEvidence(subject, proof(2))
			ledger.ingestReceipt(subject, '700@lid', 'read')
			ledger.ingestReceipt(subject, '101@s.whatsapp.net', 'read')
			// Unresolved PN/LID overlap cannot prove a count-only aggregate yet.
			expect(ledger.get(subject)).toMatchObject({ evidenceState: 'unknown', allRead: null })
			const published: GroupReceiptAggregate[] = []
			const errors: unknown[] = []
			queue = new GroupAggregateQueue(
				ledger,
				aggregate => published.push(aggregate),
				error => errors.push(error)
			)
			queue.aliases([{ lid: '700@lid', pn: '101@s.whatsapp.net' }])
			let aliasTurn: number | undefined
			let republishTurn: number | undefined
			for (let turn = 1; turn <= 200; turn++) {
				queue.publication(key(`traffic-${turn}`))
				await wait()
				if (aliasTurn === undefined && !ledger.pendingAliases().length) aliasTurn = turn
				if (
					republishTurn === undefined &&
					published.some(aggregate => aggregate.key.id === subject.id && aggregate.evidenceState === 'authoritative')
				)
					republishTurn = turn
			}

			expect(errors).toEqual([])
			expect(aliasTurn ?? Infinity).toBeLessThanOrEqual(4)
			expect(republishTurn ?? Infinity).toBeLessThanOrEqual(8)
			expect(published.filter(aggregate => aggregate.key.id === subject.id).at(-1)).toMatchObject({
				evidenceState: 'authoritative',
				readCount: 1,
				allRead: false
			})
			// Fairness does not starve the sustained publication traffic either.
			expect(published.filter(aggregate => aggregate.key.id!.startsWith('traffic-')).length).toBeGreaterThanOrEqual(190)
		})

		it('keeps publications flowing while a persistently failing alias batch backs off', async () => {
			jest.useFakeTimers()
			ledger.observeEvidence(key('flowing'), proof(1))
			ledger.ingestReceipt(key('flowing'), '700@lid', 'read')
			db.exec(
				"CREATE TRIGGER reject_alias BEFORE INSERT ON engine_group_receipt_alias BEGIN SELECT RAISE(ABORT, 'fault'); END"
			)
			const publish = jest.fn()
			const errors = jest.fn()
			queue = new GroupAggregateQueue(ledger, publish, errors)
			queue.aliases([{ lid: '700@lid', pn: '101@s.whatsapp.net' }])
			// Let the alias backoff grow to its 1 s cap, then publish right after a fresh failure.
			await jest.advanceTimersByTimeAsync(3000)
			const failures = errors.mock.calls.length
			expect(failures).toBeGreaterThanOrEqual(5)
			expect(failures).toBeLessThanOrEqual(10)
			while (errors.mock.calls.length === failures) await jest.advanceTimersByTimeAsync(1)
			for (let i = 0; i < 10; i++) queue.publication(key(`during-fault-${i}`))
			await jest.advanceTimersByTimeAsync(50)
			// The failing class keeps its own backoff; independent publications are not held behind it.
			expect(publish).toHaveBeenCalledTimes(10)
			expect(errors).toHaveBeenCalledTimes(failures + 1)
			expect(ledger.pendingAliases()).toEqual([{ lid: '700@lid', pn: '101@s.whatsapp.net' }])
			db.exec('DROP TRIGGER reject_alias')
			await jest.advanceTimersByTimeAsync(1100)
			expect(ledger.pendingAliases()).toEqual([])
			expect(publish).toHaveBeenLastCalledWith(
				expect.objectContaining({ key: key('flowing'), evidenceState: 'authoritative', allRead: true })
			)
		})

		it('degrades a full publication backlog to a ledger republication scan without losing any key', async () => {
			const errors: unknown[] = []
			const published = new Map<string, GroupReceiptAggregate>()
			queue = new GroupAggregateQueue(
				ledger,
				aggregate => published.set(aggregate.key.id!, aggregate),
				error => errors.push(error),
				{ maxPendingPublications: 64 }
			)
			const total = 1000
			for (let i = 0; i < total; i++) {
				const id = `burst-${String(i).padStart(4, '0')}`
				ledger.observeEvidence(key(id), proof(1))
				ledger.ingestReceipt(key(id), `${100000 + i}@s.whatsapp.net`, 'read')
				queue.publication(key(id))
			}

			// Degradation is observable exactly once per episode, never silent.
			expect(errors).toHaveLength(1)
			expect(errors[0]).toMatchObject({ code: 'GROUP_AGGREGATE_BACKLOG_DEGRADED' })
			expect(queue.diagnostics()).toMatchObject({ backlog: 64, degraded: true })
			for (let turn = 0; published.size < total && turn < 20_000; turn++) await wait()
			expect(published.size).toBe(total)
			for (const aggregate of published.values())
				expect(aggregate).toMatchObject({ evidenceState: 'authoritative', readCount: 1, allRead: true })
			for (let turn = 0; queue.diagnostics().scheduled && turn < 5_000; turn++) await wait()
			expect(queue.diagnostics()).toMatchObject({ backlog: 0, degraded: false, scheduled: false })
			expect(errors).toHaveLength(1)
			// About 1-1.4 s alone; the 5 s default timed out under full-suite CPU load (R11-R2-05).
		}, 30_000)

		it('runs retention on send-only traffic and ages keys out with no new receipt', async () => {
			jest.useFakeTimers({ now: 1_800_000_000_000 })
			const timeouts = jest.spyOn(global, 'setTimeout')
			const publish = jest.fn()
			const errors = jest.fn()
			queue = new GroupAggregateQueue(ledger, publish, errors)
			const sendKey = (i: number) => key(`send-${String(i).padStart(5, '0')}`)
			// Group sends record only a non-authoritative snapshot: no receipt, no publication.
			for (let i = 0; i < 10_200; i++) {
				ledger.observeEvidence(sendKey(i), senderSnapshot())
				if (i % 50 === 49) await jest.advanceTimersByTimeAsync(1)
			}

			await jest.advanceTimersByTimeAsync(10)
			expect(count(db, 'engine_group_aggregate_touch')).toBe(10_000)
			expect(count(db, 'engine_group_recipient_evidence')).toBe(10_000)
			const retained = (i: number) =>
				!!db
					.prepare('SELECT 1 FROM engine_group_aggregate_touch WHERE chat_jid=? AND from_me=1 AND key_id=?')
					.get('120123@g.us', sendKey(i).id)
			// The cap keeps the newest keys.
			expect([retained(0), retained(199), retained(200), retained(10_199)]).toEqual([false, false, true, true])
			expect(publish).not.toHaveBeenCalled()
			expect(errors).not.toHaveBeenCalled()
			// Idle: only the unref'd age-retention wakeup is armed.
			expect(queue.diagnostics()).toMatchObject({ scheduled: false, retrying: false })
			expect(queue.diagnostics().retentionWakeAt).toBeGreaterThan(Date.now())
			expect(jest.getTimerCount()).toBe(1)
			for (const result of timeouts.mock.results) {
				expect(result.type).toBe('return')
				expect((result.value as NodeJS.Timeout).hasRef()).toBe(false)
			}

			// No further traffic of any kind: the age limit alone must empty the ledger.
			await jest.advanceTimersByTimeAsync(7 * 86_400_000 + 60_000)
			for (const table of COMPANION_TABLES) expect({ table, rows: count(db, table) }).toEqual({ table, rows: 0 })
			expect(errors).not.toHaveBeenCalled()
			expect(queue.diagnostics()).toMatchObject({ scheduled: false, retrying: false, retentionWakeAt: undefined })
			expect(jest.getTimerCount()).toBe(0)
		}, 120_000)
	})
}

describe('memory group aggregate queue backlog', () => {
	it('bounds 200000 distinct publication keys and still republishes every retained key', async () => {
		const ledger = new GroupReceiptAggregateStore(undefined, SELF)
		const errors: unknown[] = []
		const total = 200_000
		const hot = 10_000
		const hotPublished = new Set<string>()
		const queue = new GroupAggregateQueue(
			ledger,
			aggregate => {
				if (Number(aggregate.key.id!.slice(1)) >= total - hot) hotPublished.add(aggregate.key.id!)
			},
			error => errors.push(error)
		)
		try {
			for (let i = 0; i < total; i++) {
				if (i >= total - hot) ledger.ingestReceipt(key(`q${i}`), `${100000 + i}@s.whatsapp.net`, 'read')
				queue.publication(key(`q${i}`))
			}

			expect(errors).toHaveLength(1)
			expect(errors[0]).toMatchObject({ code: 'GROUP_AGGREGATE_BACKLOG_DEGRADED' })
			expect(queue.diagnostics()).toMatchObject({ backlog: 10_000, degraded: true })
			for (let turn = 0; hotPublished.size < hot && turn < 60_000; turn++) await wait()
			expect(hotPublished.size).toBe(hot)
			// Coalesced keys without ledger state stay recoverable through the fresh getter.
			expect(ledger.get(key('q15000'))).toMatchObject({ evidenceState: 'unknown', readCount: 0 })
			expect(ledger.get(key(`q${total - 1}`))).toMatchObject({ readCount: 1 })
		} finally {
			queue.stop()
		}
	}, 120_000)
})
