import { jest } from '@jest/globals'
import { GROUP_AGGREGATE_MAX_KEY_READ_FAILURES, GroupAggregateQueue } from '../../Utils/group-aggregate-queue'
import { GroupReceiptAggregateStore } from '../../Utils/group-receipt-aggregate'
import { MSGSTORE_SCHEMA } from '../../Utils/multi-db-sqlite/schemas/msgstore'
import type { SqliteDbLike } from '../../Utils/multi-db-sqlite/types'
import { openSqliteDatabase } from '../../Utils/sqlite-driver'

const key = (id: string) => ({ remoteJid: '120123@g.us', fromMe: true, id })
const mapping = [{ lid: '700@lid', pn: '101@s.whatsapp.net' }]
const proof = { source: 'message_recipient_count' as const, recipientCount: 1, authoritative: true, observedAt: 1 }
// The socket always registers the account's own PN+LID; without them count-only proof stays unknown.
const SELF = ['5511990000000@s.whatsapp.net', '990000000000001@lid']
// Per-LID keyset page over the receipt user index (the affected-key stream's refill query).
const RECEIPT_LID_PAGE = 'FROM engine_group_receipt_state WHERE user_jid=?'
const drivers =
	Number(process.versions.node.split('.')[0]) >= 22
		? (['better-sqlite3', 'node:sqlite'] as const)
		: (['better-sqlite3'] as const)

for (const driver of drivers) {
	describe(`group aggregate queue faults (${driver})`, () => {
		let db: SqliteDbLike
		let ledger: GroupReceiptAggregateStore
		let queue: GroupAggregateQueue | undefined
		beforeEach(async () => {
			db = (await openSqliteDatabase(':memory:', undefined, { driver })) as SqliteDbLike
			db.exec(MSGSTORE_SCHEMA)
			ledger = new GroupReceiptAggregateStore(db, SELF)
			jest.useFakeTimers()
		})
		afterEach(() => {
			queue?.stop()
			queue = undefined
			jest.restoreAllMocks()
			jest.useRealTimers()
			db.close()
		})

		/** Idle: nothing queued, no backoff; only the unref'd age-retention wakeup of retained keys. */
		const expectIdle = () => {
			expect(queue!.diagnostics()).toMatchObject({ scheduled: false, retrying: false })
			expect(queue!.diagnostics().retentionWakeAt).toBeGreaterThan(Date.now())
			expect(jest.getTimerCount()).toBe(1)
		}

		const seed = (id: string) => {
			ledger.observeEvidence(key(id), proof)
			ledger.ingestReceipt(key(id), '700@lid', 'read')
		}

		const faultRead = (sqlFragment: string, failAt = 1) => {
			const prepare = db.prepare.bind(db)
			let calls = 0
			jest.spyOn(db, 'prepare').mockImplementation(sql => {
				const statement = prepare(sql)
				if (!sql.includes(sqlFragment)) return statement
				const check = () => {
					if (++calls === failAt) throw new Error('injected transient SQLite read fault')
				}

				return {
					...statement,
					run: statement.run.bind(statement),
					iterate: statement.iterate.bind(statement),
					get: (...args: unknown[]) => {
						check()
						return statement.get(...args)
					},
					all: (...args: unknown[]) => {
						check()
						return statement.all(...args)
					}
				}
			})
		}

		it('backs off persistent alias writes, caps retries, and resumes without external work', async () => {
			seed('write-fault')
			db.exec(
				"CREATE TRIGGER reject_alias BEFORE INSERT ON engine_group_receipt_alias BEGIN SELECT RAISE(ABORT, 'fault'); END"
			)
			const publish = jest.fn()
			const errors = jest.fn()
			queue = new GroupAggregateQueue(ledger, publish, errors)
			queue.aliases(mapping)
			await jest.advanceTimersByTimeAsync(10_000)
			expect(errors.mock.calls.length).toBeGreaterThanOrEqual(10)
			expect(errors.mock.calls.length).toBeLessThanOrEqual(20)
			expect(ledger.pendingAliases()).toEqual(mapping)
			expect(publish).not.toHaveBeenCalled()
			// New traffic must not bypass the retry delay.
			queue.publication(key('write-fault'))
			const count = errors.mock.calls.length
			await jest.advanceTimersByTimeAsync(1)
			expect(errors).toHaveBeenCalledTimes(count)
			db.exec('DROP TRIGGER reject_alias')
			await jest.advanceTimersByTimeAsync(1100)
			expect(ledger.pendingAliases()).toEqual([])
			expect(publish).toHaveBeenCalledWith(expect.objectContaining({ key: key('write-fault'), allRead: true }))
			expectIdle()
		})

		it('retains a publication key through a transient aggregate read fault', async () => {
			seed('get-fault')
			faultRead('SELECT evidence_json')
			const publish = jest.fn()
			const errors = jest.fn()
			queue = new GroupAggregateQueue(ledger, publish, errors)
			queue.publication(key('get-fault'))
			await jest.advanceTimersByTimeAsync(100)
			expect(errors).toHaveBeenCalledTimes(1)
			expect(publish).toHaveBeenCalledTimes(1)
			expect(publish).toHaveBeenCalledWith(expect.objectContaining({ key: key('get-fault'), allRead: true }))
			expectIdle()
		})

		it('retries a durable inbox read without waiting for another receipt', async () => {
			seed('inbox-fault')
			ledger.captureAliases(mapping)
			faultRead('SELECT lid,pn FROM engine_group_alias_pending')
			const publish = jest.fn()
			const errors = jest.fn()
			queue = new GroupAggregateQueue(ledger, publish, errors)
			await jest.advanceTimersByTimeAsync(100)
			expect(errors).toHaveBeenCalledTimes(1)
			expect(ledger.pendingAliases()).toEqual([])
			expect(publish).toHaveBeenCalledWith(expect.objectContaining({ key: key('inbox-fault'), allRead: true }))
		})

		it('recreates a failed affected iterator after the alias inbox has been consumed', async () => {
			// Fault on page two, after 64 keys have already been published.
			for (let i = 0; i < 65; i++) seed(`affected-${String(i).padStart(3, '0')}`)
			faultRead(RECEIPT_LID_PAGE, 2)
			const publish = jest.fn()
			const errors = jest.fn()
			queue = new GroupAggregateQueue(ledger, publish, errors)
			queue.aliases(mapping)
			await jest.advanceTimersByTimeAsync(500)
			expect(errors).toHaveBeenCalledTimes(1)
			expect(ledger.pendingAliases()).toEqual([])
			expect(publish).toHaveBeenCalledWith(expect.objectContaining({ key: key('affected-064'), allRead: true }))
			expect(new Set(publish.mock.calls.map(([aggregate]) => (aggregate as { key: { id: string } }).key.id)).size).toBe(
				65
			)
			expectIdle()
		})

		it('backs off persistent page-two faults without replaying confirmed publications', async () => {
			const timeouts = jest.spyOn(global, 'setTimeout')
			for (let i = 0; i < 65; i++) seed(`persistent-${String(i).padStart(3, '0')}`)
			const prepare = db.prepare.bind(db)
			let failing = true
			jest.spyOn(db, 'prepare').mockImplementation(sql => {
				const statement = prepare(sql)
				if (!sql.includes(RECEIPT_LID_PAGE)) return statement
				return {
					...statement,
					run: statement.run.bind(statement),
					get: statement.get.bind(statement),
					iterate: statement.iterate.bind(statement),
					all: (...args: unknown[]) => {
						if (failing && args[args.length - 1] !== '') throw new Error('persistent page-two fault')
						return statement.all(...args)
					}
				}
			})
			const publish = jest.fn()
			const errors = jest.fn()
			queue = new GroupAggregateQueue(ledger, publish, errors)
			queue.aliases(mapping)
			await jest.advanceTimersByTimeAsync(650)
			expect(errors.mock.calls.length).toBeGreaterThanOrEqual(4)
			expect(errors.mock.calls.length).toBeLessThanOrEqual(7)
			expect(publish).toHaveBeenCalledTimes(64)
			for (const result of timeouts.mock.results) {
				expect(result.type).toBe('return')
				expect((result.value as NodeJS.Timeout).hasRef()).toBe(false)
			}

			await jest.advanceTimersByTimeAsync(10_000)
			expect(errors.mock.calls.length).toBeLessThanOrEqual(20)
			expect(publish).toHaveBeenCalledTimes(64)
			failing = false
			await jest.advanceTimersByTimeAsync(1100)
			expect(publish).toHaveBeenCalledTimes(65)
			expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ key: key('persistent-064') }))
			expectIdle()
		})

		it('republishes an unrelated LID key after bounded alias history overflows', async () => {
			seed('global-cap')
			const publish = jest.fn()
			queue = new GroupAggregateQueue(ledger, publish, jest.fn())
			queue.publication(key('global-cap'))
			await jest.advanceTimersByTimeAsync(50)
			expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ allRead: true }))
			publish.mockClear()
			// Fill only the history cap; the incoming mapping never references this key's LID.
			db.exec(
				"WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<100001) INSERT INTO engine_group_alias_evicted(lid,evicted_at) SELECT ('8'||x||'@lid'),1 FROM n"
			)
			queue.aliases([{ lid: '999999@lid', pn: '888888@s.whatsapp.net' }])
			await jest.advanceTimersByTimeAsync(100)
			expect(publish).toHaveBeenCalledTimes(1)
			expect(publish).toHaveBeenLastCalledWith(
				expect.objectContaining({ key: key('global-cap'), evidenceState: 'unknown', allRead: null })
			)
			expectIdle()
		})

		it('republishes PN-only receipt keys on self-LID mapping and conflict changes', async () => {
			// Account known only by its LID: drop the fixture's PN+LID registration first.
			db.exec("DELETE FROM engine_group_aggregate_meta WHERE name GLOB 'self_*'")
			ledger = new GroupReceiptAggregateStore(db, ['999@lid'])
			ledger.observeEvidence(key('self-change'), proof)
			ledger.ingestReceipt(key('self-change'), '101@s.whatsapp.net', 'read')
			const publish = jest.fn()
			queue = new GroupAggregateQueue(ledger, publish, jest.fn())
			queue.publication(key('self-change'))
			await jest.advanceTimersByTimeAsync(50)
			// Until the self-LID alias is known, 101 may be the account itself (it is, below): unknown.
			expect(publish).toHaveBeenLastCalledWith(
				expect.objectContaining({ evidenceState: 'unknown', allRead: null, readCount: 1 })
			)
			publish.mockClear()
			queue.aliases([{ lid: '999@lid', pn: '101@s.whatsapp.net' }])
			await jest.advanceTimersByTimeAsync(100)
			expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ allRead: false, readCount: 0 }))
			publish.mockClear()
			queue.aliases([{ lid: '999@lid', pn: '102@s.whatsapp.net' }])
			await jest.advanceTimersByTimeAsync(100)
			expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ allRead: null, evidenceState: 'conflict' }))
			publish.mockClear()
			queue.aliases([{ lid: '999@lid', pn: '102@s.whatsapp.net' }])
			await jest.advanceTimersByTimeAsync(100)
			expect(publish).not.toHaveBeenCalled()
			expectIdle()
		})

		it('scans a nonzero invalidation version once on restart, and restarts when it changes midstream', async () => {
			for (let i = 0; i < 65; i++) seed(`restart-${String(i).padStart(3, '0')}`)
			db.exec("INSERT INTO engine_group_aggregate_meta(name,value) VALUES ('alias_history_lost',1)")
			const publish = jest.fn(() => {
				if (publish.mock.calls.length === 1)
					db.exec("INSERT INTO engine_group_aggregate_meta(name,value) VALUES ('alias_invalidation_version',1)")
			})
			const allKeys = jest.spyOn(ledger, 'allKeys')
			queue = new GroupAggregateQueue(ledger, publish, jest.fn())
			await jest.advanceTimersByTimeAsync(500)
			expect(allKeys).toHaveBeenCalledTimes(2)
			expect(publish).toHaveBeenCalledTimes(66)
			expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ evidenceState: 'unknown', allRead: null }))
			expectIdle()
			await jest.advanceTimersByTimeAsync(10_000)
			expect(allKeys).toHaveBeenCalledTimes(2)
		})

		it('streams every LID returned by alias apply, including evicted identities', async () => {
			const lids = Array.from({ length: 128 }, (_, i) => `${700 + i}@lid`)
			for (const [i, lid] of lids.entries()) {
				ledger.observeEvidence(key(`evicted-${i}`), proof)
				ledger.ingestReceipt(key(`evicted-${i}`), lid, 'read')
			}

			const apply = ledger.applyAliasBatch.bind(ledger)
			jest.spyOn(ledger, 'applyAliasBatch').mockImplementation(batch => {
				apply(batch)
				return lids
			})
			const publish = jest.fn()
			queue = new GroupAggregateQueue(ledger, publish, jest.fn())
			queue.aliases(mapping)
			await jest.advanceTimersByTimeAsync(500)
			expect(new Set(publish.mock.calls.map(([aggregate]) => (aggregate as { key: { id: string } }).key.id)).size).toBe(
				128
			)
			expectIdle()
		})

		it('skips a key whose aggregate read keeps failing instead of pinning later publications', async () => {
			seed('poison')
			seed('healthy')
			const get = ledger.get.bind(ledger)
			jest.spyOn(ledger, 'get').mockImplementation(k => {
				if (k.id === 'poison') throw new Error('persistent aggregate read fault')
				return get(k)
			})
			const publish = jest.fn()
			const errors = jest.fn()
			queue = new GroupAggregateQueue(ledger, publish, errors)
			queue.publication(key('poison'))
			queue.publication(key('healthy'))
			await jest.advanceTimersByTimeAsync(10_000)
			expect(publish).toHaveBeenCalledTimes(1)
			expect(publish).toHaveBeenCalledWith(expect.objectContaining({ key: key('healthy') }))
			expect(errors).toHaveBeenCalledTimes(GROUP_AGGREGATE_MAX_KEY_READ_FAILURES)
			expect((errors.mock.calls.at(-1)![0] as Error).message).toMatch(/skipped after 8 consecutive read failures/)
			expectIdle()
		})

		it('retains the current affected key when its aggregate read fails', async () => {
			seed('affected-get-fault')
			faultRead('SELECT evidence_json')
			const publish = jest.fn()
			queue = new GroupAggregateQueue(ledger, publish, jest.fn())
			queue.aliases(mapping)
			await jest.advanceTimersByTimeAsync(100)
			expect(publish).toHaveBeenCalledTimes(1)
			expect(publish).toHaveBeenCalledWith(expect.objectContaining({ key: key('affected-get-fault'), allRead: true }))
		})

		it('does not retry listener side effects or let an error observer strand remaining work', async () => {
			seed('listener-1')
			seed('listener-2')
			const publish = jest.fn(() => {
				throw new Error('listener fault')
			})
			const errors = jest.fn(() => {
				throw new Error('error observer fault')
			})
			queue = new GroupAggregateQueue(ledger, publish, errors)
			queue.publication(key('listener-1'))
			queue.publication(key('listener-2'))
			await jest.advanceTimersByTimeAsync(100)
			expect(publish).toHaveBeenCalledTimes(2)
			expect(errors).toHaveBeenCalledTimes(2)
			expectIdle()
		})

		it('cancels both immediate and retry timers and never works after stop', async () => {
			const publish = jest.fn()
			const errors = jest.fn()
			queue = new GroupAggregateQueue(ledger, publish, errors)
			queue.publication(key('cancel-immediate'))
			queue.stop()
			expect(jest.getTimerCount()).toBe(0)
			db.exec(
				"CREATE TRIGGER reject_alias BEFORE INSERT ON engine_group_receipt_alias BEGIN SELECT RAISE(ABORT, 'fault'); END"
			)
			queue = new GroupAggregateQueue(ledger, publish, errors)
			queue.aliases(mapping)
			await jest.advanceTimersByTimeAsync(1)
			expect(errors).toHaveBeenCalledTimes(1)
			expect(jest.getTimerCount()).toBe(1)
			queue.stop()
			queue.stop()
			queue.publication(key('after-stop'))
			queue.aliases([{ lid: '701@lid', pn: '102@s.whatsapp.net' }])
			await jest.advanceTimersByTimeAsync(10_000)
			expect(errors).toHaveBeenCalledTimes(1)
			expect(publish).not.toHaveBeenCalled()
			// A pair committed after stop is durable inbox state for the next queue (R9-R2-02); the
			// stopped queue neither applies it nor schedules anything.
			expect(ledger.pendingAliases()).toEqual([...mapping, { lid: '701@lid', pn: '102@s.whatsapp.net' }])
			expect(jest.getTimerCount()).toBe(0)
		})

		it('writes a pair committed after stop into the durable inbox, and the next queue applies it', async () => {
			// Two recipients, one known only by LID: unresolved until the mapping arrives.
			ledger.observeEvidence(key('after-stop-alias'), { ...proof, recipientCount: 2 })
			ledger.ingestReceipt(key('after-stop-alias'), '700@lid', 'read')
			ledger.ingestReceipt(key('after-stop-alias'), '102@s.whatsapp.net', 'read')
			const publish = jest.fn()
			const errors = jest.fn()
			queue = new GroupAggregateQueue(ledger, publish, errors)
			queue.publication(key('after-stop-alias'))
			await jest.advanceTimersByTimeAsync(10)
			expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ evidenceState: 'unknown', allRead: null }))
			queue.stop()
			// A mapping write in flight at close commits while the socket drains.
			queue.aliases(mapping)
			await jest.advanceTimersByTimeAsync(10_000)
			expect(publish).toHaveBeenCalledTimes(1)
			expect(jest.getTimerCount()).toBe(0)
			expect(ledger.pendingAliases()).toEqual(mapping)

			const next = jest.fn()
			queue = new GroupAggregateQueue(new GroupReceiptAggregateStore(db, SELF), next, errors)
			await jest.advanceTimersByTimeAsync(100)
			expect(ledger.pendingAliases()).toEqual([])
			expect(next).toHaveBeenCalledWith(
				expect.objectContaining({ key: key('after-stop-alias'), evidenceState: 'authoritative', allRead: true })
			)
			expect(errors).not.toHaveBeenCalled()
		})
	})
}

describe('aggregate publication behind the event buffer', () => {
	afterEach(() => {
		jest.restoreAllMocks()
		jest.useRealTimers()
	})

	const bufferedLedger = () => {
		const ledger = new GroupReceiptAggregateStore(undefined, SELF)
		ledger.observeEvidence(key('held'), proof)
		ledger.ingestReceipt(key('held'), '101@s.whatsapp.net', 'read')
		let buffering = true
		let flushes = 3
		const buffer = { isBuffering: () => buffering, flushCount: () => flushes }
		const flush = () => {
			buffering = false
			flushes++
		}

		return { ledger, buffer, flush }
	}

	it('holds a publication requested while the buffer buffers until its next flush', async () => {
		jest.useFakeTimers()
		const { ledger, buffer, flush } = bufferedLedger()
		const publish = jest.fn()
		const queue = new GroupAggregateQueue(ledger, publish, jest.fn(), { eventBuffer: buffer })
		try {
			queue.publication(key('held'))
			await jest.advanceTimersByTimeAsync(1_000)
			expect(publish).not.toHaveBeenCalled()
			expect(queue.diagnostics()).toMatchObject({ held: 1, backlog: 1 })
			// A republication pass reaching the held key defers it; the flush hands it to the pass, which
			// publishes it once for both.
			ledger.applyAliasBatch([{ lid: '700@lid', pn: '102@s.whatsapp.net' }])
			ledger.ingestReceipt(key('held'), '700@lid', 'read')
			queue.aliases([{ lid: '700@lid', pn: '103@s.whatsapp.net' }])
			await jest.advanceTimersByTimeAsync(1_000)
			expect(publish).not.toHaveBeenCalled()
			flush()
			queue.eventsDelivered()
			await jest.advanceTimersByTimeAsync(1)
			expect(publish).toHaveBeenCalledTimes(1)
			expect(publish).toHaveBeenCalledWith(expect.objectContaining({ key: key('held'), evidenceState: 'conflict' }))
			expect(queue.diagnostics()).toMatchObject({ held: 0, backlog: 0 })
		} finally {
			queue.stop()
		}
	})

	it('releases a held publication on its fallback poll when no delivery wakes the queue', async () => {
		jest.useFakeTimers()
		const { ledger, buffer, flush } = bufferedLedger()
		const publish = jest.fn()
		const queue = new GroupAggregateQueue(ledger, publish, jest.fn(), { eventBuffer: buffer })
		try {
			queue.publication(key('held'))
			await jest.advanceTimersByTimeAsync(10)
			flush()
			expect(publish).not.toHaveBeenCalled()
			await jest.advanceTimersByTimeAsync(100)
			expect(publish).toHaveBeenCalledWith(expect.objectContaining({ key: key('held'), allRead: true }))
			expect(jest.getTimerCount()).toBe(0)
		} finally {
			queue.stop()
		}
	})
})

describe('memory aggregate queue retry', () => {
	it('retains failed mappings and applies batches of at most 64', async () => {
		jest.useFakeTimers()
		const ledger = new GroupReceiptAggregateStore(undefined, SELF)
		const mappings = Array.from({ length: 65 }, (_, i) => ({ lid: `${700 + i}@lid`, pn: `${101 + i}@s.whatsapp.net` }))
		ledger.observeEvidence(key('memory-retry'), proof)
		ledger.ingestReceipt(key('memory-retry'), '700@lid', 'read')
		const apply = ledger.applyAliasBatch.bind(ledger)
		const spy = jest.spyOn(ledger, 'applyAliasBatch').mockImplementation(apply)
		spy.mockImplementationOnce(() => {
			throw new Error('memory apply fault')
		})
		const publish = jest.fn()
		const errors = jest.fn()
		const queue = new GroupAggregateQueue(ledger, publish, errors)
		try {
			queue.aliases(mappings)
			await jest.advanceTimersByTimeAsync(100)
			expect(errors).toHaveBeenCalledTimes(1)
			expect(spy.mock.calls.map(([batch]) => batch.length)).toEqual([64, 64, 1])
			expect(publish).toHaveBeenCalledWith(expect.objectContaining({ key: key('memory-retry'), allRead: true }))
			expect(jest.getTimerCount()).toBe(0)
		} finally {
			queue.stop()
			jest.restoreAllMocks()
			jest.useRealTimers()
		}
	})
})
