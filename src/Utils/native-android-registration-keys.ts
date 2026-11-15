import { randomInt } from 'node:crypto'
import type { KeyPair } from '../Types'
import { Curve, signedKeyPair } from './crypto'
import { encodeBigEndian } from './generics'
import { assertRegistrationAuthBinding } from './identity-invariants'
import { validatePrimaryRegistrationBundle } from './registration-bundle-validation'

export type NativeAndroidRegistrationSignalKeys = {
	/** X25519 client-static/auth key persisted separately by the APK. */
	clientStaticKeyPair: KeyPair
	identity: KeyPair
	signedPreKey: {
		keyId: number
		keyPair: KeyPair
		signature: Uint8Array
	}
	registrationId: number
}

export type NativeAndroidRegistrationKeyBundle = {
	authkey: Uint8Array
	e_ident: Uint8Array
	e_keytype: Uint8Array
	e_regid: Uint8Array
	e_skey_id: Uint8Array
	e_skey_val: Uint8Array
	e_skey_sig: Uint8Array
}

/**
 * Official id ranges from `SignalCoordinator/createIdentityKeysAndSignedPreKeys`
 * (W4B 2.26.36.72, `C10890eL.A02`): the registration id is
 * `SecureRandom.nextInt(2147483646) + 1` (full 31-bit positive range, encoded
 * as 4-byte big endian by `AbstractC36751jx.A03` — no 14-bit Signal mask), and
 * both the signed pre-key id and the `next_prekey_id` start are
 * `nextInt(16777214) + 1` ("generated random starting ID").
 */
const randomRegistrationId = () => randomInt(1, 2_147_483_647)

/** Random one-time pre-key id start, matching `C10890eL.A00() + 1`. */
export const randomNativeAndroidPreKeyIdStart = () => randomInt(1, 16_777_215)

/**
 * Builds the Signal material used by the official phone-number registration
 * request. This is device-0 material: it is not a companion identity and must
 * never be mixed with an existing QR/pair-code auth state.
 */
export const createNativeAndroidRegistrationSignalKeys = (): NativeAndroidRegistrationSignalKeys => {
	const clientStaticKeyPair = Curve.generateKeyPair()
	const identity = Curve.generateKeyPair()
	const keyId = randomNativeAndroidPreKeyIdStart()
	// signedKeyPair signs the 0x05-prefixed Signal form (`generateSignalPubKey`),
	// which is what W4B 2.26.36.72 stores in the signed pre-key protobuf.
	const signedPreKey = signedKeyPair(identity, keyId)

	const registrationId = randomRegistrationId()

	if (!signedPreKey.signature || signedPreKey.signature.byteLength === 0) {
		throw new Error('native_android registration: signed pre-key signature is unavailable')
	}

	if (registrationId <= 0) {
		throw new Error('native_android registration: invalid Signal registration id')
	}

	const keys: NativeAndroidRegistrationSignalKeys = {
		clientStaticKeyPair,
		identity,
		signedPreKey: {
			keyId,
			keyPair: signedPreKey.keyPair,
			signature: Buffer.from(signedPreKey.signature)
		},
		registrationId
	}
	// Fail-closed self-check (audit M01/M09): never hand out a bundle whose
	// pairs don't derive or whose signed pre-key signature doesn't verify.
	validatePrimaryRegistrationBundle(keys)
	return keys
}

/**
 * Mirrors `RegistrationKeyBundleHelper.addKeyBundleParams`: `CFQ.A00` in
 * WhatsApp Business 2.26.36.72. The APK takes `authkey` from the public half
 * of its persisted `client_static_keypair` (`C25561Bt.A0D().A02.A01`) and
 * `e_ident` from the Signal identity (`C25511Bo.A0c`). They are deliberately
 * distinct keys. The signed pre-key signature is mandatory; without it the
 * official client does not add a bundle.
 */
export const buildNativeAndroidRegistrationKeyBundle = ({
	clientStaticKeyPair,
	identity,
	signedPreKey,
	registrationId
}: NativeAndroidRegistrationSignalKeys): NativeAndroidRegistrationKeyBundle => {
	if (signedPreKey.signature.byteLength === 0) {
		throw new Error('native_android registration: signed pre-key signature is required')
	}

	const bundle: NativeAndroidRegistrationKeyBundle = {
		authkey: clientStaticKeyPair.public,
		e_ident: identity.public,
		e_keytype: Uint8Array.from([5]),
		e_regid: encodeBigEndian(registrationId, 4),
		// W4B 2.26.36.72 serializes signed-pre-key IDs as 24-bit big endian
		// (`AbstractC36251jI.A04`), unlike the 32-bit registration ID.
		e_skey_id: encodeBigEndian(signedPreKey.keyId, 3),
		// Registration transmits the raw 32-byte Curve public key. The APK
		// strips the 0x05 Signal prefix (`C09200bT.A03/A04`) before CJT.A04.
		e_skey_val: signedPreKey.keyPair.public,
		e_skey_sig: signedPreKey.signature
	}
	// Wire binding (audit M01): the authkey on the request must be the public
	// half of the persisted registration static key (C28938Clv.A00 / C1CB).
	assertRegistrationAuthBinding(clientStaticKeyPair, bundle.authkey)
	return bundle
}

/**
 * Wamsys registration bundle (`gpia`) — the ~299-byte blob the official W4B
 * assembles in `libwhatsapp.so` (`WCRRegistration.c`, `WESRegistrationKeyBundle`).
 *
 * Field ORDER pinned by native disassembly (x86_64 40.73, capstone): the
 * serializer touches the keys in this exact order — authkey, e_keytype,
 * e_regid, e_ident, e_skey_id, e_skey_val, e_skey_sig, e_pq_last_resort_id.
 * Sizes/prefixes pending the live hexdump (encoder disassembly in progress);
 * the payload length target is 231B and the outer framing is the captured
 * protobuf `0x0A <len> field1 0x1A <len> field3` (field1/field3 contents each
 * start with a `0x01` version byte).
 */
export type NativeAndroidWamsysBundleInput = {
	keys: NativeAndroidRegistrationSignalKeys
	/** Bytes ainda não mapeados do serializador (device/build props). */
	extraFields?: Uint8Array
}

export type NativeAndroidWamsysRegistrationBundle = {
	/** Blob protobuf completo (`0x0A len payload` + `0x1A len sig`). */
	blob: Uint8Array
	/** Payload interno assinado (alvo 231B — offsets pendentes da captura). */
	payload: Uint8Array
	/** Assinatura XEdDSA da identity key sobre o payload (64B). */
	signature: Uint8Array
}

export const buildWamsysRegistrationBundle = ({
	clientStaticKeyPair,
	identity,
	signedPreKey,
	registrationId
}: NativeAndroidRegistrationSignalKeys): NativeAndroidWamsysRegistrationBundle => {
	if (signedPreKey.signature.byteLength === 0) {
		throw new Error('native_android registration: signed pre-key signature is required')
	}

	// ORDEM + CODIFICAÇÃO exatas do serializador nativo (WCRRegistration.c,
	// função 0x7b9d36 → add_param 0x7b97e0 — disassembly do peer):
	// 1 authkey (32B) 2 e_keytype (1B=0x05) 3 e_regid (4B BE)
	// 4 e_ident (32B) 5 e_skey_id (3B BE) 6 e_skey_val (33B = 0x05‖pub)
	// 7 e_skey_sig (64B XEdDSA) 8 e_pq_last_resort_* (só se existirem).
	const parts: Uint8Array[] = [
		clientStaticKeyPair.public, // 1 authkey (32)
		Uint8Array.from([5]), // 2 e_keytype (1B = 0x05 Curve25519/DJB)
		encodeBigEndian(registrationId, 4), // 3 e_regid (4B BE)
		identity.public, // 4 e_ident (32B)
		encodeBigEndian(signedPreKey.keyId, 3), // 5 e_skey_id (3B BE)
		Buffer.concat([Uint8Array.from([5]), signedPreKey.keyPair.public]), // 6 e_skey_val (33B = 0x05‖pub)
		signedPreKey.signature // 7 e_skey_sig (64B XEdDSA)
		// 8 e_pq_last_resort_id/_val/_sig — só quando os campos PQ existirem
	]
	const payload = Buffer.concat(parts)
	// Assinatura XEdDSA da identity key sobre o payload (primitiva confirmada
	// ao vivo; `Curve.sign` é a mesma usada para o `e_skey_sig`).
	const signature = Curve.sign(identity.private, payload)

	// Envelope protobuf capturado no fio: field1 = payload (LEN varint, ex. 231
	// = 0xE7 0x01), field3 = assinatura. Os 0x01 são cabeçalhos de versão das
	// pernas (camada do envelope gpia, acima dos params do serializador).
	const leg1 = Buffer.concat([Uint8Array.from([1]), payload])
	const leg3 = Buffer.concat([Uint8Array.from([1]), Buffer.from(signedPreKey.signature)])
	const varint = (n: number): Buffer => {
		const out: number[] = []
		let v = n
		while (v > 0x7f) {
			out.push(0x80 | (v & 0x7f))
			v >>= 7
		}

		out.push(v)
		return Buffer.from(out)
	}

	const proto = Buffer.concat([
		Uint8Array.from([0x0a]),
		varint(leg1.length),
		leg1,
		Uint8Array.from([0x1a]),
		varint(leg3.length),
		leg3
	])
	return {
		blob: new Uint8Array(proto),
		payload: new Uint8Array(payload),
		signature: new Uint8Array(signature)
	}
}
