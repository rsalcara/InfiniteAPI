import { describe, expect, it } from '@jest/globals'
import P from 'pino'
import { makeLibSignalRepository, resolveSignalAddressIdForTests } from '../../Signal/libsignal'
import type { LIDMappingStore } from '../../Signal/lid-mapping'
import { addTransactionCapability, initAuthCreds } from '../../Utils/auth-utils'

/** A mapping store that records every PN it is asked about. */
const recordingMapping = () => {
	const requestedPns: string[] = []
	const lidMapping = {
		getLIDForPN: async (pn: string) => {
			requestedPns.push(pn)
			return undefined
		},
		getKnownLIDForPN: async (pn: string) => {
			requestedPns.push(pn)
			return undefined
		}
	} as unknown as LIDMappingStore
	return { requestedPns, lidMapping }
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

	it('treats a bot the repository addressed by its @bot JID as a bot, even outside the known list', async () => {
		const logger = P({ level: 'silent' })
		const keys = addTransactionCapability({ get: async () => ({}), set: async () => undefined }, logger, {
			maxCommitRetries: 1,
			delayBetweenTriesMs: 0
		})
		const repository = makeLibSignalRepository({ creds: initAuthCreds(), keys }, logger, async () => undefined)
		try {
			expect(repository.jidToSignalProtocolAddress('555000000000001:1@bot')).toBe('555000000000001.1')
			const { requestedPns, lidMapping } = recordingMapping()
			await expect(resolveSignalAddressIdForTests('555000000000001.1', lidMapping)).resolves.toBe('555000000000001.1')
			expect(requestedPns).toEqual([])
		} finally {
			await repository.close?.()
			await repository.waitForClose()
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
