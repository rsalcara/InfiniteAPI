import type { NativeAndroidAppVersion, NativeAndroidDeviceProfile } from '../Types'
import logger from './logger'
import type {
	NativeAndroidRegistrationBridgeAttestation,
	NativeAndroidRegistrationBridgeContext
} from './native-android-registration-bridge-provider'
import {
	appendNativeAndroidRegistrationSignature,
	buildNativeAndroidRegistrationWireBody,
	encodeNativeAndroidRegistrationAuthorization,
	type NativeAndroidRegistrationEnvelopeMaterial
} from './native-android-registration-envelope'

/**
 * Device-side signing the motor cannot reproduce in Node: the Android Keystore
 * attestation signature over the wire payload (in-APK `signer.A07`) and the
 * attestation key chain for the Authorization header (in-APK `signer.A03`).
 * A normal app on the device implements these with its Keystore key; the
 * private key never leaves the device.
 */
export type NativeAndroidRegistrationDeviceSigner = {
	/** Keystore signature over the exact bytes the body carries (enc value or plain query). */
	signPayload(payload: Uint8Array): Promise<Uint8Array>
	/**
	 * Attestation key chain (certificate list). The APK builds it AFTER the
	 * payload signature — the Keystore issuance state advances per operation —
	 * so providers must not pre-compute or cache the chain.
	 */
	buildAuthorization(): Promise<Uint8Array>
}

export type NativeAndroidRegistrationUserAgentParts = {
	/** `Build.VERSION.RELEASE`, e.g. `14`. */
	androidVersion: string
	/** `Build.MANUFACTURER`, e.g. `Google`. */
	manufacturer: string
	/** `Build.MODEL`, e.g. `Pixel 7`. */
	model: string
}

/**
 * Official client build pinned for the business (W4B) registration flow.
 *
 * Moved to 2.26.40.73 (2026-10-19): the previous 2.26.36.72 build ages out of
 * the Play-Integrity-fresh window as its install date recedes, so the whole
 * chain is tracked forward to the current build. Material for this build was
 * extracted from the official 2.26.40.73 APK (xxhdpi about_logo byte-identical
 * to the validated one, same `history[0]` lineage cert — both unchanged since
 * 36.72 — and the build's own classes.dex MD5), so only the dex-md5 and the
 * announced version move. The app registers and logs in with the SAME build,
 * so a registration-seeded identity carries this version and every later
 * ClientPayload.userAgent.appVersion matches the registration User-Agent byte
 * for byte.
 *
 * The primary registration announces exclusively this build: token material
 * whose manifest names any other build (the previous 36.72, the prepared
 * 39.72, a newer one) is refused by `validateMaterialManifest`, so the token,
 * the User-Agent and the creds always describe 2.26.40.73. Material checked
 * against the official APK set (base.apk classes.dex MD5 76d201bd…,
 * split_config.xxhdpi `drawable-xxhdpi-v4/about_logo.png` sha256 bcf87af0…,
 * "Brian Acton" cert signing the v1 block and present in the lineage).
 *
 * Wire note (2026-10-12): 2.26.39.72 material answered `bad_token` while
 * 2.26.36.72 answered `no_routes` — the server registers new builds with a lag.
 *
 * Wire note (2026-11-10): 2.26.40.73 material keeps answering, but the
 * physical devices now run 2.26.44.72 (Play splits) and the Agent mints the
 * Keystore chain over THAT build — the manifest pin must match the app the
 * attestation comes from, so the pin moves with the device fleet. Material
 * for 44.72: same logo/cert (signing key verified identical), classes.dex
 * MD5 bef369e7… (base.apk classes.dex).
 *
 * Wire note (2026-11-11): o servidor subiu o mínimo — 2.26.44.72 responde
 * `old_version` (param null, login ecoado). Pin movido para 2.26.45.4, o
 * próximo build oficial disponível: mesmo logo (asset idêntico, sha256
 * bcf87af0…) e mesmo cert "Brian Acton" (3987d043…, inalterado desde a 36.72);
 * só o classes.dex MD5 e a versão anunciada se movem. Material em
 * `w4b-2.26.45.4/`.
 *
 * Wire note (2026-11-11, tarde): 2.26.45.4 (beta) respondeu block de
 * segurança em números novos — o servidor só registra builds com atraso
 * (39.72 já respondeu bad_token antes de valer). O 44.72 passou o gate no
 * mesmo dia (no_routes) — o pin business volta para 44.72. O consumer sobe
 * para 2.26.45.9 (seu 2.26.40.7 era o antigo do old_version); material em
 * `consumer/`.
 */
export const NATIVE_ANDROID_REGISTRATION_APP_VERSION: NativeAndroidAppVersion = [2, 26, 44, 72]
/**
 * Official client build of the consumer APK (com.whatsapp 2.26.45.9). Pinned
 * to the SAME build the consumer token material comes from
 * (`assets/native-registration-token/consumer/`): the token is signed over
 * that build's `classes.dex`, so a User-Agent announcing another version
 * describes a different client than the one the token proves and the server
 * answers `bad_token` ("a token that does not belong to the client sending
 * it"). Business pins 2.26.40.73 for the same reason — that is the build its
 * material is read from.
 */
export const NATIVE_ANDROID_REGISTRATION_CONSUMER_APP_VERSION: NativeAndroidAppVersion = [2, 26, 45, 9]
/** Official client version embedded in the registration User-Agent. */
export const NATIVE_ANDROID_REGISTRATION_USER_AGENT_VERSION = NATIVE_ANDROID_REGISTRATION_APP_VERSION.join('.')
/** W4B platform token (`X.0d3.A00` uses the literal `SMBA`). */
export const NATIVE_ANDROID_REGISTRATION_USER_AGENT_PLATFORM = 'SMBA'

/**
 * The build a registration announces, per variant. Always the build the
 * variant's token material was extracted from — see the pairing note on
 * `NATIVE_ANDROID_REGISTRATION_CONSUMER_APP_VERSION`.
 */
export const nativeAndroidRegistrationAppVersion = (
	appVariant: 'consumer' | 'business' = 'business'
): NativeAndroidAppVersion =>
	appVariant === 'consumer' ? NATIVE_ANDROID_REGISTRATION_CONSUMER_APP_VERSION : NATIVE_ANDROID_REGISTRATION_APP_VERSION

const sanitizeUserAgentPart = (value: string): string => value.replace(/[^,\.\w\-\(\)]/g, '_')

/**
 * Official registration User-Agent (W4B 2.26.40.73 `X/C18440qy.A00`, same
 * builder as 2.26.36.72 `X.0d3.A00`):
 * `WhatsApp/2.26.40.73 SMBA/<release> Device/<manufacturer>-<model>`, each
 * device part sanitized with the APK's `[^,\.\w\-\(\)]` -> `_` rule. The
 * registration platform selector rejects requests without it. The consumer
 * build names itself `Android` (live native registration capture) — the
 * server reads the platform out of exactly this string.
 *
 * `appVersion` overrides the pinned build when the token material carries a
 * manifest (audit gap A): the announced version then follows
 * `manifest.version`, which `validateMaterialManifest` pins to the build the
 * material was extracted from.
 */
export const buildNativeAndroidRegistrationUserAgentFromParts = (
	parts: NativeAndroidRegistrationUserAgentParts,
	appVariant: 'consumer' | 'business' = 'business',
	appVersion?: NativeAndroidAppVersion
): string =>
	`WhatsApp/${(appVersion ?? nativeAndroidRegistrationAppVersion(appVariant)).join('.')} ${appVariant === 'consumer' ? 'Android' : 'SMBA'}/${sanitizeUserAgentPart(
		parts.androidVersion
	)} Device/${sanitizeUserAgentPart(parts.manufacturer)}-${sanitizeUserAgentPart(parts.model)}`

/**
 * Builds the official User-Agent from the exact hardware profile the session
 * raffled (`createNativeAndroidDeviceProfile`), so the UA can never claim a
 * different model than the Build.* values the rest of the registration
 * reports: `osVersion` is `Build.VERSION.RELEASE`, `deviceModelType` is
 * `Build.MODEL`.
 */
export const buildNativeAndroidRegistrationUserAgent = (
	profile: Pick<NativeAndroidDeviceProfile, 'manufacturer' | 'deviceModelType' | 'osVersion'>,
	appVariant: 'consumer' | 'business' = 'business',
	appVersion?: NativeAndroidAppVersion
): string =>
	buildNativeAndroidRegistrationUserAgentFromParts(
		{
			// Missing Build.* fields fall back to "unknown", exactly like the APK's
			// NoSuchFieldError handling in X.0d3.A00.
			androidVersion: profile.osVersion ?? 'unknown',
			manufacturer: profile.manufacturer ?? 'unknown',
			model: profile.deviceModelType ?? 'unknown'
		},
		appVariant,
		appVersion
	)

/**
 * Real hardware fields an attesting device reports (`signer.deviceProperties()`:
 * `manufacturer`, `model`, `androidVersion`), mapped to the Build.* shape the
 * UA builder and the creds device profile expect. The Keystore chain is
 * TEE-signed and reveals the true hardware, so the announced identity must name
 * exactly it. The already-mapped motor shape is accepted as alias for records
 * built in-process. Returns undefined when the record cannot name the hardware
 * (any of the three fields missing) — the caller then keeps its own profile.
 */
export const mapAttestedDeviceProfile = (
	raw: Record<string, string> | undefined
):
	| (Pick<NativeAndroidDeviceProfile, 'manufacturer' | 'deviceModelType' | 'osVersion'> &
			Partial<Pick<NativeAndroidDeviceProfile, 'device' | 'deviceBoard' | 'osBuildNumber'>>)
	| undefined => {
	// The companion (InfiniteAPI-Connector) reports the device's full `Build.*`
	// tuple so the engine announces the EXACT real hardware instead of a
	// catalog sorteio. Core identity (manufacturer/model/osVersion) is required;
	// the rest override the persisted profile's Build fields when present so the
	// announced device is coherent (no Xiaomi model over a Samsung build).
	const clean = (value: string | undefined): string | undefined => {
		const trimmed = value?.trim()
		return trimmed && trimmed.toLowerCase() !== 'unknown' ? trimmed : undefined
	}

	const manufacturer = clean(raw?.manufacturer)
	const model = clean(raw?.model ?? raw?.deviceModelType)
	const osVersion = clean(raw?.androidVersion ?? raw?.osVersion)
	if (!manufacturer || !model || !osVersion) return undefined
	const device = clean(raw?.device)
	const deviceBoard = clean(raw?.deviceBoard) ?? device
	const osBuildNumber = clean(raw?.osBuildNumber) ?? clean(raw?.buildId)
	return {
		manufacturer,
		deviceModelType: model,
		osVersion,
		...(device ? { device } : {}),
		...(deviceBoard ? { deviceBoard } : {}),
		...(osBuildNumber ? { osBuildNumber } : {})
	}
}

export type NativeAndroidRegistrationDeviceAttestationOptions = {
	signer: NativeAndroidRegistrationDeviceSigner
	/**
	 * Static server key for the `ENC=` envelope. Omitted = the built-in official
	 * key (the APK seals every endpoint); the signed-plaintext fallback only
	 * happens when the seal throws.
	 */
	envelopeMaterial?: NativeAndroidRegistrationEnvelopeMaterial
	/**
	 * The exact profile the session raffled (`createNativeAndroidDeviceProfile`).
	 * The official User-Agent is derived from it so the wire UA always matches
	 * the Build.* values the registration reports.
	 */
	deviceProfile?: Pick<NativeAndroidDeviceProfile, 'manufacturer' | 'deviceModelType' | 'osVersion'>
	/** Explicit User-Agent override; takes precedence over `deviceProfile`. */
	userAgent?: string
	/**
	 * Announced build for the derived User-Agent (audit gap A): pass
	 * `materialManifestAppVersion(material.manifest)` so the wire UA names the
	 * build whose token material signs this registration.
	 */
	appVersion?: NativeAndroidAppVersion
}

/**
 * Self-computed attestation provider: the motor owns the protocol (token,
 * query, `ENC=` envelope) and the device contributes only the Keystore
 * signatures. Implements the same contract as the registration bridge
 * provider, so the flow can run with either one — the bridge stays optional
 * and is no longer required for token or envelope work.
 */
export const createNativeAndroidRegistrationDeviceAttestationProvider = (
	options: NativeAndroidRegistrationDeviceAttestationOptions
): ((context: NativeAndroidRegistrationBridgeContext) => Promise<NativeAndroidRegistrationBridgeAttestation>) => {
	if (!options?.signer?.signPayload || !options.signer.buildAuthorization) {
		throw new Error('native_android registration device attestation requires a device signer')
	}

	return async context => {
		const wire = buildNativeAndroidRegistrationWireBody(context.body, options.envelopeMaterial)
		// Corpo em CLARO para o diff de paridade (o payload assinado vira ENC).
		if (process.env.NATIVE_ANDROID_REGISTRATION_ATTESTATION_DUMP === '1') {
			logger.info(`[body-dump] ${(context as { endpoint?: string }).endpoint ?? '?'} ${context.body}`)
		}

		const signature = await options.signer.signPayload(wire.payloadToSign)
		if (!(signature instanceof Uint8Array) || signature.length === 0) throw new Error('empty device signature')
		// Harness de captura (NATIVE_ANDROID_REGISTRATION_ATTESTATION_DUMP=1):
		// mesmo formato do relay para comparar software × aparelho no fio.
		if (process.env.NATIVE_ANDROID_REGISTRATION_ATTESTATION_DUMP === '1') {
			logger.info(
				'[attestation-dump] ' +
					JSON.stringify({
						source: 'software',
						endpoint: (context as { endpoint?: string }).endpoint,
						payloadBase64: Buffer.from(wire.payloadToSign).toString('base64'),
						signatureHex: Buffer.from(signature).toString('hex')
					})
			)
		}

		const body = appendNativeAndroidRegistrationSignature(wire.body, signature)
		// Official order: sign first, build the key chain afterwards
		// (smali 2235886-2235893).
		const keyChain = await options.signer.buildAuthorization()
		if (!(keyChain instanceof Uint8Array) || keyChain.length === 0) throw new Error('empty attestation chain')
		const userAgent =
			options.userAgent ??
			(options.deviceProfile
				? buildNativeAndroidRegistrationUserAgent(options.deviceProfile, context.appVariant, options.appVersion)
				: undefined)
		if (!userAgent) throw new Error('registration User-Agent is required')
		return {
			authorization: encodeNativeAndroidRegistrationAuthorization(keyChain),
			body,
			...(userAgent ? { userAgent } : {})
		}
	}
}
