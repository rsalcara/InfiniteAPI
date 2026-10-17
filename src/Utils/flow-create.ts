/**
 * `create_flow` — server-side minting of account-scoped `flow_id`s (zero-touch).
 *
 * ╭──────────────────────────────────────────────────────────────────────╮
 * │ OFFICIAL LIFECYCLE (W4B 2.26.36.72 decompiled — C1488IwE extends     │
 * │ AbstractC137525yh "GraphqlRequestBase"):                             │
 * │                                                                      │
 * │ POST https://graph.facebook.com/graphql                              │
 * │   domain = pref_fb_graphql_domain, default "facebook.com"           │
 * │   (C08Q.A0j → `https://graph.<domain>/graphql`). The Facebook host   │
 * │   is Meta's GraphQL edge authenticated with the account's OWN        │
 * │   canonical access token — no consumer Facebook account is involved. │
 * │                                                                      │
 * │ Body (CZQ root + A08 variables):                                     │
 * │   { "variables": {                                                   │
 * │       "template_name"?,                                              │
 * │       "form_title",                                                  │
 * │       "form_message",                                                │
 * │       "custom_fields": [{type, label, helper_text?, options?}]       │
 * │     },                                                               │
 * │     "access_token": <canonical token — static WA|… fallback when     │
 * │                       absent (CZQ: this.A05 == null)>,              │
 * │     "doc_id": 26463307113337151,                                    │
 * │     "lang": <Locale.getDefault()>,                                  │
 * │     "Content-Type": "application/json" }                            │
 * │                                                                      │
 * │ Response:                                                            │
 * │   {"data":{"xwa_flexible_checkout_create_flow":                     │
 * │     {"id", "name", "category":"OTHER", "version":"V700"}}}           │
 * │   → `id` IS the flow_id that goes into galaxy_message               │
 * │     buttonParamsJson.flow_id.                                        │
 * │                                                                      │
 * │ template_name (C1488IwE.A08, emitted only for non-empty trigger     │
 * │ and when the app's UI flag A05 is false):                            │
 * │   trigger "OFFER_SIGNUP" → FLEXIBLE_CHECKOUT_OFFER_SIGN_UP          │
 * │   country "US" → …_CUSTOMER_INFO_US                                 │
 * │   country "MX" → …_CUSTOMER_INFO_MEXICO                             │
 * │   country "CO" → …_CUSTOMER_INFO_COLOMBIA                           │
 * │   "BR"/other/null → …_CUSTOMER_INFO_BRAZIL                          │
 * │                                                                      │
 * │ Field types (JCI enum): SHORT_ANSWER→"TEXT_INPUT",                   │
 * │ PARAGRAPH→"TEXT_AREA", DROPDOWN→"DROPDOWN".                          │
 * ╰──────────────────────────────────────────────────────────────────────╯
 */

import type { KnownFlow } from './flow-message'

/** PublishFlexibleCheckoutFlowGraphql (C1488IwE ctor arg). */
export const CREATE_FLOW_DOC_ID = '26463307113337151'
export const CREATE_FLOW_ENDPOINT = 'https://graph.facebook.com/graphql'
/**
 * Static app token the official client falls back to when no user token is held
 * (OWV.CF9: `str == null → "WA|1015890928915437|3201f239340c1c8ec6262a6dad04200e"`).
 * This is Meta's WhatsApp app id/secret — NOT an account credential, and never a
 * single-account fallback. A real canonical USER token (see
 * Utils/canonical-credentials.ts) is required for `create_flow` to actually mint;
 * this constant only matches the official transport default so the request shape
 * is byte-identical when the user token is absent.
 */
export const CREATE_FLOW_FALLBACK_TOKEN = 'WA|1015890928915437|3201f239340c1c8ec6262a6dad04200e'

/** One `custom_fields` entry — C2961Jj5 serialization in C1488IwE.A08. */
export type CreateFlowCustomField = {
	/** "TEXT_INPUT" | "TEXT_AREA" | "DROPDOWN" (JCI enum wire values). */
	type: string
	label: string
	helperText?: string
	options?: string[]
}

export type CreateFlowInput = {
	formTitle: string
	formMessage: string
	customFields: CreateFlowCustomField[]
	/** "OFFER_SIGNUP" selects the offer template; any other non-empty value selects the country template. */
	trigger?: string
	/** ISO country code: "US" | "MX" | "CO" | "BR"(default). */
	country?: string
	/** Mirrors the official UI flag A05: when true, `template_name` is omitted entirely. */
	skipTemplateName?: boolean
}

export type CreateFlowOptions = {
	/** Canonical access token; falls back to the app's static token when absent. */
	accessToken?: string
	/** BCP-47→Java-style locale string (e.g. "pt_BR"). Defaults to the runtime locale. */
	lang?: string
	fetchImpl?: typeof fetch
}

/**
 * Maps the composer trigger + account country to the server template name
 * (C1488IwE.A08). Returns undefined when no template_name must be sent
 * (empty trigger, or the A05 UI flag path).
 */
export const templateNameFor = (trigger?: string, country?: string): string | undefined => {
	if (!trigger?.length) {
		return undefined
	}

	if (trigger === 'OFFER_SIGNUP') {
		return 'FLEXIBLE_CHECKOUT_OFFER_SIGN_UP'
	}

	switch (country) {
		case 'US':
			return 'FLEXIBLE_CHECKOUT_CUSTOMER_INFO_US'
		case 'MX':
			return 'FLEXIBLE_CHECKOUT_CUSTOMER_INFO_MEXICO'
		case 'CO':
			return 'FLEXIBLE_CHECKOUT_CUSTOMER_INFO_COLOMBIA'
		default:
			// "BR" and everything else — C1488IwE country hashCode default
			return 'FLEXIBLE_CHECKOUT_CUSTOMER_INFO_BRAZIL'
	}
}

/** `Locale.getDefault()` equivalent ("pt_BR" style). */
export const defaultCreateFlowLang = (): string => Intl.DateTimeFormat().resolvedOptions().locale.replace(/-/g, '_')

/** Builds the `variables` object (C1488IwE.A08). */
export const buildCreateFlowVariables = (input: CreateFlowInput): Record<string, unknown> => {
	const variables: Record<string, unknown> = {}
	const templateName = input.skipTemplateName ? undefined : templateNameFor(input.trigger, input.country)
	if (templateName) {
		variables.template_name = templateName
	}

	variables.form_title = input.formTitle
	variables.form_message = input.formMessage
	variables.custom_fields = input.customFields.map(field => ({
		type: field.type,
		label: field.label,
		...(field.helperText ? { helper_text: field.helperText } : {}),
		...(field.options?.length ? { options: field.options } : {})
	}))
	return variables
}

/**
 * Full request body (CZQ root). `doc_id` is kept as a decimal STRING in the
 * object because 26463307113337151 exceeds Number.MAX_SAFE_INTEGER —
 * {@link serializeCreateFlowBody} emits it as a bare JSON number without a
 * float round-trip, matching the official long serialization.
 */
export const buildCreateFlowBody = (input: CreateFlowInput, opts: CreateFlowOptions = {}): Record<string, unknown> => ({
	variables: buildCreateFlowVariables(input),
	access_token: opts.accessToken?.length ? opts.accessToken : CREATE_FLOW_FALLBACK_TOKEN,
	doc_id: CREATE_FLOW_DOC_ID,
	lang: opts.lang ?? defaultCreateFlowLang(),
	'Content-Type': 'application/json'
})

/** Serializes the body, emitting `doc_id` as an exact bare JSON number. */
export const serializeCreateFlowBody = (body: Record<string, unknown>): string =>
	JSON.stringify(body).replace(/"doc_id":"(\d+)"/, '"doc_id":$1')

/**
 * Parses the create_flow response. Accepts the raw response text (safer for
 * a large numeric id) or an already-parsed object. Returns the KnownFlow
 * consumed by `flowParamsFromKnownFlow`.
 */
export const parseCreateFlowResponse = (response: string | Record<string, unknown>): KnownFlow => {
	const text = typeof response === 'string' ? response : JSON.stringify(response)
	const json = (typeof response === 'string' ? (JSON.parse(response) as Record<string, unknown>) : response) as {
		errors?: Array<{ message?: string }>
		data?: { xwa_flexible_checkout_create_flow?: Record<string, unknown> }
	}
	if (json.errors?.length) {
		throw new Error(`create_flow: ${json.errors.map(err => err.message ?? 'GraphQL error').join(', ')}`)
	}

	const payload = json.data?.xwa_flexible_checkout_create_flow
	// exact id digits from raw text — a JSON number id may exceed 2^53
	const idMatch = text.match(/"id"\s*:\s*"(\d+)"/) ?? text.match(/"id"\s*:\s*(\d+)/)
	const flowId = idMatch?.[1] ?? (typeof payload?.id === 'string' ? payload.id : undefined)
	if (!flowId?.length) {
		throw new Error('create_flow: missing xwa_flexible_checkout_create_flow.id')
	}

	return {
		flowId,
		flowName: typeof payload?.name === 'string' ? payload.name : '',
		category: typeof payload?.category === 'string' ? payload.category : 'OTHER',
		wellVersion: typeof payload?.version === 'string' ? payload.version : 'V700'
	}
}

/**
 * Mints a flow id for this account — the zero-touch counterpart of the
 * official composer's create call. `accessToken` should be the canonical
 * credential token; when absent the app's static fallback token is sent
 * (CZQ behavior) and the server may still mint.
 */
export const createFlowGraph = async (input: CreateFlowInput, opts: CreateFlowOptions = {}): Promise<KnownFlow> => {
	const fetchImpl = opts.fetchImpl ?? fetch
	const res = await fetchImpl(CREATE_FLOW_ENDPOINT, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: serializeCreateFlowBody(buildCreateFlowBody(input, opts))
	})
	if (!res.ok) {
		// Surface the Graph error body (OAuth code 190 "Cannot parse access
		// token", "Invalid application ID", …) so a token failure is
		// diagnosable instead of a bare `HTTP 400`.
		let detail = ''
		try {
			detail = (await res.text())?.trim()
		} catch {
			// body not readable (stubbed fetch) — status alone is enough
		}

		throw new Error(`create_flow: HTTP ${res.status}${detail ? ` ${detail}` : ''}`)
	}

	return parseCreateFlowResponse(await res.text())
}
