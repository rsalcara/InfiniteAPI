import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import type { GroupRecipientEvidence } from '../../Types/Message'
import { calculateNativeGroupAckRecipientCount, GroupReceiptAggregateStore } from '../../Utils/group-receipt-aggregate'
import { MultiDbSqliteStore } from '../../Utils/multi-db-sqlite'
import { MSGSTORE_SCHEMA } from '../../Utils/multi-db-sqlite/schemas/msgstore'
import type { SqliteDbLike } from '../../Utils/multi-db-sqlite/types'
import { openSqliteDatabase } from '../../Utils/sqlite-driver'

const key = { remoteJid: '120123@g.us', fromMe: true, id: 'MESSAGE' }
// The socket always registers the account's own PN+LID; without them count-only proof stays unknown.
const SELF = ['5511990000000@s.whatsapp.net', '990000000000001@lid']
const proof = (count = 2, jids?: string[]): GroupRecipientEvidence => ({
	source: 'message_recipient_count',
	recipientCount: count,
	authoritative: true,
	observedAt: 1,
	...(jids ? { recipientJids: jids } : {})
})

// Consumer 2.26.42.2 X/C233411t.java:2809-2897 (see docs/pr53nativeproof.md).
describe('native group ACK denominator', () => {
	const context = {
		specialMessage: false,
		group: true,
		fixedBotParticipantCount: 1,
		additionalBotUserJids: ['700@bot', '700@bot'],
		botCountGate: true
	}
	it('adds native fixed-bot participant matches and distinct gated bot users', () => {
		expect(calculateNativeGroupAckRecipientCount(3, context)).toBe(5)
		expect(calculateNativeGroupAckRecipientCount(3, { ...context, botCountGate: false })).toBe(4)
		// C233411t.java:2813: both terms are gated on C0DS.A0l(chat), never on A0k.
		expect(calculateNativeGroupAckRecipientCount(3, { ...context, group: false, userJid: true })).toBe(3)
	})
	it('correct special-zero uses userJid predicate (A0k), not group', () => {
		// A0k is a USER-chat predicate (audit E4). The integrated helper now uses
		// `userJid` instead of `group` for the special-zero branch.
		expect(calculateNativeGroupAckRecipientCount(0, { ...context, specialMessage: true, userJid: true })).toBe(2)
		expect(calculateNativeGroupAckRecipientCount(0, { ...context, specialMessage: true, userJid: false })).toBe(1)
		// Without an independent A0k result, zero cannot be normalized safely.
		expect(calculateNativeGroupAckRecipientCount(0, { ...context, specialMessage: true })).toBeNull()
		expect(calculateNativeGroupAckRecipientCount(3, { ...context, specialMessage: true })).toBe(4)
	})
	it('leaves unknown predicates, gates and unsafe counts unproven', () => {
		expect(calculateNativeGroupAckRecipientCount(3, { ...context, botCountGate: null })).toBeNull()
		expect(calculateNativeGroupAckRecipientCount(3, { ...context, fixedBotParticipantCount: null })).toBeNull()
		expect(calculateNativeGroupAckRecipientCount(3, { ...context, specialMessage: null })).toBeNull()
		expect(calculateNativeGroupAckRecipientCount(3, { ...context, group: null })).toBeNull()
		expect(calculateNativeGroupAckRecipientCount(2_147_483_647, context)).toBeNull()
	})
})

describe('message-scoped group receipt aggregate', () => {
	it('never uses a current roster or raw server count as historical proof', () => {
		const ledger = new GroupReceiptAggregateStore()
		ledger.observeEvidence(key, { source: 'sender_snapshot', recipientCount: 1, authoritative: false, observedAt: 1 })
		ledger.observeEvidence(key, {
			source: 'server_ack_count',
			recipientCount: 1,
			rawServerCount: 1,
			authoritative: true,
			observedAt: 2
		})
		expect(ledger.observeReceipt(key, '101@s.whatsapp.net', 'read')).toMatchObject({
			deliveredCount: 1,
			readCount: 1,
			allRead: null,
			allDelivered: null,
			evidenceState: 'unknown'
		})
	})

	it('deduplicates devices, ignores self, and makes played imply read and delivery', () => {
		const ledger = new GroupReceiptAggregateStore(undefined, ['999@s.whatsapp.net'])
		ledger.observeEvidence(key, proof())
		ledger.observeReceipt(key, '999:3@s.whatsapp.net', 'played')
		ledger.observeReceipt(key, '101:1@s.whatsapp.net', 'read')
		ledger.observeReceipt(key, '101:2@s.whatsapp.net', 'delivery')
		expect(ledger.get(key)).toMatchObject({ deliveredCount: 1, readCount: 1, allDelivered: false })
		expect(ledger.observeReceipt(key, '102:4@s.whatsapp.net', 'played')).toMatchObject({
			deliveredCount: 2,
			readCount: 2,
			playedCount: 1,
			allDelivered: true,
			allRead: true,
			allPlayed: false
		})
	})

	it('reconciles PN/LID immediately without requiring another receipt', () => {
		const ledger = new GroupReceiptAggregateStore(undefined, SELF)
		ledger.observeEvidence(key, proof(2))
		ledger.observeReceipt(key, '101@s.whatsapp.net', 'read')
		ledger.observeReceipt(key, '700@lid', 'read')
		expect(ledger.get(key).allRead).toBeNull()
		expect(ledger.reconcileAliases([{ lid: '700', pn: '101' }])[0]).toMatchObject({ readCount: 1, allRead: false })
	})

	it('requires exact snapshot membership, not arbitrary receipts reaching a denominator', () => {
		const ledger = new GroupReceiptAggregateStore()
		ledger.observeEvidence(key, proof(1, ['101@s.whatsapp.net']))
		ledger.observeReceipt(key, '102@s.whatsapp.net', 'read')
		expect(ledger.get(key)).toMatchObject({ readCount: 0, allRead: false })
	})

	it('completes on overshoot with native >= threshold instead of declaring a conflict', () => {
		const ledger = new GroupReceiptAggregateStore(undefined, SELF)
		ledger.observeEvidence(key, proof(2))
		ledger.observeReceipt(key, '101@s.whatsapp.net', 'delivery')
		ledger.observeReceipt(key, '102@s.whatsapp.net', 'delivery')
		expect(ledger.observeReceipt(key, '103@s.whatsapp.net', 'delivery')).toMatchObject({
			deliveredCount: 3,
			allDelivered: true,
			evidenceState: 'authoritative'
		})
	})

	it('fails closed on conflicting proof and keeps keys/directions isolated', () => {
		const ledger = new GroupReceiptAggregateStore()
		ledger.observeEvidence(key, proof(1))
		ledger.observeReceipt(key, '101@s.whatsapp.net', 'read')
		ledger.observeEvidence(key, proof(2))
		expect(ledger.get(key)).toMatchObject({ allRead: null, evidenceState: 'conflict' })
		expect(ledger.get({ ...key, fromMe: false }).readCount).toBe(0)
		expect(ledger.get({ ...key, remoteJid: '120124@g.us' }).readCount).toBe(0)
	})

	it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER])('rejects invalid denominator %s', count => {
		expect(() => new GroupReceiptAggregateStore().observeEvidence(key, proof(count))).toThrow(TypeError)
	})
})

const drivers =
	Number(process.versions.node.split('.')[0]) >= 22
		? (['better-sqlite3', 'node:sqlite'] as const)
		: (['better-sqlite3'] as const)

for (const driver of drivers) {
	describe(`group aggregate persistence (${driver})`, () => {
		it.each(['same handle', 'separate connection'])(
			'merges concurrent ledger owners on %s without proof loss, receipt downgrade or alias retcon',
			async mode => {
				const dir = await mkdtemp(join(tmpdir(), 'group-multiowner-'))
				const previous = process.env.INFINITEAPI_SQLITE_DRIVER
				process.env.INFINITEAPI_SQLITE_DRIVER = driver
				const store = new MultiDbSqliteStore({ sessionDir: dir })
				let second: Awaited<ReturnType<typeof openSqliteDatabase>> | undefined
				try {
					await store.open()
					const db = store.handle('msgstore.db')
					second =
						mode === 'separate connection'
							? await openSqliteDatabase(join(dir, 'msgstore.db'), undefined, { driver })
							: undefined
					const a = new GroupReceiptAggregateStore(db, SELF)
					const b = new GroupReceiptAggregateStore((second || db) as SqliteDbLike, SELF)
					a.get(key)
					b.get(key)
					a.observeEvidence(key, proof(2))
					b.observeEvidence(key, proof(1))
					b.observeReceipt(key, '101@s.whatsapp.net', 'read')
					for (const ledger of [a, b, new GroupReceiptAggregateStore(db)]) {
						expect(ledger.get(key)).toMatchObject({ evidenceState: 'conflict', allRead: null })
						expect(ledger.get(key).evidence).toHaveLength(2)
					}

					const receiptKey = { ...key, id: 'MAX-STATE' }
					b.get(receiptKey)
					a.observeEvidence(receiptKey, proof(1))
					a.observeReceipt(receiptKey, '101@s.whatsapp.net', 'played')
					b.observeReceipt(receiptKey, '101@s.whatsapp.net', 'delivery')
					for (const ledger of [a, b, new GroupReceiptAggregateStore(db)])
						expect(ledger.get(receiptKey)).toMatchObject({ playedCount: 1, allPlayed: true })
					const aliasKey = { ...key, id: 'ALIAS-CONFLICT' }
					a.observeEvidence(aliasKey, proof(1))
					a.observeReceipt(aliasKey, '700@lid', 'read')
					a.reconcileAliases([{ lid: '700', pn: '101' }])
					expect(a.get(aliasKey).allRead).toBe(true)
					b.reconcileAliases([{ lid: '700', pn: '102' }])
					for (const ledger of [a, b, new GroupReceiptAggregateStore(db)])
						expect(ledger.get(aliasKey)).toMatchObject({ evidenceState: 'conflict', allRead: null })
				} finally {
					second?.close()
					store.close()
					if (previous === undefined) delete process.env.INFINITEAPI_SQLITE_DRIVER
					else process.env.INFINITEAPI_SQLITE_DRIVER = previous
					await rm(dir, { recursive: true, force: true })
				}
			}
		)
		it('survives restart, receipt-before-message, duplicate evidence, and alias reconciliation', async () => {
			const dir = await mkdtemp(join(tmpdir(), 'group-aggregate-'))
			const sqliteDriver = await openSqliteDatabase(':memory:', undefined, { driver })
			sqliteDriver.close()
			const previous = process.env.INFINITEAPI_SQLITE_DRIVER
			process.env.INFINITEAPI_SQLITE_DRIVER = driver
			const store = new MultiDbSqliteStore({ sessionDir: dir })
			try {
				await store.open()
				let ledger = new GroupReceiptAggregateStore(store.handle('msgstore.db'), SELF)
				ledger.observeReceipt(key, '101@s.whatsapp.net', 'read')
				ledger.observeReceipt(key, '700@lid', 'read')
				ledger.observeEvidence(key, proof(2))
				ledger.observeEvidence(key, proof(2))
				store.close()
				await store.open()
				ledger = new GroupReceiptAggregateStore(store.handle('msgstore.db'))
				const db = store.handle('msgstore.db')
				db.exec(
					"CREATE TRIGGER reject_group_evidence BEFORE INSERT ON engine_group_recipient_evidence WHEN NEW.key_id = 'FAIL' BEGIN SELECT RAISE(ABORT, 'fault'); END"
				)
				const failed = { ...key, id: 'FAIL' }
				expect(() => ledger.observeEvidence(failed, proof(1))).toThrow()
				expect(ledger.get(failed)).toMatchObject({ evidenceState: 'unknown', allRead: null })
				expect(() => ledger.observeReceipt(failed, '101@s.whatsapp.net', 'read')).toThrow()
				expect(ledger.get(failed).readCount).toBe(0)
				db.exec('DROP TRIGGER reject_group_evidence')
				expect(ledger.get(key)).toMatchObject({ evidenceState: 'unknown', allRead: null, durable: true })
				expect(ledger.get(key).evidence).toHaveLength(1)
				expect(
					ledger.reconcileAliases([{ lid: '700@lid', pn: '101@s.whatsapp.net' }]).find(value => value.key.id === key.id)
				).toMatchObject({ readCount: 1, allRead: false })
				ledger.reconcileAliases([{ lid: '700@lid', pn: '102@s.whatsapp.net' }])
				expect(ledger.get(key).evidenceState).toBe('conflict')
				ledger = new GroupReceiptAggregateStore(store.handle('msgstore.db'))
				expect(ledger.get(key)).toMatchObject({ evidenceState: 'conflict', allRead: null })
			} finally {
				store.close()
				if (previous === undefined) delete process.env.INFINITEAPI_SQLITE_DRIVER
				else process.env.INFINITEAPI_SQLITE_DRIVER = previous
				await rm(dir, { recursive: true, force: true })
			}
		})
	})
}

for (const mode of [...drivers, 'memory'] as const) {
	describe(`group aggregate hosted device identities (${mode})`, () => {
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

		it('counts a hosted device as its PN or LID user, never as a dropped or conflicting identity', () => {
			const ledger = new GroupReceiptAggregateStore(db, SELF)
			const countOnly = { ...key, id: 'HOSTED-COUNT' }
			ledger.observeEvidence(countOnly, proof(2))
			ledger.ingestReceipt(countOnly, '111:99@hosted', 'read')
			ledger.ingestReceipt(countOnly, '111@s.whatsapp.net', 'delivery')
			ledger.ingestReceipt(countOnly, '222:99@hosted.lid', 'read')
			expect(ledger.get(countOnly)).toMatchObject({ readCount: 2, deliveredCount: 2, evidenceState: 'unknown' })
			// An alias learned through the hosted LID folds with the PN user.
			ledger.applyAliasBatch([{ lid: '222:99@hosted.lid', pn: '333:99@hosted' }])
			ledger.ingestReceipt(countOnly, '333@s.whatsapp.net', 'read')
			expect(ledger.get(countOnly)).toMatchObject({ readCount: 2, allRead: true, evidenceState: 'authoritative' })

			const audience = { ...key, id: 'HOSTED-AUDIENCE' }
			ledger.observeEvidence(audience, proof(2, ['111:99@hosted', '444:99@hosted.lid']))
			ledger.ingestReceipt(audience, '111@s.whatsapp.net', 'read')
			ledger.ingestReceipt(audience, '444@lid', 'read')
			expect(ledger.get(audience)).toMatchObject({ readCount: 2, allRead: true, evidenceState: 'authoritative' })
		})
	})
}
