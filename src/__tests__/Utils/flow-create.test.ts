import {
	buildCreateFlowBody,
	buildCreateFlowVariables,
	CREATE_FLOW_DOC_ID,
	CREATE_FLOW_ENDPOINT,
	CREATE_FLOW_FALLBACK_TOKEN,
	createFlowEndpoint,
	createFlowGraph,
	defaultCreateFlowLang,
	flowFormSignature,
	isCreateFlowTokenRejection,
	parseCreateFlowResponse,
	serializeCreateFlowBody,
	templateNameFor
} from '../../Utils/flow-create'

const input = {
	formTitle: 'Dados do cliente',
	formMessage: 'Por favor, forneça as seguintes informações',
	customFields: [
		{ type: 'TEXT_INPUT', label: 'Nome completo' },
		{ type: 'DROPDOWN', label: 'Estado', helperText: 'UF', options: ['SP', 'RJ'] }
	]
}

describe('templateNameFor — C1488IwE.A08 mapping', () => {
	it('emits nothing for an empty trigger (no template_name in variables)', () => {
		expect(templateNameFor(undefined, 'BR')).toBeUndefined()
		expect(templateNameFor('', 'BR')).toBeUndefined()
	})

	it('maps OFFER_SIGNUP to the offer template regardless of country', () => {
		expect(templateNameFor('OFFER_SIGNUP', 'US')).toBe('FLEXIBLE_CHECKOUT_OFFER_SIGN_UP')
	})

	it('maps countries to the CUSTOMER_INFO templates, defaulting to BRAZIL', () => {
		expect(templateNameFor('CUSTOMER_INFO', 'US')).toBe('FLEXIBLE_CHECKOUT_CUSTOMER_INFO_US')
		expect(templateNameFor('CUSTOMER_INFO', 'MX')).toBe('FLEXIBLE_CHECKOUT_CUSTOMER_INFO_MEXICO')
		expect(templateNameFor('CUSTOMER_INFO', 'CO')).toBe('FLEXIBLE_CHECKOUT_CUSTOMER_INFO_COLOMBIA')
		expect(templateNameFor('CUSTOMER_INFO', 'BR')).toBe('FLEXIBLE_CHECKOUT_CUSTOMER_INFO_BRAZIL')
		expect(templateNameFor('CUSTOMER_INFO', undefined)).toBe('FLEXIBLE_CHECKOUT_CUSTOMER_INFO_BRAZIL')
		expect(templateNameFor('CUSTOMER_INFO', 'AR')).toBe('FLEXIBLE_CHECKOUT_CUSTOMER_INFO_BRAZIL')
	})
})

describe('buildCreateFlowBody — CZQ root + A08 variables', () => {
	it('matches the official wire shape', () => {
		const body = buildCreateFlowBody(
			{ ...input, trigger: 'CUSTOMER_INFO', country: 'BR' },
			{ accessToken: 'user-token', lang: 'pt_BR' }
		)
		expect(body).toEqual({
			variables: {
				template_name: 'FLEXIBLE_CHECKOUT_CUSTOMER_INFO_BRAZIL',
				form_title: 'Dados do cliente',
				form_message: 'Por favor, forneça as seguintes informações',
				custom_fields: [
					{ type: 'TEXT_INPUT', label: 'Nome completo' },
					{ type: 'DROPDOWN', label: 'Estado', helper_text: 'UF', options: ['SP', 'RJ'] }
				]
			},
			access_token: 'user-token',
			doc_id: CREATE_FLOW_DOC_ID,
			lang: 'pt_BR',
			'Content-Type': 'application/json'
		})
	})

	it('falls back to the static app token and omits template_name on skipTemplateName', () => {
		const body = buildCreateFlowBody({ ...input, trigger: 'CUSTOMER_INFO', skipTemplateName: true }, {})
		expect(body.access_token).toBe(CREATE_FLOW_FALLBACK_TOKEN)
		expect((body.variables as Record<string, unknown>).template_name).toBeUndefined()
	})

	it('serializes doc_id as an exact bare JSON number (beyond Number.MAX_SAFE_INTEGER)', () => {
		const text = serializeCreateFlowBody(buildCreateFlowBody(input, {}))
		expect(CREATE_FLOW_DOC_ID).toBe('26463307113337151')
		expect(text).toContain('"doc_id":26463307113337151')
		expect(text).not.toContain('"doc_id":"')
		// the exact digits survive — a float round-trip would emit …152
		expect(text.match(/"doc_id":(\d+)/)![1]).toBe(CREATE_FLOW_DOC_ID)
	})

	it('uses a java-style default locale', () => {
		expect(defaultCreateFlowLang()).toMatch(/^[a-z]{2}(_[A-Z]{2})?$/)
	})
})

describe('parseCreateFlowResponse', () => {
	it('parses the create payload into a KnownFlow', () => {
		const flow = parseCreateFlowResponse(
			'{"data":{"xwa_flexible_checkout_create_flow":{"id":"1234567890123456","name":"custom_form_ec4dd8","category":"OTHER","version":"V700"}}}'
		)
		expect(flow).toEqual({
			flowId: '1234567890123456',
			flowName: 'custom_form_ec4dd8',
			category: 'OTHER',
			wellVersion: 'V700'
		})
	})

	it('keeps exact digits for a bare numeric id', () => {
		const flow = parseCreateFlowResponse(
			'{"data":{"xwa_flexible_checkout_create_flow":{"id":2646330711333715,"category":"OTHER","version":"V700"}}}'
		)
		expect(flow.flowId).toBe('2646330711333715')
		expect(flow.flowName).toBe('')
	})

	it('throws on GraphQL errors and on a missing id', () => {
		expect(() => parseCreateFlowResponse('{"errors":[{"message":"invalid token"}]}')).toThrow(/invalid token/)
		expect(() => parseCreateFlowResponse('{"data":{"xwa_flexible_checkout_create_flow":{}}}')).toThrow(/missing/)
	})
})

describe('createFlowGraph — POST https://graph.facebook.com/graphql', () => {
	it('sends the official body and returns the minted flow', async () => {
		const fetchImpl = (async (url: unknown, init?: RequestInit) => {
			expect(url).toBe(CREATE_FLOW_ENDPOINT)
			expect(init?.method).toBe('POST')
			expect((init?.headers as Record<string, string>)['Content-Type']).toBe('application/json')
			const body = init?.body as string
			expect(body).toContain('"doc_id":26463307113337151')
			expect(body).toContain(`"access_token":"${CREATE_FLOW_FALLBACK_TOKEN}"`)
			expect(body).toContain('"form_title":"Dados do cliente"')
			return {
				ok: true,
				status: 200,
				text: async () =>
					'{"data":{"xwa_flexible_checkout_create_flow":{"id":"9998887776665555","name":"n","category":"OTHER","version":"V700"}}}'
			}
		}) as unknown as typeof fetch

		const flow = await createFlowGraph(input, { fetchImpl, lang: 'pt_BR' })
		expect(flow.flowId).toBe('9998887776665555')
		expect(flow.wellVersion).toBe('V700')
	})

	it('propagates HTTP failures', async () => {
		const fetchImpl = (async () => ({ ok: false, status: 500 })) as unknown as typeof fetch
		await expect(createFlowGraph(input, { fetchImpl })).rejects.toThrow(/HTTP 500/)
	})

	it('surfaces the Graph error body (OAuth 190 "Cannot parse access token")', async () => {
		const fetchImpl = (async () => ({
			ok: false,
			status: 400,
			text: async () =>
				'{"error":{"message":"Invalid OAuth access token - Cannot parse access token.","type":"OAuthException","code":190}}'
		})) as unknown as typeof fetch
		await expect(createFlowGraph(input, { fetchImpl })).rejects.toThrow(
			/HTTP 400 .*Cannot parse access token.*"code":190/
		)
	})

	it('uses the official app transport token as the no-user-token default', () => {
		// OWV.CF9 literal — byte-identical to the official client's fallback.
		expect(CREATE_FLOW_FALLBACK_TOKEN).toBe('WA|1015890928915437|3201f239340c1c8ec6262a6dad04200e')
	})
})

describe('buildCreateFlowVariables field serialization', () => {
	it('omits empty optional keys like the official serializer', () => {
		const variables = buildCreateFlowVariables({
			formTitle: 't',
			formMessage: 'm',
			customFields: [{ type: 'TEXT_AREA', label: 'Obs' }]
		})
		expect(variables.custom_fields).toEqual([{ type: 'TEXT_AREA', label: 'Obs' }])
	})
})

describe('flowFormSignature — reuse key for ensureFlowForm', () => {
	it('is stable for the same definition', () => {
		expect(flowFormSignature(input)).toBe(flowFormSignature(structuredClone(input)))
		expect(flowFormSignature(input)).toMatch(/^[0-9a-f]{64}$/)
	})

	it('changes when a field is added, renamed or reordered', () => {
		const base = flowFormSignature(input)
		expect(
			flowFormSignature({ ...input, customFields: [...input.customFields, { type: 'TEXT_INPUT', label: 'CPF' }] })
		).not.toBe(base)
		expect(
			flowFormSignature({
				...input,
				customFields: [{ type: 'TEXT_INPUT', label: 'Nome' }, input.customFields[1]!]
			})
		).not.toBe(base)
		expect(flowFormSignature({ ...input, customFields: [...input.customFields].reverse() })).not.toBe(base)
	})

	it('changes with the body text and the template trigger', () => {
		const base = flowFormSignature(input)
		expect(flowFormSignature({ ...input, formMessage: 'Complete seus dados' })).not.toBe(base)
		expect(flowFormSignature({ ...input, trigger: 'OFFER_SIGNUP' })).not.toBe(base)
	})
})

describe('create_flow edge — canonical credential host', () => {
	it('defaults to graph.whatsapp.com (pref_graphql_domain) and honors an override', async () => {
		expect(CREATE_FLOW_ENDPOINT).toBe('https://graph.facebook.com/graphql')
		expect(createFlowEndpoint('whatsapp.com')).toBe('https://graph.whatsapp.com/graphql')

		const urls: unknown[] = []
		const fetchImpl = (async (url: unknown) => {
			urls.push(url)
			return {
				ok: true,
				status: 200,
				text: async () => '{"data":{"xwa_flexible_checkout_create_flow":{"id":"1"}}}'
			}
		}) as unknown as typeof fetch
		await createFlowGraph(input, { fetchImpl, accessToken: 'opaque-canonical-token', graphDomain: 'whatsapp.com' })
		expect(urls).toEqual(['https://graph.whatsapp.com/graphql'])
	})

	it('sends the canonical token verbatim as access_token', async () => {
		let body = ''
		const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
			body = init?.body as string
			return { ok: true, status: 200, text: async () => '{"data":{"xwa_flexible_checkout_create_flow":{"id":"1"}}}' }
		}) as unknown as typeof fetch
		await createFlowGraph(input, { fetchImpl, accessToken: 'AbC+/opaque==' })
		expect(body).toContain('"access_token":"AbC+/opaque=="')
	})
})

describe('isCreateFlowTokenRejection', () => {
	it('detects OAuth code 190 only', () => {
		expect(
			isCreateFlowTokenRejection(
				new Error(
					'create_flow: HTTP 400 {"error":{"message":"Cannot parse access token","type":"OAuthException","code":190}}'
				)
			)
		).toBe(true)
		expect(isCreateFlowTokenRejection(new Error('create_flow: HTTP 400 {"error":{"code":1900}}'))).toBe(false)
		expect(isCreateFlowTokenRejection(new Error('create_flow: HTTP 500'))).toBe(false)
		expect(isCreateFlowTokenRejection('code 190')).toBe(false)
	})
})
