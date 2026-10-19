/**
 * BP (Business Platform) access token — the graph.facebook.com `EAAG…` user
 * token that `create_flow` actually consumes.
 *
 * ╭────────────────────────────────────────────────────────────────────────╮
 * │ Reverse-engineered from WhatsApp Business 2.26.x                         │
 * │ (com.whatsapp.smbauth.BPAccessTokenFetcher): the app mints it by         │
 * │ dispatching the GraphQL mutation `BPAccessTokenAndSessionCookiesMutation`│
 * │ (whatsapp-android-www client, schema "whatsapp") authenticated as the    │
 * │ CANONICAL fb-user (C17310p6.A04), with a single `application_id`         │
 * │ variable. The response carries `{status, access_token, session_cookies}` │
 * │ under `xwa_bp_access_token_and_session_cookies`.                         │
 * │                                                                          │
 * │ The canonical token is the `WAAV…` token the pairing nonce trade yields  │
 * │ (see Utils/canonical-credentials.ts), which authenticates at            │
 * │ graph.whatsapp.com. So the mint runs THERE with that WAAV and returns an │
 * │ `EAAG…` user token graph.facebook.com accepts for create_flow — no       │
 * │ DIGITAL_COMMERCE entity, no certificate, no Bloks/Tigon. Reproducible    │
 * │ over this socket for any paired companion (verified end to end on a live │
 * │ companion session, 2026-10-18).                                          │
 * │                                                                          │
 * │ `application_id` is AbstractC14640kb.A0G, an XOR-18 obfuscated string     │
 * │ ("473039703209605") cast to a 32-bit int by the app → 595162757.         │
 * ╰────────────────────────────────────────────────────────────────────────╯
 */

/** MEX/www persisted-query id for `BPAccessTokenAndSessionCookiesMutation`. */
export const BP_ACCESS_TOKEN_QUERY_ID = '26685322887756790'

/** Response field that wraps the minted token. */
export const BP_ACCESS_TOKEN_DATA_PATH = 'xwa_bp_access_token_and_session_cookies'

/** `(int) Long.parseLong(AbstractC14640kb.A0G)` — the BP application id. */
export const BP_APPLICATION_ID = 595162757

/**
 * The mint runs on graph.whatsapp.com (where the WAAV canonical token
 * authenticates), NOT graph.facebook.com (which rejects the WAAV with OAuth 190).
 */
export const BP_ACCESS_TOKEN_ENDPOINT = 'https://graph.whatsapp.com/graphql'

export type BpAccessToken = {
	/** The `EAAG…` Facebook user token create_flow consumes. */
	accessToken: string
	/** The session-cookies blob returned alongside (currently unused by create_flow). */
	sessionCookies?: string
}

/**
 * Serializes the mutation body. `doc_id` is emitted as a bare JSON number
 * (the persisted-query id exceeds the readable range the app sends as text),
 * matching {@link ../Utils/flow-create.serializeCreateFlowBody}.
 */
export const buildBpAccessTokenBody = (canonicalToken: string, applicationId: number = BP_APPLICATION_ID): string =>
	JSON.stringify({
		variables: { application_id: applicationId },
		access_token: canonicalToken,
		doc_id: String(BP_ACCESS_TOKEN_QUERY_ID),
		lang: 'en_US',
		'Content-Type': 'application/json'
	}).replace(/"doc_id":"(\d+)"/, '"doc_id":$1')

/** Whether the mint failed because the canonical token itself was rejected (OAuth 190). */
export const isBpCanonicalTokenRejection = (err: unknown): boolean =>
	err instanceof Error && /"code"\s*:\s*190(?!\d)/.test(err.message)

type MintOptions = {
	fetchImpl?: typeof fetch
	applicationId?: number
	endpoint?: string
}

/**
 * Mints a BP `EAAG…` token from the account's canonical `WAAV…` token. Throws a
 * descriptive error when the canonical token is rejected (190 — refresh it) or
 * the server returns a non-`OK` status (e.g. `recovery_required`, `not_ready`).
 */
export const mintBpAccessToken = async (canonicalToken: string, opts: MintOptions = {}): Promise<BpAccessToken> => {
	if (!canonicalToken?.length) {
		throw new Error('bp_access_token: missing canonical token')
	}

	const fetchImpl = opts.fetchImpl ?? fetch
	const res = await fetchImpl(opts.endpoint ?? BP_ACCESS_TOKEN_ENDPOINT, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: buildBpAccessTokenBody(canonicalToken, opts.applicationId)
	})

	const text = await res.text()
	let json: {
		errors?: Array<{ message?: string }>
		data?: { [key: string]: { status?: string; access_token?: string; session_cookies?: string } | undefined }
	}
	try {
		json = JSON.parse(text) as typeof json
	} catch {
		throw new Error(`bp_access_token: non-JSON HTTP ${res.status} ${text.slice(0, 200)}`)
	}

	if (json.errors?.length) {
		const detail = json.errors.map(err => {
			const { message, ...rest } = err as Record<string, unknown>
			const extra = Object.keys(rest).length ? ` ${JSON.stringify(rest)}` : ''
			return `${typeof message === 'string' ? message : 'GraphQL error'}${extra}`
		})
		throw new Error(`bp_access_token: ${detail.join(' | ')}`)
	}

	const node = json?.data?.[BP_ACCESS_TOKEN_DATA_PATH]
	const status = node?.status
	const accessToken = node?.access_token
	if (status !== 'OK' || !accessToken?.length) {
		throw new Error(`bp_access_token: unexpected status "${status ?? 'none'}" (no access_token)`)
	}

	return {
		accessToken,
		...(typeof node?.session_cookies === 'string' && node.session_cookies.length
			? { sessionCookies: node.session_cookies }
			: {})
	}
}
