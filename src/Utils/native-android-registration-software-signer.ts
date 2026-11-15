import { createSign, generateKeyPairSync, type KeyObject, randomBytes } from 'node:crypto'

/**
 * Software drop-in for `NativeAndroidRegistrationDeviceSigner`: generates the
 * proof that the APK would take from the Android Keystore TEE, entirely in
 * Node. Purpose is empirical, not cosmetic — probe 2026-11-11: does the
 * registration server actually verify the `Authorization` chain up to Google's
 * root, or does it only need the shape (as proven for the `gpia` signature leg,
 * which the server does NOT validate)? If it accepts this chain, the A32 stops
 * being a requirement and only the motor carries the attestation protocol.
 *
 * Faithful parts (pinned from W4B 2.26.36.72 `X/C15E` / 44.72 `AnonymousClass175`):
 * - challenge layout `timestampSeconds (uint64 BE) || 0x1f || bindingMaterial`
 *   inside the key-attestation extension (`setAttestationChallenge`);
 * - ECDSA P-256 / SHA256withECDSA DER signature over the exact payload bytes;
 * - the chain concatenates root first and the leaf last (the APK reverses
 *   `getCertificateChain` before writing it — smali 2235886-2235893).
 *
 * Deliberately approximated (server does not parse it today): empty
 * authorization lists inside the KeyDescription, attestation/keymaster
 * version/security level mirrored from a TEE device (3 / 4 / 1).
 */

/** OID 1.3.6.1.4.1.11129.2.1.17 (key attestation extension). */
const ATTESTATION_EXTENSION_OID = '2b06010401d679020111'
const CHALLENGE_SEPARATOR = 0x1f

const TAG = {
	integer: 0x02,
	bitString: 0x03,
	octetString: 0x04,
	oid: 0x06,
	utf8: 0x0c,
	sequence: 0x30,
	set: 0x31,
	utcTime: 0x17,
	contextZero: 0xa0,
	contextThree: 0xa3
}

/** DER length octets (short form up to 127, long form above). */
const derLength = (length: number): Buffer => {
	if (length < 0x80) return Buffer.from([length])
	const bytes: number[] = []
	let remaining = length
	while (remaining > 0) {
		bytes.unshift(remaining & 0xff)
		remaining >>= 8
	}

	return Buffer.from([0x80 | bytes.length, ...bytes])
}

const tlv = (tag: number, content: Buffer): Buffer =>
	Buffer.concat([Buffer.from([tag]), derLength(content.length), content])

const derInteger = (value: number | Buffer): Buffer => {
	const raw =
		typeof value === 'number'
			? (() => {
					const hex = value.toString(16)
					const padded = hex.length % 2 === 0 ? hex : `0${hex}`
					return Buffer.from(padded, 'hex')
				})()
			: value
	// Two's-complement sign byte: DER INTEGER is signed, high bit set means positive needs 0x00.
	const content = (raw[0] ?? 0) & 0x80 ? Buffer.concat([Buffer.from([0]), raw]) : raw
	return tlv(TAG.integer, content)
}

const derOid = (dottedHex: string): Buffer => tlv(TAG.oid, Buffer.from(dottedHex, 'hex'))
const derUtf8 = (text: string): Buffer => tlv(TAG.utf8, Buffer.from(text, 'utf8'))
const derOctet = (bytes: Buffer): Buffer => tlv(TAG.octetString, bytes)
const derSequence = (...parts: Buffer[]): Buffer => tlv(TAG.sequence, Buffer.concat(parts))
const derSet = (...parts: Buffer[]): Buffer => tlv(TAG.set, Buffer.concat(parts))

/** X.520 CN Name (self-issued root and leaf subject/issuer). */
const derName = (commonName: string): Buffer => derSequence(derSet(derSequence(derOid('550403'), derUtf8(commonName))))

/** RFC 5280 UTCTime: YYMMDDHHMMSSZ (no separators). */
const utcTime = (date: Date): Buffer => {
	const iso = date.toISOString() // 2026-11-11T15:04:05.000Z
	const value = `${iso.slice(2, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`
	return tlv(TAG.utcTime, Buffer.from(value, 'ascii'))
}

/** SubjectPublicKeyInfo for an uncompressed P-256 point. */
const derSpki = (publicKey: KeyObject): Buffer => {
	const point = Buffer.from(publicKey.export({ format: 'der', type: 'spki' }))
	// Reuse the exported SPKI verbatim — Node already emits the exact algorithm pair.
	return point
}

const extension = (oidHex: string, critical: boolean, value: Buffer): Buffer =>
	derSequence(...[derOid(oidHex), ...(critical ? [Buffer.from([0x01, 0x01, 0xff])] : []), derOctet(value)])

/** TLV de tag contexto com número alto (ex.: 600 = 0xBF 84 58, explícito). */
const tlvContextHigh = (tagNumber: number, content: Buffer): Buffer => {
	const tail: number[] = [tagNumber & 0x7f]
	let remaining = tagNumber >> 7
	while (remaining > 0) {
		tail.unshift(0x80 | (remaining & 0x7f))
		remaining >>= 7
	}

	// Identificador = 0xBF + dígitos; o length vem DEPOIS dos dígitos (não
	// antes) — o tlv() genérico escreveria o length logo após o 0xBF.
	return Buffer.concat([Buffer.from([0xbf, ...tail]), derLength(content.length), content])
}

export type NativeAndroidSoftwareInstallIdentity = {
	/** Pacote oficial que o attestationApplicationId deve atestar. */
	packageName: string
	/** sha-256 do DER do certificado de assinatura do material (digest atestado). */
	signingCertSha256?: Uint8Array
}

/**
 * AttestationApplicationId (tag 600 = softwareEnforced): o campo que amarra o
 * certificado ao pacote/assinatura do app — é o que o servidor lê para dizer
 * que o cliente é o app oficial. Layout AOSP:
 * SEQUENCE { SET { SEQUENCE { INTEGER 0, OCTET STRING pacote } }, SET { OCTET STRING digest } }.
 */
const derAttestationApplicationId = (identity: NativeAndroidSoftwareInstallIdentity): Buffer =>
	tlvContextHigh(
		600,
		derSequence(
			derSet(derSequence(derInteger(0), derOctet(Buffer.from(identity.packageName, 'utf8')))),
			derSet(...(identity.signingCertSha256?.length ? [derOctet(Buffer.from(identity.signingCertSha256))] : []))
		)
	)

/**
 * KeyDescription (android.security.keystore.KeyDescription) with the challenge
 * in the exact APK layout, TEE-mirrored levels and — quando fornecido — o
 * attestationApplicationId no softwareEnforced.
 */
const derKeyDescription = (challenge: Buffer, installIdentity?: NativeAndroidSoftwareInstallIdentity): Buffer =>
	derSequence(
		derInteger(3), // attestationVersion
		tlv(0x0a, Buffer.from([0x01])), // attestationSecurityLevel: TEE
		derInteger(4), // keymasterVersion
		tlv(0x0a, Buffer.from([0x01])), // keymasterSecurityLevel: TEE
		derOctet(challenge),
		derOctet(Buffer.alloc(0)), // uniqueId
		installIdentity ? derSequence(derAttestationApplicationId(installIdentity)) : derSequence(), // softwareEnforced
		derSequence() // teeEnforced
	)

const derCertificate = (options: {
	serial: Buffer
	issuer: Buffer
	subject: Buffer
	validFrom: Date
	validTo: Date
	spki: Buffer
	extensions: Buffer
	signature: (tbs: Buffer) => Buffer
}): Buffer => {
	const tbs = derSequence(
		tlv(TAG.contextZero, derInteger(2)), // version v3
		derInteger(options.serial),
		derSequence(derOid('2a8648ce3d040302')), // ecdsa-with-SHA256
		options.issuer,
		derSequence(utcTime(options.validFrom), utcTime(options.validTo)),
		options.subject,
		options.spki,
		tlv(TAG.contextThree, options.extensions) // [3] EXPLICIT extensions
	)
	const signature = options.signature(tbs)
	return derSequence(
		tbs,
		derSequence(derOid('2a8648ce3d040302')),
		tlv(TAG.bitString, Buffer.concat([Buffer.from([0]), signature]))
	)
}

export type NativeAndroidSoftwareSignerOptions = {
	/** Binding material the challenge must carry (the registration authkey). */
	bindingMaterial: Uint8Array
	/**
	 * Pacote oficial (e digest do cert do material) que a cadeia deve atestar
	 * em `attestationApplicationId`. Omitido = listas vazias (cadeia sem
	 * identidade de instalação).
	 */
	installIdentity?: NativeAndroidSoftwareInstallIdentity
	/** Clock override for tests. */
	now?: () => number
}

export type NativeAndroidSoftwareSigner = {
	signPayload(payload: Uint8Array): Promise<Uint8Array>
	buildAuthorization(): Promise<Uint8Array>
	/** Diagnostics for the correlation log. */
	readonly challengeHash: string
	readonly leafFingerprint: string
}

/**
 * Builds the proof material once and exposes the signer contract. The chain is
 * assembled eagerly (only the payload signature depends on the request), which
 * diverges from the Keystore issuance order on purpose: a software key has no
 * per-operation state.
 */
export const createNativeAndroidRegistrationSoftwareSigner = async (
	options: NativeAndroidSoftwareSignerOptions
): Promise<NativeAndroidSoftwareSigner> => {
	const binding = Buffer.from(options.bindingMaterial)
	if (binding.length === 0) throw new Error('native_android software signer requires binding material')

	const now = options.now ?? Date.now
	const challenge = Buffer.concat([
		(() => {
			const buf = Buffer.alloc(8)
			buf.writeBigUInt64BE(BigInt(Math.floor(now() / 1000)))
			return buf
		})(),
		Buffer.from([CHALLENGE_SEPARATOR]),
		binding
	])

	const rootKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
	const leafKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })

	const sign = (key: KeyObject) => (tbs: Buffer) => {
		const signer = createSign('sha256')
		signer.update(tbs)
		signer.end()
		return signer.sign(key)
	}

	const validFrom = new Date(now() - 60_000)
	const validTo = new Date(now() + 365 * 24 * 3600 * 1000)
	const rootName = derName('WhatsApp Software Attestation Root')
	const leafName = derName('WhatsApp Registration Key')

	const root = derCertificate({
		serial: randomBytes(8),
		issuer: rootName,
		subject: rootName,
		validFrom,
		validTo,
		spki: derSpki(rootKeys.publicKey),
		extensions: derSequence(
			extension('551d13', true, Buffer.from([0x30, 0x03, 0x01, 0x01, 0xff])), // basicConstraints CA
			extension('551d0f', true, Buffer.from([0x03, 0x02, 0x01, 0x06])) // keyUsage keyCertSign
		),
		signature: sign(rootKeys.privateKey)
	})

	const leaf = derCertificate({
		serial: randomBytes(8),
		issuer: rootName,
		subject: leafName,
		validFrom,
		validTo,
		spki: derSpki(leafKeys.publicKey),
		extensions: derSequence(
			extension('551d0f', true, Buffer.from([0x03, 0x02, 0x07, 0x80])), // digitalSignature
			extension(ATTESTATION_EXTENSION_OID, false, derKeyDescription(challenge, options.installIdentity))
		),
		signature: sign(rootKeys.privateKey)
	})

	const { createHash } = await import('node:crypto')
	const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

	return {
		challengeHash: hash(challenge),
		leafFingerprint: hash(leaf),
		async signPayload(payload) {
			return new Uint8Array(sign(leafKeys.privateKey)(Buffer.from(payload)))
		},
		async buildAuthorization() {
			// Root first, leaf last — the order the APK writes after reversing getCertificateChain.
			return new Uint8Array(Buffer.concat([root, leaf]))
		}
	}
}
