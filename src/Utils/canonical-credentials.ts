/**
 * Canonical (Meta) user credentials for companion devices — the zero-touch
 * `flow_id` supply chain.
 *
 * ╭──────────────────────────────────────────────────────────────────────╮
 * │ OFFICIAL LIFECYCLE (W4B 2.26.36.72 / 2.26.38.10 decompiled):        │
 * │                                                                      │
 * │ 1. PAIR-SUCCESS BOX — C1QV (msg.what 243) parses the                 │
 * │    `pair-success` node children `device-identity`, `device`,         │
 * │    `client-props`, `platform` AND `encryption-metadata`. The latter  │
 * │    carries RAW byte children (no base64 — same as device-identity):  │
 * │    `encrypted_key`, `nonce`, `encrypted_data`, `auth_tag`.           │
 * │                                                                      │
 * │ 2. KEY DERIVATION — CTE.A01:                                         │
 * │    key = HKDF-SHA256(ikm  = A0K = advSecretKey (QR field 4),        │
 * │                      salt = noiseKey.public,                        │
 * │                      info = "Canonical Ent Companion Nonce Encrypt",│
 * │                      len  = 32)  — C1PB.A02 = RFC 5869              │
 * │    AES-256-GCM decrypt of `encrypted_data || auth_tag`              │
 * │    with IV = `nonce` (C40517HqT.A01; box field map:                 │
 * │    A01=key A00=data A03=tag A02=nonce — C39844Hcy ctor).            │
 * │    Plaintext: {"nonce"?, "access_token"?, "fbid"?, "device_id"?}.   │
 * │    → onCredentialsReceived(accessToken, lid, nonce, deviceId, fbid) │
 * │                                                                      │
 * │ 3. TOKEN EXCHANGE — when the box has no access_token:                │
 * │    a. REST (CanonicalUserApiTokenClient/exchangeNonceForAccessToken):│
 * │       POST https://www.whatsapp.com/v1/auth/canonical/token/        │
 * │       form-urlencoded: nonce & user_id & device_id &                │
 * │       client_pub_key (URL-encoded SPKI PEM of an ephemeral          │
 * │       RSA-2048 keypair). Response {status, encrypted_payload}:      │
 * │       {key,data,tag,nonce} base64 hybrid box →                      │
 * │       RSA/ECB/OAEPPadding (OAEP-SHA1) on `key` → AES key →         │
 * │       AES-GCM decrypt of data||tag with IV=nonce (C40517HqT.A07).   │
 * │    b. MEX trade (CompanionCanonicalUserAccessTokenJob):             │
 * │       WWWTradeNonceForAccessTokens, docId 24184092467936760,        │
 * │       schema "whatsapp-android-mex"; vars {input: {nonce?          │
 * │       (OMITTED in server_cache mode), client_pub_key: base64(PEM), │
 * │       request_id: UUID, registration_trace_id}} — everything is    │
 * │       nested under the GraphQL `$input` key (AbstractC202548t5.A0v │
 * │       → A0B(callInput, "input")); response                        │
 * │       xwa2_ent_trade_canonical_nonce_for_access_tokens.             │
 * │       encrypted_access_tokens = same hybrid box. Error codes:       │
 * │       482 invalid nonce (ask primary again), 484 no cached nonce    │
 * │       → BOTH fall back to the XMPP peer-data nonce flow below.      │
 * │                                                                      │
 * │ 4. XMPP PEER-DATA FALLBACK (CompanionCanonicalUserNonceManager —    │
 * │    the 482/484 path). Companion relays a protobuf                   │
 * │    `PeerDataOperationRequestMessage{type: 9,                        │
 * │    companionCanonicalUserNonceFetchRequest{registrationTraceId}}`   │
 * │    to its own JID (category="peer", push_priority="high",           │
 * │    meta appdata=default; SendPeerMessageJob maps type 9 → "high").  │
 * │    The PRIMARY device runs MEX WWWGetNonceForCompanionDevice        │
 * │    (docId 24635485196143064) and answers with                      │
 * │    `peerDataOperationRequestResponseMessage{type: 9, stanzaId,      │
 * │    peerDataOperationResult: [{companionCanonicalUserNonce-          │
 * │    FetchRequestResponse: {nonce, waFbid, forceRefresh}}]}`          │
 * │    (wire types: request=70 peer_data_operation_request,             │
 * │    response=120 companion_canonical_ent_nonce_fetch). The nonce is  │
 * │    then traded over MEX as in 3b (official labels the source        │
 * │    "xmpp" when the nonce is non-empty vs "server_cache").           │
 * │                                                                      │
 * │ 5. The access_token feeds `create_flow` (see Utils/flow-create.ts)  │
 * │    which mints the account-scoped `flow_id` with NO user action.    │
 * ╰──────────────────────────────────────────────────────────────────────╯
 */

import {
	constants as cryptoConstants,
	createDecipheriv,
	type DecipherGCM,
	generateKeyPairSync,
	hkdfSync,
	type KeyObject,
	privateDecrypt,
	randomUUID
} from 'crypto'
import { proto } from '../../WAProto/index.js'
import type { CanonicalCredential } from '../Types/Auth'
import type { BinaryNode } from '../WABinary'
import { getBinaryNodeChild } from '../WABinary'

/** HKDF info string — CTE.A00 (literal in the official app). */
export const CANONICAL_ENT_NONCE_INFO = 'Canonical Ent Companion Nonce Encrypt'

/** MEX `WWWTradeNonceForAccessTokens` (whatsapp-android-mex). */
export const TRADE_NONCE_QUERY_ID = '24184092467936760'
export const TRADE_NONCE_DATA_PATH = 'xwa2_ent_trade_canonical_nonce_for_access_tokens'

/** MEX `WWWGetNonceForCompanionDevice` — XMPP-fallback path, not wired (see header). */
export const GET_NONCE_FOR_COMPANION_QUERY_ID = '24635485196143064'

/** REST nonce→token exchange endpoint (CanonicalUserApiTokenClient). */
export const REST_TOKEN_EXCHANGE_URL = 'https://www.whatsapp.com/v1/auth/canonical/token/'

/** The four RAW byte children of the pair-success `encryption-metadata` node. */
export type PairSuccessCredentialBox = {
	encryptedKey: Buffer
	nonce: Buffer
	encryptedData: Buffer
	authTag: Buffer
}

/** `{key, data, tag, nonce}` hybrid box as returned by the trade/REST responses. */
export type HybridTokenBox = {
	key: Buffer
	data: Buffer
	tag: Buffer
	nonce: Buffer
}

/**
 * Derives the AES-256-GCM key for the pair-success credential box —
 * HKDF-SHA256(advSecretKey, salt=noiseKeyPub, info=Canonical Ent…, 32).
 * `advSecretKeyB64` is the QR field 4 (`creds.advSecretKey`);
 * `noiseKeyPub` is the raw X25519 public (`creds.noiseKey.public`).
 */
export const deriveCanonicalNonceKey = (advSecretKeyB64: string, noiseKeyPub: Uint8Array): Buffer =>
	Buffer.from(
		hkdfSync(
			'sha256',
			Buffer.from(advSecretKeyB64, 'base64'),
			Buffer.from(noiseKeyPub),
			Buffer.from(CANONICAL_ENT_NONCE_INFO, 'utf-8'),
			32
		)
	)

const nodeContentBytes = (node: BinaryNode | undefined): Buffer | null => {
	const content = node?.content
	if (Buffer.isBuffer(content)) {
		// raw byte children — same transport as `device-identity` content
		return content
	}

	if (typeof content === 'string') {
		return Buffer.from(content, 'base64')
	}

	return null
}

/**
 * Parses the pair-success `encryption-metadata` node. Children carry RAW
 * bytes (C1QV reads `child.A01` byte[] directly, no base64). Returns null
 * when any of the four fields is missing — the caller keeps pairing alive
 * without the credential (this path must never break pairing).
 */
export const parseEncryptionMetadataNode = (node: BinaryNode): PairSuccessCredentialBox | null => {
	const encryptedKey = nodeContentBytes(getBinaryNodeChild(node, 'encrypted_key'))
	const nonce = nodeContentBytes(getBinaryNodeChild(node, 'nonce'))
	const encryptedData = nodeContentBytes(getBinaryNodeChild(node, 'encrypted_data'))
	const authTag = nodeContentBytes(getBinaryNodeChild(node, 'auth_tag'))
	if (!encryptedKey?.length || !nonce?.length || !encryptedData?.length || !authTag?.length) {
		return null
	}

	return { encryptedKey, nonce, encryptedData, authTag }
}

/** Extracts an exact integer field from raw JSON text (avoids float precision loss on fbid). */
const extractJsonLong = (text: string, field: string): string | undefined => {
	const match = text.match(new RegExp(`"${field}"\\s*:\\s*"?(\\d+)"?`))
	return match?.[1]
}

/**
 * Parses the decrypted credential plaintext. The pair-success box and the
 * REST response are flat `{access_token, fbid, ...}`; the MEX trade wraps
 * the same object as a JSON string under `data`. `fbid` is kept as a string
 * so 16+ digit ids survive JS number precision.
 */
export const parseCanonicalTokenPayload = (plaintext: string): CanonicalCredential => {
	const root = JSON.parse(plaintext) as Record<string, unknown>
	const nestedText = typeof root?.data === 'string' ? root.data : undefined
	const flat = (nestedText ? (JSON.parse(nestedText) as Record<string, unknown>) : root) ?? {}
	const longSource = nestedText ?? plaintext

	const accessToken = flat.access_token ?? root.access_token
	const nonce = flat.nonce ?? root.nonce
	const deviceIdRaw = flat.device_id ?? root.device_id
	const fbid = extractJsonLong(longSource, 'fbid') ?? extractJsonLong(plaintext, 'fbid')

	return {
		...(typeof accessToken === 'string' && accessToken.length ? { accessToken } : {}),
		...(typeof nonce === 'string' && nonce.length ? { nonce } : {}),
		...(fbid ? { fbid } : {}),
		...(typeof deviceIdRaw === 'number' ? { deviceId: deviceIdRaw } : {})
	}
}

/**
 * Decrypts the pair-success credential box:
 * HKDF key + AES-256-GCM(IV=nonce) over `encryptedData || authTag`
 * (C40517HqT.A01 field usage verified in C39844Hcy).
 */
export const decryptPairSuccessCredentials = (
	box: PairSuccessCredentialBox,
	advSecretKeyB64: string,
	noiseKeyPub: Uint8Array
): CanonicalCredential => {
	const key = deriveCanonicalNonceKey(advSecretKeyB64, noiseKeyPub)
	const decipher = createDecipheriv('aes-256-gcm', key, box.nonce)
	decipher.setAuthTag(box.authTag)
	const plaintext = Buffer.concat([decipher.update(box.encryptedData), decipher.final()]).toString('utf-8')
	return parseCanonicalTokenPayload(plaintext)
}

/** Ephemeral RSA-2048 keypair — NRJ.A02 (`KeyPairGenerator("RSA").initialize(2048)`). */
export const generateEphemeralRsaKeyPair = (): {
	privateKey: KeyObject
	publicKey: KeyObject
	publicKeyPem: string
} => {
	const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
	// The PEM body must be a single line — the official `Pmt.A01` builds it as
	// `Base64.encodeToString(getEncoded(), 2)` (NO_WRAP), and the MEX resolver
	// that parses `client_pub_key` rejects the multi-line body Node's
	// `export({ format: 'pem' })` produces (a strict base64 decode of the body
	// fails on the embedded newlines → GraphQL "Bad Request"). Match `Pmt.A01`
	// byte-for-byte so `base64(PEM)` is identical to the app's.
	const der = publicKey.export({ type: 'spki', format: 'der' })
	const publicKeyPem = `-----BEGIN PUBLIC KEY-----\n${der.toString('base64')}\n-----END PUBLIC KEY-----\n`
	return { privateKey, publicKey, publicKeyPem }
}

/**
 * Android `Base64.encodeToString(bytes, 0)` (DEFAULT): standard base64 wrapped
 * at 76 columns, lines joined by '\n', with a trailing '\n'. This is the exact
 * outer encoding of `client_pub_key` on the official trade wire
 * (`CompanionCanonicalUserAccessTokenJob`); `Buffer.toString('base64')` is the
 * unwrapped form and would be the last byte divergence vs the app.
 */
const androidBase64Default = (bytes: Buffer): string => {
	const lines = bytes.toString('base64').match(/.{1,76}/g)
	return lines?.length ? `${lines.join('\n')}\n` : ''
}

/**
 * MEX trade variables (CompanionCanonicalUserAccessTokenJob): EVERYTHING is
 * nested under the GraphQL `$input` key — `AbstractC202548t5.A0v(callInput,
 * call)` does `call.A00.A02().A0B(callInput, "input")`, so the wire is
 * `{"variables": {"input": {...}}}`. Sending the fields flat makes the MEX
 * resolver coerce `$input` to null and reject with GraphQL "Bad Request"
 * (error_code 400) even though the query id is recognized. Inside `input`,
 * `nonce` is OMITTED when empty — that is the "server_cache" mode where the
 * server resolves the nonce cached from the primary device. `client_pub_key`
 * is the PEM string's bytes base64-encoded with Android DEFAULT flags
 * (`Base64.encodeToString(A1a(pem), 0)` — 76-col '\n' wrap + trailing '\n').
 */
export const buildMexTradeVariables = (input: {
	nonce?: string
	publicKeyPem: string
	requestId?: string
	registrationTraceId?: string
}): Record<string, unknown> => {
	const callInput: Record<string, unknown> = {
		client_pub_key: androidBase64Default(Buffer.from(input.publicKeyPem, 'utf-8')),
		request_id: input.requestId ?? randomUUID(),
		// The official job sends `registration_trace_id` UNCONDITIONALLY
		// (`C35351hR.A01(callInput, strA01, "registration_trace_id")`), so
		// omitting it is a schema divergence. Always present; fall back to a
		// fresh UUID only when the caller has no stable per-registration id.
		registration_trace_id: input.registrationTraceId?.length ? input.registrationTraceId : randomUUID()
	}
	if (input.nonce?.length) {
		callInput.nonce = input.nonce
	}

	return { input: callInput }
}

/** Decodes the base64 `{key,data,tag,nonce}` fields of a hybrid box. */
export const parseHybridTokenBox = (raw: Record<string, string>): HybridTokenBox => {
	const { key, data, tag, nonce } = raw
	if (!key?.length || !data?.length || !tag?.length || !nonce?.length) {
		throw new Error('parseHybridTokenBox: incomplete box')
	}

	return {
		key: Buffer.from(key, 'base64'),
		data: Buffer.from(data, 'base64'),
		tag: Buffer.from(tag, 'base64'),
		nonce: Buffer.from(nonce, 'base64')
	}
}

/**
 * Decrypts a hybrid `{key,data,tag,nonce}` box (trade + REST responses):
 * RSA/ECB/OAEPPadding (OAEP-SHA1) on `key` with the ephemeral private key →
 * AES key → AES-GCM over `data || tag` with IV=`nonce` (C40517HqT.A07).
 */
export const decryptHybridTokenBox = (box: HybridTokenBox, privateKey: KeyObject): string => {
	const aesKey = privateDecrypt(
		{
			key: privateKey,
			padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING,
			oaepHash: 'sha1'
		},
		box.key
	)
	const decipher = createDecipheriv(`aes-${aesKey.length * 8}-gcm`, aesKey, box.nonce) as DecipherGCM
	decipher.setAuthTag(box.tag)
	return Buffer.concat([decipher.update(box.data), decipher.final()]).toString('utf-8')
}

/**
 * REST exchange body (CanonicalUserApiTokenClient): form-urlencoded with
 * the PEM public key URL-encoded (URLEncoder ≈ encodeURIComponent for the
 * PEM/nonce alphabet).
 */
export const buildRestExchangeBody = (input: {
	nonce: string
	userId: string | number
	deviceId: string | number
	publicKeyPem: string
}): string =>
	`nonce=${encodeURIComponent(input.nonce)}&user_id=${encodeURIComponent(String(input.userId))}` +
	`&device_id=${encodeURIComponent(String(input.deviceId))}&client_pub_key=${encodeURIComponent(input.publicKeyPem)}`

/**
 * Exchanges a canonical nonce for the user access token over REST.
 * Generates its own ephemeral RSA keypair per call (the server encrypts the
 * response to `client_pub_key`).
 */
export const exchangeNonceForAccessTokenRest = async (input: {
	nonce: string
	userId: string | number
	deviceId: string | number
	fetchImpl?: typeof fetch
}): Promise<CanonicalCredential> => {
	const fetchImpl = input.fetchImpl ?? fetch
	const { privateKey, publicKeyPem } = generateEphemeralRsaKeyPair()
	const body = buildRestExchangeBody({
		nonce: input.nonce,
		userId: input.userId,
		deviceId: input.deviceId,
		publicKeyPem
	})

	const res = await fetchImpl(REST_TOKEN_EXCHANGE_URL, {
		method: 'POST',
		headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
		body
	})
	if (!res.ok) {
		throw new Error(`exchangeNonceForAccessTokenRest: HTTP ${res.status}`)
	}

	const json = (await res.json()) as { status?: string; error?: string; encrypted_payload?: Record<string, string> }
	if (json.status !== 'success' || !json.encrypted_payload) {
		throw new Error(`exchangeNonceForAccessTokenRest: ${json.error ?? 'missing encrypted_payload'}`)
	}

	const plaintext = decryptHybridTokenBox(parseHybridTokenBox(json.encrypted_payload), privateKey)
	return parseCanonicalTokenPayload(plaintext)
}

/**
 * Trades a canonical nonce (or the server-cached one when `nonce` is empty)
 * for the user access token over MEX. The response's `encrypted_access_tokens`
 * is a hybrid box decrypted with the same ephemeral keypair sent as
 * `client_pub_key`.
 */
export const tradeNonceForAccessToken = async (input: {
	nonce?: string
	registrationTraceId?: string
	requestId?: string
	executeMexQuery: <T = Record<string, unknown>>(
		variables: Record<string, unknown>,
		queryId: string,
		dataPath: string
	) => Promise<T>
}): Promise<CanonicalCredential> => {
	const { privateKey, publicKeyPem } = generateEphemeralRsaKeyPair()
	// Resolve the trace id once so the value sent on the wire is the one carried
	// onto the resolved credential (stable per registration — official
	// `canonical_ent_registration_trace_id`), instead of being dropped.
	const registrationTraceId = input.registrationTraceId?.length ? input.registrationTraceId : randomUUID()
	const variables = buildMexTradeVariables({
		nonce: input.nonce,
		publicKeyPem,
		requestId: input.requestId,
		registrationTraceId
	})

	const result = await input.executeMexQuery<{ encrypted_access_tokens?: Record<string, string> }>(
		variables,
		TRADE_NONCE_QUERY_ID,
		TRADE_NONCE_DATA_PATH
	)
	const raw = result?.encrypted_access_tokens
	if (!raw?.key?.length) {
		throw new Error('tradeNonceForAccessToken: missing encrypted_access_tokens')
	}

	const plaintext = decryptHybridTokenBox(parseHybridTokenBox(raw), privateKey)
	return { ...parseCanonicalTokenPayload(plaintext), registrationTraceId }
}

// ─── XMPP peer-data nonce fallback (the official 482/484 path) ───────────────

/** What the primary device answers in `companionCanonicalUserNonceFetchRequestResponse`. */
export type PeerNoncePayload = {
	nonce: string
	fbid: string
	forceRefresh?: boolean
}

/** `sendPeerDataOperationMessage` from messages-send (relays to own JID, category=peer). */
export type PeerDataOperationSender = (
	message: proto.Message.IPeerDataOperationRequestMessage,
	opts?: { pushPriority?: string }
) => Promise<string> | string

/** SendPeerMessageJob maps requestType 9 → `push_priority="high"` (not high_force). */
export const PEER_NONCE_PUSH_PRIORITY = 'high'

/** How long the primary device gets to answer before the ladder moves on. */
export const PEER_NONCE_TIMEOUT_MS = 30_000

/**
 * Companion→primary request of type 9 (COMPANION_CANONICAL_USER_NONCE_FETCH):
 * `PeerDataOperationRequestMessage{peerDataOperationRequestType: 9,
 * companionCanonicalUserNonceFetchRequest: {registrationTraceId}}`. The JSON
 * `{"requestType":9,"identifierSet":[],"registrationTraceId":"…"}` seen in the
 * official DB is only its local persistence form — the wire is this protobuf,
 * relayed to the account's own JID with `category="peer"` / `meta appdata=default`.
 */
export const buildPeerNonceFetchRequest = (
	registrationTraceId?: string
): proto.Message.IPeerDataOperationRequestMessage => ({
	peerDataOperationRequestType: proto.Message.PeerDataOperationRequestType.COMPANION_CANONICAL_USER_NONCE_FETCH,
	companionCanonicalUserNonceFetchRequest: {
		registrationTraceId: registrationTraceId?.length ? registrationTraceId : randomUUID()
	}
})

/**
 * Parses one `peerDataOperationResult` entry of a
 * PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE. Mirrors the official parser
 * (C26512Bks): the response type must be 9 (when known) and both `nonce` and
 * `waFbid` must be non-empty.
 */
export const parsePeerNonceFetchResult = (
	result: proto.Message.PeerDataOperationRequestResponseMessage.IPeerDataOperationResult | null | undefined,
	responseType?: number | null
): PeerNoncePayload | null => {
	if (
		responseType !== undefined &&
		responseType !== null &&
		responseType !== proto.Message.PeerDataOperationRequestType.COMPANION_CANONICAL_USER_NONCE_FETCH
	) {
		return null
	}

	const response = result?.companionCanonicalUserNonceFetchRequestResponse
	if (!response) {
		return null
	}

	const { nonce, waFbid, forceRefresh } = response
	if (typeof nonce !== 'string' || !nonce.length) {
		return null
	}

	if (typeof waFbid !== 'string' || !waFbid.length) {
		return null
	}

	return { nonce, fbid: waFbid, forceRefresh: forceRefresh === true }
}

type PeerNonceWaiter = {
	resolve: (payload: PeerNoncePayload | null) => void
	timer: ReturnType<typeof setTimeout>
}

let peerNonceWaiter: PeerNonceWaiter | null = null
let peerNonceLateHandler: ((payload: PeerNoncePayload) => void) | null = null

/**
 * Registers default transport pieces for callers that don't hold a socket
 * reference (e.g. `createFlowForm` lazily re-resolving). Explicit per-call
 * transport values still win over these defaults.
 */
let registeredTransport: Partial<CanonicalCredentialTransport> = {}

export const registerCanonicalCredentialTransport = (partial: Partial<CanonicalCredentialTransport>): void => {
	registeredTransport = { ...registeredTransport, ...partial }
}

/**
 * Handles a nonce response that arrives when nobody is waiting (the request
 * timed out but the primary answered later): trade it in the background so the
 * NEXT create_flow call finds the access token already in creds.
 */
export const setPeerNonceLateHandler = (handler: ((payload: PeerNoncePayload) => void) | null): void => {
	peerNonceLateHandler = handler
}

/**
 * Called from the PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE handler when a
 * nonce arrives. Returns true when a live waiter consumed it; with no waiter
 * the payload goes to the late handler. Never throws.
 */
export const deliverPeerNonce = (payload: PeerNoncePayload): boolean => {
	const waiter = peerNonceWaiter
	if (waiter) {
		peerNonceWaiter = null
		clearTimeout(waiter.timer)
		waiter.resolve(payload)
		return true
	}

	try {
		peerNonceLateHandler?.(payload)
	} catch {
		// best-effort background trade — a broken handler must not break
		// message processing
	}

	return false
}

/** Resolves the current waiter with `null` (send failure / shutdown). */
export const cancelWaitForPeerNonce = (): void => {
	const waiter = peerNonceWaiter
	if (waiter) {
		peerNonceWaiter = null
		clearTimeout(waiter.timer)
		waiter.resolve(null)
	}
}

/**
 * Waits for the primary device's nonce response. Only one waiter at a time —
 * a concurrent request supersedes the previous one. Resolves `null` on timeout.
 */
export const waitForPeerNonce = (timeoutMs = PEER_NONCE_TIMEOUT_MS): Promise<PeerNoncePayload | null> =>
	new Promise(resolve => {
		cancelWaitForPeerNonce()
		const timer = setTimeout(() => {
			if (peerNonceWaiter?.timer === timer) {
				peerNonceWaiter = null
			}

			resolve(null)
		}, timeoutMs)
		timer.unref?.()
		peerNonceWaiter = { resolve, timer }
	})

/**
 * Full XMPP fallback round-trip: relay the type-9 peer-data request to the
 * account's primary device and wait for its nonce response. Returns `null`
 * when the primary does not answer in time or the send fails. Never throws.
 */
export const requestNonceViaPeerData = async (input: {
	sendPdo: PeerDataOperationSender
	registrationTraceId?: string
	timeoutMs?: number
}): Promise<PeerNoncePayload | null> => {
	const request = buildPeerNonceFetchRequest(input.registrationTraceId)
	const waiting = waitForPeerNonce(input.timeoutMs ?? PEER_NONCE_TIMEOUT_MS)
	try {
		await input.sendPdo(request, { pushPriority: PEER_NONCE_PUSH_PRIORITY })
	} catch {
		// send failed — release the waiter instead of sitting on the timeout
		cancelWaitForPeerNonce()
	}

	return waiting
}

/** Test hook — clears waiter, late handler and registered transport. */
export const resetPeerNonceState = (): void => {
	cancelWaitForPeerNonce()
	peerNonceLateHandler = null
	registeredTransport = {}
}

export type CanonicalCredentialResolution = {
	credential: CanonicalCredential
	/** Which step produced (or failed to produce) the access token. */
	source: 'pair-success' | 'rest' | 'mex-trade' | 'server-cache' | 'peer-nonce' | 'unresolved'
	error?: string
}

export type MexQueryExecutor = <T = Record<string, unknown>>(
	variables: Record<string, unknown>,
	queryId: string,
	dataPath: string
) => Promise<T>

export type CanonicalCredentialTransport = {
	/** Sends a `w:mex` iq — wire it to `executeWMexQuery(vars, id, path, query, generateMessageTag)`. */
	executeMexQuery: MexQueryExecutor
	fetchImpl?: typeof fetch
	/** Enables the peer-nonce step — wire it to `sendPeerDataOperationMessage`. */
	sendPeerDataOperationMessage?: PeerDataOperationSender
	/** How long the primary device is given to answer (default `PEER_NONCE_TIMEOUT_MS`). */
	peerNonceTimeoutMs?: number
}

/**
 * Whether a token can actually be sent to the Graph edge (`create_flow`).
 *
 * The pair-success box sometimes carries a raw binary SESSION HANDLE (a ~107
 * byte high-entropy blob, base64url-encoded) instead of a Graph token. Sending
 * that handle to `graph.facebook.com/graphql` yields OAuth code 190 "Cannot
 * parse access token" — Graph only understands pipe-delimited app tokens
 * (`WA|<app_id>|<secret>`) and `EAA…` user/page tokens. This predicate lets the
 * resolution ladder run the nonce→token exchange for a real Graph token instead
 * of short-circuiting on a handle Graph will reject.
 *
 * Deliberately lenient: it rejects only the observed high-entropy binary-blob
 * shape and passes short/opaque and every recognizable Graph token through, so a
 * future token format never gets wrongly re-exchanged.
 */
export const isGraphParseableToken = (token: string | undefined): boolean => {
	if (!token?.length) {
		return false
	}

	// App / secret tokens: `WA|<app_id>|<secret>` (and any `<id>|<secret>`).
	if (token.includes('|')) {
		return true
	}

	// User/page access tokens carry the well-known `EAA…` type prefix.
	if (token.startsWith('EAA')) {
		return true
	}

	// Short identifiers pass through as opaque tokens. A long base64/base64url
	// blob that decodes to mostly non-printable bytes is the session-handle
	// shape — not a Graph token.
	const decoded = Buffer.from(token, 'base64')
	if (decoded.length < 40) {
		return true
	}

	let printable = 0
	for (const byte of decoded) {
		if (byte >= 0x20 && byte < 0x7f) {
			printable++
		}
	}

	return printable / decoded.length >= 0.5
}

/**
 * Zero-touch resolution of the canonical access token after pairing —
 * mirrors onCredentialsReceived + maybeRequestNonce + the 482/484 fallback:
 *   1. box already carried a GRAPH-USABLE token → done (no I/O). A raw binary
 *      session handle is NOT usable (Graph: "Cannot parse access token") and
 *      falls through to the exchange below;
 *   2. box carried a nonce → REST exchange, then MEX trade as fallback;
 *   3. nothing → MEX trade in server_cache mode (nonce omitted);
 *   4. 482/484 (or any server_cache failure) → ask the primary device for a
 *      fresh nonce over XMPP peer-data (requestType 9), then MEX trade it —
 *      the exact path the official app calls "falling back to XMPP flow".
 * Never throws: on failure the input credential is returned unchanged and
 * `create_flow` can still try the app's static transport token.
 */
export const resolveCanonicalCredential = async (
	credential: CanonicalCredential,
	transport?: Partial<CanonicalCredentialTransport>
): Promise<CanonicalCredentialResolution> => {
	// Only trust a box-carried token that Graph can actually parse. The raw
	// binary session handle must be exchanged for a real Graph token, so it
	// deliberately falls through to the ladder instead of short-circuiting.
	if (isGraphParseableToken(credential.accessToken)) {
		return { credential, source: 'pair-success' }
	}

	const useTransport: Partial<CanonicalCredentialTransport> = {
		...registeredTransport,
		...Object.fromEntries(Object.entries(transport ?? {}).filter(([, value]) => value !== undefined))
	}
	const executeMexQuery = useTransport.executeMexQuery

	const registrationTraceId = credential.registrationTraceId ?? randomUUID()
	const base: CanonicalCredential = { ...credential, registrationTraceId }
	const merge = (resolved: CanonicalCredential): CanonicalCredential => ({
		...base,
		...Object.fromEntries(Object.entries(resolved).filter(([, value]) => value !== undefined))
	})

	let lastError: unknown
	// Which ladder step produced `lastError` — the unresolved warn line logs
	// only `error`, so the step name has to ride on the string to say WHERE
	// the exchange failed (rest / mex-trade / server-cache / peer-nonce).
	let lastErrorStep: string | undefined

	if (credential.nonce?.length) {
		if (credential.fbid !== undefined) {
			try {
				const resolved = await exchangeNonceForAccessTokenRest({
					nonce: credential.nonce,
					userId: credential.fbid,
					deviceId: credential.deviceId ?? 0,
					fetchImpl: useTransport.fetchImpl
				})
				if (resolved.accessToken?.length) {
					return { credential: merge(resolved), source: 'rest' }
				}
			} catch (err) {
				lastError = err
				lastErrorStep = 'rest'
			}
		}

		if (executeMexQuery) {
			try {
				const resolved = await tradeNonceForAccessToken({
					nonce: credential.nonce,
					registrationTraceId,
					executeMexQuery
				})
				if (resolved.accessToken?.length) {
					return { credential: merge(resolved), source: 'mex-trade' }
				}
			} catch (err) {
				lastError = err
				lastErrorStep = 'mex-trade'
			}
		}
	}

	if (executeMexQuery) {
		try {
			// server_cache mode: nonce omitted — the server serves the nonce
			// cached from the primary device (errors 482/484 surface here)
			const resolved = await tradeNonceForAccessToken({
				registrationTraceId,
				executeMexQuery
			})
			if (resolved.accessToken?.length) {
				return { credential: merge(resolved), source: 'server-cache' }
			}
		} catch (err) {
			lastError = err
			lastErrorStep = 'server-cache'
		}
	}

	// 482 (invalid nonce) / 484 (no cached nonce): the official app falls
	// back to the XMPP peer-data flow — ask the primary device for a fresh
	// nonce over peer-data (requestType 9), then trade it over MEX.
	const sendPdo = useTransport.sendPeerDataOperationMessage
	if (sendPdo && executeMexQuery) {
		const payload = await requestNonceViaPeerData({
			sendPdo,
			registrationTraceId,
			timeoutMs: useTransport.peerNonceTimeoutMs
		})
		if (payload) {
			try {
				const resolved = await tradeNonceForAccessToken({
					nonce: payload.nonce,
					registrationTraceId,
					executeMexQuery
				})
				if (resolved.accessToken?.length) {
					return {
						credential: merge({ ...resolved, fbid: resolved.fbid ?? payload.fbid }),
						source: 'peer-nonce'
					}
				}
			} catch (err) {
				lastError = err
				lastErrorStep = 'peer-nonce'
			}
		} else if (!lastError) {
			lastError = new Error('peer-data nonce request timed out')
			lastErrorStep = 'peer-nonce-timeout'
		}
	}

	const detail =
		lastError instanceof Error ? lastError.message : lastError ? String(lastError) : 'no access token obtained'
	return {
		credential: base,
		source: 'unresolved',
		error: lastErrorStep ? `${lastErrorStep}: ${detail}` : detail
	}
}
