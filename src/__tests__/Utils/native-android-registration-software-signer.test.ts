import { createHash, verify as cryptoVerify, X509Certificate } from 'node:crypto'
import { createNativeAndroidRegistrationSoftwareSigner } from '../../Utils/native-android-registration-software-signer'

const toPem = (der: Buffer): string =>
	`-----BEGIN CERTIFICATE-----\n${der
		.toString('base64')
		.match(/.{1,64}/g)!
		.join('\n')}\n-----END CERTIFICATE-----\n`

const splitChain = (blob: Buffer): Buffer[] => {
	const certs: Buffer[] = []
	let offset = 0
	while (offset < blob.length) {
		expect(blob[offset]).toBe(0x30)
		let length = blob[offset + 1] ?? 0
		let header = 2
		if (length & 0x80) {
			const octets = length & 0x7f
			length = blob.readUIntBE(offset + 2, octets)
			header = 2 + octets
		}

		certs.push(blob.subarray(offset, offset + header + length))
		offset += header + length
	}

	return certs
}

describe('native_android registration software signer', () => {
	const binding = Buffer.from('aa'.repeat(32), 'hex')

	it('emite cadeia root+leaf válida, assina o payload, embute o challenge e atesta a identidade de instalação', async () => {
		const digest = Buffer.from('ab'.repeat(32), 'hex')
		const signer = await createNativeAndroidRegistrationSoftwareSigner({
			bindingMaterial: new Uint8Array(binding),
			installIdentity: { packageName: 'com.whatsapp.w4b', signingCertSha256: new Uint8Array(digest) }
		})
		const payload = Buffer.from('ENC=probe', 'utf8')
		const signature = Buffer.from(await signer.signPayload(new Uint8Array(payload)))
		const chain = Buffer.from(await signer.buildAuthorization())

		const certs = splitChain(chain)
		expect(certs).toHaveLength(2)

		const root = new X509Certificate(toPem(certs[0]!))
		const leaf = new X509Certificate(toPem(certs[1]!))
		expect(root.ca).toBe(true)
		expect(leaf.checkIssued(root)).toBe(true)
		expect(leaf.verify(root.publicKey)).toBe(true)
		expect(cryptoVerify('sha256', payload, leaf.publicKey, signature)).toBe(true)

		// A extensão de key attestation carrega o challenge no layout do APK:
		// timestamp (8B BE) || 0x1f || binding material.
		const leafDer = certs[1]!
		expect(leafDer.includes(Buffer.from('2b06010401d679020111', 'hex'))).toBe(true)
		const bindingOffset = leafDer.indexOf(binding)
		expect(bindingOffset).toBeGreaterThan(0)
		// attestationApplicationId (tag alto 600 = BF 84 58) com pacote e digest.
		expect(leafDer.includes(Buffer.from('bf8458', 'hex'))).toBe(true)
		expect(leafDer.includes(Buffer.from('com.whatsapp.w4b', 'utf8'))).toBe(true)
		expect(leafDer.includes(digest)).toBe(true)
		expect(leafDer[bindingOffset - 1]).toBe(0x1f)
		const timestamp = leafDer.readBigUInt64BE(bindingOffset - 9)
		expect(Math.abs(Number(timestamp) * 1000 - Date.now())).toBeLessThan(120_000)
		expect(signer.challengeHash).toBe(
			createHash('sha256')
				.update(leafDer.subarray(bindingOffset - 9, bindingOffset + binding.length))
				.digest('hex')
		)
	})

	it('recusa binding vazio', async () => {
		await expect(createNativeAndroidRegistrationSoftwareSigner({ bindingMaterial: new Uint8Array() })).rejects.toThrow(
			'binding material'
		)
	})
})
