import { describe, expect, it, jest } from '@jest/globals'
import P from 'pino'
import { makeLibSignalRepository, resolveSignalAddressIdForTests } from '../../Signal/libsignal'
import type { LIDMappingStore } from '../../Signal/lid-mapping'
import type { SignalKeyStore } from '../../Types'
import { addTransactionCapability, initAuthCreds } from '../../Utils/auth-utils'
import { Curve, generateSignalPubKey } from '../../Utils/crypto'

const logger = P({ level: 'silent' })
const options = { maxCommitRetries: 1, delayBetweenTriesMs: 0 }

/**
 * A mapping store that records every PN it is asked about: `requestedPns` all of them,
 * `remotePns` those asked through `getLIDForPN` (which may run a USync). `known` holds the pairs
 * the local store knows.
 */
const recordingMapping = (known: Record<string, string> = {}) => {
	const requestedPns: string[] = []
	const remotePns: string[] = []
	const lidMapping = {
		getLIDForPN: async (pn: string) => {
			requestedPns.push(pn)
			remotePns.push(pn)
			return known[pn]
		},
		getKnownLIDForPN: async (pn: string) => {
			requestedPns.push(pn)
			return known[pn]
		}
	} as unknown as LIDMappingStore
	return { requestedPns, remotePns, lidMapping }
}

const memoryKeys = (): SignalKeyStore => {
	const stored = new Map<string, unknown>()
	return {
		get: async (type, ids) =>
			Object.fromEntries(
				ids.filter(id => stored.has(`${type}:${id}`)).map(id => [id, stored.get(`${type}:${id}`)])
			) as never,
		set: async data => {
			for (const [type, bucket] of Object.entries(data))
				for (const [id, value] of Object.entries(bucket ?? {}))
					if (value === null || value === undefined) stored.delete(`${type}:${id}`)
					else stored.set(`${type}:${id}`, value)
		}
	}
}

const repositoryOver = (creds = initAuthCreds()) => {
	const keys = addTransactionCapability(memoryKeys(), logger, options)
	return { creds, keys, repository: makeLibSignalRepository({ creds, keys }, logger, async () => undefined) }
}

const closeAll = async (...repositories: Array<ReturnType<typeof makeLibSignalRepository>>) => {
	for (const repository of repositories) {
		await repository.close?.()
		await repository.waitForClose()
	}
}

describe('Signal address resolution call site', () => {
	// The app keys a bot session by its @bot JID (`SessionAddress` from the device JID, recipient
	// type 3, Business `X/AbstractC28492ChL.java:70-75`, `X/AbstractC28493ChM.java`): the FBID is the
	// address, never a phone number to resolve to a LID.
	it('keeps a bot FBID address as it is, with no PN-to-LID lookup', async () => {
		for (const address of ['718584497008509.2', '718584497008509', '867051314767696.0', '1273596044787272.0']) {
			const { requestedPns, lidMapping } = recordingMapping()
			await expect(resolveSignalAddressIdForTests(address, lidMapping)).resolves.toBe(address)
			await expect(resolveSignalAddressIdForTests(address, lidMapping, { localOnly: true })).resolves.toBe(address)
			expect(requestedPns).toEqual([])
		}
	})

	// A @bot JID is a bot only for the call that carries it: nothing is remembered for the user, so a
	// phone number with the same digits, of any length, keeps its normal resolution (PR #56 review).
	it('does not remember a @bot JID: a phone with the same digits still resolves through the mapping', async () => {
		const { repository } = repositoryOver()
		try {
			for (const user of ['555000000000001', '5511999999999']) {
				expect(repository.jidToSignalProtocolAddress(`${user}@bot`)).toBe(`${user}.0`)
				await repository.validateSession(`${user}@bot`)
				const { remotePns, lidMapping } = recordingMapping({ [`${user}@s.whatsapp.net`]: '100000000000009@lid' })
				await expect(resolveSignalAddressIdForTests(`${user}.0`, lidMapping)).resolves.toBe('100000000000009_1.0')
				expect(remotePns).toEqual([`${user}@s.whatsapp.net`])
			}
		} finally {
			await closeAll(repository)
		}
	})

	it('uses the @bot address of a bot outside the known list at every entry point, with no PN lookup', async () => {
		const BOT = '555000000000003@bot'
		const ME = '5511000000002@s.whatsapp.net'
		const me = repositoryOver()
		const bot = repositoryOver()
		const asked: string[] = []
		for (const method of ['getLIDForPN', 'getKnownLIDForPN'] as const) {
			const original = me.repository.lidMapping[method].bind(me.repository.lidMapping)
			jest.spyOn(me.repository.lidMapping, method).mockImplementation(async (pn: string) => {
				asked.push(pn)
				return original(pn)
			})
		}

		try {
			const prekey = Curve.generateKeyPair()
			await bot.keys.set({ 'pre-key': { '7': prekey } })
			// What the send path does for a bot it has no session with: fetch its bundle by its @bot JID.
			expect(await me.repository.validateSession(BOT)).toMatchObject({ exists: false })
			await me.repository.injectE2ESession({
				jid: BOT,
				session: {
					registrationId: bot.creds.registrationId,
					identityKey: generateSignalPubKey(bot.creds.signedIdentityKey.public),
					signedPreKey: {
						keyId: bot.creds.signedPreKey.keyId,
						publicKey: generateSignalPubKey(bot.creds.signedPreKey.keyPair.public),
						signature: bot.creds.signedPreKey.signature
					},
					preKey: { keyId: 7, publicKey: generateSignalPubKey(prekey.public) }
				}
			})
			expect(await me.repository.validateSession(BOT)).toMatchObject({ exists: true })
			expect(await me.repository.getSessionInfo(BOT)).not.toBeNull()

			const outbound = await me.repository.encryptMessage({ jid: BOT, data: Buffer.from('to the bot') })
			expect(Buffer.from(await bot.repository.decryptMessage({ jid: ME, ...outbound })).toString()).toBe('to the bot')
			const inbound = await bot.repository.encryptMessage({ jid: ME, data: Buffer.from('from the bot') })
			expect(Buffer.from(await me.repository.decryptMessage({ jid: BOT, ...inbound })).toString()).toBe('from the bot')

			await me.repository.deleteSession([BOT])
			expect(await me.repository.validateSession(BOT)).toMatchObject({ exists: false })
			expect(asked.filter(pn => pn.startsWith('555000000000003'))).toEqual([])
		} finally {
			jest.restoreAllMocks()
			await closeAll(me.repository, bot.repository)
		}
	})

	it('still resolves a phone address through the mapping', async () => {
		const requestedPns: string[] = []
		const lidMapping = {
			getLIDForPN: async (pn: string) => {
				requestedPns.push(pn)
				return pn === '5511000000001:2@s.whatsapp.net' ? '100000000000001:2@lid' : undefined
			}
		} as unknown as LIDMappingStore

		await expect(resolveSignalAddressIdForTests('5511000000001.2', lidMapping)).resolves.toBe('100000000000001_1.2')
		await expect(resolveSignalAddressIdForTests('5511000000003.2', lidMapping)).resolves.toBe('5511000000003.2')
		expect(requestedPns).toEqual(['5511000000001:2@s.whatsapp.net', '5511000000003:2@s.whatsapp.net'])
	})
})
