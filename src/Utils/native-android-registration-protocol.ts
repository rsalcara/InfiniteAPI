import { createCipheriv, createHmac, randomBytes } from 'node:crypto'
import type { NativeAndroidRegistrationKeyBundle } from './native-android-registration-keys'

export type NativeAndroidRegistrationEndpoint =
	| '/v2/reg_onboard_abprop'
	| '/v2/exist'
	| '/v2/code'
	| '/v2/register'
	| '/v2/security'
	| '/v2/consent'
	| '/v2/device_confirm'
	| '/v2/autoconf'
	| '/v2/pre_pn_client_log'
	| '/v2/client_log'

export type NativeAndroidRegistrationCommon = {
	/**
	 * W4B (`business`) vs Consumer (`consumer`). Selects the User-Agent
	 * `SMBA`/`Android` token, the announced build and the creds.platform
	 * field — never a body param: no registration request in the APK writes
	 * `platform`.
	 */
	appVariant?: 'business' | 'consumer'
	/** BCP-47 language, e.g. `pt`; official param name is `lg`. */
	language: string
	/** ISO-3166 country, e.g. `BR`; official param name is `lc`. */
	country: string
	/** Selected dialing code from the registration UI, e.g. `55`; official param name is `cc`. */
	countryCallingCode: string
	/** National subscriber digits, without the country code; official param name is `in`. */
	nationalNumber: string
	/** Persistent Android fingerprint device id (`fdid`). */
	fingerprintDeviceId: string
	/** Installation UUID (`expid`). */
	expirationId: string
	/** Persistent random registration id bytes (`id`). */
	identityId: Uint8Array
	/** Persistent random operation backup token (`backup_token`). */
	backupToken: Uint8Array
	accessSessionId?: string
	/**
	 * Official `waTwoFaContactPoint` passed to `A0R` as the `login` value.
	 * Primary phone registration passes null in the APK
	 * (RequestCodeRepository.doInBackground -> generateAuthCodeBlocking user
	 * type/contact point both null), so this stays undefined there.
	 */
	login?: string
	/**
	 * Official `EnumC25805BgE` user type. Primary phone registration passes
	 * null, so the wire omits `type` entirely (KotlinRegistrationBridge.A0R
	 * only writes `type` when the enum is non-null). `1` selects the
	 * WA_TWO_FA_CONTACT_POINT flow, which drops cc/in and the flash-call
	 * fields and requires `login`.
	 */
	registrationType?: 0 | 1
	keyBundle: NativeAndroidRegistrationKeyBundle
}

/**
 * Values captured from W4B 2.26.36.72 immediately before /v2/code encryption.
 * Every field is supplied by the real device or by the local registration
 * bridge. This type intentionally has no defaults: the official APK omits a
 * field when its runtime value is absent, and so must the motor.
 */
export type NativeAndroidRequestCodeEnvironment = {
	/**
	 * Native WAMSYS map blobs. Raw bytes are percent-encoded exactly once here;
	 * strings are treated as plain (not pre-encoded) values. The registration
	 * bridge delivers the hook's pre-encoded values as decoded bytes so the
	 * wire always carries a single encoding pass.
	 */
	_gs?: string | Uint8Array
	_ga?: string | Uint8Array
	sim_mnc?: string
	recaptcha?: string
	device_ram?: string | number
	db?: 0 | 1
	/** Presence state of the advertising id, as written by the APK map (observed 2). */
	hasav?: number
	rc?: number
	pid?: number
	cellular_strength?: number
	gpia?: string
	hasinrc?: 0 | 1
	roaming_type?: number
	mistyped?: number
	aid?: string | Uint8Array
	mnc?: string
	airplane_mode_type?: 0 | 1
	mcc?: string
	_gp?: string | Uint8Array
	_gg?: string | Uint8Array
	_ge?: string | Uint8Array
	prefer_sms_over_flash?: boolean
	sim_type?: number
	/**
	 * `client_metrics` — JSON compacto do app (`attempts`,
	 * `app_campaign_download_source`, `is_sim_absent`). O motor só encaminha o
	 * valor do ambiente; `composeNativeAndroidClientMetrics` ajusta os campos
	 * que o chamador conhece sem reescrever o resto.
	 */
	client_metrics?: string
	sim_mcc?: string
	simnum?: number
	_gi?: string | Uint8Array
	education_screen_displayed?: boolean
	network_radio_type?: number
	feo2_query_status?: string
	reason?: string
	/** FCM push token, carried by /v2/exist (observed `dM_R5...:APA91bF...`). */
	push_token?: string
	/** Pref `backup_token_retrieval_error`; fresh installs send `null_token`. */
	backup_token_error?: string
	/** UI counter persisted in prefs; `0` on a fresh install. */
	language_selector_time_spent?: number
	/** UI counter persisted in prefs; `0` on a fresh install. */
	language_selector_clicked_count?: number
	/** `1` when READ_PHONE_STATE was granted at request time (FMA checkIfExists). */
	read_phone_permission_granted?: 0 | 1
	/** `FHa.A00(application).isEmpty()` negated — FOA fdid apps installed. */
	is_foa_fdid_app_installed?: boolean
	/** `Build.DEVICE` (FMA checkIfExists line 1338). */
	device_name?: string
	/** `TelephonyManager.getSimState()` (observed `5` = ready). */
	sim_state?: number
	/** Offline AB-prop exposure JSON (FMA checkIfExists `offline_ab`). */
	offline_ab?: string
	/** `TelephonyManager.getNetworkOperatorName()` (observed `T-Mobile`). */
	network_operator_name?: string
	/** `TelephonyManager.getSimOperatorName()` — /v2/register (observed `T-Mobile`). */
	sim_operator_name?: string
	/** Passkey onboarding state on /v2/register (observed `not_attempted`). */
	passkey_login_status?: string
	/** `Build.VERSION.DEVICE_INITIAL_SDK_INT` — /v2/register (observed `34`). */
	first_api_level?: number
	/** Number-entry flag on /v2/register (observed `1`). */
	entered?: 0 | 1
	/** Play Store presence on /v2/register (observed `true`). */
	has_play_store?: boolean
	/**
	 * Business verified-name cert (`vname` protobuf, base64) — /v2/register,
	 * business only. The caller supplies the exact wire value; absent otherwise.
	 */
	vname?: string
	/** System-owned installation state; diagnostic only and never serialized. */
	installer_package?: string
	package_source?: 'store' | 'local_file' | 'downloaded_file' | 'other' | 'unspecified' | `unknown_${number}`
	installing_package?: string
	initiating_package?: string | null
	install_source_consistent?: boolean | null
}

/**
 * OTP delivery methods accepted by the official `/v2/code` (2.26.37.6):
 * `sms`, `voice`, `wa_old`, `email_otp`, `flash`, `send_sms`, `silent_auth`
 * (`AbstractC31124Dhu`/`AbstractC35293Fhj` method predicates, `AbstractC34923FZe`
 * handler registration). `flash` (flash-call) is MOBILE-only and requires the
 * three coupled flags below; landline ("fixo") works over `voice`.
 */
export type NativeAndroidRegistrationCodeMethod =
	| 'sms'
	| 'voice'
	| 'flash'
	| 'wa_old'
	| 'email_otp'
	| 'send_sms'
	| 'silent_auth'

/**
 * Compõe `client_metrics` preservando o JSON de base do ambiente e
 * sobrescrevendo apenas `attempts`/`is_sim_absent` quando o chamador os
 * conhece. Sem base e sem valores devolve `undefined` (campo fica de fora).
 */
export const composeNativeAndroidClientMetrics = (
	base: string | undefined,
	attempts: number | undefined,
	isSimAbsent: boolean | undefined
): string | undefined => {
	if (attempts === undefined && isSimAbsent === undefined) return base
	let parsed: Record<string, unknown> = {}
	if (base) {
		try {
			const decoded = JSON.parse(base) as unknown
			if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
				parsed = decoded as Record<string, unknown>
			}
		} catch {
			// base inválida: o chamador manda attempts/is_sim_absent, então um
			// JSON novo é mais honesto que descartar os dois.
		}
	}

	if (attempts !== undefined) parsed.attempts = attempts
	if (isSimAbsent !== undefined) parsed.is_sim_absent = isSimAbsent
	return JSON.stringify(parsed)
}

export type NativeAndroidRequestCodeInput = {
	token: string
	method: NativeAndroidRegistrationCodeMethod
	context?: string
	advertisingId?: string
	clickedEducationLink?: 0 | 1
	manageCallPermission?: 0 | 1
	callLogPermission?: 0 | 1
	clientStartMessage?: Uint8Array
	environment?: NativeAndroidRequestCodeEnvironment
}

export type NativeAndroidRegisterInput = {
	code: string
	authResponse?: Uint8Array
	context?: string
	method?: string
	advertisingId?: string
	environment?: NativeAndroidRequestCodeEnvironment
}

export type NativeAndroidSecurityInput = {
	code: string
	reset?: string
	wipeToken?: Uint8Array
	advertisingId?: string
}

export type NativeAndroidConsentInput = {
	dateOfBirth?: string
	securityCode?: string
	advertisingId?: string
	context?: string
	supportsPaa?: boolean
}

export type NativeAndroidDeviceConfirmInput = {
	token: string
	advertisingId?: string
}

export type NativeAndroidAutoconfInput = {
	consent: string
	clientCapabilities?: Uint8Array
}

export type NativeAndroidRegistrationRequest = {
	endpoint: NativeAndroidRegistrationEndpoint
	/** Canonical UTF-8 query string, in the exact APK insertion order. */
	body: string
	/**
	 * Official user type of this request. Not serialized on the wire — it is
	 * metadata for the registration bridge, whose in-APK `token` computation
	 * keys on `in=` for primary requests and on `login=` digits for type 1.
	 */
	registrationType?: 0 | 1
	/**
	 * APK `HS5` route flag (`RetryingHttpClient` p8). The funnel routes
	 * (`/v2/pre_pn_client_log`, `/v2/client_log`) are `HS5(false)`: the body is
	 * only `ENC=<blob>` — no `&H=` suffix, no `Authorization` header and no
	 * attestation provider call (`if-eqz v17, :cond_11` skips the whole
	 * signWithKeyAttestation path). Every other route defaults to true.
	 */
	sendAttestationPayload?: boolean
	/**
	 * Official User-Agent for requests that skip the attestation provider —
	 * the provider is what normally supplies it. The registration platform
	 * selector rejects requests without one.
	 */
	userAgent?: string
}

const byteAt = (value: Uint8Array, index: number): number => value[index] ?? 0

/**
 * Exact Java implementation from `AbstractC26306BoO.A00`: upper-case percent
 * encoding with only `A-Z a-z 0-9 - . _ ~` left unescaped. This is not
 * `encodeURIComponent`, which leaves several additional characters intact.
 */
export const percentEncodeRegistrationBytes = (value: Uint8Array): string => {
	let output = ''
	for (let index = 0; index < value.byteLength; ++index) {
		const byte = byteAt(value, index)
		const isAlphanumeric =
			(byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a) || (byte >= 0x30 && byte <= 0x39)
		const isSafePunctuation = byte === 0x2d || byte === 0x2e || byte === 0x5f || byte === 0x7e
		if (isAlphanumeric || isSafePunctuation) {
			output += String.fromCharCode(byte)
		} else {
			output += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`
		}
	}

	return output
}

export const percentEncodeRegistrationString = (value: string): string =>
	percentEncodeRegistrationBytes(Buffer.from(value, 'utf8'))

// CJT.A04 and CJT.A05 use android.util.Base64 flags 11:
// Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING.
const base64Official = (value: Uint8Array): string => Buffer.from(value).toString('base64url')

const uuidToBytes = (value: string): Uint8Array => {
	const normalized = value.trim().toLowerCase()
	if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(normalized)) {
		throw new Error(`native_android registration: invalid UUID: ${normalized}`)
	}

	return Uint8Array.from(
		normalized
			.replace(/-/g, '')
			.match(/.{2}/g)!
			.map(part => Number.parseInt(part, 16))
	)
}

export class RegistrationRequestBuilder {
	private readonly values = new Map<string, string>()
	private readonly percentEncoded = new Set<string>()

	requiredString(key: string, value: string): void {
		if (!value) throw new Error(`native_android registration: ${key} is required`)
		this.values.set(key, value)
	}

	optionalString(key: string, value: string | undefined): void {
		if (value !== undefined && value !== null && value !== '') this.values.set(key, value)
	}

	uuid(key: string, value: string | undefined): void {
		if (value === undefined) return
		this.base64(key, uuidToBytes(value))
	}

	requiredBase64(key: string, value: Uint8Array): void {
		this.values.set(key, base64Official(value))
	}

	base64(key: string, value: Uint8Array | undefined): void {
		if (value !== undefined && value !== null) this.values.set(key, base64Official(value))
	}

	requiredPercentEncoded(key: string, value: Uint8Array): void {
		this.values.set(key, percentEncodeRegistrationBytes(value))
		this.percentEncoded.add(key)
	}

	setRaw(key: string, value: string): void {
		this.values.set(key, value)
	}

	booleanOrSkip(key: string, value: 0 | 1 | undefined): void {
		// CJT.A00 skips values other than zero and one.
		if (value === 0 || value === 1) this.values.set(key, value === 1 ? 'true' : 'false')
	}

	toString(): string {
		return [...this.values.entries()]
			.map(([key, value]) =>
				this.percentEncoded.has(key)
					? `${percentEncodeRegistrationString(key)}=${value}`
					: `${percentEncodeRegistrationString(key)}=${percentEncodeRegistrationString(value)}`
			)
			.join('&')
	}
}

const addCommonParams = (builder: RegistrationRequestBuilder, common: NativeAndroidRegistrationCommon): void => {
	const registrationType = common.registrationType
	if (registrationType !== undefined && registrationType !== 0 && registrationType !== 1) {
		throw new Error('native_android registration: registrationType must be undefined, 0 or 1')
	}

	// A09 gates A0S on `userType != WA_TWO_FA_CONTACT_POINT`, so cc/in are
	// written for the primary flow (userType=null) and dropped for type 1.
	if (registrationType !== 1) {
		builder.requiredString('cc', common.countryCallingCode)
		builder.requiredString('in', common.nationalNumber)
	}

	// A0T (lg, lc, fdid, expid). The APK never writes `platform` on any
	// registration request: KotlinRegistrationBridge A0S/A0T/A0U/A0R/A0V and
	// the FMA additionalParams map helpers (A0N..A0Z) contain no such key; the
	// literal only appears in payments/pathfinder/analytics classes. `smba` is
	// the User-Agent token (device-attestation) and the creds.platform field
	// (auth), not a body param. A live capture with `platform` returned
	// `blocked`; the same body without it returned `sent`.
	builder.requiredString('lg', common.language)
	builder.requiredString('lc', common.country)
	builder.requiredString('fdid', common.fingerprintDeviceId)
	builder.uuid('expid', common.expirationId)

	// A0U
	builder.uuid('access_session_id', common.accessSessionId)
	builder.requiredPercentEncoded('id', common.identityId)
	builder.requiredPercentEncoded('backup_token', common.backupToken)
}

// A0R is called late in every official request, after endpoint-specific fields
// such as token/method/context and advertising_id. `A02` (login) and the
// `type` write both skip nulls: the primary flow sends neither.
const addLoginAndType = (builder: RegistrationRequestBuilder, common: NativeAndroidRegistrationCommon): void => {
	builder.optionalString('login', common.login)
	if (common.registrationType !== undefined) builder.setRaw('type', String(common.registrationType))
}

export const addKeyBundle = (builder: RegistrationRequestBuilder, bundle: NativeAndroidRegistrationKeyBundle): void => {
	builder.requiredBase64('authkey', bundle.authkey)
	builder.requiredBase64('e_ident', bundle.e_ident)
	builder.requiredBase64('e_keytype', bundle.e_keytype)
	builder.requiredBase64('e_regid', bundle.e_regid)
	builder.requiredBase64('e_skey_id', bundle.e_skey_id)
	builder.requiredBase64('e_skey_val', bundle.e_skey_val)
	builder.requiredBase64('e_skey_sig', bundle.e_skey_sig)
}

/**
 * Environment fields that are attestation artifacts (the Play Integrity legs),
 * not device telemetry. Each one is only meaningful when minted by the official
 * application: a Play Integrity token declares the package that requested it
 * and an AndroidKeyStore attestation extension declares the package holding the
 * key. Artifacts naming any other package make the registration server answer
 * the app-identity block ("Baixe o app oficial"), while an absent artifact has
 * nothing to validate — the official serializer omits the map entries its
 * attestor never produced, and the whalibmob reference registers with every one
 * of these fields absent.
 *
 * `gpia` correction (2026-10-11 wire experiment, see the flow's
 * `gpiaMaterial`): the block is keyed on the `gpia` VALUE, not on the attestor
 * package. The official APK's `gpia` is a wamsys blob minted by `JniBridge`
 * (399-char base64url, protobuf `field1(231B) field3(63B)`, no dots) and that
 * exact shape is what the server accepts; the Play Integrity Standard JWS
 * (558 chars, dotted) or a missing `gpia` both answer the block even when the
 * Keystore `&H=`/`Authorization` of the same request name another package. So
 * `gpia` is dropped here as a foreign artifact UNLESS the caller replays the
 * official blob via `gpiaMaterial`.
 */
export const NATIVE_ANDROID_REGISTRATION_ATTESTATION_ENV_KEYS: ReadonlyArray<
	keyof NativeAndroidRequestCodeEnvironment
> = ['gpia', '_gg', '_gi', '_gp', '_ge', '_ga']

/**
 * Drops the attestation artifacts from an environment map for the unattested
 * registration profile. Telemetry (mcc/mnc/sim/ram/pid/…) is preserved as
 * collected; the caller's map is never mutated.
 */
export const sanitizeNativeAndroidRegistrationEnvironment = (
	environment: NativeAndroidRequestCodeEnvironment | undefined
): NativeAndroidRequestCodeEnvironment | undefined => {
	if (!environment) return undefined
	const sanitized: NativeAndroidRequestCodeEnvironment = { ...environment }
	for (const key of NATIVE_ANDROID_REGISTRATION_ATTESTATION_ENV_KEYS) {
		delete sanitized[key]
	}

	return sanitized
}

/**
 * Writes one runtime environment field at its observed position in the W4B
 * 2.26.36.72 /v2/code wire. Undefined means the APK did not produce the value;
 * it never falls back to a fabricated default.
 */
const addEnvironmentField = (
	builder: RegistrationRequestBuilder,
	environment: NativeAndroidRequestCodeEnvironment,
	key: keyof NativeAndroidRequestCodeEnvironment
): void => {
	const value = environment[key]
	if (value === undefined || value === null) return
	// The APK wire serializer omits empty CJT entries: the 2026-09-21
	// 17:59:59Z official /v2/code capture has no `_gs=`, `_ga=`, `aid=`,
	// `_gp=` or `_ge=` even though the CJT map carries those keys.
	if (typeof value === 'string' && value.length === 0) return
	if (value instanceof Uint8Array) {
		// Raw blob bytes are encoded exactly once and marked pre-encoded so
		// toString() never re-encodes them.
		if (value.byteLength === 0) return
		builder.requiredPercentEncoded(key, value)
	} else if (typeof value === 'number') builder.setRaw(key, String(value))
	else if (typeof value === 'boolean') builder.setRaw(key, String(value))
	else builder.setRaw(key, value)
}

export type NativeAndroidPreflightInput = {
	environment?: NativeAndroidRequestCodeEnvironment
	advertisingId?: string
	/**
	 * `/v2/exist` client_metrics override. The APK builds this map with a
	 * different producer than /v2/code (observed `{"GMSVersion":263234032}`
	 * against /v2/code's `{"attempts":N,...}`), so the pre-flight carries its
	 * own value instead of reusing the code environment entry.
	 */
	clientMetrics?: string
}

/**
 * `/v2/reg_onboard_abprop` — the onboarding announce the APK sends before any
 * number work (captured 2026-09-24T14:42:01Z, 14 fields, 611B on the wire).
 * The body is the wamsys "common" map: identity keys plus the locale pair, in
 * the exact native order (rc first, `in` last). No `platform`, no `login`.
 */
export const buildNativeAndroidRegOnboardAbpropRequest = (
	common: NativeAndroidRegistrationCommon,
	input?: NativeAndroidPreflightInput
): NativeAndroidRegistrationRequest => {
	const builder = new RegistrationRequestBuilder()
	const environment = input?.environment ?? {}
	// The native map initializes `rc` unconditionally (observed `rc=0` even on
	// captures whose CJT map carried no rc entry).
	builder.setRaw('rc', String(environment.rc ?? 0))
	builder.requiredBase64('e_skey_sig', common.keyBundle.e_skey_sig)
	builder.uuid('expid', common.expirationId)
	builder.requiredBase64('e_skey_id', common.keyBundle.e_skey_id)
	builder.requiredString('cc', common.countryCallingCode)
	builder.requiredBase64('e_ident', common.keyBundle.e_ident)
	builder.requiredBase64('e_skey_val', common.keyBundle.e_skey_val)
	builder.requiredBase64('e_regid', common.keyBundle.e_regid)
	builder.requiredBase64('e_keytype', common.keyBundle.e_keytype)
	builder.requiredBase64('authkey', common.keyBundle.authkey)
	builder.requiredString('fdid', common.fingerprintDeviceId)
	builder.requiredString('lc', common.country)
	builder.requiredString('lg', common.language)
	builder.requiredString('in', common.nationalNumber)
	// Captura ao vivo (w4b 2.26.45.4, native WaMsysRequest:1, 2026-11-14): NENHUMA
	// rota de registro carrega `platform`/`release_channel` — nem selado no ENC,
	// nem plaintext. O corpo é só o envelope `ENC=`(+`H=`). Enviar `platform` faz
	// o servidor responder `blocked`/`bad_param`. (O append plaintext que existia
	// no native-client foi removido — ver D1.)

	return { endpoint: '/v2/reg_onboard_abprop', body: builder.toString(), registrationType: common.registrationType }
}

/**
 * `/v2/exist` — the device onboarding check the APK sends after abprop and
 * before /v2/code (captured 2026-09-24T14:42:03Z, 37 fields, 6630B on the
 * wire). The wire body carries NO `token`, but since 2026-10-08 the live
 * server also demands `in` (missing_param) and the full e_* key bundle —
 * the capture predates that tightening. Field order is the observed wire
 * order (advertising_id first, offline_ab last).
 */
export const buildNativeAndroidExistRequest = (
	common: NativeAndroidRegistrationCommon,
	input?: NativeAndroidPreflightInput
): NativeAndroidRegistrationRequest => {
	const builder = new RegistrationRequestBuilder()
	const environment = input?.environment ?? {}
	builder.optionalString('advertising_id', input?.advertisingId)
	builder.requiredPercentEncoded('backup_token', common.backupToken)
	addEnvironmentField(builder, environment, 'recaptcha')
	builder.requiredString('lg', common.language)
	addEnvironmentField(builder, environment, 'language_selector_time_spent')
	addEnvironmentField(builder, environment, 'rc')
	addEnvironmentField(builder, environment, 'airplane_mode_type')
	builder.requiredPercentEncoded('id', common.identityId)
	addEnvironmentField(builder, environment, '_gs')
	addEnvironmentField(builder, environment, 'pid')
	addEnvironmentField(builder, environment, 'push_token')
	addEnvironmentField(builder, environment, 'backup_token_error')
	addEnvironmentField(builder, environment, 'device_ram')
	addEnvironmentField(builder, environment, 'db')
	addEnvironmentField(builder, environment, 'cellular_strength')
	addEnvironmentField(builder, environment, 'gpia')
	addEnvironmentField(builder, environment, 'hasinrc')
	addEnvironmentField(builder, environment, 'read_phone_permission_granted')
	addEnvironmentField(builder, environment, '_gg')
	addEnvironmentField(builder, environment, 'is_foa_fdid_app_installed')
	addEnvironmentField(builder, environment, 'aid')
	addEnvironmentField(builder, environment, '_ge')
	addEnvironmentField(builder, environment, 'feo2_query_status')
	addEnvironmentField(builder, environment, 'language_selector_clicked_count')
	addEnvironmentField(builder, environment, 'network_operator_name')
	addEnvironmentField(builder, environment, 'mistyped')
	addEnvironmentField(builder, environment, 'roaming_type')
	addEnvironmentField(builder, environment, 'device_name')
	builder.requiredString('cc', common.countryCallingCode)
	// O servidor vivo de 2026-10-08 exige `in` também no exist
	// (missing_param: `in` logo após o pacote e_* completo entrar);
	// colado ao `cc` como no /v2/code. A captura de 2026-09-24 não
	// levava — o schema apertou depois, e o fio vivo é a referência.
	builder.requiredString('in', common.nationalNumber)
	addEnvironmentField(builder, environment, 'simnum')
	if (input?.clientMetrics !== undefined) builder.setRaw('client_metrics', input.clientMetrics)
	else addEnvironmentField(builder, environment, 'client_metrics')
	// O servidor de 2026-10-08 exige o pacote e_* COMPLETO no exist
	// (missing_param: e_skey_sig e depois e_skey_val, observado pelo
	// caminho oficial do APK); a captura de 2026-09-24 mandava só
	// e_skey_id — o schema apertou depois, e o fio vivo é a referência.
	addKeyBundle(builder, common.keyBundle)
	addEnvironmentField(builder, environment, '_gi')
	builder.requiredString('fdid', common.fingerprintDeviceId)
	addEnvironmentField(builder, environment, 'sim_state')
	addEnvironmentField(builder, environment, 'network_radio_type')
	addEnvironmentField(builder, environment, 'offline_ab')

	return { endpoint: '/v2/exist', body: builder.toString(), registrationType: common.registrationType }
}

export const buildNativeAndroidRequestCodeRequest = (
	common: NativeAndroidRegistrationCommon,
	input: NativeAndroidRequestCodeInput
): NativeAndroidRegistrationRequest => {
	const VALID_CODE_METHODS: ReadonlySet<string> = new Set([
		'sms',
		'voice',
		'flash',
		'wa_old',
		'email_otp',
		'send_sms',
		'silent_auth'
	])
	if (!VALID_CODE_METHODS.has(input.method)) {
		throw new Error(
			'native_android registration: method must be one of sms, voice, flash, wa_old, email_otp, send_sms, silent_auth'
		)
	}

	// Field order from the official /v2/code wire captures (2026-09-21 thin
	// body and the 2026-09-24 48-field body that the server answered with
	// `status: ok` seventeen times). The CJT map holds 46 entries; the APK
	// serializer omits empty map values, so absent runtime fields stay absent.
	// This endpoint does not send `lc` and never sends `platform` (absent from
	// every official capture; only payments/pathfinder classes write it).
	const builder = new RegistrationRequestBuilder()
	const environment: NativeAndroidRequestCodeEnvironment = { ...(input.environment ?? {}) }
	// Flash-call coupling (AbstractC31129Dhz prefs `pref_prefer_sms_over_flash`,
	// `pref_flash_call_call_log_permission_granted`,
	// `pref_flash_call_manage_call_permission_granted`): `method=flash` is
	// MOBILE-only and requires preferring flash over SMS plus both call
	// permissions granted so the client can read the caller-id flash call.
	// Landline (`voice`) needs none of this. The official serializer reports the
	// REAL grant checks (GBM.A02: `pref_flash_call_manage_call_permission_granted`
	// = A0B() ? 1 : 0, `pref_flash_call_call_log_permission_granted` = A0A() ? 1
	// : 0), so the caller must pass the true device state — synthesizing
	// `granted` here would invent hardware state on the wire (audit A03/A04).
	// `registrationType === 1` never serializes this trio (A09 gate below), so
	// it is exempt from the check.
	const isFlashMethod = input.method === 'flash'
	const manageCallPermission = input.manageCallPermission
	const callLogPermission = input.callLogPermission
	if (isFlashMethod && common.registrationType !== 1) {
		if (manageCallPermission !== 1 || callLogPermission !== 1 || environment.prefer_sms_over_flash !== false) {
			throw new Error(
				'native_android registration: method=flash requires the real flash-call trio (manage_call_permission=1, call_log_permission=1, prefer_sms_over_flash=false)'
			)
		}
	}

	addEnvironmentField(builder, environment, '_gs')
	addEnvironmentField(builder, environment, 'sim_mnc')
	builder.requiredPercentEncoded('id', common.identityId)
	addEnvironmentField(builder, environment, 'recaptcha')
	addEnvironmentField(builder, environment, 'device_ram')
	addEnvironmentField(builder, environment, 'db')
	addEnvironmentField(builder, environment, 'hasav')
	builder.requiredString('lg', common.language)
	addEnvironmentField(builder, environment, 'rc')
	addEnvironmentField(builder, environment, 'pid')
	addEnvironmentField(builder, environment, 'cellular_strength')
	addEnvironmentField(builder, environment, 'gpia')
	addEnvironmentField(builder, environment, 'hasinrc')
	addEnvironmentField(builder, environment, 'roaming_type')
	addEnvironmentField(builder, environment, 'mistyped')
	builder.optionalString('login', common.login)
	if (common.registrationType !== undefined) builder.setRaw('type', String(common.registrationType))

	builder.optionalString('advertising_id', input.advertisingId)
	builder.requiredPercentEncoded('backup_token', common.backupToken)
	addEnvironmentField(builder, environment, 'aid')
	addEnvironmentField(builder, environment, 'mnc')
	addEnvironmentField(builder, environment, 'airplane_mode_type')
	addEnvironmentField(builder, environment, 'mcc')
	addEnvironmentField(builder, environment, '_gp')
	addEnvironmentField(builder, environment, '_gg')
	addEnvironmentField(builder, environment, '_ge')
	addEnvironmentField(builder, environment, 'prefer_sms_over_flash')
	addEnvironmentField(builder, environment, 'sim_type')
	builder.requiredBase64('e_ident', common.keyBundle.e_ident)
	builder.requiredBase64('e_skey_sig', common.keyBundle.e_skey_sig)
	addEnvironmentField(builder, environment, 'sim_mcc')
	addEnvironmentField(builder, environment, 'simnum')
	// A09 writes cc/in only when userType != WA_TWO_FA_CONTACT_POINT. The
	// official wire interleaves them with token: simnum, cc, token, in, expid.
	if (common.registrationType !== 1) builder.requiredString('cc', common.countryCallingCode)
	builder.requiredString('token', input.token)
	if (common.registrationType !== 1) builder.requiredString('in', common.nationalNumber)
	builder.uuid('expid', common.expirationId)
	addEnvironmentField(builder, environment, 'client_metrics')
	addEnvironmentField(builder, environment, '_gi')
	builder.requiredBase64('e_skey_id', common.keyBundle.e_skey_id)
	addEnvironmentField(builder, environment, 'education_screen_displayed')
	builder.requiredBase64('authkey', common.keyBundle.authkey)
	builder.requiredBase64('e_skey_val', common.keyBundle.e_skey_val)
	builder.requiredBase64('e_regid', common.keyBundle.e_regid)
	addEnvironmentField(builder, environment, 'network_radio_type')
	builder.requiredString('method', input.method)
	builder.optionalString('context', input.context)
	// A09 gates these on userType != WA_TWO_FA_CONTACT_POINT; each write skips
	// null/-1 values, the fresh-install default.
	if (common.registrationType !== 1) {
		builder.booleanOrSkip('clicked_education_link', input.clickedEducationLink)
		builder.booleanOrSkip('manage_call_permission', manageCallPermission)
		builder.booleanOrSkip('call_log_permission', callLogPermission)
		builder.base64('client_start_message', input.clientStartMessage)
	}

	builder.requiredBase64('e_keytype', common.keyBundle.e_keytype)
	addEnvironmentField(builder, environment, 'feo2_query_status')
	// `reason=` é serializado mesmo vazio no corpo oficial de 48 campos — não
	// passa pela regra de omitir entradas vazias do mapa CJT.
	builder.setRaw('reason', environment.reason ?? '')
	builder.requiredString('fdid', common.fingerprintDeviceId)
	// `_ga` closes the official 48-field body, after fdid.
	addEnvironmentField(builder, environment, '_ga')

	return { endpoint: '/v2/code', body: builder.toString(), registrationType: common.registrationType }
}

export const buildNativeAndroidRegisterRequest = (
	common: NativeAndroidRegistrationCommon,
	input: NativeAndroidRegisterInput
): NativeAndroidRegistrationRequest => {
	// Field set/order from the live NATIVE /v2/register capture (w4b 2.26.45.4,
	// WaMsysRequest:1, 2026-11-14: 50 fields, status:ok → cert+lid). The native
	// register is NOT the lean key-only body the Kotlin path sends — it carries
	// the same anti-abuse signals as /v2/code: `gpia`, the full WASafe envelope
	// (`_gs/_gg/_gp/_gi/_ge/_ga`) and the device fingerprint. The APK serializer
	// omits empty map values, so runtime fields the caller does not supply stay
	// absent. Order is the observed wire order (code first, lc last); it has no
	// server-side meaning (the body decrypts to a map) but is kept for fidelity.
	const builder = new RegistrationRequestBuilder()
	const environment: NativeAndroidRequestCodeEnvironment = { ...(input.environment ?? {}) }
	builder.requiredString('code', input.code)
	builder.optionalString('advertising_id', input.advertisingId)
	builder.requiredPercentEncoded('backup_token', common.backupToken)
	addEnvironmentField(builder, environment, '_gs')
	addEnvironmentField(builder, environment, 'sim_mnc')
	builder.requiredPercentEncoded('id', common.identityId)
	addEnvironmentField(builder, environment, 'device_ram')
	addEnvironmentField(builder, environment, 'db')
	addEnvironmentField(builder, environment, '_gg')
	addEnvironmentField(builder, environment, 'sim_operator_name')
	addEnvironmentField(builder, environment, 'passkey_login_status')
	builder.requiredString('lg', common.language)
	addEnvironmentField(builder, environment, 'rc')
	addEnvironmentField(builder, environment, 'vname')
	addEnvironmentField(builder, environment, 'network_radio_type')
	addEnvironmentField(builder, environment, 'pid')
	addEnvironmentField(builder, environment, '_ge')
	addEnvironmentField(builder, environment, 'gpia')
	addEnvironmentField(builder, environment, 'cellular_strength')
	addEnvironmentField(builder, environment, 'network_operator_name')
	addEnvironmentField(builder, environment, 'mcc')
	addEnvironmentField(builder, environment, '_gp')
	addEnvironmentField(builder, environment, 'mnc')
	builder.requiredBase64('e_skey_id', common.keyBundle.e_skey_id)
	addEnvironmentField(builder, environment, 'first_api_level')
	addEnvironmentField(builder, environment, 'entered')
	addEnvironmentField(builder, environment, 'hasinrc')
	addEnvironmentField(builder, environment, 'aid')
	builder.uuid('access_session_id', common.accessSessionId)
	addEnvironmentField(builder, environment, 'sim_mcc')
	addEnvironmentField(builder, environment, 'roaming_type')
	addEnvironmentField(builder, environment, 'mistyped')
	addEnvironmentField(builder, environment, 'airplane_mode_type')
	addEnvironmentField(builder, environment, 'has_play_store')
	addEnvironmentField(builder, environment, 'sim_type')
	builder.requiredBase64('e_ident', common.keyBundle.e_ident)
	builder.requiredBase64('e_skey_sig', common.keyBundle.e_skey_sig)
	// A09 writes cc/in only when userType != WA_TWO_FA_CONTACT_POINT.
	if (common.registrationType !== 1) builder.requiredString('in', common.nationalNumber)
	builder.uuid('expid', common.expirationId)
	addEnvironmentField(builder, environment, 'simnum')
	if (common.registrationType !== 1) builder.requiredString('cc', common.countryCallingCode)
	builder.requiredBase64('e_skey_val', common.keyBundle.e_skey_val)
	builder.requiredBase64('authkey', common.keyBundle.authkey)
	builder.requiredBase64('e_keytype', common.keyBundle.e_keytype)
	builder.requiredBase64('e_regid', common.keyBundle.e_regid)
	addEnvironmentField(builder, environment, '_gi')
	addEnvironmentField(builder, environment, 'client_metrics')
	builder.requiredString('fdid', common.fingerprintDeviceId)
	addEnvironmentField(builder, environment, '_ga')
	builder.requiredString('lc', common.country)
	// auth_response/context/method/login/type: 2FA/challenge echo and type-1
	// contact-point fields. Absent from the no-2FA primary capture; serialized
	// only when the caller supplies them (each write skips undefined/null).
	builder.base64('auth_response', input.authResponse)
	builder.optionalString('context', input.context)
	builder.optionalString('method', input.method)
	addLoginAndType(builder, common)

	return { endpoint: '/v2/register', body: builder.toString(), registrationType: common.registrationType }
}

export const buildNativeAndroidSecurityRequest = (
	common: NativeAndroidRegistrationCommon,
	input: NativeAndroidSecurityInput
): NativeAndroidRegistrationRequest => {
	const builder = new RegistrationRequestBuilder()
	addCommonParams(builder, common)
	builder.requiredString('code', input.code)
	builder.optionalString('reset', input.reset)
	builder.base64('wipe_token', input.wipeToken)
	builder.optionalString('advertising_id', input.advertisingId)
	addLoginAndType(builder, common)
	addKeyBundle(builder, common.keyBundle)

	return { endpoint: '/v2/security', body: builder.toString(), registrationType: common.registrationType }
}

export const buildNativeAndroidConsentRequest = (
	common: NativeAndroidRegistrationCommon,
	input: NativeAndroidConsentInput
): NativeAndroidRegistrationRequest => {
	const builder = new RegistrationRequestBuilder()
	addCommonParams(builder, common)
	builder.optionalString('dob', input.dateOfBirth)
	builder.optionalString('security_code', input.securityCode)
	builder.optionalString('advertising_id', input.advertisingId)
	builder.requiredString('context', input.context ?? '')
	if (input.supportsPaa) builder.requiredString('supports_paa', '1')
	addLoginAndType(builder, common)
	addKeyBundle(builder, common.keyBundle)

	return { endpoint: '/v2/consent', body: builder.toString(), registrationType: common.registrationType }
}

export const buildNativeAndroidDeviceConfirmRequest = (
	common: NativeAndroidRegistrationCommon,
	input: NativeAndroidDeviceConfirmInput
): NativeAndroidRegistrationRequest => {
	const builder = new RegistrationRequestBuilder()
	addCommonParams(builder, common)
	builder.requiredString('token', input.token)
	builder.optionalString('advertising_id', input.advertisingId)
	addLoginAndType(builder, common)
	addKeyBundle(builder, common.keyBundle)

	return { endpoint: '/v2/device_confirm', body: builder.toString(), registrationType: common.registrationType }
}

export const buildNativeAndroidAutoconfRequest = (
	common: NativeAndroidRegistrationCommon,
	input: NativeAndroidAutoconfInput
): NativeAndroidRegistrationRequest => {
	const builder = new RegistrationRequestBuilder()
	addCommonParams(builder, common)
	builder.requiredString('consent', input.consent)
	builder.base64('client_capabilities', input.clientCapabilities)
	addKeyBundle(builder, common.keyBundle)

	return { endpoint: '/v2/autoconf', body: builder.toString(), registrationType: common.registrationType }
}

export type NativeAndroidRequestSigningMaterial = {
	hmacKeyBase64: string
	encryptionKeyBase64: string
	ivBase64?: string
}

/**
 * Applies the two-stage body protection: HMAC first, then AES-256-GCM with a
 * 12-byte IV and a 16-byte tag. The bridge supplies transient native keys and
 * InfiniteAPI never persists this material.
 */
export const protectNativeAndroidRegistrationBody = (
	body: string,
	material: NativeAndroidRequestSigningMaterial
): string => {
	const hmacKey = Buffer.from(material.hmacKeyBase64, 'base64')
	const encryptionKey = Buffer.from(material.encryptionKeyBase64, 'base64')
	const iv = material.ivBase64 === undefined ? randomBytes(12) : Buffer.from(material.ivBase64, 'base64')
	if (hmacKey.byteLength < 16) throw new Error('native_android registration: HMAC key is too short')
	if (encryptionKey.byteLength !== 32) throw new Error('native_android registration: AES key must be 32 bytes')
	if (iv.byteLength !== 12) throw new Error('native_android registration: AES-GCM IV must be 12 bytes')

	const bodyBytes = Buffer.from(body, 'utf8')
	const mac = createHmac('sha256', hmacKey).update(bodyBytes).digest()
	const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv)
	const encrypted = Buffer.concat([cipher.update(Buffer.concat([mac, bodyBytes])), cipher.final(), cipher.getAuthTag()])
	return Buffer.concat([iv, encrypted]).toString('base64')
}
