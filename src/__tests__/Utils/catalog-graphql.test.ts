/**
 * The catalog through the app's GraphQL (w4b 2.26.40.73): the variables of
 * every operation and the transport's routes, tokens and errors.
 */
import type { Boom } from '@hapi/boom'
import { jest } from '@jest/globals'
import {
	CATALOG_GRAPHQL_MUTATIONS,
	CATALOG_GRAPHQL_OPERATION_NAMES,
	CATALOG_GRAPHQL_PERSISTED_OPERATIONS,
	CATALOG_GRAPHQL_READS,
	CATALOG_READ_APP_TOKEN,
	catalogCreateVariables,
	type CatalogGraphqlContext,
	catalogGraphqlError,
	type CatalogGraphqlOperation,
	categoriesVariables,
	collectionCreateVariables,
	collectionsRemoveVariables,
	collectionUpdateVariables,
	collectionVariables,
	commerceSettingsVariables,
	isCatalogGraphqlUnavailable,
	makeAppCatalogGraphqlTransport,
	parseCatalogGraphqlRead,
	productAddVariables,
	productAppealVariables,
	productListVariables,
	productReportVariables,
	productVariables,
	productVisibilityVariables,
	promotionsVariables,
	serializeCatalogGraphqlBody
} from '../../Utils/business-graphql'

const ME = '5511999990050@s.whatsapp.net'
const OTHER = '5511999990061@s.whatsapp.net'
const EAAG = 'EAAG-user-token'
const WAAV = 'WAAV-canonical-token'

const PRODUCT_JSON = {
	id: '7001',
	name: 'Camiseta',
	description: 'Algodão',
	price: '59900',
	currency: 'BRL',
	retailer_id: 'SKU-1',
	url: 'https://loja.example/camiseta',
	is_hidden: 'ISHIDDEN_TRUE',
	media: {
		images: [{ id: 'm1', request_image_url: 'https://req.example/a', original_image_url: 'https://orig.example/a' }]
	},
	status_info: { status: 'APPROVED', can_appeal: false }
}

type Sent = { url: string; body: Record<string, unknown>; raw: string }

/** A fetch that records each request and answers the queued JSON bodies in order. */
const fakeFetch = (...answers: unknown[]) => {
	const sent: Sent[] = []
	const impl = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
		const raw = String(init?.body)
		sent.push({ url: String(url), body: JSON.parse(raw), raw })
		const answer = answers.shift()
		return new Response(JSON.stringify(answer), { status: 200 })
	})
	return { sent, impl: impl as unknown as typeof fetch }
}

const context = (overrides: Partial<CatalogGraphqlContext> = {}): CatalogGraphqlContext => ({
	bizJid: ME,
	query: async () => ({ tag: 'iq', attrs: {} }),
	upload: async () => ({ url: 'https://mmg.example/i.jpg' }),
	userToken: async () => EAAG,
	canonicalToken: () => WAAV,
	...overrides
})

const transport = makeAppCatalogGraphqlTransport({ lang: 'pt_BR' })
const run = (operation: CatalogGraphqlOperation, ctx: CatalogGraphqlContext, targetJid?: string) =>
	transport({ operation, name: operation, variables: { request: {} }, targetJid, context: ctx })

describe('catalog GraphQL variables, as the app builds them', () => {
	it('reads: one product, a list, a collection, categories and promotions', () => {
		expect(productVariables({ jid: OTHER, productId: '7001', sessionId: 'S' })).toEqual({
			request: { product: { jid: OTHER, product_id: '7001', width: '100', height: '100', catalog_session_id: 'S' } }
		})
		expect(productListVariables({ jid: OTHER, productIds: ['1', '2'], sessionId: 'S' })).toEqual({
			request: {
				product_list: {
					jid: OTHER,
					products: [{ id: '1' }, { id: '2' }],
					width: '100',
					height: '100',
					catalog_session_id: 'S'
				}
			}
		})
		expect(collectionVariables({ bizJid: ME, id: 'C1', limit: 10, sessionId: 'S' })).toEqual({
			request: {
				collection: {
					biz_jid: ME,
					id: 'C1',
					limit: 10,
					width: 100,
					height: 100,
					is_category: false,
					catalog_session_id: 'S'
				}
			}
		})
		expect(categoriesVariables({ bizJid: ME, categoryIds: ['10'], sessionId: 'S' })).toEqual({
			request: {
				categories: {
					biz_jid: ME,
					image_dimensions: { width: 100, height: 100 },
					category_ids: [{ category_id: '10' }],
					catalog_session_id: 'S'
				}
			}
		})
		expect(promotionsVariables({ bizJid: ME, sessionId: 'S' })).toEqual({
			request: { promotions: { biz_jid: ME, image_dimensions: { width: 100, height: 100 }, catalog_session_id: 'S' } }
		})
	})

	it('sends compliance only as the app compliance form does (X/TLI, X/SNS.A00)', () => {
		const base = { name: 'Capa', description: 'Silicone', price: 59900, currency: 'BRL', images: [] }
		const info = (originCountryCode: string | undefined) =>
			(
				productAddVariables({ ...base, originCountryCode }, ME, [], 'S') as {
					request: { product: { product_info: Record<string, unknown> } }
				}
			).request.product.product_info
		// No country (the server has the compliance form off): neither field.
		expect(info(undefined)).not.toHaveProperty('compliance_category')
		expect(info(undefined)).not.toHaveProperty('compliance_info')
		// "N/A": exempt from the country of origin.
		expect(info('N/A')).toMatchObject({ compliance_category: 'COUNTRY_ORIGIN_EXEMPT' })
		expect(info('N/A')).not.toHaveProperty('compliance_info')
		// A country of origin.
		expect(info('IN')).toMatchObject({ compliance_info: { country_code_origin: 'IN' } })
		expect(info('IN')).not.toHaveProperty('compliance_category')
	})

	it('mutations: catalog, visibility, appeal, report, collections and cart', () => {
		expect(catalogCreateVariables(ME, 'S')).toEqual({
			request: { product_catalog: { biz_jid: ME, catalog_session_id: 'S' } }
		})
		expect(productVisibilityVariables(['1', '2'], true, ME, 'S')).toEqual({
			request: {
				catalog_session_id: 'S',
				products: [
					{ product_id: '1', is_hidden: true },
					{ product_id: '2', is_hidden: true }
				],
				jid: ME
			}
		})
		expect(productAppealVariables('1', ME, 'Produto permitido', 'S')).toEqual({
			request: { product_id: '1', jid: ME, reason: 'Produto permitido', catalog_session_id: 'S' }
		})
		expect(productReportVariables(OTHER, '9', 'spam', 'S')).toEqual({
			request: { jid: OTHER, product_id: '9', catalog_session_id: 'S', reason: 'spam' }
		})
		expect(collectionCreateVariables(ME, 'Verão', ['1', '2'], 'S')).toEqual({
			request: { collection: { biz_jid: ME, catalog_session_id: 'S', name: 'Verão', product_ids: ['1', '2'] } }
		})
		expect(
			collectionUpdateVariables({
				bizJid: ME,
				id: 'C1',
				name: 'Inverno',
				add: ['3'],
				remove: ['1'],
				move: [{ productId: '2', from: 1, to: 0 }],
				sessionId: 'S'
			})
		).toEqual({
			request: {
				collection: {
					id: 'C1',
					biz_jid: ME,
					name: 'Inverno',
					catalog_session_id: 'S',
					add: { ids: ['3'] },
					remove: { ids: ['1'] },
					move: { ids: [{ element_value: '2', to_idx: '0', from_idx: '1' }] }
				}
			}
		})
		expect(collectionsRemoveVariables(ME, ['C1', 'C2'], 'S')).toEqual({
			request: { biz_jid: ME, catalog_session_id: 'S', remove: [{ collection_id: 'C1' }, { collection_id: 'C2' }] }
		})
		expect(commerceSettingsVariables(ME, false)).toEqual({ request: { cart_enabled: false, biz_jid: ME } })
	})

	it('sends every operation under its app name, doc_id and schema (persist_ids assets)', () => {
		for (const spec of Object.values(CATALOG_GRAPHQL_MUTATIONS)) {
			const registered =
				CATALOG_GRAPHQL_PERSISTED_OPERATIONS[spec.name as keyof typeof CATALOG_GRAPHQL_PERSISTED_OPERATIONS]
			expect(registered).toEqual({ docId: spec.docId, schema: spec.schema })
		}

		expect(Object.keys(CATALOG_GRAPHQL_PERSISTED_OPERATIONS)).toHaveLength(18)
		expect(CATALOG_GRAPHQL_OPERATION_NAMES.collectionsRemove).toBe('WhatsAppCatalogUpdateCollectionList')
	})

	it('writes doc_id as a bare JSON number without losing digits', () => {
		const raw = serializeCatalogGraphqlBody({
			variables: { request: {} },
			accessToken: CATALOG_READ_APP_TOKEN,
			docId: '9524738300898788',
			lang: 'pt_BR'
		})
		expect(raw).toContain('"doc_id":9524738300898788,')
		expect(raw).toContain('"lang":"pt_BR"')
		expect(raw).toContain('"Content-Type":"application/json"')
	})
})

describe('catalog GraphQL transport (X/C39945HfS, X/HHC, X/AbstractC131955se)', () => {
	it('reads another business with the app token on graph.whatsapp.com/graphql/catalog', async () => {
		const { sent, impl } = fakeFetch({
			data: {
				xwa_product_catalog_get_product_catalog: {
					product_catalog: { products: [PRODUCT_JSON], paging: { after: 'NEXT' } }
				}
			}
		})
		const result = await run('catalog', context({ fetch: impl }), OTHER)
		expect(sent[0]!.url).toBe('https://graph.whatsapp.com/graphql/catalog')
		expect(sent[0]!.body.access_token).toBe(CATALOG_READ_APP_TOKEN)
		expect(sent[0]!.raw).toContain(`"doc_id":${CATALOG_GRAPHQL_READS.catalog.docId}`)
		expect(result.nextPageCursor).toBe('NEXT')
		expect(result.products?.[0]).toMatchObject({
			id: '7001',
			name: 'Camiseta',
			price: 59900,
			currency: 'BRL',
			retailerId: 'SKU-1',
			isHidden: true,
			imageUrls: { requested: 'https://req.example/a', original: 'https://orig.example/a' },
			reviewStatus: { whatsapp: 'APPROVED' }
		})
	})

	it("reads this account's catalog with the user token on graph.facebook.com/graphql/", async () => {
		const { sent, impl } = fakeFetch({
			data: { xfb_whatsapp_catalog: { product_catalog: { products: [PRODUCT_JSON] } } }
		})
		const result = await run('catalog', context({ fetch: impl }), '5511999990050:12@s.whatsapp.net')
		expect(sent[0]!.url).toBe('https://graph.facebook.com/graphql/')
		expect(sent[0]!.body.access_token).toBe(EAAG)
		expect(sent[0]!.raw).toContain(`"doc_id":${CATALOG_GRAPHQL_READS.catalog.ownDocId}`)
		expect(result.products).toHaveLength(1)
	})

	it('reads its own catalog on the app-token route when the account has no user token', async () => {
		const { sent, impl } = fakeFetch({ data: { xwa_product_catalog_get_collections: { collections: [] } } })
		await run('collections', context({ fetch: impl, userToken: async () => undefined }), ME)
		expect(sent[0]!.url).toBe('https://graph.whatsapp.com/graphql/catalog')
		expect(sent[0]!.body.access_token).toBe(CATALOG_READ_APP_TOKEN)
	})

	it('sends the facebook-schema mutations to graph.facebook.com with the user token', async () => {
		const { sent, impl } = fakeFetch({ data: { xfb_whatsapp_catalog_add_product: { product: PRODUCT_JSON } } })
		const result = await run('productAdd', context({ fetch: impl }))
		expect(sent[0]!.url).toBe('https://graph.facebook.com/graphql')
		expect(sent[0]!.body.access_token).toBe(EAAG)
		expect(sent[0]!.raw).toContain(`"doc_id":${CATALOG_GRAPHQL_MUTATIONS.productAdd.docId}`)
		expect(result.product?.id).toBe('7001')
	})

	it('reads the delete count, the created collection and the success flags', async () => {
		const { impl } = fakeFetch(
			{ data: { xfb_whatsapp_catalog_delete_product: { deleted_count: 2 } } },
			{ data: { xfb_whatsapp_catalog_create_collection: { collection: { id: 'C1', name: 'Verão', products: [] } } } },
			{ data: { xfb_whatsapp_catalog_product_visibility_update: { success: false } } }
		)
		const ctx = context({ fetch: impl })
		expect((await run('productDelete', ctx)).deleted).toBe(2)
		expect((await run('collectionCreate', ctx)).collection).toMatchObject({ id: 'C1', name: 'Verão' })
		expect((await run('productVisibility', ctx)).success).toBe(false)
	})

	it('reads the linked catalog eligibility (no variables)', async () => {
		const { sent, impl } = fakeFetch({
			data: {
				xfb_catalog_linking_to_wa_eligibility: {
					eligibility_status: 'ELIGIBLE',
					eligible_business_id: '1',
					eligible_business_name: 'Loja',
					eligible_waba_id: '2'
				}
			}
		})
		const result = await transport({
			operation: 'linkedCatalogEligibility',
			name: 'WhatsAppCatalogGetLinkedCatalogEligibility',
			variables: {},
			context: context({ fetch: impl })
		})
		expect(sent[0]!.body.variables).toEqual({})
		expect(result.eligibility).toEqual({ status: 'ELIGIBLE', businessId: '1', businessName: 'Loja', wabaId: '2' })
	})

	it('sends the report (www) to graph.whatsapp.com with the canonical token', async () => {
		const { sent, impl } = fakeFetch({ data: { xwa_whatsapp_catalog_report_product: {} } })
		await run('productReport', context({ fetch: impl }))
		expect(sent[0]!.url).toBe('https://graph.whatsapp.com/graphql')
		expect(sent[0]!.body.access_token).toBe(WAAV)
		expect(sent[0]!.raw).toContain(`"doc_id":${CATALOG_GRAPHQL_MUTATIONS.productReport.docId}`)
	})

	it('re-mints the user token once when Graph rejects it (OAuth 190)', async () => {
		const { sent, impl } = fakeFetch(
			{ error: { message: 'Invalid OAuth access token', code: 190 } },
			{ data: { xfb_whatsapp_catalog_product_visibility_update: { success: true } } }
		)
		const userToken = jest.fn(async (refresh?: boolean) => (refresh ? 'EAAG-fresh' : EAAG))
		const result = await run('productVisibility', context({ fetch: impl, userToken }))
		expect(userToken).toHaveBeenLastCalledWith(true)
		expect(sent.map(request => request.body.access_token)).toEqual([EAAG, 'EAAG-fresh'])
		expect(result.success).toBe(true)
	})

	it('fails a mutation with catalog_graphql_token_unavailable when the account has no token', async () => {
		const { sent, impl } = fakeFetch()
		const err = await run('collectionCreate', context({ fetch: impl, userToken: async () => undefined })).catch(e => e)
		expect(isCatalogGraphqlUnavailable(err)).toBe(true)
		expect((err as Boom).output.statusCode).toBe(412)
		expect(sent).toHaveLength(0)
	})

	it("maps the app's catalog and product errors", async () => {
		const { impl } = fakeFetch({ errors: [{ message: 'Product not found', extensions: { error_code: 2498049 } }] })
		const err = (await run('product', context({ fetch: impl }), OTHER).catch(e => e)) as Boom
		expect(err.output.statusCode).toBe(404)
		expect(err.data).toMatchObject({ code: 2498049, reason: 'not_found' })

		const field = catalogGraphqlError({ error: { message: 'too long', code: 3095053 } }, 'WhatsAppCatalogAddProduct')!
		expect(field.output.statusCode).toBe(400)
		expect(field.data).toMatchObject({ field: 'description', rule: 'too-long', limit: 5000 })
		expect(catalogGraphqlError({ data: {} }, 'x')).toBeUndefined()

		// The generic server error keeps what says which field failed.
		const generic = catalogGraphqlError(
			{
				errors: [
					{
						message: 'A server error field_exception occured. Check server logs for details.',
						path: ['xfb_whatsapp_catalog_add_product'],
						extensions: { error_code: 2498049, severity: 'CRITICAL' }
					}
				]
			},
			'WhatsAppCatalogAddProduct'
		)!
		expect(generic.message).toContain('"path":["xfb_whatsapp_catalog_add_product"]')
		expect(generic.data).toMatchObject({ code: 2498049, graphqlError: { path: ['xfb_whatsapp_catalog_add_product'] } })
	})

	it('parses a single collection and the categories', () => {
		expect(
			parseCatalogGraphqlRead(
				'collection',
				{
					xwa_product_catalog_get_single_collection: {
						collection: {
							id: 'C1',
							name: 'Verão',
							products: [PRODUCT_JSON],
							status_info: { status: 'APPROVED', can_appeal: true },
							paging: { after: 'P2' }
						}
					}
				},
				'xwa_product_catalog_get_single_collection'
			)
		).toMatchObject({
			collection: { id: 'C1', name: 'Verão', status: { status: 'APPROVED', canAppeal: true } },
			nextPageCursor: 'P2'
		})
		expect(
			parseCatalogGraphqlRead(
				'categories',
				{
					xwa_product_catalog_get_categories: {
						categories: [
							{
								category: { id: '10', name: 'Roupas' },
								is_last_level: false,
								sub_categories: [{ category: { id: '11', name: 'Camisetas' } }]
							}
						]
					}
				},
				'xwa_product_catalog_get_categories'
			).categories
		).toEqual([{ id: '10', name: 'Roupas', isLastLevel: false, subCategories: [{ id: '11', name: 'Camisetas' }] }])
	})
})
