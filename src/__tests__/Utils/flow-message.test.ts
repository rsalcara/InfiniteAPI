import { proto } from '../../../WAProto/index.js'
import type { MessageContentGenerationOptions } from '../../Types'
import {
	autoFlowForm,
	buildFlowMessage,
	type FlowMessageParams,
	flowParamsFromKnownFlow,
	parseFlowResponseMessage,
	readFlowIdFromNativeFlowMessage,
	simpleFlowForm,
	templateFlowForm
} from '../../Utils/flow-message'
import { generateWAMessageContent } from '../../Utils/messages'

describe('flow message construction (wire parity W4B 2.26.36.72, captured 2026-10-15)', () => {
	const capturedParams: FlowMessageParams = {
		flow_message_version: '4',
		flow_id: '2403191210495400',
		flow_action_payload: {
			screen: 'contact_details',
			data: {
				full_name_visible: false,
				email_visible: false,
				phone_number_visible: false,
				delivery_address_visible: false,
				cpf_or_cnpj_visible: false,
				citizenship_card_visible: false,
				custom_fields: [
					{ type: 'TEXT_INPUT', label: 'Nome completo' },
					{ type: 'TEXT_INPUT', label: 'CEP' },
					{ type: 'TEXT_INPUT', label: 'Pix' }
				]
			}
		},
		well_version: 'V700',
		flow_cta: '__localize:FLOWS_COMPLETE_FORM_BUTTON_TITLE',
		flow_action: 'navigate',
		flow_token: Buffer.from('CUSTOMER_INFO').toString('base64'),
		form_type: 'ai_form_attachment_tray'
	}

	it('builds the exact interactiveMessage structure captured on the wire', () => {
		const result = buildFlowMessage({
			bodyText: 'Por favor, forneça as seguintes informações',
			flowParams: capturedParams
		})

		expect(result.interactiveMessage).toBeDefined()
		expect(result.interactiveMessage.body.text).toBe('Por favor, forneça as seguintes informações')
		expect(result.interactiveMessage.nativeFlowMessage).toBeDefined()
		expect(result.interactiveMessage.nativeFlowMessage.messageVersion).toBe(3)
		expect(result.interactiveMessage.nativeFlowMessage.messageParamsJson).toBe('{}')
	})

	it('serializes buttonParamsJson as valid JSON matching the captured shape', () => {
		const result = buildFlowMessage({
			bodyText: 'Formulário de teste',
			flowParams: capturedParams
		})

		const button = result.interactiveMessage.nativeFlowMessage.buttons[0]!
		expect(button.name).toBe('galaxy_message')

		const parsed = JSON.parse(button.buttonParamsJson) as FlowMessageParams
		expect(parsed.flow_message_version).toBe('4')
		expect(parsed.flow_id).toBe('2403191210495400')
		expect(parsed.flow_action_payload.screen).toBe('contact_details')
		expect(parsed.well_version).toBe('V700')
		expect(parsed.flow_action).toBe('navigate')
		expect(parsed.flow_token).toBe(Buffer.from('CUSTOMER_INFO').toString('base64'))
	})

	it('preserves custom fields in the serialized JSON', () => {
		const result = buildFlowMessage({
			bodyText: 'Teste',
			flowParams: capturedParams
		})

		const parsed = JSON.parse(result.interactiveMessage.nativeFlowMessage.buttons[0]!.buttonParamsJson)
		const fields = parsed.flow_action_payload!.data!.custom_fields
		expect(fields).toHaveLength(3)
		expect(fields![0]!.label).toBe('Nome completo')
		expect(fields![2]!.label).toBe('Pix')
		expect(fields!.every((f: { type: string }) => f.type === 'TEXT_INPUT')).toBe(true)
	})

	it('simpleFlowForm generates the captured defaults with the given fields', () => {
		const result = simpleFlowForm('Complete seus dados', '2403191210495400', [
			{ label: 'Nome' },
			{ label: 'Email', type: 'TEXT_INPUT' },
			{ label: 'Data de nascimento', type: 'DATE' }
		])

		const button = result.interactiveMessage.nativeFlowMessage.buttons[0]!
		const parsed = JSON.parse(button.buttonParamsJson) as FlowMessageParams

		expect(parsed.flow_message_version).toBe('4')
		expect(parsed.flow_id).toBe('2403191210495400')
		expect(parsed.well_version).toBe('V700')
		expect(parsed.flow_cta).toBe('__localize:FLOWS_COMPLETE_FORM_BUTTON_TITLE')
		expect(parsed.flow_action).toBe('navigate')
		expect(parsed.flow_token).toBe('Q1VTVE9NRVJfSU5GTw==')
		expect(parsed.form_type).toBe('template')

		const fields = parsed.flow_action_payload.data.custom_fields
		expect(fields!).toHaveLength(3)
		expect(fields![0]!.type).toBe('TEXT_INPUT')
		expect(fields![2]!.type).toBe('DATE')
	})

	it('sets all standard visibility toggles to false (captured default)', () => {
		const result = simpleFlowForm('Teste', '1234567890123456', [{ label: 'Campo' }])
		const parsed = JSON.parse(result.interactiveMessage.nativeFlowMessage.buttons[0]!.buttonParamsJson)

		expect(parsed.flow_action_payload!.data!.full_name_visible).toBe(false)
		expect(parsed.flow_action_payload!.data!.email_visible).toBe(false)
		expect(parsed.flow_action_payload!.data!.phone_number_visible).toBe(false)
	})

	it('produces output compatible with sock.sendMessage (interactiveMessage key)', () => {
		const result = simpleFlowForm('Teste', '1234567890123456', [{ label: 'X' }])

		// The shape must be a valid sendMessage content: interactiveMessage at top level
		expect(result).toHaveProperty('interactiveMessage')
		expect(result.interactiveMessage).toHaveProperty('body')
		expect(result.interactiveMessage).toHaveProperty('nativeFlowMessage')
		expect(result.interactiveMessage.nativeFlowMessage).toHaveProperty('buttons')
		expect(result.interactiveMessage.nativeFlowMessage.buttons).toHaveLength(1)
	})

	it('passes the ready interactiveMessage through the normal send-content generator', async () => {
		const result = simpleFlowForm('Teste', '1234567890123456', [{ label: 'X' }])
		const content = await generateWAMessageContent(result, {
			upload: () => Promise.resolve({ url: '' })
		} as unknown as MessageContentGenerationOptions)
		const decoded = proto.Message.decode(proto.Message.encode(proto.Message.create(content)).finish())

		expect(decoded.interactiveMessage?.body?.text).toBe('Teste')
		expect(decoded.interactiveMessage?.nativeFlowMessage?.messageVersion).toBe(3)
		expect(decoded.interactiveMessage?.nativeFlowMessage?.messageParamsJson).toBe('{}')
		expect(decoded.interactiveMessage?.nativeFlowMessage?.buttons?.[0]?.name).toBe('galaxy_message')
	})

	it('flowParamsFromKnownFlow uses the given flow_id/well_version and defaults form_type to template', () => {
		const params = flowParamsFromKnownFlow(
			{ flowId: '1575230090626336', flowName: 'custom_form_ec4dd8', category: 'OTHER', wellVersion: 'V700' },
			[{ type: 'TEXT_INPUT', label: 'CEP' }]
		)
		expect(params.flow_id).toBe('1575230090626336')
		expect(params.well_version).toBe('V700')
		expect(params.form_type).toBe('template')
		expect(params.flow_token).toBe(Buffer.from('CUSTOMER_INFO').toString('base64'))
		expect(params.flow_action_payload.data.custom_fields).toEqual([{ type: 'TEXT_INPUT', label: 'CEP' }])
	})
})

describe('templateFlowForm — visibility presets with a per-instance flow_id', () => {
	const ACCOUNT_FLOW = '2403191210495400'

	it('applies the customer_info preset and uses the supplied flow_id', () => {
		const result = templateFlowForm({
			template: 'customer_info',
			flowId: ACCOUNT_FLOW,
			bodyText: 'Complete seus dados',
			fields: [{ label: 'Nome completo' }, { label: 'CPF' }, { label: 'Telefone' }]
		})
		const params = JSON.parse(result.interactiveMessage.nativeFlowMessage.buttons[0]!.buttonParamsJson)
		expect(params.flow_id).toBe(ACCOUNT_FLOW)
		expect(params.form_type).toBe('template')
		expect(params.well_version).toBe('V700')
		expect(params.flow_cta).toBe('__localize:FLOWS_COMPLETE_FORM_BUTTON_TITLE')
		expect(params.flow_action_payload.data.custom_fields).toHaveLength(3)
		expect(params.flow_action_payload.data.custom_fields[0]).toEqual({ type: 'TEXT_INPUT', label: 'Nome completo' })
		// Standard fields DEFAULT to visible (without them the form opens EMPTY)
		expect(params.flow_action_payload.data.full_name_visible).toBe(true)
		expect(params.flow_action_payload.data.phone_number_visible).toBe(true)
		expect(params.flow_action_payload.data.email_visible).toBe(true)
		expect(params.flow_action_payload.data.cpf_or_cnpj_visible).toBe(true)
		expect(result.interactiveMessage.nativeFlowMessage.messageVersion).toBe(3)
		expect(result.interactiveMessage.nativeFlowMessage.buttons[0]!.name).toBe('galaxy_message')
	})

	it('applies the offer_signup preset', () => {
		const result = templateFlowForm({
			template: 'offer_signup',
			flowId: ACCOUNT_FLOW,
			bodyText: 'Oferta',
			fields: [{ label: 'E-mail' }]
		})
		const params = JSON.parse(result.interactiveMessage.nativeFlowMessage.buttons[0]!.buttonParamsJson)
		expect(params.flow_id).toBe(ACCOUNT_FLOW)
		expect(params.flow_token).toBe(Buffer.from('CUSTOMER_INFO').toString('base64'))
		expect(params.flow_action_payload.data.full_name_visible).toBe(true)
		expect(params.flow_action_payload.data.phone_number_visible).toBe(true)
		expect(params.flow_action_payload.data.email_visible).toBe(true)
		expect(params.flow_action_payload.data.cpf_or_cnpj_visible).toBe(false)
	})

	it('uses a custom submit-button label when cta is given', () => {
		const result = templateFlowForm({
			template: 'customer_info',
			flowId: ACCOUNT_FLOW,
			bodyText: 'x',
			fields: [{ label: 'Nome' }],
			cta: 'PREENCHER AGORA'
		})
		const params = JSON.parse(result.interactiveMessage.nativeFlowMessage.buttons[0]!.buttonParamsJson)
		expect(params.flow_cta).toBe('PREENCHER AGORA')
	})

	it('hides every standard field when visibility is all-false, leaving only custom fields', () => {
		const result = templateFlowForm({
			template: 'customer_info',
			flowId: ACCOUNT_FLOW,
			bodyText: 'x',
			fields: [{ label: 'Matricula' }, { label: 'Setor' }],
			visibility: {
				full_name: false,
				phone_number: false,
				email: false,
				cpf_or_cnpj: false,
				delivery_address: false,
				citizenship_card: false
			}
		})
		const data = JSON.parse(result.interactiveMessage.nativeFlowMessage.buttons[0]!.buttonParamsJson)
			.flow_action_payload.data
		expect(data.full_name_visible).toBe(false)
		expect(data.phone_number_visible).toBe(false)
		expect(data.email_visible).toBe(false)
		expect(data.cpf_or_cnpj_visible).toBe(false)
		expect(data.custom_fields).toHaveLength(2)
	})

	it('rejects unknown template names with the available list', () => {
		expect(() =>
			templateFlowForm({ template: 'nonexistent' as never, flowId: ACCOUNT_FLOW, bodyText: 'x', fields: [] })
		).toThrow(/unknown template "nonexistent" \(available: customer_info, offer_signup\)/)
	})

	it('requires a flowId (account-owned, not fabricated)', () => {
		expect(() => templateFlowForm({ template: 'customer_info', flowId: '', bodyText: 'x', fields: [] })).toThrow(
			/flowId is required/
		)
	})

	it('supports 20 fields (max observed in the official app)', () => {
		const labels = Array.from({ length: 20 }, (_, i) => ({ label: `Campo ${i + 1}` }))
		const result = templateFlowForm({
			template: 'customer_info',
			flowId: ACCOUNT_FLOW,
			bodyText: 'Form',
			fields: labels
		})
		const params = JSON.parse(result.interactiveMessage.nativeFlowMessage.buttons[0]!.buttonParamsJson)
		expect(params.flow_action_payload.data.custom_fields).toHaveLength(20)
		expect(params.flow_action_payload.data.custom_fields[19]).toEqual({ type: 'TEXT_INPUT', label: 'Campo 20' })
	})

	it('passes the template message through the proto round-trip intact', async () => {
		const result = templateFlowForm({
			template: 'customer_info',
			flowId: ACCOUNT_FLOW,
			bodyText: 'Dados',
			fields: [{ label: 'Nome' }, { label: 'E-mail' }]
		})
		const content = await generateWAMessageContent(result, {
			upload: () => Promise.resolve({ url: '' })
		} as unknown as MessageContentGenerationOptions)
		const decoded = proto.Message.decode(proto.Message.encode(proto.Message.create(content)).finish())
		expect(decoded.interactiveMessage?.body?.text).toBe('Dados')
		const btn = decoded.interactiveMessage?.nativeFlowMessage?.buttons?.[0]
		expect(btn?.name).toBe('galaxy_message')
		const wireParams = JSON.parse(btn?.buttonParamsJson ?? '{}')
		expect(wireParams.flow_id).toBe(ACCOUNT_FLOW)
	})
})

describe('readFlowIdFromNativeFlowMessage — learn the account flow_id from its own send', () => {
	it('reads the flow_id from a galaxy_message button', () => {
		const sent = simpleFlowForm('x', '2445701315919218', [{ label: 'Nome' }])
		expect(readFlowIdFromNativeFlowMessage(sent.interactiveMessage.nativeFlowMessage)).toBe('2445701315919218')
	})

	it('returns null when there is no galaxy_message button', () => {
		expect(readFlowIdFromNativeFlowMessage({ buttons: [{ name: 'cta_url', buttonParamsJson: '{"x":1}' }] })).toBeNull()
		expect(readFlowIdFromNativeFlowMessage({ buttons: [] })).toBeNull()
		expect(readFlowIdFromNativeFlowMessage({})).toBeNull()
	})

	it('tolerates a non-JSON buttonParamsJson', () => {
		expect(
			readFlowIdFromNativeFlowMessage({ buttons: [{ name: 'galaxy_message', buttonParamsJson: 'not json' }] })
		).toBeNull()
	})
})

describe('parseFlowResponseMessage (F5O wa_flow_response_params)', () => {
	it('extracts submitted answers', () => {
		const responseMessage = JSON.stringify({
			screens: [
				{
					id: 'contact_details',
					components: [{ type: 'TextInput', name: 'cpf', label: 'CPF', value: '332.529.318-26' }]
				}
			]
		})
		const parsed = parseFlowResponseMessage({
			name: 'galaxy_message',
			body: {
				nativeFlowResponseMessage: {
					params_json: JSON.stringify({
						wa_flow_response_params: {
							title: '__localize:FLOWS_COMPLETE_FORM_BUTTON_TITLE',
							flow_id: '2403191210495400',
							flow_name: 'custom_form_ec4dd8',
							flow_creation_source: 'FLEXIBLE_CHECKOUT',
							response_message: responseMessage
						}
					})
				}
			}
		})
		expect(parsed.flowId).toBe('2403191210495400')
		expect(parsed.flowName).toBe('custom_form_ec4dd8')
		expect(parsed.creationSource).toBe('FLEXIBLE_CHECKOUT')
		expect(parsed.answers).toEqual([{ screen: 'contact_details', name: 'cpf', value: '332.529.318-26' }])
	})

	it('rejects payloads without wa_flow_response_params.flow_id', () => {
		expect(() => parseFlowResponseMessage({ body: { nativeFlowResponseMessage: { params_json: '{"x":1}' } } })).toThrow(
			/flow_id/
		)
		expect(() => parseFlowResponseMessage({})).toThrow(/params_json/)
	})
})

describe('autoFlowForm — transparent flow_id resolution', () => {
	it('auto-resolves from the first known flow id without caller supplying one', () => {
		const result = autoFlowForm(['1234567890123456'], {
			template: 'customer_info',
			bodyText: 'Complete seus dados',
			fields: [{ label: 'Nome' }, { label: 'CPF' }]
		})
		const params = JSON.parse(result.interactiveMessage.nativeFlowMessage.buttons[0]!.buttonParamsJson)
		expect(params.flow_id).toBe('1234567890123456')
		expect(params.form_type).toBe('template')
		expect(params.flow_action_payload.data.full_name_visible).toBe(true)
		expect(params.flow_action_payload.data.custom_fields).toHaveLength(2)
	})

	it('defaults to customer_info template when none specified', () => {
		const result = autoFlowForm(['9998887776665555'], {
			bodyText: 'Form',
			fields: [{ label: 'X' }]
		})
		const params = JSON.parse(result.interactiveMessage.nativeFlowMessage.buttons[0]!.buttonParamsJson)
		expect(params.flow_id).toBe('9998887776665555')
		expect(params.flow_action_payload.data.cpf_or_cnpj_visible).toBe(true)
	})

	it('throws with instructions when no flow id has been learned', () => {
		expect(() => autoFlowForm([], { bodyText: 'x', fields: [] })).toThrow(
			/has not sent a native form yet.*getKnownFlowFormIds/s
		)
	})
})
