import { buildNativePixInteractive } from '../../Utils/messages'

// Estrutura capturada ao vivo do app (Clips → Pagamento → PIX), 2026-11-14.
// Ver memória pix_native_whatsapp_pay_wire_structure.
describe('native PIX (WhatsApp Pay)', () => {
	it('sem valor => payment_info (código estático) com order zerado e referral', () => {
		const im = buildNativePixInteractive({ key: '+5515991426667', keyType: 'PHONE', merchantName: 'INFINITEAPI' })
		const button = im.nativeFlowMessage.buttons[0]!
		expect(button.name).toBe('payment_info')
		const params = JSON.parse(button.buttonParamsJson)
		expect(params.currency).toBe('BRL')
		expect(params.type).toBe('physical-goods')
		expect(params.total_amount).toEqual({ value: 0, offset: 100 })
		expect(params.order).toBeDefined()
		expect(params.order.order_type).toBe('ORDER')
		expect(params.referral).toBe('chat_attachment')
		expect(params.additional_note).toBeUndefined()
		expect(params.payment_settings[0].type).toBe('pix_static_code')
		expect(params.payment_settings[0].pix_static_code).toEqual({
			merchant_name: 'INFINITEAPI',
			key: '+5515991426667',
			key_type: 'PHONE',
			flow_type: 'NATIVE'
		})
		expect(typeof params.reference_id).toBe('string')
		expect(params.reference_id.length).toBe(11)
	})

	it('com valor => review_and_pay (cobrança) sem order, com additional_note e valor em centavos', () => {
		const im = buildNativePixInteractive({
			key: 'pagamentos@empresa.com.br',
			keyType: 'EMAIL',
			merchantName: 'INFINITEAPI',
			amount: 49.9,
			note: 'Pedido #12345'
		})
		const button = im.nativeFlowMessage.buttons[0]!
		expect(button.name).toBe('review_and_pay')
		const params = JSON.parse(button.buttonParamsJson)
		expect(params.total_amount).toEqual({ value: 4990, offset: 100 })
		expect(params.additional_note).toBe('Pedido #12345')
		expect(params.order).toBeUndefined()
		expect(params.referral).toBeUndefined()
		expect(params.payment_settings[0].pix_static_code.key_type).toBe('EMAIL')
	})

	it('amount 0 é tratado como código estático (payment_info)', () => {
		const im = buildNativePixInteractive({ key: '00000000000', keyType: 'CPF', merchantName: 'INFINITEAPI', amount: 0 })
		expect(im.nativeFlowMessage.buttons[0]!.name).toBe('payment_info')
	})

	it('preserva cada key_type', () => {
		for (const keyType of ['PHONE', 'CPF', 'CNPJ', 'EMAIL', 'EVP'] as const) {
			const im = buildNativePixInteractive({ key: 'x', keyType, merchantName: 'M' })
			const params = JSON.parse(im.nativeFlowMessage.buttons[0]!.buttonParamsJson)
			expect(params.payment_settings[0].pix_static_code.key_type).toBe(keyType)
		}
	})

	it('exige key e merchantName', () => {
		expect(() => buildNativePixInteractive({ keyType: 'PHONE', merchantName: 'M' } as never)).toThrow()
		expect(() => buildNativePixInteractive({ key: 'x', keyType: 'PHONE' } as never)).toThrow()
	})
})
