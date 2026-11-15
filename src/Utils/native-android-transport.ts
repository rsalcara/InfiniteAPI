import { Boom } from '@hapi/boom'
import net from 'net'
import { NATIVE_ANDROID_APP_IDENTITIES, WABA_CLIENT_APP_ID } from '../Defaults'
import type {
	AuthenticationCreds,
	ConnectionTransportProfile,
	NativeAndroidAppVariant,
	NativeAndroidAppVersion,
	NativeAndroidDeviceProfile,
	NativeAndroidPairingAttestation,
	NativeAndroidTransportConfig,
	PersistedWebTransportIdentity,
	SocketConfig
} from '../Types'
import type { BinaryNode } from '../WABinary'
import { jidDecode } from '../WABinary'
import { makePersistedWebTransportIdentity, validatePersistedWebTransportIdentity } from './connection-presets'
import { MAX_NODE_TIMER_MS } from './native-android-constants'
import {
	GENERIC_NATIVE_ANDROID_FALLBACK_PROFILE_ID,
	isNativeAndroidCatalogProfile
} from './native-android-device-catalog'
import { nativeAndroidRegistrationAppVersion } from './native-android-registration-device-attestation'
export { createNativeAndroidBridgeProvider } from './native-android-bridge-provider'
export type { NativeAndroidBridgeProviderConfig } from './native-android-bridge-provider'
export { createNativeAndroidPairingBridgeProvider } from './native-android-pairing-bridge-provider'
export type { NativeAndroidPairingBridgeProviderConfig } from './native-android-pairing-bridge-provider'
export {
	createNativeAndroidRegistrationBridgeProvider,
	createNativeAndroidRegistrationEnvironmentProvider,
	mapBridgeRegistrationEnvironment,
	percentDecodeRegistrationBytes
} from './native-android-registration-bridge-provider'
export type {
	NativeAndroidRegistrationBridgeProviderConfig,
	NativeAndroidRegistrationBridgeContext,
	NativeAndroidRegistrationBridgeAttestation,
	NativeAndroidRegistrationEnvironmentProvider
} from './native-android-registration-bridge-provider'
export { createNativeAndroidRegistrationRelayProvider } from './native-android-registration-relay-provider'
export type { NativeAndroidRegistrationRelayProviderConfig } from './native-android-registration-relay-provider'
export { createNativeAndroidRegistrationDeviceAttestationProvider } from './native-android-registration-device-attestation'
export type {
	NativeAndroidRegistrationDeviceAttestationOptions,
	NativeAndroidRegistrationDeviceSigner
} from './native-android-registration-device-attestation'
export { createNativeAndroidRegistrationSoftwareSigner } from './native-android-registration-software-signer'
export type {
	NativeAndroidSoftwareSigner,
	NativeAndroidSoftwareSignerOptions
} from './native-android-registration-software-signer'
export * from './native-android-registration-keys'
export * from './native-android-registration-protocol'
export {
	createNativeAndroidRegistrationHttpClient,
	createNativeAndroidRegistrationOfficialFetch
} from './native-android-registration-client'
export type {
	NativeAndroidRegistrationHttpConfig,
	NativeAndroidRegistrationHttpResponse
} from './native-android-registration-client'
export * from './native-android-registration-response'
export * from './native-android-registration-method-gate'
export * from './native-android-registration-auth'
export * from './native-android-registration-flow'
export * from './native-android-registration-environment'
export * from './native-android-registration-token'
import { makeNativeAndroidNodeAttestationProvider } from './native-android-node-attestation'

const PROFILE_FIELDS: ReadonlyArray<keyof NativeAndroidDeviceProfile> = [
	'profileId',
	'quality',
	'commercialName',
	'fallback',
	'manufacturer',
	'device',
	'osVersion',
	'osBuildNumber',
	'phoneId',
	'deviceExpId',
	'phoneIdTimestamp',
	'perfDeviceId',
	'mcc',
	'mnc',
	'localeLanguageIso6391',
	'localeCountryIso31661Alpha2',
	'deviceBoard',
	'deviceModelType',
	'yearClass',
	'memClass',
	'oc'
]

const requiredString = (value: unknown, field: string) => {
	if (typeof value !== 'string' || value.trim().length === 0) {
		throw new Boom(`native_android: device profile field ${field} is required`, { statusCode: 400 })
	}
}

const requiredHost = (value: unknown, field: string) => {
	if (typeof value !== 'string' || value.trim().length === 0) {
		throw new Boom(`native_android: ${field} is required`, { statusCode: 400 })
	}

	const host = value.trim()
	const socketHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
	if (net.isIP(socketHost)) return

	const normalized = socketHost.endsWith('.') ? socketHost.slice(0, -1) : socketHost
	const validDnsName =
		normalized.length <= 253 &&
		normalized.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
	if (!validDnsName) {
		throw new Boom(`native_android: ${field} must be a valid IP address or DNS name`, { statusCode: 400 })
	}
}

export const getNativeAndroidAppIdentity = (variant: NativeAndroidAppVariant) => NATIVE_ANDROID_APP_IDENTITIES[variant]

export const detectNativeAndroidAppVariant = (
	platform: string | null | undefined
): NativeAndroidAppVariant | undefined => {
	switch (platform?.trim().toLowerCase()) {
		case 'smba':
		case 'smbi':
			return 'business'
		case 'android':
		case 'iphone':
			return 'consumer'
		default:
			return undefined
	}
}

const CLIENT_APP_ID_REMOVED_VERSION: NativeAndroidAppVersion = [2, 26, 32, 6]

const compareNativeAndroidAppVersion = (left: NativeAndroidAppVersion, right: NativeAndroidAppVersion) => {
	for (let index = 0; index < 4; index += 1) {
		const delta = left[index]! - right[index]!
		if (delta !== 0) return delta
	}

	return 0
}

/**
 * Evidence from the official decompiled pairing builders:
 *
 * - W4B 2.26.27.83 (`com.whatsapp.w4b`) includes `client-app-id`.
 * - Consumer 2.26.27.85 (`com.whatsapp`) includes `client-app-id`.
 * - W4B 2.26.32.6 (`com.whatsapp.w4b`) omits `client-app-id`.
 * - W4B 2.26.35.2 (`com.whatsapp.w4b`) omits `client-app-id`.
 * - Consumer 2.26.37.1 (`com.whatsapp`) omits `client-app-id`.
 *
 * The exact historical removal point is therefore in
 * `(2.26.27.85, 2.26.32.6]`. Use the earliest proven removal boundary:
 * sending the legacy fourth child is the observed failure mode.
 */
export const shouldAppendNativeAndroidClientAppId = (appVersion?: NativeAndroidAppVersion) =>
	!appVersion || compareNativeAndroidAppVersion(appVersion, CLIENT_APP_ID_REMOVED_VERSION) < 0

export const validateNativeAndroidConfig = (config: NativeAndroidTransportConfig) => {
	if (config.enabled !== true) {
		throw new Boom('native_android: explicit enabled=true gate is required', { statusCode: 400 })
	}

	if (
		config.integrityPolicy !== undefined &&
		config.integrityPolicy !== 'audit' &&
		config.integrityPolicy !== 'enforce'
	) {
		throw new Boom('native_android: integrityPolicy must be audit or enforce', { statusCode: 400 })
	}

	if (config.integrityProvider !== undefined && typeof config.integrityProvider !== 'function') {
		throw new Boom('native_android: integrityProvider must be a function', { statusCode: 400 })
	}

	if (config.safetyNetIntegrityProvider !== undefined && typeof config.safetyNetIntegrityProvider !== 'function') {
		throw new Boom('native_android: safetyNetIntegrityProvider must be a function', { statusCode: 400 })
	}

	if (!Array.isArray(config.appVersion) || config.appVersion.length !== 4) {
		throw new Boom('native_android: appVersion must contain the four official Android components', { statusCode: 400 })
	}

	const appVariant = config.appVariant
	if (appVariant !== 'business' && appVariant !== 'consumer') {
		throw new Boom('native_android: explicit appVariant must be business or consumer', { statusCode: 400 })
	}

	if (
		config.appVersions !== undefined &&
		(typeof config.appVersions !== 'object' || config.appVersions === null || Array.isArray(config.appVersions))
	) {
		throw new Boom('native_android: appVersions must be an object', { statusCode: 400 })
	}

	for (const [variant, version] of Object.entries(config.appVersions || {})) {
		if (
			(variant !== 'business' && variant !== 'consumer') ||
			!Array.isArray(version) ||
			version.length !== 4 ||
			version.some(component => !Number.isSafeInteger(component) || component < 0)
		) {
			throw new Boom(`native_android: appVersions.${variant} is invalid`, { statusCode: 400 })
		}
	}

	if (config.autoDetectAppVariant === true && (!config.appVersions?.business || !config.appVersions?.consumer)) {
		throw new Boom('native_android: automatic app fallback requires official business and consumer appVersions', {
			statusCode: 400
		})
	}

	if (config.initialRoutingInfo !== undefined && !(config.initialRoutingInfo instanceof Uint8Array)) {
		throw new Boom('native_android: initialRoutingInfo must be bytes', { statusCode: 400 })
	}

	if (config.initialRoutingInfo && config.initialRoutingInfo.byteLength > 0xffffff) {
		throw new Boom('native_android: initialRoutingInfo exceeds the ED header limit', { statusCode: 400 })
	}

	if (config.host !== undefined) requiredHost(config.host, 'host')
	if (config.port !== undefined && (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535)) {
		throw new Boom('native_android: port is invalid', { statusCode: 400 })
	}

	if (
		config.proxy !== undefined &&
		(typeof config.proxy !== 'object' || config.proxy === null || Array.isArray(config.proxy))
	) {
		throw new Boom('native_android: proxy must be an object', { statusCode: 400 })
	}

	if (config.proxy !== undefined) {
		if (!['http-connect', 'https-connect', 'socks4', 'socks5'].includes(config.proxy.type)) {
			throw new Boom('native_android: proxy.type must be http-connect, https-connect, socks4 or socks5', {
				statusCode: 400
			})
		}

		requiredHost(config.proxy.host, 'proxy.host')
		if (!Number.isInteger(config.proxy.port) || config.proxy.port < 1 || config.proxy.port > 65535) {
			throw new Boom('native_android: proxy.port is invalid', { statusCode: 400 })
		}

		if (config.proxy.username !== undefined && typeof config.proxy.username !== 'string') {
			throw new Boom('native_android: proxy.username must be a string', { statusCode: 400 })
		}

		if (config.proxy.password !== undefined && typeof config.proxy.password !== 'string') {
			throw new Boom('native_android: proxy.password must be a string', { statusCode: 400 })
		}

		if (
			config.proxy.password !== undefined &&
			(config.proxy.username === undefined || config.proxy.username.trim().length === 0)
		) {
			throw new Boom('native_android: proxy.username is required when proxy.password is configured', {
				statusCode: 400
			})
		}

		if (config.proxy.resolveDns !== undefined && typeof config.proxy.resolveDns !== 'boolean') {
			throw new Boom('native_android: proxy.resolveDns must be boolean', { statusCode: 400 })
		}
	}

	if (config.connectionEndpoints !== undefined && !Array.isArray(config.connectionEndpoints)) {
		throw new Boom('native_android: connectionEndpoints must be an array', { statusCode: 400 })
	}

	if (
		config.dnsTimeoutMs !== undefined &&
		(!Number.isSafeInteger(config.dnsTimeoutMs) || config.dnsTimeoutMs < 1 || config.dnsTimeoutMs > MAX_NODE_TIMER_MS)
	) {
		throw new Boom(`native_android: dnsTimeoutMs must be a positive integer no greater than ${MAX_NODE_TIMER_MS}`, {
			statusCode: 400
		})
	}

	if (
		config.sequenceTimeoutMs !== undefined &&
		(!Number.isSafeInteger(config.sequenceTimeoutMs) ||
			config.sequenceTimeoutMs < 1 ||
			config.sequenceTimeoutMs > MAX_NODE_TIMER_MS)
	) {
		throw new Boom(
			`native_android: sequenceTimeoutMs must be a positive integer no greater than ${MAX_NODE_TIMER_MS}`,
			{ statusCode: 400 }
		)
	}

	for (const endpoint of config.connectionEndpoints || []) {
		if (!endpoint || typeof endpoint !== 'object' || Array.isArray(endpoint)) {
			throw new Boom('native_android: connection endpoint must be an object', { statusCode: 400 })
		}

		requiredHost(endpoint.host, 'connectionEndpoints.host')
		if (endpoint.address !== undefined && net.isIP(endpoint.address) === 0) {
			throw new Boom('native_android: connection endpoint address must be an IP address', { statusCode: 400 })
		}

		if (!Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535) {
			throw new Boom('native_android: connection endpoint port is invalid', { statusCode: 400 })
		}

		if (endpoint.sequenceStep !== undefined && endpoint.sequenceStep !== 2 && endpoint.sequenceStep !== 8) {
			throw new Boom('native_android: server connection endpoint sequenceStep must be 2 or 8', {
				statusCode: 400
			})
		}
	}

	if (
		config.hardcodedAddresses !== undefined &&
		(typeof config.hardcodedAddresses !== 'object' ||
			config.hardcodedAddresses === null ||
			Array.isArray(config.hardcodedAddresses))
	) {
		throw new Boom('native_android: hardcodedAddresses must be an object', { statusCode: 400 })
	}

	for (const [host, addresses] of Object.entries(config.hardcodedAddresses || {})) {
		requiredHost(host, 'hardcodedAddresses.host')
		if (
			!Array.isArray(addresses) ||
			addresses.some(address => typeof address !== 'string' || net.isIP(address) === 0)
		) {
			throw new Boom(`native_android: hardcodedAddresses.${host} must contain only IP addresses`, {
				statusCode: 400
			})
		}
	}

	if (!config.historySync || typeof config.historySync !== 'object') {
		throw new Boom('native_android: a genuine historySync profile is required', { statusCode: 400 })
	}

	for (const [field, value] of [
		['fullSyncDaysLimit', config.historySync.fullSyncDaysLimit],
		['fullSyncSizeMbLimit', config.historySync.fullSyncSizeMbLimit],
		['thumbnailSyncDaysLimit', config.historySync.thumbnailSyncDaysLimit]
	] as const) {
		if (!Number.isSafeInteger(value) || value < 0) {
			throw new Boom(`native_android: historySync.${field} must be a non-negative safe integer`, {
				statusCode: 400
			})
		}
	}

	for (const field of ['supportGroupHistory', 'onDemandReady', 'supportHatchHistory'] as const) {
		if (typeof config.historySync[field] !== 'boolean') {
			throw new Boom(`native_android: historySync.${field} must be boolean`, { statusCode: 400 })
		}
	}

	if (
		!Array.isArray(config.historySync.supportedBotChannelFbids) ||
		config.historySync.supportedBotChannelFbids.some(value => typeof value !== 'string' || value.length === 0)
	) {
		throw new Boom('native_android: historySync.supportedBotChannelFbids is invalid', { statusCode: 400 })
	}

	for (const component of config.appVersion) {
		if (component === undefined || !Number.isSafeInteger(component) || component < 0) {
			throw new Boom('native_android: appVersion contains an invalid component', { statusCode: 400 })
		}
	}

	const { device } = config
	if (!device || typeof device !== 'object' || Array.isArray(device)) {
		throw new Boom('native_android: a complete device profile is required', { statusCode: 400 })
	}

	for (const field of [
		'profileId',
		'manufacturer',
		'device',
		'osVersion',
		'osBuildNumber',
		'phoneId',
		'deviceExpId',
		'localeLanguageIso6391',
		'localeCountryIso31661Alpha2'
	] as const) {
		requiredString(device[field], field)
	}

	if (!/^\d{3}$/.test(device.mcc)) {
		throw new Boom('native_android: mcc must contain exactly three digits', { statusCode: 400 })
	}

	if (!/^\d{2,3}$/.test(device.mnc)) {
		throw new Boom('native_android: mnc must contain two or three digits', { statusCode: 400 })
	}

	if (!/^[a-z]{2,3}$/i.test(device.localeLanguageIso6391)) {
		throw new Boom('native_android: localeLanguageIso6391 is invalid', { statusCode: 400 })
	}

	if (!/^[A-Z]{2}$/.test(device.localeCountryIso31661Alpha2)) {
		throw new Boom('native_android: localeCountryIso31661Alpha2 must be an uppercase ISO-3166 alpha-2 code', {
			statusCode: 400
		})
	}
}

const DYNAMIC_IDENTITY_FIELDS = new Set<keyof NativeAndroidDeviceProfile>([
	'phoneId',
	'deviceExpId',
	'phoneIdTimestamp',
	'perfDeviceId'
])

const profilesMatch = (left: NativeAndroidDeviceProfile, right: NativeAndroidDeviceProfile) =>
	PROFILE_FIELDS.every(field => DYNAMIC_IDENTITY_FIELDS.has(field) || left[field] === right[field])

export type ResolvedTransportSession = {
	profile: ConnectionTransportProfile
	nativeAndroid?: NativeAndroidTransportConfig
	webIdentity?: PersistedWebTransportIdentity
	credsChanged: boolean
}

/**
 * True for credentials seeded by a primary phone-number registration
 * (device-0, /v2/register): an explicit `registrationSeeded` marker, or the
 * unambiguous legacy shape (registered device-0 identity without the ADV
 * account that companion pairing always creates). Companion sessions are
 * never matched, so their behavior stays exactly as before.
 */
export const isRegistrationSeededPrimary = (creds: AuthenticationCreds): boolean => {
	const identity = creds.nativeAndroidIdentity
	if (identity?.profile !== 'native_android') return false
	if (identity.registrationSeeded) return true
	const decoded = creds.me?.id ? jidDecode(creds.me.id) : undefined
	const device = decoded?.device
	return Boolean(creds.registered && creds.me && !creds.account && (device === undefined || device === 0))
}

/**
 * Applies the fail-closed session isolation rules before opening a socket.
 * Existing Web credentials have no marker and remain untouched.
 */
export const resolveTransportSession = (config: SocketConfig, creds: AuthenticationCreds): ResolvedTransportSession => {
	const profile = config.transportProfile || 'web'
	const persisted = creds.nativeAndroidIdentity
	const persistedWeb = creds.webTransportIdentity
	const hasPersistedWebMarker = persistedWeb !== undefined

	if (profile === 'web') {
		if (persisted && hasPersistedWebMarker) {
			throw new Boom('transport isolation: credentials contain both Web and native_android identities', {
				statusCode: 400
			})
		}

		if (persisted?.profile === 'native_android') {
			throw new Boom('transport isolation: native_android credentials cannot be opened by the Web transport', {
				statusCode: 400
			})
		}

		if (hasPersistedWebMarker) {
			if (!persistedWeb || typeof persistedWeb !== 'object' || Array.isArray(persistedWeb)) {
				throw new Boom('Web transport identity is invalid', { statusCode: 400 })
			}

			validatePersistedWebTransportIdentity(persistedWeb)
			return { profile, webIdentity: persistedWeb, credsChanged: false }
		}

		const webIdentity = makePersistedWebTransportIdentity(config.browser, config.syncFullHistory)
		creds.webTransportIdentity = webIdentity
		return { profile, webIdentity, credsChanged: true }
	}

	if (profile !== 'native_android') {
		throw new Boom(`unsupported transport profile: ${String(profile)}`, { statusCode: 400 })
	}

	if (!config.nativeAndroid) {
		throw new Boom('native_android: configuration is required', { statusCode: 400 })
	}

	if (hasPersistedWebMarker) {
		throw new Boom('transport isolation: Web credentials cannot be opened by the native_android transport', {
			statusCode: 400
		})
	}

	validateNativeAndroidConfig(config.nativeAndroid)
	const hasCompletedPairing = creds.registered || Boolean(creds.account && creds.me)
	let recoveredRegisteredMarker = false
	let migratedAppIdentity = false
	let migratedConnectionPreset = false

	// Native QR pairing historically persisted account + me + the durable native
	// identity without setting registered. Recover only that unambiguous state;
	// an unmarked Web session remains protected by the isolation check below.
	if (!creds.registered && persisted?.profile === 'native_android' && creds.account && creds.me) {
		creds.registered = true
		recoveredRegisteredMarker = true
	}

	const attestationProvider =
		config.nativeAndroid.attestationProvider ??
		(!hasCompletedPairing
			? makeNativeAndroidNodeAttestationProvider({
					storageDirectory: config.nativeAndroid.attestationStorageDirectory
				})
			: undefined)

	if (hasCompletedPairing && !persisted) {
		throw new Boom(
			'transport isolation: an existing unmarked Web session cannot be converted automatically to native_android',
			{ statusCode: 400 }
		)
	}

	if (persisted && isRegistrationSeededPrimary(creds)) {
		// Registration-seeded primaries pin the app build they registered with
		// (the official app registers and logs in as the same build) and carry
		// the explicit login-state fields the passive decision reads. Sessions
		// seeded before those fields existed are upgraded in place.
		if (!persisted.registrationSeeded) {
			persisted.registrationSeeded = true
			migratedAppIdentity = true
		}

		if (!persisted.appVariant && creds.platform) {
			persisted.appVariant = creds.platform === 'smba' ? 'business' : 'consumer'
			persisted.clientAppId = getNativeAndroidAppIdentity(persisted.appVariant).clientAppId
			persisted.preset = persisted.appVariant === 'consumer' ? 'native_android_consumer' : 'native_android_business'
			migratedAppIdentity = true
		}

		// The official app logs in as the SAME build it registered with. A
		// missing value — or the pre-seeding default [2,26,35,75] written by
		// early patching — is an artifact; pin the registration build. Identities
		// seeded by buildPrimaryRegistrationAuthCreds already carry the exact
		// build, and any other explicit value is trusted as a real registration.
		const legacyPatchedAppVersion = [2, 26, 35, 75].join('.')
		if (!persisted.appVersion || persisted.appVersion.join('.') === legacyPatchedAppVersion) {
			persisted.appVersion = nativeAndroidRegistrationAppVersion(
				persisted.appVariant === 'consumer' ? 'consumer' : 'business'
			)
			migratedAppIdentity = true
		}

		if (persisted.connectionLc === undefined) {
			// Official connection_lc default (AbstractC45341yV), reset when the
			// auth key is created; early patching left it unset.
			persisted.connectionLc = 0
			migratedAppIdentity = true
		}

		if (persisted.signalProtocolStoreIsNew === undefined) {
			// Set true at Signal-identity creation and cleared only by the
			// pre-key batch upload; a session that never completed that upload
			// still owns the flag.
			persisted.signalProtocolStoreIsNew = true
			migratedAppIdentity = true
		}

		if (persisted.loginsWithMessages === undefined) {
			persisted.loginsWithMessages = 0
			migratedAppIdentity = true
		}

		if (
			persisted.signalProtocolStoreIsNew &&
			(persisted.connectionLc ?? 0) === 0 &&
			(creds.accountSyncCounter ?? 0) > 0
		) {
			// accountSyncCounter only advances after an accepted login (the
			// initial-sync settlement runs post-open) and connectionLc counts
			// server successes. A never-used Signal store with a counter above
			// zero is a pairing no official lifecycle produces — and it forces
			// the login into the 'reconnect' phase, contradicting the same
			// payload's passive/signal-store state. Sessions that never logged
			// in carry the real value: 0 (first-login phase, 1:1 with the app).
			creds.accountSyncCounter = 0
			migratedAppIdentity = true
		}
	}

	if (persisted && (!persisted.appVariant || !persisted.clientAppId)) {
		// Every native session created before app-variant support used WABA.
		persisted.appVariant = 'business'
		persisted.clientAppId = WABA_CLIENT_APP_ID
		persisted.appVersion ??= config.nativeAndroid.appVersions?.business ?? config.nativeAndroid.appVersion
		migratedAppIdentity = true
	}

	const configuredVariant = config.nativeAndroid.appVariant
	// A registered session owns its persisted application identity. Environment
	// changes only select the identity for future registrations; they never
	// convert or prevent reconnecting an existing Consumer/Business companion.
	if (!hasCompletedPairing && persisted?.appVariant && persisted.appVariant !== configuredVariant) {
		const configuredIdentity = getNativeAndroidAppIdentity(configuredVariant)
		persisted.appVariant = configuredVariant
		persisted.clientAppId = configuredIdentity.clientAppId
		persisted.appVersion = config.nativeAndroid.appVersions?.[configuredVariant] ?? config.nativeAndroid.appVersion
		persisted.preset = configuredVariant === 'consumer' ? 'native_android_consumer' : 'native_android_business'
		migratedAppIdentity = true
	}

	if (persisted?.appVariant) {
		const expectedPreset = persisted.appVariant === 'consumer' ? 'native_android_consumer' : 'native_android_business'
		if (persisted.preset && persisted.preset !== expectedPreset) {
			throw new Boom('native_android: persisted preset conflicts with the application variant', { statusCode: 400 })
		}

		if (!persisted.preset) {
			persisted.preset = expectedPreset
			migratedConnectionPreset = true
		}
	}

	if (
		persisted &&
		persisted.device.profileId !== GENERIC_NATIVE_ANDROID_FALLBACK_PROFILE_ID &&
		!(
			isNativeAndroidCatalogProfile(persisted.device.profileId) &&
			isNativeAndroidCatalogProfile(config.nativeAndroid.device.profileId)
		) &&
		!profilesMatch(persisted.device, config.nativeAndroid.device)
	) {
		throw new Boom(
			`native_android: configured profile ${config.nativeAndroid.device.profileId} does not match persisted profile ${persisted.device.profileId}`,
			{ statusCode: 400 }
		)
	}

	if (!persisted) {
		const appIdentity = getNativeAndroidAppIdentity(configuredVariant)
		creds.nativeAndroidIdentity = {
			schemaVersion: 1,
			profile: 'native_android',
			preset: configuredVariant === 'consumer' ? 'native_android_consumer' : 'native_android_business',
			appVariant: configuredVariant,
			clientAppId: appIdentity.clientAppId,
			appVersion: config.nativeAndroid.appVersions?.[configuredVariant] ?? config.nativeAndroid.appVersion,
			device: { ...config.nativeAndroid.device }
		}
	}

	const effectiveVariant = persisted?.appVariant ?? configuredVariant
	const effectiveVersion =
		persisted?.appVersion ?? config.nativeAndroid.appVersions?.[effectiveVariant] ?? config.nativeAndroid.appVersion
	return {
		profile,
		nativeAndroid: {
			...config.nativeAndroid,
			attestationProvider,
			appVariant: effectiveVariant,
			appVersion: effectiveVersion,
			device: { ...(persisted?.device || config.nativeAndroid.device) }
		},
		credsChanged: !persisted || recoveredRegisteredMarker || migratedAppIdentity || migratedConnectionPreset
	}
}

/**
 * Resolves the primary application's identity from pair-success, before the
 * pair-device-sign response is constructed. Registered sessions never enter
 * this path and therefore cannot change application identity on reconnect.
 */
export const resolveNativeAndroidPairingAppVariant = (
	config: NativeAndroidTransportConfig,
	creds: AuthenticationCreds,
	pairingPlatform: string | null | undefined
) => {
	if (creds.registered || (creds.account && creds.me)) {
		throw new Boom('native_android: application variant cannot be changed after registration', {
			statusCode: 409
		})
	}

	const configuredVariant = config.appVariant ?? 'business'
	const detectedVariant = detectNativeAndroidAppVariant(pairingPlatform)
	if (!detectedVariant) {
		if (config.autoDetectAppVariant === true) {
			throw new Boom(
				`native_android: pair-success did not identify a supported primary application (platform=${pairingPlatform || 'missing'}); refusing to guess`,
				{ statusCode: 409 }
			)
		}

		return {
			variant: configuredVariant,
			identity: getNativeAndroidAppIdentity(configuredVariant),
			fallbackApplied: false,
			detected: false
		}
	}

	if (detectedVariant !== configuredVariant && config.autoDetectAppVariant !== true) {
		throw new Boom(
			`native_android: QR belongs to a ${detectedVariant} account, but the companion is configured as ${configuredVariant}`,
			{ statusCode: 409 }
		)
	}

	const identity = getNativeAndroidAppIdentity(detectedVariant)
	config.appVariant = detectedVariant
	config.appVersion = config.appVersions?.[detectedVariant] ?? config.appVersion
	if (!creds.nativeAndroidIdentity) {
		throw new Boom('native_android: durable identity is missing during pair-success', { statusCode: 500 })
	}

	creds.nativeAndroidIdentity.appVariant = detectedVariant
	creds.nativeAndroidIdentity.preset =
		detectedVariant === 'consumer' ? 'native_android_consumer' : 'native_android_business'
	creds.nativeAndroidIdentity.clientAppId = identity.clientAppId
	creds.nativeAndroidIdentity.appVersion = config.appVersions?.[detectedVariant] ?? config.appVersion

	return {
		variant: detectedVariant,
		identity,
		fallbackApplied: detectedVariant !== configuredVariant,
		detected: true
	}
}

export const appendNativeAndroidPairingAttestation = (
	reply: BinaryNode,
	attestation: NativeAndroidPairingAttestation,
	expectedClientAppId: string = WABA_CLIENT_APP_ID,
	appVersion?: NativeAndroidAppVersion
) => {
	if (!(attestation.keyAttestation instanceof Uint8Array) || attestation.keyAttestation.byteLength === 0) {
		throw new Boom('native_android: attestation provider returned an empty key_attestation', { statusCode: 400 })
	}

	const clientAppId =
		typeof attestation.clientAppId === 'string'
			? attestation.clientAppId
			: Buffer.from(attestation.clientAppId).toString('utf8')
	if (clientAppId !== expectedClientAppId) {
		throw new Boom('native_android: attestation provider returned an unexpected client-app-id', {
			statusCode: 400
		})
	}

	const pairDeviceSign = Array.isArray(reply.content)
		? reply.content.find(
				(child): child is BinaryNode =>
					typeof child === 'object' &&
					child !== null &&
					!Buffer.isBuffer(child) &&
					'tag' in child &&
					child.tag === 'pair-device-sign'
			)
		: undefined

	if (!pairDeviceSign || !Array.isArray(pairDeviceSign.content)) {
		throw new Boom('native_android: pair-device-sign reply is malformed', { statusCode: 500 })
	}

	const children: BinaryNode[] = [
		{ tag: 'key_attestation', attrs: {}, content: Buffer.from(attestation.keyAttestation) },
		{
			tag: 'gpia',
			attrs: {},
			content: typeof attestation.gpia === 'string' ? attestation.gpia : Buffer.from(attestation.gpia)
		}
	]

	if (shouldAppendNativeAndroidClientAppId(appVersion)) {
		children.push({
			tag: 'client-app-id',
			attrs: {},
			content: expectedClientAppId
		})
	}

	pairDeviceSign.content.push(...children)
}
