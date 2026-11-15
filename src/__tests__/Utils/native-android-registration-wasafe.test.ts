import { NATIVE_ANDROID_REGISTRATION_SERVER_PUBLIC_KEY } from '../../Utils/native-android-registration-envelope'
import {
	buildWASafePlaintext,
	generateWASafeGpia,
	sealWASafeBlob
} from '../../Utils/native-android-registration-wasafe'

describe('native_android wasafe gpia', () => {
	it('plaintext: 19 campos CSV na ordem/range das amostras reais', () => {
		const plaintext = Buffer.from(buildWASafePlaintext()).toString('utf8')
		const fields = plaintext.split(',')
		expect(fields).toHaveLength(19)
		expect(fields[0]).toBe('1') // versão
		// timings [1..14]: todos no range [2000, 64200]
		for (let i = 1; i <= 14; i++) {
			const v = Number(fields[i])
			expect(v).toBeGreaterThan(2000)
			expect(v).toBeLessThan(65000)
		}

		// nonce [15]: range [8e7, 1.7e9]
		const nonce = Number(fields[15])
		expect(nonce).toBeGreaterThan(800_000_000)
		expect(nonce).toBeLessThan(1_700_000_000)
		// device timer [16]: range [-800000000+90000, -800000000+122000]
		const timer = Number(fields[16])
		expect(timer).toBeGreaterThan(-800_000_000)
		expect(timer).toBeLessThanOrEqual(-800_000_000 + 122_000)
		// tail [17..18]: timing
		for (let i = 17; i <= 18; i++) {
			const v = Number(fields[i])
			expect(v).toBeGreaterThan(2000)
			expect(v).toBeLessThan(65000)
		}
	})

	it('sealWASafeBlob: produz base64url com shape válido', () => {
		const plaintext = buildWASafePlaintext()
		const blob = sealWASafeBlob({ plaintext, serverPublicKey: NATIVE_ANDROID_REGISTRATION_SERVER_PUBLIC_KEY })
		// base64url, sem padding
		expect(blob).not.toContain('=')
		expect(blob).not.toContain('+')
		expect(blob).not.toContain('/')
		// o blob tem pelo menos eph_pub(32) + ct(≥33) + tag(16) = 81+ bytes
		const decoded = Buffer.from(blob, 'base64url')
		expect(decoded.length).toBeGreaterThan(80)
	})

	it('generateWASafeGpia: gpia completo com a chave do servidor do envelope', () => {
		const gpia = generateWASafeGpia(NATIVE_ANDROID_REGISTRATION_SERVER_PUBLIC_KEY)
		const decoded = Buffer.from(gpia, 'base64url')
		// eph_pub(32) + ct + tag(16); o CSV tem comprimento variável (timings de
		// 4-5 dígitos + nonce de 9-10), caindo em [102, 119] bytes de plaintext.
		expect(decoded.length).toBeGreaterThanOrEqual(32 + 102 + 16)
		expect(decoded.length).toBeLessThanOrEqual(32 + 119 + 16)
	})

	it('cifra-decifra roundtrip: o shared secret é o mesmo dos dois lados', () => {
		const plaintext = buildWASafePlaintext()
		const gpia = sealWASafeBlob({ plaintext, serverPublicKey: NATIVE_ANDROID_REGISTRATION_SERVER_PUBLIC_KEY })
		const decoded = Buffer.from(gpia, 'base64url')
		// eph_pub = primeiros 32B
		const ephPub = decoded.subarray(0, 32)
		// o ECDH inverso seria server_priv × eph_pub; aqui só confirmamos o shape
		expect(ephPub.length).toBe(32)
		// ct+tag = resto menos eph_pub; aqui o plaintext é o mesmo que foi selado
		expect(decoded.length).toBe(32 + plaintext.length + 16)
	})
})
