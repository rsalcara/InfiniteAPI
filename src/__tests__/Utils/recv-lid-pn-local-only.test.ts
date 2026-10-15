import { afterEach, describe, expect, it, jest } from '@jest/globals'
import P from 'pino'
import { proto } from '../../../WAProto/index.js'
import { makeLibSignalRepository } from '../../Signal/libsignal'
import type { LIDMapping, SignalDataSet, SignalKeyStore } from '../../Types'
import type { SignalRepositoryWithLIDStore } from '../../Types/Signal'
import { addTransactionCapability, initAuthCreds } from '../../Utils/auth-utils'
import { Curve, generateSignalPubKey } from '../../Utils/crypto'
import { decryptMessageNode, getDecryptionJid } from '../../Utils/decode-wa-message'
import { writeRandomPadMax16 } from '../../Utils/generics'
import type { BinaryNode } from '../../WABinary'

/**
 * Audit R8 — the receive path learns LID<->PN locally (from the stanza) and
 * never fires a USync IQ, the same rule PR-05 applied to the hybrid guard in
 * messages-recv. These tests run a real Signal round trip (sender -> us) so
 * they prove both halves of the decrypt address resolution:
 * `getDecryptionJid` (decode-wa-message) and the pre-resolution inside
 * `repository.decryptMessage` (libsignal).
 */

const logger = P({ level: 'silent' })

const SENDER_PN = '5511900000001@s.whatsapp.net'
const SENDER_LID = '100000000000001@lid'
const SENDER_PN_ADDR = '5511900000001.0'
const SENDER_LID_ADDR = '100000000000001_1.0'
const ME_PN = '5511900000002@s.whatsapp.net'
const ME_LID = '100000000000002@lid'
const PRE_KEY_ID = 1

const makeMemoryKeys = () => {
	const data = new Map<string, Map<string, unknown>>()
	const store: SignalKeyStore = {
		get: async (type, ids) => {
			const bucket = data.get(type)
			const result: Record<string, unknown> = {}
			for (const id of ids) {
				const value = bucket?.get(id)
				if (value !== undefined) result[id] = value
			}

			return result as never
		},
		set: async (set: SignalDataSet) => {
			for (const [type, records] of Object.entries(set)) {
				const bucket = data.get(type) ?? new Map<string, unknown>()
				data.set(type, bucket)
				for (const [id, value] of Object.entries(records ?? {})) {
					if (value === null) bucket.delete(id)
					else bucket.set(id, value)
				}
			}
		}
	}
	const keys = addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
	const sessionIds = () => [...(data.get('session')?.keys() ?? [])]
	return { keys, sessionIds }
}

type Party = {
	repository: SignalRepositoryWithLIDStore
	usync: jest.Mock<(jids: string[]) => Promise<LIDMapping[] | undefined>>
	sessionIds: () => string[]
	bundle: Parameters<SignalRepositoryWithLIDStore['injectE2ESession']>[0]['session']
}

const repositories: SignalRepositoryWithLIDStore[] = []

const makeParty = async (usyncLid?: string): Promise<Party> => {
	const creds = initAuthCreds()
	const { keys, sessionIds } = makeMemoryKeys()
	// If the receive path ever asks the server, the answer would steer decrypt
	// to the LID: the assertions below catch both the IQ and its effect.
	const usync = jest.fn(async (jids: string[]) => (usyncLid ? jids.map(pn => ({ pn, lid: usyncLid })) : undefined))
	const repository = makeLibSignalRepository({ creds, keys }, logger, usync)
	repositories.push(repository)

	const preKey = Curve.generateKeyPair()
	await keys.set({ 'pre-key': { [PRE_KEY_ID]: preKey } })

	return {
		repository,
		usync,
		sessionIds,
		bundle: {
			registrationId: creds.registrationId,
			identityKey: generateSignalPubKey(creds.signedIdentityKey.public),
			signedPreKey: {
				keyId: creds.signedPreKey.keyId,
				publicKey: generateSignalPubKey(creds.signedPreKey.keyPair.public),
				signature: creds.signedPreKey.signature
			},
			preKey: { keyId: PRE_KEY_ID, publicKey: generateSignalPubKey(preKey.public) }
		}
	}
}

/** The sender opens a session with our PN and encrypts one text message. */
const encryptFromSender = async (receiver: Party, text: string) => {
	const sender = await makeParty(undefined)
	await sender.repository.injectE2ESession({ jid: ME_PN, session: receiver.bundle })
	const plaintext = writeRandomPadMax16(proto.Message.encode({ conversation: text }).finish())
	return sender.repository.encryptMessage({ jid: ME_PN, data: plaintext })
}

const pnAddressedStanza = (id: string, type: string, ciphertext: Uint8Array): BinaryNode => ({
	tag: 'message',
	// PN-addressed 1:1 without sender_lid: nothing on the wire teaches the pair.
	attrs: { id, from: SENDER_PN, t: '1770000000', type: 'text' },
	content: [{ tag: 'enc', attrs: { type, v: '2' }, content: ciphertext }]
})

describe('receive path resolves PN->LID locally only (audit R8)', () => {
	afterEach(async () => {
		for (const repository of repositories.splice(0)) {
			await repository.close?.()
			await repository.waitForClose()
		}
	})

	it('PN sender with unknown mapping: no USync, decrypts under the PN address', async () => {
		const me = await makeParty(SENDER_LID)
		const { type, ciphertext } = await encryptFromSender(me, 'hello via pn')
		expect(type).toBe('pkmsg')

		const decoded = decryptMessageNode(
			pnAddressedStanza('R8-PN', type, ciphertext),
			ME_PN,
			ME_LID,
			me.repository,
			logger
		)
		await decoded.decrypt()

		expect(decoded.fullMessage.messageStubType).toBeUndefined()
		expect(decoded.fullMessage.message?.conversation).toBe('hello via pn')
		expect(me.usync).not.toHaveBeenCalled()
		expect(me.sessionIds()).toEqual([SENDER_PN_ADDR])
		await expect(me.repository.lidMapping.getKnownLIDForPN(SENDER_PN)).resolves.toBeNull()
	})

	it('PN sender with a locally known mapping: no USync, decrypts under the LID address', async () => {
		const me = await makeParty(SENDER_LID)
		await me.repository.lidMapping.storeLIDPNMappings([{ lid: SENDER_LID, pn: SENDER_PN }])
		const { type, ciphertext } = await encryptFromSender(me, 'hello via lid')

		const decoded = decryptMessageNode(
			pnAddressedStanza('R8-LID', type, ciphertext),
			ME_PN,
			ME_LID,
			me.repository,
			logger
		)
		await decoded.decrypt()

		expect(decoded.fullMessage.messageStubType).toBeUndefined()
		expect(decoded.fullMessage.message?.conversation).toBe('hello via lid')
		expect(me.usync).not.toHaveBeenCalled()
		expect(me.sessionIds()).toEqual([SENDER_LID_ADDR])
	})

	it('getDecryptionJid never consults USync and keeps the PN on a local miss', async () => {
		const me = await makeParty(SENDER_LID)

		await expect(getDecryptionJid(SENDER_PN, me.repository)).resolves.toBe(SENDER_PN)
		await me.repository.lidMapping.storeLIDPNMappings([{ lid: SENDER_LID, pn: SENDER_PN }])
		await expect(getDecryptionJid(SENDER_PN, me.repository)).resolves.toBe(SENDER_LID)
		await expect(getDecryptionJid(SENDER_LID, me.repository)).resolves.toBe(SENDER_LID)
		expect(me.usync).not.toHaveBeenCalled()
	})
})
