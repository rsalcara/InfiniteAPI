import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import type { GroupRecipientEvidence } from '../../Types/Message'
import { GroupReceiptAggregateStore } from '../../Utils/group-receipt-aggregate'
import { MultiDbSqliteStore } from '../../Utils/multi-db-sqlite'
import { JidMapBackend } from '../../Utils/multi-db-sqlite/lid-mapping-backend'
import { MessageStoreBackend } from '../../Utils/multi-db-sqlite/message-store-backend'
const drivers =
	Number(process.versions.node.split('.')[0]) >= 22
		? (['better-sqlite3', 'node:sqlite'] as const)
		: (['better-sqlite3'] as const)
const key = (id: string) => ({ remoteJid: '120123@g.us', fromMe: true, id })
// The socket always registers the account's own PN+LID; without them count-only proof stays unknown.
const SELF = ['5511990000000@s.whatsapp.net', '990000000000001@lid']
const proof = (recipientCount = 1): GroupRecipientEvidence => ({
	source: 'message_recipient_count',
	recipientCount,
	authoritative: true,
	observedAt: 1
})
for (const driver of drivers) {
	describe(`aggregate safety regressions (${driver})`, () => {
		let store: MultiDbSqliteStore
		let dir: string
		let previous: string | undefined
		beforeEach(async () => {
			previous = process.env.INFINITEAPI_SQLITE_DRIVER
			process.env.INFINITEAPI_SQLITE_DRIVER = driver
			dir = await mkdtemp(join(tmpdir(), 'aggregate-safety-'))
			store = new MultiDbSqliteStore({ sessionDir: dir })
			await store.open()
		})
		afterEach(async () => {
			store.close()
			if (previous === undefined) delete process.env.INFINITEAPI_SQLITE_DRIVER
			else process.env.INFINITEAPI_SQLITE_DRIVER = previous
			await rm(dir, { recursive: true, force: true })
		})
		it('retains old pending operations until provenance permits replay', async () => {
			const db = store.handle('msgstore.db')
			const backend = new MessageStoreBackend(db, new JidMapBackend(db))
			const chat = '5511888887777@s.whatsapp.net'
			const rowId = backend.recordMessage({ chatJid: chat, fromMe: true, keyId: 'legacy', status: 4, timestamp: 9 })
			const event = {
				action: 'clearChat' as const,
				jid: chat,
				range: { lastMessageTimestamp: 10, messages: [] },
				watermarkTimestamp: 10,
				deleteStarred: false,
				deleteMedia: false,
				isInitialSync: false
			}
			expect(
				backend.applySyncdRangeDelete(event, { complete: true, nowMs: Date.now() - 8 * 86400_000 }).deferred
			).toBeDefined()
			new GroupReceiptAggregateStore(db).maintain()
			expect(db.prepare('SELECT COUNT(*) AS count FROM engine_pending_range_delete').get()).toEqual({ count: 1 })
			db.prepare(
				'INSERT INTO engine_message_range_state(message_row_id,timestamp_ms,receipt_server_timestamp_ms,native_sort_id) VALUES (?,9000,0,1)'
			).run(rowId)
			expect(await backend.replayPendingSyncdRanges(chat, { complete: true })).toBe(1)
			expect(backend.getMessageByKeyId(chat, true, 'legacy')).toBeNull()
		})
		it('keeps legacy lost-history epochs and timestamp-only markers fail closed', () => {
			const db = store.handle('msgstore.db')
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			const k = key('legacy-history')
			ledger.observeEvidence(k, proof())
			ledger.ingestReceipt(k, '700@lid', 'read')
			db.prepare('INSERT INTO engine_group_alias_evicted VALUES (?,?)').run('700@lid', 1)
			ledger.applyAliasBatch([{ lid: '700', pn: '101' }])
			expect(ledger.get(k)).toMatchObject({ evidenceState: 'unknown', allRead: null })
			const known = key('unaffected-known-lid')
			ledger.observeEvidence(known, proof())
			ledger.ingestReceipt(known, '701@lid', 'read')
			ledger.applyAliasBatch([{ lid: '701', pn: '102' }])
			expect(ledger.get(known)).toMatchObject({ evidenceState: 'authoritative', allRead: true })
			// Re-evicting an old timestamp-only marker must not invent a trustworthy prior PN.
			db.transaction(() => {
				const insert = db.prepare('INSERT INTO engine_group_receipt_alias VALUES (?,?)')
				for (let i = 0; i < 99_998; i++) insert.run(`${1000000 + i}@lid`, '103@s.whatsapp.net')
			}).immediate()
			ledger.applyAliasBatch([{ lid: '702', pn: '103' }])
			expect(db.prepare('SELECT pn FROM engine_group_alias_history WHERE lid=?').get('700@lid')).toBeUndefined()
			ledger.applyAliasBatch([{ lid: '700', pn: '101' }])
			expect(ledger.get(k)).toMatchObject({ evidenceState: 'unknown', allRead: null })
			db.exec(
				"DELETE FROM engine_group_alias_evicted; INSERT OR REPLACE INTO engine_group_aggregate_meta VALUES ('alias_history_lost',1)"
			)
			expect(new GroupReceiptAggregateStore(db).get(k)).toMatchObject({ evidenceState: 'unknown', allRead: null })
			expect(new GroupReceiptAggregateStore(db).aliasInvalidationVersion()).toBeGreaterThan(0)
			const pn = key('pn-only')
			ledger.observeEvidence(pn, proof())
			ledger.ingestReceipt(pn, '101@s.whatsapp.net', 'read')
			expect(ledger.get(pn)).toMatchObject({ evidenceState: 'authoritative', allRead: true })
		})
		// Eight 512-LID proofs fill the 4096-entry per-key audience cap (GROUP_AGGREGATE_MAX_AUDIENCE_JIDS).
		it('chunks every query below portable SQL limits with eight 512-LID proofs at the audience cap', () => {
			const db = store.handle('msgstore.db')
			const prepare = db.prepare.bind(db)
			db.prepare = sql => {
				expect((sql.match(/\?/g) || []).length).toBeLessThanOrEqual(999)
				return prepare(sql)
			}

			const ledger = new GroupReceiptAggregateStore(db)
			const k = key('many-proofs')
			for (let batch = 0; batch < 8; batch++)
				ledger.observeEvidence(k, {
					...proof(4096),
					recipientJids: Array.from({ length: 512 }, (_, i) => `${100000 + batch * 512 + i}@lid`)
				})
			expect(ledger.get(k)).toMatchObject({ evidenceState: 'conflict', allRead: null })
			expect(ledger.get(k).evidence).toHaveLength(8)
		}, 120_000)
		it('counts only the first legacy touch and uses indexed key maintenance', () => {
			const db = store.handle('msgstore.db')
			const prepare = db.prepare.bind(db)
			let counts = 0
			db.prepare = sql => {
				const stmt = prepare(sql)
				if (!sql.includes('SELECT COUNT(*) FROM engine_group_receipt_state')) return stmt
				return {
					run: (...args: unknown[]) => {
						counts++
						return stmt.run(...args)
					},
					get: stmt.get.bind(stmt),
					all: stmt.all.bind(stmt),
					iterate: stmt.iterate.bind(stmt)
				}
			}

			const k = key('touch')
			prepare('INSERT INTO engine_group_receipt_state VALUES (?,1,?,?,?)').run(
				k.remoteJid,
				k.id,
				'101@s.whatsapp.net',
				'read'
			)
			const ledger = new GroupReceiptAggregateStore(db)
			ledger.ingestReceipt(k, '102@s.whatsapp.net', 'read')
			for (let i = 0; i < 20; i++) ledger.ingestReceipt(k, '102@s.whatsapp.net', 'played')
			expect(counts).toBe(1)
			expect(db.prepare('SELECT receipt_count FROM engine_group_aggregate_touch').get()).toEqual({ receipt_count: 2 })
			const plan = prepare(
				'EXPLAIN QUERY PLAN DELETE FROM engine_group_evidence_lid WHERE chat_jid=? AND from_me=? AND key_id=?'
			).all(k.remoteJid, 1, k.id)
			expect(JSON.stringify(plan)).toContain('engine_group_evidence_lid_key_idx')
		})
		it('invalidates every key when self identity conflicts, without invalidating duplicate mappings', () => {
			const db = store.handle('msgstore.db')
			const writer = new GroupReceiptAggregateStore(db)
			const ledger = new GroupReceiptAggregateStore(db, ['700@lid'])
			const k = key('self-pn-only')
			ledger.observeEvidence(k, proof())
			ledger.ingestReceipt(k, '101@s.whatsapp.net', 'read')
			// Only the self LID is known and its alias is not: 101 may be the account itself (it is, below).
			expect(ledger.get(k)).toMatchObject({ evidenceState: 'unknown', allRead: null, readCount: 1 })
			writer.applyAliasBatch([{ lid: '700', pn: '101' }])
			const version = ledger.aliasInvalidationVersion()
			expect(version).toBeGreaterThan(0)
			expect(ledger.get(k)).toMatchObject({ readCount: 0, allRead: false })
			writer.applyAliasBatch([{ lid: '700', pn: '101' }])
			expect(ledger.aliasInvalidationVersion()).toBe(version)
			writer.applyAliasBatch([{ lid: '700', pn: '102' }])
			expect(ledger.aliasInvalidationVersion()).toBeGreaterThan(version)
			expect(ledger.get(k)).toMatchObject({ evidenceState: 'conflict', allRead: null })
			expect([...ledger.allKeys()]).toContainEqual(k)
			expect(new GroupReceiptAggregateStore(db, ['700@lid']).get(k)).toMatchObject({
				evidenceState: 'conflict',
				allRead: null
			})
		})
		it('merges 128 affected LIDs in ordered duplicate-free pages with at most 256 bindings', () => {
			const db = store.handle('msgstore.db')
			const ledger = new GroupReceiptAggregateStore(db)
			const lids = Array.from({ length: 128 }, (_, i) => `${10000 + i}@lid`)
			const expected = []
			for (let i = 0; i < 150; i++) {
				const k = key(`page-${String(i).padStart(3, '0')}`)
				expected.push(k)
				ledger.ingestReceipt(k, lids[i % lids.length]!, 'read')
				ledger.ingestReceipt(k, lids[127]!, 'read')
			}

			const prepare = db.prepare.bind(db)
			let pageQueries = 0
			db.prepare = sql => {
				expect((sql.match(/\?/g) || []).length).toBeLessThanOrEqual(256)
				if (sql.includes('LIMIT 64')) pageQueries++
				return prepare(sql)
			}

			const reader = new GroupReceiptAggregateStore(db)
			expect([...reader.affectedKeys(lids)]).toEqual(expected)
			expect([...reader.allKeys()]).toEqual(expected)
			expect([...reader.allKeys(expected[64])]).toEqual(expected.slice(65))
			expect([...reader.affectedKeys(lids, expected[64])]).toEqual(expected.slice(65))
			expect(pageQueries).toBeGreaterThan(0)
			const plan = prepare(
				'EXPLAIN QUERY PLAN SELECT chat_jid,from_me,key_id FROM engine_group_aggregate_touch WHERE (chat_jid,from_me,key_id)>(?,?,?) ORDER BY chat_jid,from_me,key_id LIMIT 64'
			).all('', -1, '')
			expect(JSON.stringify(plan)).toContain('USING COVERING INDEX')
		})
		it('bounds secondary history with explicit fail-closed degradation', () => {
			const db = store.handle('msgstore.db')
			db.transaction(() => {
				const insert = db.prepare('INSERT INTO engine_group_alias_evicted VALUES (?,1)')
				const history = db.prepare('INSERT INTO engine_group_alias_history VALUES (?,?)')
				for (let i = 0; i < 100_001; i++) {
					insert.run(`${1000000 + i}@lid`)
					history.run(`${1000000 + i}@lid`, '101@s.whatsapp.net')
				}
			}).immediate()
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			const unrelated = key('retained-unrelated-lid')
			ledger.observeEvidence(unrelated, proof())
			ledger.ingestReceipt(unrelated, '900@lid', 'read')
			expect(ledger.get(unrelated)).toMatchObject({ evidenceState: 'authoritative', allRead: true })
			const before = ledger.aliasInvalidationVersion()
			ledger.applyAliasBatch([{ lid: '700', pn: '101' }])
			expect(ledger.aliasInvalidationVersion()).toBeGreaterThan(before)
			expect(ledger.get(unrelated)).toMatchObject({ evidenceState: 'unknown', allRead: null })
			expect([...ledger.allKeys()]).toContainEqual(unrelated)
			expect(new GroupReceiptAggregateStore(db).aliasInvalidationVersion()).toBe(ledger.aliasInvalidationVersion())
			expect(db.prepare('SELECT COUNT(*) AS count FROM engine_group_alias_evicted').get()).toEqual({ count: 100_000 })
			expect(db.prepare('SELECT COUNT(*) AS count FROM engine_group_alias_history').get()).toEqual({ count: 100_000 })
			expect(db.prepare("SELECT value FROM engine_group_aggregate_meta WHERE name='alias_history_lost'").get()).toEqual(
				{ value: 1 }
			)
		}, 120_000)
	})
}

describe('memory aggregate pressure safety', () => {
	it('removes reverse-index entries for all evicted keys after 20000 unique LID messages', () => {
		const ledger = new GroupReceiptAggregateStore()
		for (let i = 0; i < 20_000; i++) ledger.ingestReceipt(key(`memory-${i}`), `${10000 + i}@lid`, 'read')
		const internals = ledger as unknown as { lidKeys: Map<string, Set<string>> }
		expect([...ledger.allKeys()]).toHaveLength(10_000)
		expect(internals.lidKeys.size).toBe(10_000)
		expect([...internals.lidKeys.values()].reduce((sum, keys) => sum + keys.size, 0)).toBe(10_000)
		expect([...ledger.affectedKeys(['10000@lid'])]).toEqual([])
		expect([...ledger.affectedKeys(['29999@lid'])]).toEqual([key('memory-19999')])
		const ordered = [...ledger.allKeys()]
		expect([...ledger.allKeys(ordered[5000])]).toEqual(ordered.slice(5001))
	})
	it('fails closed on conflicting self-only LIDs and increments the version only on change', () => {
		const ledger = new GroupReceiptAggregateStore(undefined, ['700@lid'])
		const k = key('self-only')
		ledger.observeEvidence(k, proof())
		ledger.ingestReceipt(k, '101@s.whatsapp.net', 'read')
		ledger.applyAliasBatch([{ lid: '700', pn: '101' }])
		const version = ledger.aliasInvalidationVersion()
		ledger.applyAliasBatch([{ lid: '700', pn: '101' }])
		expect(ledger.aliasInvalidationVersion()).toBe(version)
		ledger.applyAliasBatch([{ lid: '700', pn: '102' }])
		expect(ledger.aliasInvalidationVersion()).toBeGreaterThan(version)
		expect(ledger.get(k)).toMatchObject({ evidenceState: 'conflict', allRead: null })
	})

	it('retains per-LID uncertainty and permits only proven same-PN recovery', () => {
		const ledger = new GroupReceiptAggregateStore(undefined, ['101@s.whatsapp.net'])
		const k = key('memory-self')
		ledger.observeEvidence(k, proof())
		ledger.applyAliasBatch([{ lid: '700', pn: '101' }])
		ledger.ingestReceipt(k, '700@lid', 'read')
		expect(ledger.get(k)).toMatchObject({ readCount: 0, allRead: false })
		for (let start = 0; start < 100_000; start += 64)
			ledger.applyAliasBatch(
				Array.from({ length: Math.min(64, 100_000 - start) }, (_, i) => ({
					lid: `${1000000 + start + i}`,
					pn: `${2000000 + start + i}`
				}))
			)
		expect(ledger.get(k)).toMatchObject({ evidenceState: 'unknown', allRead: null })
		ledger.applyAliasBatch([{ lid: '700', pn: '101' }])
		expect(ledger.get(k)).toMatchObject({ evidenceState: 'authoritative', readCount: 0, allRead: false })
		ledger.applyAliasBatch([{ lid: '700', pn: '999' }])
		expect(ledger.get(k)).toMatchObject({ evidenceState: 'conflict', allRead: null })
	})
	it('marks a refused receipt incomplete but still accepts rank upgrades', () => {
		const ledger = new GroupReceiptAggregateStore()
		const k = key('memory-cap')
		ledger.observeEvidence(k, proof())
		for (let i = 0; i < 4096; i++) ledger.ingestReceipt(k, `${i}@s.whatsapp.net`, 'read')
		expect(() => ledger.ingestReceipt(k, '99999@s.whatsapp.net', 'read')).toThrow(RangeError)
		ledger.ingestReceipt(k, '0@s.whatsapp.net', 'played')
		expect(ledger.get(k)).toMatchObject({
			evidenceState: 'unknown',
			allRead: null,
			recipientCount: null,
			readCount: 4096,
			playedCount: 1
		})
	})
})
