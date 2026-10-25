import { jest } from '@jest/globals'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import type { LIDMappingStore } from '../../Signal/lid-mapping'
import type { SignalKeyStoreWithTransaction } from '../../Types'
import type { ILogger } from '../../Utils/logger'
import { createLIDMappingStoreWithSqlite } from '../../Utils/multi-db-sqlite/factories'
import { JidMapBackend } from '../../Utils/multi-db-sqlite/lid-mapping-backend'
import { MessageStoreBackend } from '../../Utils/multi-db-sqlite/message-store-backend'
import { MultiDbSqliteStore } from '../../Utils/multi-db-sqlite/store'
import type { SqliteDbLike } from '../../Utils/multi-db-sqlite/types'

/**
 * Re-audit R18-T1: the jid_map triggers that queue PN/LID pairs for the late-pair
 * tombstone pass (A3) run inside the jid_map UPSERT of every mapping write. An
 * `INSERT OR IGNORE` in a trigger body takes the outer statement's conflict
 * policy instead, so with a tombstone present a repeated or retargeted pair (the
 * update trigger queues the same LID row twice) aborted the mapping write with
 * SQLITE_CONSTRAINT_PRIMARYKEY. Every case runs on each available driver through
 * the production MultiDbSqliteStore, without draining the queue between writes.
 */

const PN_USER = '5511988887777'
const PN2_USER = '5511988886666'
const LID_USER = '123456789012345'
const QUEUE = 'engine_delete_tombstone_alias_queue'
const TRIGGERS = [
	'engine_delete_tombstone_alias_insert_trigger',
	'engine_delete_tombstone_alias_update_trigger',
	'engine_delete_tombstone_alias_delete_trigger'
]

const drivers =
	Number(process.versions.node.split('.')[0]) >= 22
		? (['better-sqlite3', 'node:sqlite'] as const)
		: (['better-sqlite3'] as const)

const logger = {
	level: 'silent',
	child() {
		return this
	},
	trace: jest.fn(),
	debug: jest.fn(),
	info: jest.fn(),
	warn: jest.fn(),
	error: jest.fn(),
	fatal: jest.fn()
} as unknown as ILogger

/** The key store under the jid_map wrapper: lid-mapping reads and writes never reach it here. */
const innerKeys = () =>
	({
		get: async () => ({}),
		set: async () => {},
		isInTransaction: () => false,
		transaction: async <T>(work: () => Promise<T>) => work()
	}) as unknown as SignalKeyStoreWithTransaction

describe.each(drivers)('jid_map writes with the late-pair tombstone triggers (%s)', driverName => {
	let dir: string
	let previousDriver: string | undefined
	let store: MultiDbSqliteStore | undefined
	let db: SqliteDbLike
	let jidMap: JidMapBackend
	let backend: MessageStoreBackend
	let lidMapping: LIDMappingStore

	const open = async () => {
		store = new MultiDbSqliteStore({ sessionDir: dir })
		await store.open()
		db = store.handle('msgstore.db')
		jidMap = new JidMapBackend(db)
		backend = new MessageStoreBackend(db, jidMap)
		lidMapping = createLIDMappingStoreWithSqlite({ innerKeys: innerKeys(), store, logger })
	}

	const queued = () => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${QUEUE}`).get() as { n: number | bigint }).n)

	beforeEach(async () => {
		previousDriver = process.env.INFINITEAPI_SQLITE_DRIVER
		process.env.INFINITEAPI_SQLITE_DRIVER = driverName
		dir = await mkdtemp(join(tmpdir(), 'jid-map-trigger-upsert-'))
		await open()
		// Any delete tombstone arms the triggers for every jid_map write.
		backend.applyDeleteMessageForMe(`${PN_USER}@s.whatsapp.net`, false, 'K-TOMBSTONED')
	})

	afterEach(async () => {
		store?.close()
		store = undefined
		if (previousDriver === undefined) delete process.env.INFINITEAPI_SQLITE_DRIVER
		else process.env.INFINITEAPI_SQLITE_DRIVER = previousDriver
		await rm(dir, { recursive: true, force: true })
	})

	it('re-stores the same pair, with the queue holding it and with the queue drained', () => {
		jidMap.storeMapping(PN_USER, LID_USER)
		expect(queued()).toBeGreaterThan(0)
		expect(() => jidMap.storeMapping(PN_USER, LID_USER)).not.toThrow()
		while (backend.reconcileLearnedPairTombstones().more);
		expect(queued()).toBe(0)
		expect(() => jidMap.storeMapping(PN_USER, LID_USER)).not.toThrow()
		expect(jidMap.getPnForLid(LID_USER)).toBe(PN_USER)
	})

	it('retargets a LID to another PN and persists it', () => {
		jidMap.storeMapping(PN_USER, LID_USER)
		while (backend.reconcileLearnedPairTombstones().more);
		expect(() => jidMap.storeMapping(PN2_USER, LID_USER)).not.toThrow()
		expect(jidMap.getPnForLid(LID_USER)).toBe(PN2_USER)
		expect(queued()).toBeGreaterThan(0)
	})

	it('stores a batch that repeats a pair', () => {
		expect(() =>
			jidMap.storeMappingsBatch([
				{ pnUser: PN_USER, lidUser: LID_USER },
				{ pnUser: PN_USER, lidUser: LID_USER },
				{ pnUser: PN2_USER, lidUser: LID_USER }
			])
		).not.toThrow()
		expect(jidMap.getPnForLid(LID_USER)).toBe(PN2_USER)
	})

	it('stores, repeats and retargets pairs through the mapping store', async () => {
		const pair = (pnUser: string) => [{ lid: `${LID_USER}@lid`, pn: `${pnUser}@s.whatsapp.net` }]
		await expect(lidMapping.storeLIDPNMappings(pair(PN_USER))).resolves.toMatchObject({ stored: 1 })
		await expect(lidMapping.storeLIDPNMappings(pair(PN_USER))).resolves.toBeDefined()
		await expect(lidMapping.storeLIDPNMappings(pair(PN2_USER))).resolves.toBeDefined()
		expect(jidMap.getPnForLid(LID_USER)).toBe(PN2_USER)
	})

	it('deletes a pair', () => {
		jidMap.storeMapping(PN_USER, LID_USER)
		while (backend.reconcileLearnedPairTombstones().more);
		expect(() => db.prepare('DELETE FROM jid_map').run()).not.toThrow()
		expect(queued()).toBeGreaterThan(0)
	})

	it('replaces the trigger bodies an earlier revision installed, keeping the queue', async () => {
		// The bodies of the revision that introduced the triggers, and its recorded migrations.
		for (const trigger of TRIGGERS) db.prepare(`DROP TRIGGER IF EXISTS ${trigger}`).run()
		db.prepare(
			`CREATE TRIGGER ${TRIGGERS[1]} AFTER UPDATE ON jid_map WHEN EXISTS (SELECT 1 FROM engine_message_delete_tombstone) ` +
				`BEGIN INSERT OR IGNORE INTO ${QUEUE} (jid_row_id) VALUES (OLD.lid_row_id), (OLD.jid_row_id), (NEW.lid_row_id), (NEW.jid_row_id); END`
		).run()
		db.prepare(
			`CREATE TRIGGER ${TRIGGERS[0]} AFTER INSERT ON jid_map WHEN EXISTS (SELECT 1 FROM engine_message_delete_tombstone) ` +
				`BEGIN INSERT OR IGNORE INTO ${QUEUE} (jid_row_id) VALUES (NEW.lid_row_id), (NEW.jid_row_id); END`
		).run()
		db.prepare(
			`CREATE TRIGGER ${TRIGGERS[2]} AFTER DELETE ON jid_map WHEN EXISTS (SELECT 1 FROM engine_message_delete_tombstone) ` +
				`BEGIN INSERT OR IGNORE INTO ${QUEUE} (jid_row_id) VALUES (OLD.lid_row_id), (OLD.jid_row_id); END`
		).run()
		db.prepare('DELETE FROM schema_migrations WHERE version > 11').run()
		db.prepare(`INSERT INTO ${QUEUE} (jid_row_id) VALUES (987654)`).run()
		store!.close()
		store = undefined

		await open()
		const bodies = db
			.prepare(`SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND name IN (?, ?, ?) ORDER BY name`)
			.all(...TRIGGERS) as Array<{ name: string; sql: string }>
		expect(bodies).toHaveLength(3)
		for (const { sql } of bodies) {
			expect(sql).toMatch(/ON CONFLICT\s*\(\s*jid_row_id\s*\)\s*DO NOTHING/i)
			expect(sql).not.toMatch(/INSERT OR IGNORE/i)
		}

		expect(db.prepare(`SELECT jid_row_id FROM ${QUEUE} WHERE jid_row_id = 987654`).get()).toBeDefined()
		jidMap.storeMapping(PN_USER, LID_USER)
		expect(() => jidMap.storeMapping(PN2_USER, LID_USER)).not.toThrow()
		expect(jidMap.getPnForLid(LID_USER)).toBe(PN2_USER)
		expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
	})
})
