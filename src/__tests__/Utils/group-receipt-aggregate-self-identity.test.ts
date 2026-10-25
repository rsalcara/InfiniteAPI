import type { GroupRecipientEvidence } from '../../Types/Message'
import { GroupReceiptAggregateStore } from '../../Utils/group-receipt-aggregate'
import { MSGSTORE_SCHEMA } from '../../Utils/multi-db-sqlite/schemas/msgstore'
import type { SqliteDbLike } from '../../Utils/multi-db-sqlite/types'
import { openSqliteDatabase } from '../../Utils/sqlite-driver'

const drivers =
	Number(process.versions.node.split('.')[0]) >= 22
		? (['better-sqlite3', 'node:sqlite'] as const)
		: (['better-sqlite3'] as const)

// A realistic paired account: the socket always passes creds.me.id and creds.me.lid.
const SELF_PN = '5511990000000@s.whatsapp.net'
const SELF_LID = '990000000000001@lid'
const key = (id: string) => ({ remoteJid: '120123@g.us', fromMe: true, id })
const proof = (recipientCount: number): GroupRecipientEvidence => ({
	source: 'message_recipient_count',
	recipientCount,
	authoritative: true,
	observedAt: 1
})

for (const driver of drivers) {
	describe(`group aggregate self identity (${driver})`, () => {
		let db: SqliteDbLike
		beforeEach(async () => {
			db = (await openSqliteDatabase(':memory:', undefined, { driver })) as SqliteDbLike
			db.exec(MSGSTORE_SCHEMA)
		})
		afterEach(() => db.close())

		it('makes a DB-only owner of the same ledger use the persisted self LID registry', () => {
			const owner = new GroupReceiptAggregateStore(db, ['700@lid'])
			const k = key('self-lid-registry')
			owner.observeEvidence(k, proof(1))
			owner.ingestReceipt(k, '101@s.whatsapp.net', 'read')
			const writer = new GroupReceiptAggregateStore(db)
			writer.applyAliasBatch([{ lid: '700', pn: '101' }])
			// 101 is the account itself: no owner may count it toward completion.
			for (const reader of [owner, writer, new GroupReceiptAggregateStore(db)])
				expect(reader.get(k)).toMatchObject({ evidenceState: 'authoritative', readCount: 0, allRead: false })
		})

		it('persists the self PN so every DB-only reader excludes the account receipt', () => {
			const owner = new GroupReceiptAggregateStore(db, [SELF_PN, SELF_LID])
			const k = key('self-pn-registry')
			owner.observeEvidence(k, proof(2))
			owner.ingestReceipt(k, '5511990000000:3@s.whatsapp.net', 'read')
			owner.ingestReceipt(k, '101@s.whatsapp.net', 'read')
			for (const reader of [owner, new GroupReceiptAggregateStore(db)])
				expect(reader.get(k)).toMatchObject({ evidenceState: 'authoritative', readCount: 1, allRead: false })
		})

		it('returns unknown, not authority, while no self identity is known for the ledger', () => {
			const ledger = new GroupReceiptAggregateStore(db)
			const k = key('no-self-context')
			ledger.observeEvidence(k, proof(1))
			ledger.ingestReceipt(k, '101@s.whatsapp.net', 'read')
			expect(ledger.get(k)).toMatchObject({
				evidenceState: 'unknown',
				recipientCount: null,
				allRead: null,
				readCount: 1
			})
			// Once any owner registers the account identity, every reader of the ledger agrees.
			const owner = new GroupReceiptAggregateStore(db, [SELF_PN, SELF_LID])
			for (const reader of [ledger, owner])
				expect(reader.get(k)).toMatchObject({ evidenceState: 'authoritative', readCount: 1, allRead: true })
			expect(ledger.aliasInvalidationVersion()).toBeGreaterThan(0)
		})

		it('treats an unresolved LID receipt as possibly self while only the self PN is known', () => {
			const ledger = new GroupReceiptAggregateStore(db, [SELF_PN])
			const other = key('unresolved-other')
			const self = key('unresolved-self')
			for (const k of [other, self]) ledger.observeEvidence(k, proof(1))
			ledger.ingestReceipt(other, '888@lid', 'read')
			ledger.ingestReceipt(self, '777@lid', 'read')
			for (const k of [other, self])
				expect(ledger.get(k)).toMatchObject({ evidenceState: 'unknown', allRead: null, readCount: 1 })
			ledger.applyAliasBatch([
				{ lid: '888', pn: '101' },
				{ lid: '777', pn: SELF_PN }
			])
			expect(ledger.get(other)).toMatchObject({ evidenceState: 'authoritative', readCount: 1, allRead: true })
			expect(ledger.get(self)).toMatchObject({ evidenceState: 'authoritative', readCount: 0, allRead: false })
		})

		it('keeps PN-only keys authoritative under alias history loss with a real self PN+LID', () => {
			const ledger = new GroupReceiptAggregateStore(db, [SELF_PN, SELF_LID])
			ledger.applyAliasBatch([{ lid: SELF_LID, pn: SELF_PN }])
			const pnOnly = key('pn-only')
			const lidKey = key('lid-dependent')
			for (const k of [pnOnly, lidKey]) ledger.observeEvidence(k, proof(1))
			ledger.ingestReceipt(pnOnly, '101@s.whatsapp.net', 'read')
			ledger.ingestReceipt(lidKey, '700@lid', 'read')
			for (const k of [pnOnly, lidKey]) expect(ledger.get(k)).toMatchObject({ evidenceState: 'authoritative' })
			db.exec("INSERT INTO engine_group_aggregate_meta(name,value) VALUES ('alias_history_lost',1)")
			for (const reader of [ledger, new GroupReceiptAggregateStore(db)]) {
				expect(reader.get(pnOnly)).toMatchObject({ evidenceState: 'authoritative', readCount: 1, allRead: true })
				// LID-dependent aggregates stay explicitly degraded.
				expect(reader.get(lidKey)).toMatchObject({ evidenceState: 'unknown', allRead: null })
			}

			// An evicted self-LID mapping alone does not degrade PN-only keys either.
			db.exec("DELETE FROM engine_group_aggregate_meta WHERE name='alias_history_lost'")
			db.prepare('INSERT INTO engine_group_alias_evicted(lid,evicted_at) VALUES (?,1)').run(SELF_LID)
			expect(ledger.get(pnOnly)).toMatchObject({ evidenceState: 'authoritative', allRead: true })
			expect(ledger.get(lidKey)).toMatchObject({ evidenceState: 'authoritative', allRead: true })
		})

		it('keeps the self-LID dependency when the self PN is only derivable through that alias', () => {
			const ledger = new GroupReceiptAggregateStore(db, [SELF_LID])
			ledger.applyAliasBatch([{ lid: SELF_LID, pn: SELF_PN }])
			const pnOnly = key('pn-only-self-lid')
			ledger.observeEvidence(pnOnly, proof(1))
			ledger.ingestReceipt(pnOnly, '101@s.whatsapp.net', 'read')
			ledger.ingestReceipt(pnOnly, SELF_PN, 'read')
			expect(ledger.get(pnOnly)).toMatchObject({ evidenceState: 'authoritative', readCount: 1, allRead: true })
			db.exec("INSERT INTO engine_group_aggregate_meta(name,value) VALUES ('alias_history_lost',1)")
			expect(ledger.get(pnOnly)).toMatchObject({ evidenceState: 'unknown', allRead: null })
		})
	})
}

describe('memory group aggregate self identity', () => {
	it('returns unknown, not authority, without any self identity', () => {
		const ledger = new GroupReceiptAggregateStore()
		const k = key('memory-no-self')
		ledger.observeEvidence(k, proof(1))
		ledger.ingestReceipt(k, '101@s.whatsapp.net', 'read')
		expect(ledger.get(k)).toMatchObject({ evidenceState: 'unknown', allRead: null, readCount: 1 })
	})

	it('keeps PN-only keys authoritative after memory alias history loss with a real self PN+LID', () => {
		const ledger = new GroupReceiptAggregateStore(undefined, [SELF_PN, SELF_LID])
		ledger.applyAliasBatch([{ lid: SELF_LID, pn: SELF_PN }])
		const pnOnly = key('memory-pn-only')
		const lidKey = key('memory-lid')
		for (const k of [pnOnly, lidKey]) ledger.observeEvidence(k, proof(1))
		ledger.ingestReceipt(pnOnly, '101@s.whatsapp.net', 'read')
		ledger.ingestReceipt(lidKey, '700@lid', 'read')
		const version = ledger.aliasInvalidationVersion()
		// 100000 active + 100001 evicted mappings overflow the bounded memory history.
		for (let start = 0; start < 200_002; start += 64)
			ledger.applyAliasBatch(
				Array.from({ length: Math.min(64, 200_002 - start) }, (_, i) => ({
					lid: `${3000000 + start + i}`,
					pn: `${4000000 + start + i}`
				}))
			)
		expect(ledger.aliasInvalidationVersion()).toBeGreaterThan(version)
		expect(ledger.get(lidKey)).toMatchObject({ evidenceState: 'unknown', allRead: null })
		expect(ledger.get(pnOnly)).toMatchObject({ evidenceState: 'authoritative', readCount: 1, allRead: true })
	})

	it('does not evict retained receipt state when unknown keys are only read', () => {
		const ledger = new GroupReceiptAggregateStore(undefined, [SELF_PN, SELF_LID])
		const k = key('memory-hot')
		ledger.observeEvidence(k, proof(1))
		ledger.ingestReceipt(k, '101@s.whatsapp.net', 'read')
		for (let i = 0; i < 10_001; i++) ledger.get(key(`memory-probe-${i}`))
		expect(ledger.get(k)).toMatchObject({ evidenceState: 'authoritative', readCount: 1, allRead: true })
		expect([...ledger.allKeys()]).toEqual([k])
	})
})

const selfModes = [...drivers, 'memory'] as const
for (const mode of selfModes) {
	describe(`group aggregate self-LID alias conflict dependency (${mode})`, () => {
		let db: SqliteDbLike | undefined
		beforeEach(async () => {
			if (mode === 'memory') return
			db = (await openSqliteDatabase(':memory:', undefined, { driver: mode })) as SqliteDbLike
			db.exec(MSGSTORE_SCHEMA)
		})
		afterEach(() => {
			db?.close()
			db = undefined
		})

		it('keeps keys that do not need the self-LID alias authoritative when that alias conflicts', () => {
			const ledger = new GroupReceiptAggregateStore(db, [SELF_PN, SELF_LID])
			const pnOnly = key('self-conflict-pn-only')
			const lidKey = key('self-conflict-lid')
			const selfReceipt = key('self-conflict-own-lid-receipt')
			for (const k of [pnOnly, lidKey, selfReceipt]) ledger.observeEvidence(k, proof(2))
			for (const jid of ['5511000000001@s.whatsapp.net', '5511000000002@s.whatsapp.net', SELF_PN])
				ledger.ingestReceipt(pnOnly, jid, 'read')
			for (const jid of ['700001@lid', '700002@lid']) ledger.ingestReceipt(lidKey, jid, 'read')
			for (const jid of ['700003@lid', '700004@lid', SELF_LID]) ledger.ingestReceipt(selfReceipt, jid, 'read')
			ledger.applyAliasBatch([{ lid: SELF_LID, pn: SELF_PN }])
			for (const k of [pnOnly, lidKey, selfReceipt])
				expect(ledger.get(k)).toMatchObject({ evidenceState: 'authoritative', readCount: 2, allRead: true })

			// The self LID is later reported with another PN: a sticky conflict tombstone for that alias.
			ledger.applyAliasBatch([{ lid: SELF_LID, pn: '5511777777777@s.whatsapp.net' }])
			ledger.applyAliasBatch([{ lid: SELF_LID, pn: SELF_PN }])
			const readers = db ? [ledger, new GroupReceiptAggregateStore(db)] : [ledger]
			for (const reader of readers) {
				// The account PN is known: PN identities and other LIDs are decidable without the alias.
				expect(reader.get(pnOnly)).toMatchObject({ evidenceState: 'authoritative', readCount: 2, allRead: true })
				expect(reader.get(lidKey)).toMatchObject({ evidenceState: 'authoritative', readCount: 2, allRead: true })
				// A key holding the conflicting identity itself still depends on it.
				expect(reader.get(selfReceipt)).toMatchObject({ evidenceState: 'conflict', allRead: null })
			}
		})

		it('keeps the conflict for keys whose self exclusion needs the self-LID alias', () => {
			const ledger = new GroupReceiptAggregateStore(db, [SELF_LID])
			const pnOnly = key('self-conflict-needs-alias')
			ledger.observeEvidence(pnOnly, proof(1))
			ledger.ingestReceipt(pnOnly, '5511000000001@s.whatsapp.net', 'read')
			ledger.applyAliasBatch([{ lid: SELF_LID, pn: SELF_PN }])
			expect(ledger.get(pnOnly)).toMatchObject({ evidenceState: 'authoritative', allRead: true })
			ledger.applyAliasBatch([{ lid: SELF_LID, pn: '5511000000001@s.whatsapp.net' }])
			expect(ledger.get(pnOnly)).toMatchObject({ evidenceState: 'conflict', allRead: null })
		})
	})
}

for (const driver of drivers) {
	describe(`group aggregate persisted self identity lifecycle (${driver})`, () => {
		let db: SqliteDbLike
		beforeEach(async () => {
			db = (await openSqliteDatabase(':memory:', undefined, { driver })) as SqliteDbLike
			db.exec(MSGSTORE_SCHEMA)
		})
		afterEach(() => db.close())
		const persisted = () =>
			(
				db.prepare("SELECT name FROM engine_group_aggregate_meta WHERE name GLOB 'self_*' ORDER BY name").all() as {
					name: string
				}[]
			).map(row => row.name)

		it('replaces the persisted identity of each kind the owner supplies, so an old number stops being self', () => {
			const OLD_PN = '5511980000000@s.whatsapp.net'
			const k = key('number-change')
			const before = new GroupReceiptAggregateStore(db, [OLD_PN, SELF_LID])
			before.observeEvidence(k, proof(2))
			before.ingestReceipt(k, OLD_PN, 'read')
			before.ingestReceipt(k, '5511000000001@s.whatsapp.net', 'read')
			expect(new GroupReceiptAggregateStore(db).get(k)).toMatchObject({ readCount: 1, allRead: false })
			const version = before.aliasInvalidationVersion()

			// The account moved to a new number; the socket owner now registers the current identity.
			new GroupReceiptAggregateStore(db, [SELF_PN, SELF_LID])
			expect(persisted()).toEqual([`self_lid:${SELF_LID}`, `self_pn:${SELF_PN}`])
			expect(before.aliasInvalidationVersion()).toBeGreaterThan(version)
			// The old number now belongs to someone else: it is an ordinary recipient for every DB reader.
			expect(new GroupReceiptAggregateStore(db).get(k)).toMatchObject({
				evidenceState: 'authoritative',
				readCount: 2,
				allRead: true
			})

			// An owner that supplies only one kind leaves the other kind as persisted, and repeats are no-ops.
			const unchanged = before.aliasInvalidationVersion()
			new GroupReceiptAggregateStore(db, [SELF_LID])
			new GroupReceiptAggregateStore(db, [SELF_PN, SELF_LID])
			expect(persisted()).toEqual([`self_lid:${SELF_LID}`, `self_pn:${SELF_PN}`])
			expect(before.aliasInvalidationVersion()).toBe(unchanged)
		})
	})
}
