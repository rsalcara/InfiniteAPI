import { jest } from '@jest/globals'
import { proto } from '../../../WAProto/index.js'
import type { AnyMessageContent, MessageContentGenerationOptions } from '../../Types'
import { generateWAMessageContent } from '../../Utils/messages'

const options = {
	upload: jest.fn()
} as unknown as MessageContentGenerationOptions

const cachedMediaOptions = (message: proto.IMessage) =>
	({
		upload: jest.fn(),
		mediaCache: {
			get: jest.fn(async () => proto.Message.encode(proto.Message.create(message)).finish()),
			set: jest.fn()
		}
	}) as unknown as MessageContentGenerationOptions

const roundTrip = (message: proto.IMessage) =>
	proto.Message.decode(proto.Message.encode(proto.Message.create(message)).finish())

describe('native button protobuf envelope', () => {
	it.each([
		['a non-array value', {}],
		['a null element', [null]],
		['a non-string label', [{ type: 'reply', id: 'option-1', text: 1 }]],
		['a non-string reply id', [{ type: 'reply', id: 1, text: 'Option 1' }]]
	])('rejects %s with a client error before button classification', async (_label, nativeButtons) => {
		await expect(
			generateWAMessageContent({ text: 'Choose an option', nativeButtons } as AnyMessageContent, options)
		).rejects.toMatchObject({ output: { statusCode: 400 } })
	})

	it('sends quick replies as a direct nativeFlow interactiveMessage (messageVersion 1, no viewOnce)', async () => {
		const content = await generateWAMessageContent(
			{
				text: 'Confirm the order?',
				footer: 'Order #12345',
				nativeButtons: [
					{ type: 'reply', id: 'confirm', text: 'Confirm' },
					{ type: 'reply', id: 'cancel', text: 'Cancel' }
				]
			} as AnyMessageContent,
			options
		)

		const decoded = roundTrip(content)

		expect(decoded.interactiveMessage?.body?.text).toBe('Confirm the order?')
		expect(decoded.interactiveMessage?.footer?.text).toBe('Order #12345')
		// messageVersion 1 é o formato que renderiza em Android+Web+iOS (validado ao vivo 2026-11-13).
		expect(decoded.interactiveMessage?.nativeFlowMessage?.messageVersion).toBe(1)
		const flowButtons = decoded.interactiveMessage?.nativeFlowMessage?.buttons ?? []
		expect(flowButtons.map(button => button.name)).toEqual(['quick_reply', 'quick_reply'])
		expect(JSON.parse(String(flowButtons[0]?.buttonParamsJson))).toMatchObject({
			id: 'confirm',
			display_text: 'Confirm'
		})
		expect(JSON.parse(String(flowButtons[1]?.buttonParamsJson))).toMatchObject({ id: 'cancel', display_text: 'Cancel' })
		// Sem viewOnce e sem legado: o interactiveMessage vai DIRETO no root.
		expect(decoded.viewOnceMessage).toBeNull()
		expect(decoded.buttonsMessage).toBeNull()
		expect(decoded.listMessage).toBeNull()
	})

	it('keeps ten quick replies as a direct nativeFlow interactiveMessage', async () => {
		const content = await generateWAMessageContent(
			{
				text: 'Choose an option',
				nativeButtons: Array.from({ length: 10 }, (_, index) => ({
					type: 'reply' as const,
					id: `option-${index + 1}`,
					text: `Option ${index + 1}`
				}))
			} as AnyMessageContent,
			options
		)

		const decoded = roundTrip(content)

		expect(decoded.listMessage).toBeNull()
		expect(decoded.buttonsMessage).toBeNull()
		expect(decoded.viewOnceMessage).toBeNull()
		expect(decoded.interactiveMessage?.nativeFlowMessage?.messageVersion).toBe(1)
		expect(decoded.interactiveMessage?.nativeFlowMessage?.buttons).toHaveLength(10)
	})

	// WhatsApp Web e iOS renderizam no máximo 10 botões de resposta rápida (limite oficial
	// da Meta, validado ao vivo). Acima disso não há container único que renderize na Web
	// (single_select/listMessage/viewOnce falham), então rejeitamos e orientamos a paginar.
	it.each([11, 16, 17, 30, 31])('rejects %i quick replies — caller must paginate (max 10)', async count => {
		await expect(
			generateWAMessageContent(
				{
					text: 'Choose an option',
					footer: 'Available all day',
					nativeButtons: Array.from({ length: count }, (_, index) => ({
						type: 'reply' as const,
						id: `option-${index + 1}`,
						text: `Option ${index + 1}`
					}))
				} as AnyMessageContent,
				options
			)
		).rejects.toMatchObject({ output: { statusCode: 400 } })
	})

	it('rejects more than ten quick replies with a pagination hint', async () => {
		await expect(
			generateWAMessageContent(
				{
					text: 'Choose an option',
					nativeButtons: Array.from({ length: 11 }, (_, index) => ({
						type: 'reply' as const,
						id: `option-${index + 1}`,
						text: `Option ${index + 1}`
					}))
				} as AnyMessageContent,
				options
			)
		).rejects.toThrow('Máximo 10 botões de resposta rápida')
	})

	it.each([
		['id', { type: 'reply', id: '', text: 'Missing id' }],
		['text', { type: 'reply', id: 'missing-text', text: '' }]
	] as const)('rejects an empty reply %s before selecting an envelope', async (_field, invalidButton) => {
		const buttons = Array.from({ length: 4 }, (_, index) => ({
			type: 'reply' as const,
			id: `option-${index + 1}`,
			text: `Option ${index + 1}`
		}))
		buttons[0] = invalidButton

		await expect(
			generateWAMessageContent({ text: 'Choose an option', nativeButtons: buttons } as AnyMessageContent, options)
		).rejects.toThrow(`Button ${_field} is required and cannot be empty`)
	})

	it.each([
		[
			'headerImage',
			{ url: 'https://example.com/header.jpg' },
			{ imageMessage: { url: 'https://cdn.example.com/header.enc', directPath: '/mms/image/header' } },
			'imageMessage'
		],
		[
			'headerVideo',
			{ url: 'https://example.com/header.mp4' },
			{ videoMessage: { url: 'https://cdn.example.com/header.enc', directPath: '/mms/video/header' } },
			'videoMessage'
		]
	] as const)('preserves %s for quick replies', async (field, media, cachedMessage, expectedField) => {
		const content = await generateWAMessageContent(
			{
				text: 'Choose an option',
				nativeButtons: [
					{ type: 'reply', id: 'first', text: 'First' },
					{ type: 'reply', id: 'second', text: 'Second' }
				],
				[field]: media
			} as AnyMessageContent,
			cachedMediaOptions(cachedMessage)
		)
		const header = roundTrip(content).interactiveMessage?.header

		expect(header?.hasMediaAttachment).toBe(true)
		expect(header?.[expectedField]).toBeTruthy()
	})

	it.each(['headerImage', 'headerVideo'] as const)(
		'rejects %s when more than ten replies are requested',
		async field => {
			await expect(
				generateWAMessageContent(
					{
						text: 'Choose an option',
						nativeButtons: Array.from({ length: 11 }, (_, index) => ({
							type: 'reply' as const,
							id: `option-${index + 1}`,
							text: `Option ${index + 1}`
						})),
						[field]: { url: 'https://example.com/header' }
					} as AnyMessageContent,
					options
				)
			).rejects.toThrow('Máximo 10 botões de resposta rápida')
		}
	)

	it('encodes CTA buttons as a direct interactiveMessage (no viewOnce)', async () => {
		const content = await generateWAMessageContent(
			{
				text: 'Store channels',
				nativeButtons: [
					{ type: 'url', text: 'Website', url: 'https://example.com' },
					{ type: 'copy', text: 'Copy code', copyText: 'ABC123' },
					{ type: 'call', text: 'Call', phoneNumber: '+5511999999999' }
				]
			} as AnyMessageContent,
			options
		)

		const decoded = roundTrip(content)

		// CTA vai DIRETO no root (sem viewOnce — o viewOnce não chega, medido ao vivo).
		expect(decoded.viewOnceMessage).toBeNull()
		expect(decoded.buttonsMessage).toBeNull()
		expect(decoded.interactiveMessage?.nativeFlowMessage?.messageVersion).toBe(1)
		expect(decoded.interactiveMessage?.nativeFlowMessage?.buttons?.map(button => button.name)).toEqual([
			'cta_url',
			'cta_copy',
			'cta_call'
		])
	})
})
