/**
 * Native flow form — send + response helpers.
 *
 * ╭──────────────────────────────────────────────────────────────────────╮
 * │ OFFICIAL LIFECYCLE (W4B 2.26.36.72 decompiled, com.whatsapp.w4b):   │
 * │                                                                      │
 * │ 1. CREATE (server-side mint — see `Utils/flow-create.ts`)           │
 * │      The owner's app mints the flow server-side (GraphQL            │
 * │      `create_flow`, docId 26463307113337151) and the server returns  │
 * │      its `flow_id`. The `flow_id` is ACCOUNT-SCOPED: the server      │
 * │      validates that the sender owns the flow, so a flow created by   │
 * │      account A only renders when A (its primary device OR any        │
 * │      companion) sends it. The create call carries a per-account      │
 * │      access token — for a companion that token is delivered in the   │
 * │      pair-success `encryption-metadata` box (see                    │
 * │      `Utils/canonical-credentials.ts`), so THIS ENGINE CAN MINT      │
 * │      flows too: `sock.createFlowForm()` / `sock.ensureFlowForm()`.   │
 * │      When no token is held, minting falls back to the official       │
 * │      app's static token, and ids captured from the account's own     │
 * │      sends (`getKnownFlowFormIds`) remain the offline path.          │
 * │                                                                      │
 * │ 2. SEND    interactiveMessage.nativeFlowMessage (CBM.java + FEP):   │
 * │      messageVersion 3, messageParamsJson "{}",                      │
 * │      buttons[0] = galaxy_message + buttonParamsJson:                │
 * │        { flow_message_version "4", flow_id <the account's flow>,     │
 * │          flow_action_payload {screen, data{*_visible,               │
 * │          custom_fields}}, well_version (captured "V700"),            │
 * │          flow_cta __localize:FLOWS_COMPLETE_FORM_BUTTON_TITLE,      │
 * │          flow_action "navigate",                                    │
 * │          flow_token base64(<kind name>, e.g. CUSTOMER_INFO),        │
 * │          form_type "template" | "ai_form_attachment_tray" }         │
 * │                                                                      │
 * │ 3. RESPONSE  interactiveResponseMessage (F5O.java):                 │
 * │      body.nativeFlowResponseMessage.params_json →                   │
 * │      wa_flow_response_params { flow_id, flow_name,                  │
 * │        flow_creation_source "FLEXIBLE_CHECKOUT",                    │
 * │        response_message { screens[].components[] { name, value } } }│
 * ╰──────────────────────────────────────────────────────────────────────╯
 *
 * Wire parity of the SEND side was validated by a frida hook on the proto
 * serialization inside the official app (W4B 2.26.36.72, 2026-10-15) and by
 * msgstore forensics on a live pairing of the same app. Lab tests on a live
 * companion session (2026-10-16) confirmed the account-scoping: a `flow_id`
 * sent from a different account's session renders blank on the recipient.
 */

/**
 * A single field in a flow form's `custom_fields` array.
 * The official composer (CL7.java → B2K.java) serializes
 * {type, label, helper_text?, options?} per field.
 */
export type FlowFormField = {
	/** Field input type (e.g. "TEXT_INPUT"). */
	type: string
	/** Display label shown to the user. */
	label: string
	/** Optional helper/supporting text under the label (B2K: helper_text). */
	helperText?: string
	/** Optional options list for select-like inputs (B2K: options). */
	options?: string[]
	/** Optional pre-filled value (render-side only; not sent on create). */
	value?: string
}

/**
 * The `flow_action_payload.data` object — configures which standard fields
 * are visible and what custom fields the form renders.
 */
export type FlowFormData = {
	/** Standard field visibility toggles (all default to false in the capture). */
	full_name_visible?: boolean
	email_visible?: boolean
	phone_number_visible?: boolean
	delivery_address_visible?: boolean
	cpf_or_cnpj_visible?: boolean
	citizenship_card_visible?: boolean
	/** Custom form fields rendered by the well. */
	custom_fields?: FlowFormField[]
}

/**
 * The `flow_action_payload` — what screen to navigate to and what data to
 * pre-populate.
 */
export type FlowActionPayload = {
	/** Target screen (e.g. "contact_details"). */
	screen: string
	/** Data payload for the screen. */
	data: FlowFormData
}

/**
 * The complete JSON structure that rides inside
 * `nativeFlowMessage.buttons[0].buttonParamsJson` when `name` is
 * `"galaxy_message"`. This is the "well" — the native flow form definition.
 */
export type FlowMessageParams = {
	/** Flow protocol version (captured: "4"). */
	flow_message_version: string
	/** The account's server-side flow identifier (see step 1 in the header). */
	flow_id: string
	/** Screen navigation + form data. */
	flow_action_payload: FlowActionPayload
	/** Well version — returned by the create mutation (captured: "V700"). */
	well_version: string
	/** CTA button label (localization key, not literal text). */
	flow_cta: string
	/** Flow action type (captured: "navigate"). */
	flow_action: string
	/** Base64-encoded flow token (captured: base64("CUSTOMER_INFO")). */
	flow_token: string
	/**
	 * Form origin indicator. Official app uses "template" for the standard
	 * composer and "ai_form_attachment_tray" for the AI tray (CBM.java:62).
	 */
	form_type?: string
}

/**
 * Input for {@link buildFlowMessage} — the caller-facing shape.
 */
export type FlowMessageInput = {
	/** Body text above the form (captured: "Por favor, forneça as seguintes informações"). */
	bodyText: string
	/** The flow form parameters (or use {@link simpleFlowForm} for a shortcut). */
	flowParams: FlowMessageParams
}

/**
 * Builds a ready-to-send `interactiveMessage` payload carrying a native
 * flow form. The result goes directly into `sock.sendMessage(jid, result)`
 * (or wrapped in `viewOnceMessageV2` for the recommended modern format).
 *
 * Wire parity: `messageVersion: 3` and `messageParamsJson: "{}"` are the
 * values captured from the official app; `name: "galaxy_message"` is the
 * button type for native flow forms.
 */
export const buildFlowMessage = (input: FlowMessageInput) => ({
	interactiveMessage: {
		body: { text: input.bodyText },
		nativeFlowMessage: {
			messageVersion: 3,
			messageParamsJson: '{}',
			buttons: [
				{
					name: 'galaxy_message',
					buttonParamsJson: JSON.stringify(input.flowParams)
				}
			]
		}
	}
})

/**
 * A known server-side flow — either minted by this engine via `create_flow`
 * (`Utils/flow-create.ts`) or learned from a form the account itself sent.
 * `flowId` is account-scoped: the server only renders it when the sending
 * account owns the flow.
 */
export type KnownFlow = {
	/** The account's flow identifier — goes into `flow_id`. */
	flowId: string
	/** Server-side flow name (e.g. "custom_form_ec4dd8"); optional. */
	flowName: string
	/** Flow category (server default: "OTHER"). */
	category: string
	/** Well version (server default: "V700") — goes into `well_version`. */
	wellVersion: string
}

export type FlowFormOptions = {
	/**
	 * `form_type` sent in the params — "template" (official standard
	 * composer) or "ai_form_attachment_tray" (AI tray). Default "template".
	 */
	formType?: 'template' | 'ai_form_attachment_tray'
	/**
	 * Flow token source string; base64 of it rides in `flow_token`
	 * (FEP.java: base64 of the kind enum name). Default "CUSTOMER_INFO".
	 */
	flowTokenSource?: string
	/**
	 * Custom submit-button label (`flow_cta`). When set, the recipient's form
	 * shows this exact text instead of WhatsApp's localized default
	 * ("Preencher campos"/"Complete form"). Verified rendered on a live
	 * companion (2026-10-18). Empty/omitted → the localized default token.
	 */
	cta?: string
	/** Standard-field visibility toggles (default: all false). */
	visibility?: Partial<
		Record<'full_name' | 'email' | 'phone_number' | 'delivery_address' | 'cpf_or_cnpj' | 'citizenship_card', boolean>
	>
}

/** Builds the `buttonParamsJson` content from a known flow. */
export const flowParamsFromKnownFlow = (
	flow: KnownFlow,
	fields: FlowFormField[],
	options: FlowFormOptions = {}
): FlowMessageParams => ({
	flow_message_version: '4',
	flow_id: flow.flowId,
	flow_action_payload: {
		screen: 'contact_details',
		data: {
			full_name_visible: options.visibility?.full_name ?? false,
			email_visible: options.visibility?.email ?? false,
			phone_number_visible: options.visibility?.phone_number ?? false,
			delivery_address_visible: options.visibility?.delivery_address ?? false,
			cpf_or_cnpj_visible: options.visibility?.cpf_or_cnpj ?? false,
			citizenship_card_visible: options.visibility?.citizenship_card ?? false,
			custom_fields: fields.map(field => ({
				type: field.type,
				label: field.label,
				...(field.helperText ? { helper_text: field.helperText } : {}),
				...(field.options?.length ? { options: field.options } : {})
			}))
		}
	},
	well_version: flow.wellVersion,
	flow_cta: options.cta?.length ? options.cta : '__localize:FLOWS_COMPLETE_FORM_BUTTON_TITLE',
	flow_action: 'navigate',
	flow_token: Buffer.from(options.flowTokenSource ?? 'CUSTOMER_INFO').toString('base64'),
	form_type: options.formType ?? 'template'
})

/**
 * Convenience: builds a flow form from a simple field list and a
 * server-side live flow the sending account owns.
 *
 * ⚠ The `flowId` must be a live flow owned by THIS account (the server
 * validates ownership). Capture it once from a form the account itself sent
 * (the engine sees that send and can read the id from its `buttonParamsJson`),
 * or configure it per instance. A flow owned by another account, or a
 * consumed/never-created id, renders blank on the recipient.
 */
export const simpleFlowForm = (
	bodyText: string,
	flowId: string,
	fields: Array<{ label: string; type?: string }>,
	options: FlowFormOptions & { wellVersion?: string } = {}
) =>
	buildFlowMessage({
		bodyText,
		flowParams: flowParamsFromKnownFlow(
			{ flowId, flowName: '', category: 'OTHER', wellVersion: options.wellVersion ?? 'V700' },
			fields.map(field => ({ type: field.type ?? 'TEXT_INPUT', label: field.label })),
			options
		)
	})

// ─────────────────────────────────────────────────────────────────────────────
// TEMPLATE FORMS — visibility presets per form kind (flow_id is per instance)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Standard-field visibility per template kind, matching what the official
 * app sends (msgstore forensics 2026-10-16): "Dados do Cliente" shows
 * full_name + phone_number + email + cpf_or_cnpj; "Oferta de cadastro" shows
 * full_name + phone_number + email. WITHOUT at least one visible standard
 * field the recipient's app opens the form surface EMPTY — custom_fields
 * alone do not render. These are presets only; the `flow_id` is NOT embedded
 * (it is account-scoped and supplied per call).
 */
const TEMPLATE_VISIBILITY = {
	customer_info: { full_name: true, phone_number: true, email: true, cpf_or_cnpj: true },
	offer_signup: { full_name: true, phone_number: true, email: true }
} as const

export type FlowFormTemplate = keyof typeof TEMPLATE_VISIBILITY

/**
 * Builds a flow form from a known template kind, applying that template's
 * captured standard-field visibility so the form renders. The `flowId` is
 * REQUIRED and belongs to the sending account (see {@link simpleFlowForm}).
 *
 * ```ts
 * const msg = templateFlowForm({
 *   template: 'customer_info',
 *   flowId: '<the account's live flow id>',
 *   bodyText: 'Por favor, complete seus dados',
 *   fields: [{ label: 'Nome completo' }, { label: 'CPF' }, { label: 'Telefone' }]
 * })
 * await sock.sendMessage(jid, msg)
 * ```
 */
export const templateFlowForm = (input: {
	/** Which template's visibility preset to apply. */
	template: FlowFormTemplate
	/** The sending account's live flow id. */
	flowId: string
	/** Body text above the form. */
	bodyText: string
	/** Custom form fields. The server accepts well beyond the composer's ~20. */
	fields: Array<{ label: string; type?: string; helperText?: string }>
	/**
	 * Optional visibility overrides for standard fields. An explicit `false`
	 * turns a preset-on field OFF, so passing all-false hides every standard
	 * field and the form shows ONLY `fields` (verified rendering, 2026-10-18).
	 */
	visibility?: FlowFormOptions['visibility']
	/** Custom submit-button label (`flow_cta`); default is WhatsApp's localized one. */
	cta?: string
}) => {
	const preset = TEMPLATE_VISIBILITY[input.template]
	if (!preset) {
		throw new Error(
			`templateFlowForm: unknown template "${input.template}" (available: ${Object.keys(TEMPLATE_VISIBILITY).join(', ')})`
		)
	}

	if (!input.flowId) {
		throw new Error('templateFlowForm: flowId is required (the account-owned live flow id)')
	}

	// Merge: template preset first, then caller overrides (explicit false wins).
	const visibility = { ...preset, ...input.visibility }
	return buildFlowMessage({
		bodyText: input.bodyText,
		flowParams: flowParamsFromKnownFlow(
			{ flowId: input.flowId, flowName: input.template, category: 'OTHER', wellVersion: 'V700' },
			input.fields.map(field => ({
				type: field.type ?? 'TEXT_INPUT',
				label: field.label,
				helperText: field.helperText
			})),
			{ formType: 'template', visibility, ...(input.cta?.length ? { cta: input.cta } : {}) }
		)
	})
}

/**
 * Reads the `flow_id` carried by an outgoing `galaxy_message` the account
 * itself sent. Feed it the `interactiveMessage.nativeFlowMessage` of a
 * mirrored own-send (the engine sees the account's own sends) to learn the
 * account's live flow id once, then reuse it with {@link simpleFlowForm} or
 * {@link templateFlowForm}. Returns the first `flow_id` found, or null.
 */
export const readFlowIdFromNativeFlowMessage = (nativeFlowMessage: {
	buttons?: Array<{ name?: string | null; buttonParamsJson?: string | null }> | null
}): string | null => {
	for (const button of nativeFlowMessage?.buttons ?? []) {
		if (button?.name !== 'galaxy_message' || !button.buttonParamsJson) {
			continue
		}

		try {
			const flowId = (JSON.parse(button.buttonParamsJson) as { flow_id?: unknown }).flow_id
			if (typeof flowId === 'string' && flowId.length > 0) {
				return flowId
			}
		} catch {
			// not JSON — skip
		}
	}

	return null
}

/**
 * One-call flow form builder: auto-resolves the `flow_id` from the account's
 * known ids (learned from its own form sends via history sync or live
 * traffic) — the caller NEVER supplies a flow id.
 *
 * Feed it the result of `sock.getKnownFlowFormIds()` and it picks the most
 * recent one. If none learned yet, throws with instructions instead of
 * building a form that would render blank.
 *
 * ```ts
 * const msg = autoFlowForm(sock.getKnownFlowFormIds(), {
 *   template: 'customer_info',
 *   bodyText: 'Por favor, complete seus dados',
 *   fields: [{ label: 'Nome completo' }, { label: 'CPF' }]
 * })
 * await sock.sendMessage(jid, msg)
 * ```
 */
export const autoFlowForm = (
	knownFlowIds: readonly string[],
	input: {
		template?: FlowFormTemplate
		bodyText: string
		fields: Array<{ label: string; type?: string; helperText?: string }>
		visibility?: FlowFormOptions['visibility']
		/** Custom submit-button label (`flow_cta`). */
		cta?: string
	}
) => {
	const flowId = knownFlowIds[0]
	if (!flowId) {
		throw new Error(
			'autoFlowForm: this account has not sent a native form yet — the engine has no known flow id. ' +
				'Call sock.ensureFlowForm() first to mint one automatically (zero-touch via create_flow), or send a form ' +
				"once from the account's WhatsApp (attachment tray → form); the engine captures its flow id automatically " +
				'and this call works with no further setup. See getKnownFlowFormIds().'
		)
	}

	return templateFlowForm({
		template: input.template ?? 'customer_info',
		flowId,
		bodyText: input.bodyText,
		fields: input.fields,
		visibility: input.visibility,
		...(input.cta?.length ? { cta: input.cta } : {})
	})
}

/** Parsed `interactiveResponseMessage` (step 3, F5O.java response shape). */
export type FlowFormResponse = {
	/** Flow the response belongs to (matches the sent `flow_id`). */
	flowId: string
	/** Server-side flow name (e.g. "custom_form_ec4dd8"). */
	flowName: string | null
	/** Creation source (captured: "FLEXIBLE_CHECKOUT"). */
	creationSource: string | null
	/** Submitted answers, flat: one entry per component across screens. */
	answers: Array<{ screen: string; name: string; value: string | null }>
	/** The raw `wa_flow_response_params` object. */
	raw: Record<string, unknown>
}

/**
 * Parses the response a recipient sends back after completing a flow form.
 * Input: the `interactiveResponseMessage` object of a received message
 * (`msg.interactiveResponseMessage`), whose
 * `body.nativeFlowResponseMessage.params_json` carries `wa_flow_response_params`.
 */
export const parseFlowResponseMessage = (interactiveResponse: {
	name?: string | null
	body?: { nativeFlowResponseMessage?: { params_json?: string | null } } | null
}): FlowFormResponse => {
	const paramsJson = interactiveResponse?.body?.nativeFlowResponseMessage?.params_json
	if (!paramsJson) {
		throw new Error('parseFlowResponseMessage: missing body.nativeFlowResponseMessage.params_json')
	}

	const params = JSON.parse(paramsJson) as {
		wa_flow_response_params?: {
			flow_id?: string
			flow_name?: string
			flow_creation_source?: string
			response_message?: string | { screens?: Array<{ id?: string; components?: Array<Record<string, unknown>> }> }
		}
	}
	type ResponseMessage = { screens?: Array<{ id?: string; components?: Array<Record<string, unknown>> }> }
	const wa = params.wa_flow_response_params
	if (!wa?.flow_id) {
		throw new Error('parseFlowResponseMessage: missing wa_flow_response_params.flow_id')
	}

	const responseMessage: ResponseMessage | undefined =
		typeof wa.response_message === 'string' ? (JSON.parse(wa.response_message) as ResponseMessage) : wa.response_message
	const answers: FlowFormResponse['answers'] = []
	for (const screen of responseMessage?.screens ?? []) {
		for (const component of screen.components ?? []) {
			answers.push({
				screen: screen.id ?? '',
				name: String(component.name ?? ''),
				value: typeof component.value === 'string' ? component.value : null
			})
		}
	}

	return {
		flowId: wa.flow_id,
		flowName: wa.flow_name ?? null,
		creationSource: wa.flow_creation_source ?? null,
		answers,
		raw: params as Record<string, unknown>
	}
}
