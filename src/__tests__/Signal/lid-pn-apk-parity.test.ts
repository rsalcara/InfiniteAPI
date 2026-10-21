import { jest } from '@jest/globals'
import P from 'pino'
import { LIDMappingStore } from '../../Signal/lid-mapping'
import type {
	LIDMapping,
	SignalDataSet,
	SignalKeyStore,
	SignalKeyStoreWithTransaction,
	SignalRepositoryWithLIDStore,
	WAMessage
} from '../../Types'
import { addTransactionCapability } from '../../Utils/auth-utils'
import { extractAddressingContext } from '../../Utils/decode-wa-message'
import { wrapKeysWithJidMap } from '../../Utils/multi-db-sqlite/keys-with-jid-map'
import type { JidMapBackend } from '../../Utils/multi-db-sqlite/lid-mapping-backend'
import { fillHistoryIdentityAliases, normalizeHistoryMessageJids } from '../../Utils/process-message'
import type { BinaryNode } from '../../WABinary'

// LID↔PN behaviour mirrored from W4B 2.26.27.83. Synthetic identifiers in the
// real formats (LID user + PN user), modelled on a history batch that stored a
// contact under its LID while live messages used the phone number.
const LID = '123456789012@lid'
const PN = '5511999990001@s.whatsapp.net'
const PN_B = '5511999990002@s.whatsapp.net'
const logger = P({ level: 'silent' })

const lidMessageStanza = (attrs: Record<string, string>, meta?: Record<string, string>): BinaryNode => ({
	tag: 'message',
	attrs: { from: LID, id: '3EB0', type: 'text', addressing_mode: 'lid', ...attrs },
	content: meta ? [{ tag: 'meta', attrs: meta }] : []
})

describe('W4B LID↔PN parity', () => {
	describe('guest senders (LidMessageStanzaParser)', () => {
		it('uses sender_pn as the PN alt for an ordinary LID sender', () => {
			expect(extractAddressingContext(lidMessageStanza({ sender_pn: PN })).senderAlt).toBe(PN)
		})

		it('drops sender_pn when <meta sender_account_kind="guest">', () => {
			const stanza = lidMessageStanza({ sender_pn: PN }, { sender_account_kind: 'guest' })
			expect(extractAddressingContext(stanza).senderAlt).toBeUndefined()
		})

		it('still honours participant_pn for a guest stanza (only sender_pn is discarded)', () => {
			const participantPn = '5511999990000@s.whatsapp.net'
			const stanza = lidMessageStanza(
				{ sender_pn: PN, participant_pn: participantPn },
				{ sender_account_kind: 'guest' }
			)
			expect(extractAddressingContext(stanza).senderAlt).toBe(participantPn)
		})

		it.each(['GUEST', 'Guest', 'gUeSt'])('compares sender_account_kind case-insensitively (%s)', kind => {
			// C220369mv.java:26 — "guest".equalsIgnoreCase(...)
			const stanza = lidMessageStanza({ sender_pn: PN }, { sender_account_kind: kind })
			expect(extractAddressingContext(stanza).senderAlt).toBeUndefined()
		})

		it.each([undefined, 'regular'])('keeps sender_pn when the kind is %s', kind => {
			const stanza = lidMessageStanza({ sender_pn: PN }, kind ? { sender_account_kind: kind } : undefined)
			expect(extractAddressingContext(stanza).senderAlt).toBe(PN)
		})
	})

	describe('typed hints and addressing mode (C220369mv)', () => {
		it('ignores a PN hint that is not a phone-number JID', () => {
			expect(extractAddressingContext(lidMessageStanza({ sender_pn: '900000000000001@lid' })).senderAlt).toBeUndefined()
		})

		it('ignores a LID hint that is not a LID JID', () => {
			const stanza: BinaryNode = {
				tag: 'message',
				attrs: { from: PN, id: '3EB1', addressing_mode: 'pn', sender_lid: '5511999990000@s.whatsapp.net' },
				content: []
			}
			expect(extractAddressingContext(stanza).senderAlt).toBeUndefined()
		})

		it('compares addressing_mode case-insensitively; anything but "pn" is "lid"', () => {
			expect(extractAddressingContext(lidMessageStanza({ addressing_mode: 'LID', sender_pn: PN }))).toMatchObject({
				addressingMode: 'lid',
				senderAlt: PN
			})
			const pnStanza: BinaryNode = {
				tag: 'message',
				attrs: { from: PN, id: '3EB2', addressing_mode: 'PN', sender_lid: LID },
				content: []
			}
			expect(extractAddressingContext(pnStanza)).toMatchObject({ addressingMode: 'pn', senderAlt: LID })
		})
	})

	describe('after-commit mapping notification (WaJidMapRepository observers)', () => {
		const keys = {
			get: jest.fn(async () => ({})),
			set: jest.fn(async () => {}),
			transaction: jest.fn(async (work: () => Promise<unknown>) => await work()),
			isInTransaction: jest.fn(() => false)
		} as unknown as SignalKeyStoreWithTransaction

		it('notifies NEW pairs once they are durable and stays silent for an identical pair', async () => {
			const store = new LIDMappingStore(keys, logger)
			const committed: LIDMapping[][] = []
			store.onMappingsCommitted(pairs => committed.push(pairs))

			await store.storeLIDPNMappings([{ lid: LID, pn: PN }])
			await store.storeLIDPNMappings([{ lid: LID, pn: PN }])

			expect(committed).toEqual([[{ lid: LID, pn: PN }]])
		})

		it('notifies a CHANGED pair (same PN, new LID)', async () => {
			const store = new LIDMappingStore(keys, logger)
			const committed: LIDMapping[][] = []
			store.onMappingsCommitted(pairs => committed.push(pairs))

			await store.storeLIDPNMappings([{ lid: LID, pn: PN }])
			await store.storeLIDPNMappings([{ lid: '900000000000001@lid', pn: PN }])

			expect(committed).toEqual([[{ lid: LID, pn: PN }], [{ lid: '900000000000001@lid', pn: PN }]])
		})

		it('a throwing listener never fails the write', async () => {
			const store = new LIDMappingStore(keys, logger)
			store.onMappingsCommitted(() => {
				throw new Error('consumer bug')
			})
			await expect(store.storeLIDPNMappings([{ lid: LID, pn: PN }])).resolves.toMatchObject({ stored: 1 })
		})
	})

	describe('history keys (HistorySyncChunkProcessor applies mappings before messages)', () => {
		const repository = (pairs: Record<string, string>) =>
			({
				lidMapping: { getPNForLID: async (lid: string) => pairs[lid] ?? null }
			}) as unknown as SignalRepositoryWithLIDStore

		const historyMessage = (key: WAMessage['key']): WAMessage => ({ key, message: { conversation: 'oi' } })

		it('rewrites a LID chat key to PN and keeps the LID as remoteJidAlt', async () => {
			const message = historyMessage({ remoteJid: LID, fromMe: false, id: '3EB03D136F2916B9A06BD3' })
			await normalizeHistoryMessageJids([message], repository({ [LID]: PN }), logger)
			expect(message.key.remoteJid).toBe(PN)
			expect(message.key.remoteJidAlt).toBe(LID)
		})

		it('rewrites a LID group participant, never the group JID', async () => {
			const group = '120363343754701805@g.us'
			const message = historyMessage({ remoteJid: group, participant: LID, id: 'G1' })
			await normalizeHistoryMessageJids([message], repository({ [LID]: PN }), logger)
			expect(message.key.remoteJid).toBe(group)
			expect(message.key.participant).toBe(PN)
			expect(message.key.participantAlt).toBe(LID)
		})

		it('keeps an unresolved LID untouched and adds no alt', async () => {
			const message = historyMessage({ remoteJid: LID, id: 'U1' })
			await normalizeHistoryMessageJids([message], repository({}), logger)
			expect(message.key.remoteJid).toBe(LID)
			expect(message.key.remoteJidAlt).toBeUndefined()
		})

		it('is idempotent, so a replayed durable-history apply is harmless', async () => {
			const message = historyMessage({ remoteJid: LID, id: 'R1' })
			const repo = repository({ [LID]: PN })
			await normalizeHistoryMessageJids([message], repo, logger)
			await normalizeHistoryMessageJids([message], repo, logger)
			expect(message.key).toMatchObject({ remoteJid: PN, remoteJidAlt: LID })
		})

		it('fills PN aliases on the chunk chats/contacts without touching their wire id', async () => {
			const data = {
				chats: [{ id: LID }, { id: '120363000000000001@g.us' }],
				contacts: [{ id: LID }, { id: '900000000000009@lid' }]
			} as unknown as Parameters<typeof fillHistoryIdentityAliases>[0]
			await fillHistoryIdentityAliases(data, repository({ [LID]: PN }), logger)
			expect(data.chats).toEqual([{ id: LID, pnJid: PN, lidJid: LID }, { id: '120363000000000001@g.us' }])
			expect(data.contacts).toEqual([{ id: LID, phoneNumber: PN }, { id: '900000000000009@lid' }])
		})

		it('keeps the LID when the key already carries a PN alt (LID + PN alt must not end PN/PN)', async () => {
			const message = historyMessage({ remoteJid: LID, remoteJidAlt: PN, id: 'A1' })
			await normalizeHistoryMessageJids([message], repository({ [LID]: PN }), logger)
			expect(message.key).toMatchObject({ remoteJid: PN, remoteJidAlt: LID })
		})

		it('replaying an already normalized group key is a deep no-op', async () => {
			const repo = repository({ [LID]: PN })
			const message = historyMessage({ remoteJid: '120363343754701805@g.us', participant: LID, id: 'G2' })
			await normalizeHistoryMessageJids([message], repo, logger)
			const once = structuredClone(message.key)
			await normalizeHistoryMessageJids([message], repo, logger)
			expect(message.key).toEqual(once)
			expect(message.key.participantAlt).toBe(LID)
		})
	})

	describe('commit notification follows the OUTER transaction (real addTransactionCapability)', () => {
		const inMemory = (gate?: Promise<void>): SignalKeyStore => {
			const data: Record<string, Record<string, unknown>> = {}
			return {
				async get(type, ids) {
					const bucket = data[type] ?? {}
					return Object.fromEntries(ids.filter(id => id in bucket).map(id => [id, bucket[id]])) as never
				},
				async set(set: SignalDataSet) {
					if (gate) await gate
					for (const type in set) {
						data[type] = { ...(data[type] ?? {}), ...(set[type as keyof SignalDataSet] as Record<string, unknown>) }
					}
				}
			}
		}

		const tx = (store: SignalKeyStore) =>
			addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })

		it('notifies only after the outer commit', async () => {
			const keys = tx(inMemory())
			const store = new LIDMappingStore(keys, logger)
			const seen: string[] = []
			store.onMappingsCommitted(() => seen.push('notified'))
			await keys.transaction(async () => {
				await store.storeLIDPNMappings([{ lid: LID, pn: PN }])
				seen.push('outer-body-done')
			}, 'outer')
			expect(seen).toEqual(['outer-body-done', 'notified'])
		})

		it('never notifies when the outer transaction rolls back', async () => {
			const keys = tx(inMemory())
			const store = new LIDMappingStore(keys, logger)
			const committed: LIDMapping[][] = []
			store.onMappingsCommitted(pairs => committed.push(pairs))
			await expect(
				keys.transaction(async () => {
					await store.storeLIDPNMappings([{ lid: LID, pn: PN }])
					throw new Error('outer work failed')
				}, 'outer')
			).rejects.toThrow('outer work failed')
			expect(committed).toEqual([])
		})

		it('an outer rollback leaves no phantom pair in the cache, so a retry writes and notifies (RA01)', async () => {
			const keys = tx(inMemory())
			const store = new LIDMappingStore(keys, logger)
			const committed: LIDMapping[][] = []
			store.onMappingsCommitted(pairs => committed.push(pairs))
			await expect(
				keys.transaction(async () => {
					await store.storeLIDPNMappings([{ lid: LID, pn: PN }])
					throw new Error('outer work failed')
				}, 'outer')
			).rejects.toThrow('outer work failed')

			expect(await store.getPNForLID(LID)).toBeNull()
			await expect(store.storeLIDPNMappings([{ lid: LID, pn: PN }])).resolves.toMatchObject({ stored: 1 })
			expect(committed).toEqual([[{ lid: LID, pn: PN }]])
			expect(await store.getPNForLID(LID)).toBe(PN)
		})

		it('a read of the uncommitted pair inside the transaction does not survive its rollback (R2-01)', async () => {
			const keys = tx(inMemory())
			const store = new LIDMappingStore(keys, logger)
			const committed: LIDMapping[][] = []
			store.onMappingsCommitted(pairs => committed.push(pairs))
			const inside: Array<string | null> = []
			await expect(
				keys.transaction(async () => {
					await store.storeLIDPNMappings([{ lid: LID, pn: PN }])
					// A second store of the same pair in the same transaction.
					await store.storeLIDPNMappings([{ lid: LID, pn: PN }])
					inside.push(await store.getPNForLID(LID))
					inside.push(await store.getKnownPNForLID(LID))
					inside.push(await store.getKnownLIDForPN(PN))
					throw new Error('outer work failed')
				}, 'outer')
			).rejects.toThrow('outer work failed')

			// Read-your-writes inside the transaction is kept.
			expect(inside).toEqual([PN, PN, LID])
			expect(await store.getKnownPNForLID(LID)).toBeNull()
			expect(await store.getKnownLIDForPN(PN)).toBeNull()
			expect(await store.getPNForLID(LID)).toBeNull()
			await expect(store.storeLIDPNMappings([{ lid: LID, pn: PN }])).resolves.toMatchObject({ stored: 1 })
			expect(committed).toEqual([[{ lid: LID, pn: PN }]])
		})

		it('a read inside a committed transaction warms the cache after the commit', async () => {
			const raw = inMemory()
			const keys = tx(raw)
			const store = new LIDMappingStore(keys, logger)
			await keys.transaction(async () => {
				await store.storeLIDPNMappings([{ lid: LID, pn: PN }])
				expect(await store.getKnownPNForLID(LID)).toBe(PN)
			}, 'outer')
			const reads = jest.spyOn(raw, 'get')
			expect(await store.getKnownPNForLID(LID)).toBe(PN)
			expect(reads).not.toHaveBeenCalled()
		})

		it('multi-db jid_map: a pair written physically is notified even when the outer transaction aborts (RA02)', async () => {
			const table = new Map<string, string>() // pnUser -> lidUser, like msgstore.db jid_map
			const jidMap = {
				storeMapping: (pnUser: string, lidUser: string) => void table.set(pnUser, lidUser),
				storeMappingsBatch: (pairs: Array<{ pnUser: string; lidUser: string }>) =>
					pairs.forEach(({ pnUser, lidUser }) => table.set(pnUser, lidUser)),
				deleteMapping: (lidUser: string) =>
					table.forEach((lid, pn) => {
						if (lid === lidUser) table.delete(pn)
					}),
				getAllLidsForPn: (pnUser: string) => (table.has(pnUser) ? [table.get(pnUser)!] : []),
				getPnForLid: (lidUser: string) => [...table].find(([, lid]) => lid === lidUser)?.[0] ?? null,
				batchGetLidForPn: (pnUsers: string[]) =>
					Object.fromEntries(pnUsers.filter(pn => table.has(pn)).map(pn => [pn, table.get(pn)!])),
				batchGetPnForLid: (lidUsers: string[]) =>
					Object.fromEntries([...table].filter(([, lid]) => lidUsers.includes(lid)).map(([pn, lid]) => [lid, pn]))
			} as unknown as JidMapBackend
			const keys = wrapKeysWithJidMap(tx(inMemory()), jidMap)
			const store = new LIDMappingStore(keys, logger)
			const committed: LIDMapping[][] = []
			store.onMappingsCommitted(pairs => committed.push(pairs))

			await expect(
				keys.transaction(async () => {
					await store.storeLIDPNMappings([{ lid: LID, pn: PN }])
					throw new Error('outer work failed')
				}, 'outer')
			).rejects.toThrow('outer work failed')

			// The row is in jid_map regardless of the outer transaction: observers follow it.
			expect(table.get('5511999990001')).toBe('123456789012')
			expect(committed).toEqual([[{ lid: LID, pn: PN }]])
			expect(await store.getPNForLID(LID)).toBe(PN)
		})

		// Typed jid_map as in msgstore.db: ONE row per LID (lid is the key), so a
		// remap replaces the row and the old PN no longer resolves to the LID.
		const lidKeyedJidMap = () => {
			const rows = new Map<string, string>() // lidUser -> pnUser
			const backend = {
				storeMapping: (pnUser: string, lidUser: string) => void rows.set(lidUser, pnUser),
				storeMappingsBatch: (pairs: Array<{ pnUser: string; lidUser: string }>) =>
					pairs.forEach(({ pnUser, lidUser }) => rows.set(lidUser, pnUser)),
				batchGetLidForPn: (pnUsers: string[]) =>
					Object.fromEntries([...rows].filter(([, pn]) => pnUsers.includes(pn)).map(([lid, pn]) => [pn, lid])),
				batchGetPnForLid: (lidUsers: string[]) =>
					Object.fromEntries(lidUsers.filter(lid => rows.has(lid)).map(lid => [lid, rows.get(lid)!]))
			} as unknown as JidMapBackend
			return { rows, backend }
		}

		it('a warm cache never hides the transaction’s own remap, before or after rollback (R3-03)', async () => {
			const keys = tx(inMemory())
			const store = new LIDMappingStore(keys, logger)
			await store.storeLIDPNMappings([{ lid: LID, pn: PN }])
			expect(await store.getKnownPNForLID(LID)).toBe(PN) // warm
			const inside: Array<string | null> = []
			await expect(
				keys.transaction(async () => {
					await store.storeLIDPNMappings([{ lid: LID, pn: PN_B }])
					inside.push(await store.getKnownPNForLID(LID), await store.getPNForLID(LID))
					throw new Error('outer work failed')
				}, 'outer')
			).rejects.toThrow('outer work failed')
			expect(inside).toEqual([PN_B, PN_B])
			expect(await store.getPNForLID(LID)).toBe(PN)

			await keys.transaction(async () => {
				await store.storeLIDPNMappings([{ lid: LID, pn: PN_B }])
				expect(await store.getKnownPNForLID(LID)).toBe(PN_B)
			}, 'outer')
			expect(await store.getPNForLID(LID)).toBe(PN_B)
		})

		it('A→B→A is written and notified again, in the key-value store and in the typed jid_map (R3-03)', async () => {
			const typed = lidKeyedJidMap()
			for (const keys of [tx(inMemory()), wrapKeysWithJidMap(tx(inMemory()), typed.backend)]) {
				const store = new LIDMappingStore(keys, logger)
				const committed: LIDMapping[][] = []
				store.onMappingsCommitted(pairs => committed.push(pairs))
				await store.storeLIDPNMappings([{ lid: LID, pn: PN }])
				await store.storeLIDPNMappings([{ lid: LID, pn: PN_B }])
				await expect(store.storeLIDPNMappings([{ lid: LID, pn: PN }])).resolves.toMatchObject({ stored: 1, skipped: 0 })
				expect(await store.getPNForLID(LID)).toBe(PN)
				expect(committed).toEqual([[{ lid: LID, pn: PN }], [{ lid: LID, pn: PN_B }], [{ lid: LID, pn: PN }]])
				// Same pair again: now a real no-op.
				await expect(store.storeLIDPNMappings([{ lid: LID, pn: PN }])).resolves.toMatchObject({ stored: 0, skipped: 1 })
			}

			expect(typed.rows.get('123456789012')).toBe('5511999990001')
		})

		it('a lookup inside a transaction is never shared with a caller outside it (R3-04)', async () => {
			const raw = inMemory()
			const keys = tx(raw)
			let release!: () => void
			let entered!: () => void
			const gate = new Promise<void>(done => (release = done))
			const reading = new Promise<void>(done => (entered = done))
			const get = keys.get.bind(keys)
			keys.get = (async (type, ids) => {
				const answer = await get(type, ids)
				if (type === 'lid-mapping' && ids.some(id => id.endsWith('_reverse')) && keys.isInTransaction()) {
					entered()
					await gate
				}

				return answer
			}) as typeof keys.get
			const store = new LIDMappingStore(keys, logger)
			const transaction = keys.transaction(async () => {
				await store.storeLIDPNMappings([{ lid: LID, pn: PN }])
				expect(await store.getPNForLID(LID)).toBe(PN) // read-your-writes kept
				throw new Error('outer work failed')
			}, 'outer')
			const rejected = expect(transaction).rejects.toThrow('outer work failed')
			await reading
			const outside = store.getPNForLID(LID)
			release()
			expect(await outside).toBeNull()
			await rejected
			expect(await store.getPNForLID(LID)).toBeNull()
		})

		// Holds the FIRST reverse (LID→PN) read after it has read the store, until released.
		const gateFirstReverseRead = (keys: ReturnType<typeof tx>) => {
			let release!: () => void
			let reached!: () => void
			const gate = new Promise<void>(done => (release = done))
			const reading = new Promise<void>(done => (reached = done))
			let armed = false
			const get = keys.get.bind(keys)
			keys.get = (async (type, ids) => {
				const answer = await get(type, ids)
				if (armed && type === 'lid-mapping' && ids.some(id => id.endsWith('_reverse'))) {
					armed = false
					reached()
					await gate
				}

				return answer
			}) as typeof keys.get

			return { arm: () => (armed = true), reading, release: () => release() }
		}

		it('a read that started before a newer pair was cached cannot put the older answer back (R4-01)', async () => {
			for (const lookup of ['getKnownPNForLID', 'getPNForLID'] as const) {
				const keys = tx(inMemory())
				const store = new LIDMappingStore(keys, logger)
				await store.storeLIDPNMappings([{ lid: LID, pn: PN }])
				store.clearCache()
				const gate = gateFirstReverseRead(keys)
				gate.arm()
				const stale = store[lookup](LID) // reads A, then waits
				await gate.reading
				await store.storeLIDPNMappings([{ lid: LID, pn: PN_B }]) // B is durable and cached
				gate.release()
				expect(await stale).toBe(PN) // its own snapshot, read before B
				expect(await store.getKnownPNForLID(LID)).toBe(PN_B)
				expect(await store.getPNForLID(LID)).toBe(PN_B)
			}
		})

		it('a call made after a newer pair was cached does not join a lookup that read before it (R4-01)', async () => {
			const keys = tx(inMemory())
			const store = new LIDMappingStore(keys, logger)
			await store.storeLIDPNMappings([{ lid: LID, pn: PN }])
			store.clearCache()
			const gate = gateFirstReverseRead(keys)
			gate.arm()
			const stale = store.getPNForLID(LID)
			await gate.reading
			await store.storeLIDPNMappings([{ lid: LID, pn: PN_B }])
			const fresh = store.getPNForLID(LID) // would have joined `stale` before
			expect(await fresh).toBe(PN_B)
			gate.release()
			expect(await stale).toBe(PN)
			expect(await store.getPNForLID(LID)).toBe(PN_B)
		})

		it('a write accepted before destroy and drained by it is still notified', async () => {
			let release!: () => void
			const gate = new Promise<void>(resolve => (release = resolve))
			const store = new LIDMappingStore(tx(inMemory(gate)), logger)
			const committed: LIDMapping[][] = []
			store.onMappingsCommitted(pairs => committed.push(pairs))
			const write = store.storeLIDPNMappings([{ lid: LID, pn: PN }])
			await new Promise(resolve => setImmediate(resolve))
			const destroyed = store.destroy()
			release()
			await write
			await destroyed
			expect(committed).toEqual([[{ lid: LID, pn: PN }]])
		})
	})
})
