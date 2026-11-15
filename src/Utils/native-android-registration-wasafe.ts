import { createCipheriv, randomBytes, randomInt } from 'node:crypto'
import { Curve } from './crypto'
import { NATIVE_ANDROID_REGISTRATION_SERVER_PUBLIC_KEY } from './native-android-registration-envelope'

/**
 * WASafe gpia blob — the encrypted device-attestation envelope the official
 * W4B puts in the `gpia` field of `/v2/code` (2026-11-12, disassembly of
 * `libwasafedeps.so` x86_64 + live hook confirmation on the integrity_lab):
 *
 * 1. DRBG → 32 B random = ephemeral X25519 private;
 * 2. Clamp (`and byte[0],0xf8` · `and byte[31],0x3f` · `or byte[31],0x40`);
 * 3. `X25519(eph_priv, basepoint 9)` = ephemeral public (32 B);
 * 4. `X25519(eph_priv, server_pub_32)` → shared secret CRU = AES-256-GCM key
 *    (sem KDF — `mbedtls_gcm_setkey(…, key=shared, 256)`);
 * 5. AES-256-GCM: nonce = 12B zeros, sem AAD;
 * 6. Output: `eph_pub(32) ‖ ct(N) ‖ tag(16)` → base64url.
 *
 * Plaintext = CSV de 19 inteiros de telemetria (captura ao vivo, 8 amostras
 * no integrity_lab): [0]=versão(1), [1..14]=timings de clock (14 checkpoints
 * na sequência de integridade, base B ∈ [5000,62000]), [15]=nonce (31B),
 * [16]=-800000000+t (device timer), [17..18]=2 timings adicionais.
 * Nenhum campo é hash/HMAC com chave — o payload é FABRICÁVEL pelo motor.
 */

/** Basepoint 9 of Curve25519 (generating point, little-endian). */
const BASEPOINT_9 = Uint8Array.from([
	9, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0
])

/**
 * Gera o plaintext dos 19 inteiros de telemetria, casando a distribuição
 * observada nas 8 amostras reais (w4b 45.4, integrity_lab):
 * - [0] = 1 (versão)
 * - [1..14] = 14 timings B + offset (2 subgrupos: ≈B e ~B−[1000..2000] + jitter)
 * - [15] = nonce uniforme [8e7, 1.7e9]
 * - [16] = −800000000 + t, t ∈ [90000, 122000]
 * - [17..18] = 2 timings adicionais (mesmo cluster)
 */
export const buildWASafePlaintext = (): Uint8Array => {
	const B = randomInt(5000, 62_000)
	const timing = (): number => {
		// 2 subgrupos observados: ≈B (delta −0..+200) e B−[1000..2200]
		const subgroup = randomInt(0, 2)
		const offset = subgroup === 0 ? randomInt(-100, 200) : randomInt(-2200, -800)
		return B + offset
	}

	const timings = Array.from({ length: 14 }, timing)
	const nonce = randomInt(800_000_000, 1_700_000_000)
	const deviceTimer = -800_000_000 + randomInt(90_000, 122_000)
	const tail1 = timing()
	const tail2 = timing()
	const csv = `1,${timings.join(',')},${nonce},${deviceTimer},${tail1},${tail2}`
	return new Uint8Array(Buffer.from(csv, 'utf8'))
}

export type SealWASafeBlobOptions = {
	/** Device-attestation signals (plaintext to encrypt). */
	plaintext: Uint8Array
	/** X25519 server public key (32B) — same as the `ENC=` envelope key. */
	serverPublicKey: Uint8Array
}

/**
 * Encodes the WASafe gpia blob: sealed-box X25519 (ECIES with AES-GCM),
 * with the same server public key that seals the `ENC=` envelope.
 * Returns the base64url-encoded blob for the `gpia` field of `/v2/code`.
 */
export const sealWASafeBlob = (options: SealWASafeBlobOptions): string => {
	const { plaintext, serverPublicKey } = options
	if (plaintext.byteLength > 0x2800) {
		throw new Error('wasafe: plaintext exceeds SetData limit (0x2800)')
	}

	// 1-2. DRBG ephemeral private + clamp X25519.
	const ephemeralPrivate = randomBytes(32)
	ephemeralPrivate[0] = (ephemeralPrivate[0] ?? 0) & 0xf8
	ephemeralPrivate[31] = ((ephemeralPrivate[31] ?? 0) & 0x3f) | 0x40

	// 3. Ephemeral public = X25519(eph_priv, basepoint 9).
	const ephemeralPublic = Curve.sharedKey(ephemeralPrivate, BASEPOINT_9)

	// 4. Shared secret = X25519(eph_priv, server_pub_32) — o shared secret CRU
	//    é a chave AES-256-GCM (sem HKDF/KDF — confirmado no disassembly).
	const aesKey = Curve.sharedKey(ephemeralPrivate, serverPublicKey)

	// 6. AES-256-GCM: nonce = 12 bytes ZERO (sem AAD — confirmado).
	const nonce = Buffer.alloc(12, 0)
	const cipher = createCipheriv('aes-256-gcm', aesKey, nonce, { authTagLength: 16 })
	const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
	const authTag = cipher.getAuthTag()

	// 7. Output: eph_pub(32) ‖ ciphertext(N) ‖ tag(16) → base64url.
	//    Sem byte de versão nesta camada (confirmado no disassembly).
	const blob = Buffer.concat([Buffer.from(ephemeralPublic), ciphertext, authTag])
	return Buffer.from(blob).toString('base64url')
}

/**
 * Atalho: gera o plaintext de telemetria + cifra no esquema WASafe →
 * retorna o blob gpia pronto para o campo `gpia` do `/v2/code`.
 */
export const generateWASafeGpia = (serverPublicKey: Uint8Array): string => {
	const plaintext = buildWASafePlaintext()
	return sealWASafeBlob({ plaintext, serverPublicKey })
}

/**
 * Envelope WASafe FABRICADO (`_gs/_ge/_gp/_gg/_gi/_ga`) no formato exato do
 * fio oficial (captura 2026-11-14): `_gs` é `{"em":<selo>}`; `_ge` é o laudo
 * `{"sb":false,"sv":false}`; `_gp` é 32 B base64 padrão; `_gg`/`_gi` são blobs
 * selados longos em base64 padrão cru; `_ga` leva `bi` 32 B e as constantes
 * reais (ap:179873, ai:5456, ae:0). Os valores por endpoint variam no fio real
 * — este builder é chamado UMA VEZ por request (o chamador decide por rota).
 */
export const buildFabricatedWasafeEnvelope = (): Record<string, Uint8Array> => {
	const bytes = (value: string): Uint8Array => new Uint8Array(Buffer.from(value, 'utf8'))
	const seal = (timingCount: number): string =>
		sealWASafeBlob({
			plaintext: fabricatedTimings(timingCount),
			serverPublicKey: NATIVE_ANDROID_REGISTRATION_SERVER_PUBLIC_KEY
		})
	return {
		_gs: bytes(JSON.stringify({ em: seal(14) })),
		_ge: bytes(JSON.stringify({ sb: false, sv: false })),
		_gp: bytes(randomBytes(32).toString('base64')),
		_gg: bytes(seal(76)),
		_gi: bytes(seal(76)),
		_ga: bytes(
			JSON.stringify({
				bi: randomBytes(32).toString('base64'),
				ap: 179873,
				ai: 5456,
				mp: false,
				ae: 0,
				mu: false
			})
		)
	}
}

/** Timings fabricados (mesma distribuição das amostras; N variável pelo blob). */
const fabricatedTimings = (timingCount: number): Uint8Array => {
	const base = randomInt(5000, 62_000)
	const timing = () => (randomInt(0, 2) === 0 ? base + randomInt(-100, 200) : base - randomInt(800, 2200))
	const timings = Array.from({ length: timingCount }, timing)
	const nonce = randomInt(80_000_000, 1_700_000_000)
	const timer = -800_000_000 + randomInt(90_000, 122_000)
	return new Uint8Array(Buffer.from(`1,${timings.join(',')},${nonce},${timer},${timing()},${timing()}`, 'utf8'))
}
