import {
	buildWamsysRegistrationBundle,
	createNativeAndroidRegistrationSignalKeys
} from '../../Utils/native-android-registration-keys'

describe('native_android wamsys registration bundle', () => {
	it('serializa os campos na ordem/codificação do WCR (0x7b9d36 → add_param)', () => {
		const keys = createNativeAndroidRegistrationSignalKeys()
		const { blob, payload, signature } = buildWamsysRegistrationBundle(keys)

		// Ordem confirmada no serializador nativo (0x7b9d36 → add_param):
		// authkey(32) e_keytype(1) e_regid(4) e_ident(32) e_skey_id(3)
		// e_skey_val(33 = 0x05‖pub) e_skey_sig(64).
		const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
		expect(hex(payload.subarray(0, 32))).toBe(hex(keys.clientStaticKeyPair.public))
		expect(payload[32]).toBe(5) // e_keytype = 0x05 (Curve25519/DJB)
		expect(hex(payload.subarray(33, 37))).toBe(hex(encodeBigEndian(keys.registrationId, 4)))
		expect(hex(payload.subarray(37, 69))).toBe(hex(keys.identity.public))
		expect(hex(payload.subarray(69, 72))).toBe(hex(encodeBigEndian(keys.signedPreKey.keyId, 3)))
		expect(payload[72]).toBe(0x05) // prefixo Signal do signed prekey
		expect(hex(payload.subarray(73, 105))).toBe(hex(keys.signedPreKey.keyPair.public))
		expect(hex(payload.subarray(105))).toBe(hex(keys.signedPreKey.signature))

		// Assinatura XEdDSA da identity key sobre o payload (64B).
		expect(signature).toHaveLength(64)

		// Envelope protobuf do gpia: field1 (0x0A, len varint) = 0x01‖payload;
		// field3 (0x1A, len varint) = 0x01‖sig — o mesmo framing do blob real.
		const payloadHex = hex(payload)
		expect(blob[0]).toBe(0x0a)
		expect(blob[3]).toBe(0x01) // cabeçalho de versão da perna
		expect(hex(blob.subarray(4, 4 + payload.length))).toBe(payloadHex)
		expect(blob[blob.length - 1]).toBe(keys.signedPreKey.signature[63])
		expect(blob.length).toBeGreaterThan(payload.length)
	})

	it('recusa assinatura de prekey vazia', () => {
		const keys = createNativeAndroidRegistrationSignalKeys()
		const empty = { ...keys, signedPreKey: { ...keys.signedPreKey, signature: new Uint8Array(0) } }
		expect(() => buildWamsysRegistrationBundle(empty)).toThrow(/signed pre-key signature/)
	})
})

import { encodeBigEndian } from '../../Utils/generics'
