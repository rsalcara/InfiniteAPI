/**
 * Lote 5 parity with the app (w4b 2.26.40.73): business profile, cover photo,
 * order details, product and catalog-share messages, product list node and quick
 * replies.
 */
import { readFileSync } from 'fs'
import { join } from 'path'
import { proto } from '../../../WAProto/index.js'
import type { BaileysEventEmitter, ChatMutation } from '../../Types'
import { businessProfileEditFields, businessProfileIq } from '../../Utils/business'
import {
	CATALOG_GRAPHQL_OPERATION_NAMES,
	catalogVariables,
	collectionsVariables,
	productAddVariables,
	productDeleteVariables,
	productEditVariables
} from '../../Utils/business-graphql'
import { chatModificationToAppPatch, processSyncAction } from '../../Utils/chat-utils'
import { generateWAMessageContent } from '../../Utils/messages'

const ME = '5511999990050@s.whatsapp.net'
const CHAT = '5511999990061@s.whatsapp.net'
// 1x1 transparent PNG
const PIXEL = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
	'base64'
)
const upload = async () => ({ mediaUrl: 'https://mmg.whatsapp.net/v/t62/x.enc', directPath: '/v/t62/x.enc' })
const generate = (message: object) =>
	generateWAMessageContent(message as never, { upload, userJid: ME, jid: CHAT, jpegThumbnail: '' } as never)

describe('business profile edit (X/C27421C9a.A02)', () => {
	it('sends one field per IQ, without `to`, in the app order', () => {
		const fields = businessProfileEditFields({
			websites: ['https://a.example'],
			email: 'loja@example.com',
			description: 'Loja',
			categories: ['133436743388217'],
			address: 'Rua A, 1'
		})
		expect(fields.map(field => field.map(node => node.tag))).toEqual([
			['description'],
			['categories'],
			['address', 'latitude', 'longitude'],
			['email'],
			['website']
		])
		const iq = businessProfileIq(fields[0]!)
		expect(iq.attrs).toEqual({ type: 'set', xmlns: 'w:biz' })
		expect((iq.content as { attrs: object }[])[0]!.attrs).toEqual({ v: '3', mutation_type: 'delta' })
	})

	it('writes the coordinates as the app does, 0.0 when unknown', () => {
		const [address] = businessProfileEditFields({ address: 'Rua A, 1', latitude: -23.55, longitude: -46 })
		expect(address!.map(node => node.content)).toEqual(['Rua A, 1', '-23.55', '-46.0'])
		const [unknown] = businessProfileEditFields({ address: 'Rua B' })
		expect(unknown!.map(node => node.content)).toEqual(['Rua B', '0.0', '0.0'])
	})

	it('clears websites and hours with empty nodes, and takes 1 to 3 category ids', () => {
		expect(businessProfileEditFields({ websites: [] })).toEqual([[{ tag: 'website', attrs: {} }]])
		expect(businessProfileEditFields({ hours: null })).toEqual([[{ tag: 'business_hours', attrs: {} }]])
		const categories = businessProfileEditFields({ categories: ['1', '2', '3'] })[0]![0]!
		expect((categories.content as { attrs: object }[]).map(node => node.attrs)).toEqual([
			{ id: '1' },
			{ id: '2' },
			{ id: '3' }
		])
		expect(() => businessProfileEditFields({ categories: [] })).toThrow('1 to 3')
		expect(() => businessProfileEditFields({ categories: ['1', '2', '3', '4'] })).toThrow('1 to 3')
		expect(() => businessProfileEditFields({})).toThrow('at least one field')
	})

	it('builds the hours in minutes, with the timezone only when set', () => {
		const hours = businessProfileEditFields({
			hours: {
				days: [
					{ day: 'mon', mode: 'specific_hours', openTimeInMinutes: '540', closeTimeInMinutes: '1080' },
					{ day: 'sun', mode: 'open_24h' }
				]
			}
		})[0]![0]
		expect(hours).toEqual({
			tag: 'business_hours',
			attrs: {},
			content: [
				{
					tag: 'business_hours_config',
					attrs: { day_of_week: 'mon', mode: 'specific_hours', open_time: '540', close_time: '1080' }
				},
				{ tag: 'business_hours_config', attrs: { day_of_week: 'sun', mode: 'open_24h' } }
			]
		})
	})
})

describe('cover photo and order details (socket wiring)', () => {
	const business = readFileSync(join(process.cwd(), 'src/Socket/business.ts'), 'utf8')
	const body = (name: string) => {
		const start = business.indexOf(`\tconst ${name} = `)
		return business.slice(start, business.indexOf('\n\tconst ', start + 1))
	}

	it('announces the cover only after the upload gave an id, with empty ts and token when absent', () => {
		const cover = body('updateCoverPhoto')
		expect(cover.indexOf('if (!fbid)')).toBeLessThan(cover.indexOf('await query('))
		expect(cover).toContain("ts: ts ? String(ts) : '', token: meta_hmac ?? ''")
		expect(cover).not.toContain('S_WHATSAPP_NET')
	})

	it('asks for the order images at 400x400 (X/C36570FzR.A01)', () => {
		const order = body('getOrderDetails')
		expect(order.match(/Buffer\.from\('400'\)/g)).toHaveLength(2)
		expect(order).not.toContain("Buffer.from('100')")
	})
})

describe('product and catalog-share messages (X/E46.A00, X/C33118Egf)', () => {
	it('sends a product with the catalog owner (ours by default) and the image count', async () => {
		const content = await generate({ product: { productImage: PIXEL, productId: 'P1', title: 'Camisa' } })
		expect(content.productMessage?.businessOwnerJid).toBe(ME)
		expect(content.productMessage?.product?.productImageCount).toBe(1)
		expect(content.productMessage?.product?.productId).toBe('P1')
	})

	it('keeps a given catalog owner and image count', async () => {
		const owner = '5511999990077@s.whatsapp.net'
		const content = await generate({
			product: { productImage: PIXEL, productId: 'P2', productImageCount: 3 },
			businessOwnerJid: owner
		})
		expect(content.productMessage?.businessOwnerJid).toBe(owner)
		expect(content.productMessage?.product?.productImageCount).toBe(3)
	})

	it('shares the whole catalog as its link with an image preview (X/C32220EGx)', async () => {
		const content = await generate({ productCatalog: { catalogImage: PIXEL, title: 'Loja', description: 'Tudo' } })
		const link = 'https://wa.me/c/5511999990050'
		expect(content.productMessage).toBeFalsy()
		expect(content.extendedTextMessage?.text).toBe(`Tudo\n${link}`)
		expect(content.extendedTextMessage?.matchedText).toBe(link)
		expect(content.extendedTextMessage?.title).toBe('Loja')
		expect(content.extendedTextMessage?.previewType).toBe(proto.Message.ExtendedTextMessage.PreviewType.IMAGE)
		expect(content.extendedTextMessage?.jpegThumbnail?.length).toBeGreaterThan(0)
	})

	it('sends only the link without a description, and does not repeat a link already in it', async () => {
		const owner = '5511999990077@s.whatsapp.net'
		const link = 'https://wa.me/c/5511999990077'
		const bare = await generate({ productCatalog: { catalogImage: PIXEL, businessOwnerJid: owner } })
		expect(bare.extendedTextMessage?.text).toBe(link)
		expect(bare.extendedTextMessage?.title).toBeFalsy()
		const linked = await generate({
			productCatalog: { catalogImage: PIXEL, businessOwnerJid: owner, description: `Veja: ${link}` }
		})
		expect(linked.extendedTextMessage?.text).toBe(`Veja: ${link}`)
	})

	it('needs the phone number of the catalog owner', async () => {
		await expect(
			generate({ productCatalog: { catalogImage: PIXEL, businessOwnerJid: '123456789012345@lid' } })
		).rejects.toThrow('phone number of the catalog owner')
	})
})

describe('product list biz node (smali X/EjC.2)', () => {
	const send = readFileSync(join(process.cwd(), 'src/Socket/messages-send.ts'), 'utf8')
	const start = send.indexOf("if (buttonType === 'list') {")
	const branch = send.slice(start, send.indexOf('} else {', start))

	it('sends only the type on a list of catalog products, as the app', () => {
		expect(branch).toContain('listMsg?.listType === proto.Message.ListMessage.ListType.PRODUCT_LIST')
		expect(branch).toMatch(/isProductList\s*\?\s*\{ type: 'product_list' \}/)
	})

	it('keeps every other list with the node it always had', () => {
		expect(branch).toMatch(/:\s*\{\s*type: 'product_list',\s*v: '2'\s*\}/)
	})
})

describe('quick replies (X/G6X, X/C39134HFm)', () => {
	it('sends deleted and count always, and the rest only when there is any', () => {
		const patch = chatModificationToAppPatch({ quickReply: { id: '7', shortcut: 'oi', message: 'Olá!' } }, '')
		expect(patch.index).toEqual(['quick_reply', '7'])
		expect(patch.type).toBe('regular')
		expect(patch.apiVersion).toBe(2)
		expect(patch.syncAction.quickReplyAction).toEqual({ deleted: false, count: 0, message: 'Olá!', shortcut: 'oi' })
	})

	it('keeps keywords, count and label ids when given', () => {
		const patch = chatModificationToAppPatch(
			{
				quickReply: {
					id: '8',
					shortcut: 'pix',
					message: 'Chave',
					keywords: ['pix'],
					count: 4,
					associatedLabelIds: ['2']
				}
			},
			''
		)
		expect(patch.syncAction.quickReplyAction).toEqual({
			deleted: false,
			count: 4,
			message: 'Chave',
			shortcut: 'pix',
			keywords: ['pix'],
			associatedLabelIds: ['2']
		})
	})

	it('removes with deleted and count only, still a SET', () => {
		const patch = chatModificationToAppPatch({ quickReply: { id: '7', deleted: true } }, '')
		expect(patch.syncAction.quickReplyAction).toEqual({ deleted: true, count: 0 })
		expect(patch.operation).toBe(proto.SyncdMutation.SyncdOperation.SET)
	})

	it('takes only a positive 32-bit integer id (the phone ignores any other)', () => {
		expect(() => chatModificationToAppPatch({ quickReply: { id: 'abc', shortcut: 'x', message: 'y' } }, '')).toThrow(
			'32-bit'
		)
		expect(() =>
			chatModificationToAppPatch({ quickReply: { id: '4294967296', shortcut: 'x', message: 'y' } }, '')
		).toThrow('32-bit')
		expect(
			chatModificationToAppPatch({ quickReply: { timestamp: '12', shortcut: 'x', message: 'y' } }, '').index
		).toEqual(['quick_reply', '12'])
	})

	it('tells consumers about a quick reply synced from the phone', () => {
		const emitted: { event: string; data: unknown }[] = []
		const ev = {
			emit: (event: string, data: unknown) => emitted.push({ event, data })
		} as unknown as BaileysEventEmitter
		const mutation: ChatMutation = {
			syncAction: {
				value: {
					timestamp: 1_700_000_000_000,
					quickReplyAction: { shortcut: 'oi', message: 'Olá!', count: 2, deleted: false }
				}
			},
			index: ['quick_reply', '3'],
			operation: proto.SyncdMutation.SyncdOperation.SET
		}
		processSyncAction(mutation, ev, { id: ME })
		expect(emitted).toEqual([
			{
				event: 'quick-replies.update',
				data: {
					id: '3',
					shortcut: 'oi',
					message: 'Olá!',
					keywords: [],
					count: 2,
					deleted: false,
					associatedLabelIds: [],
					timestamp: 1_700_000_000_000
				}
			}
		])
	})
})

describe('catalog through the app GraphQL operations (X/G16, X/G13, X/TSK, X/H1R)', () => {
	it('builds the catalog and collections pages as the app, under variables.request (X/H1O.A01)', () => {
		expect(catalogVariables({ jid: ME, limit: 20, cursor: 'NEXT', sessionId: 'S' })).toEqual({
			request: {
				product_catalog: {
					jid: ME,
					limit: '20',
					width: '100',
					height: '100',
					after: 'NEXT',
					catalog_session_id: 'S'
				}
			}
		})
		expect(collectionsVariables({ bizJid: ME, collectionLimit: 10, sessionId: 'S' })).toEqual({
			request: {
				collections: {
					biz_jid: ME,
					collection_limit: 10,
					item_limit: 10,
					width: 100,
					height: 100,
					catalog_session_id: 'S'
				}
			}
		})
	})

	it('builds a product add, edit and delete as the app (price ×1000 as text)', () => {
		const product = {
			name: 'Camiseta',
			description: 'Algodão',
			price: 59900,
			currency: 'BRL',
			isHidden: false,
			retailerId: 'SKU-1',
			url: 'https://loja.example/camiseta',
			originCountryCode: undefined,
			images: []
		}
		const add = productAddVariables(product, ME, [{ url: 'https://mmg.example/i.jpg' }], 'S') as {
			request: { product: Record<string, unknown> }
		}
		expect(add.request.product).toEqual({
			biz_jid: ME,
			product_info: {
				name: 'Camiseta',
				description: 'Algodão',
				url: 'https://loja.example/camiseta',
				price: '59900',
				currency: 'BRL',
				is_hidden: false,
				retailer_id: 'SKU-1',
				media: { image: [{ url: 'https://mmg.example/i.jpg' }] }
			},
			width: 100,
			height: 100,
			catalog_session_id: 'S'
		})
		const edit = productEditVariables('P1', product, ME, [], 'S') as { request: { product: Record<string, unknown> } }
		expect(edit.request.product.product_id).toBe('P1')
		expect(productDeleteVariables(['P1', 'P2'], ME, 'S')).toEqual({
			request: { catalog_session_id: 'S', product_ids: ['P1', 'P2'], biz_jid: ME }
		})
		expect(CATALOG_GRAPHQL_OPERATION_NAMES.productAdd).toBe('WhatsAppCatalogAddProduct')
	})

	it('goes through the app GraphQL when configured, else the w:biz:catalog IQs', () => {
		const business = readFileSync(join(process.cwd(), 'src/Socket/business.ts'), 'utf8')
		for (const name of ['getCatalog', 'getCollections', 'productUpdate', 'productCreate', 'productDelete']) {
			const start = business.indexOf(`\tconst ${name} = `)
			const body = business.slice(start, business.indexOf('\n\tconst ', start + 1))
			expect(body).toContain('viaCatalogGraphql(')
			expect(body).toContain(`${name}Iq(`)
		}

		// Mutations write this account as the app does (X/H1O.A02): its LID when it has one.
		expect(business).toContain(
			'const ownCatalogJid = () => jidNormalizedUser(authState.creds.me?.lid || authState.creds.me?.id)'
		)
		expect(business).not.toContain('ownBizJid')
	})
})
