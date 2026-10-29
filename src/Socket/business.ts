import { Boom } from '@hapi/boom'
import type { GetCatalogOptions, ProductCreate, ProductUpdate, SocketConfig, WAMediaUpload } from '../Types'
import type { UpdateBussinesProfileProps } from '../Types/Bussines'
import { getRawMediaUploadData } from '../Utils'
import { mintBpAccessToken } from '../Utils/bp-access-token'
import {
	businessProfileEditFields,
	businessProfileIq,
	parseCatalogNode,
	parseCollectionsNode,
	parseOrderDetailsNode,
	parseProductNode,
	toProductNode,
	uploadingNecessaryImagesOfProduct
} from '../Utils/business'
import {
	CATALOG_GRAPHQL_OPERATION_NAMES,
	type CatalogCollectionMove,
	catalogCreateVariables,
	type CatalogGraphqlMutation,
	type CatalogGraphqlOperation,
	type CatalogGraphqlResult,
	type CatalogGraphqlTransport,
	catalogVariables,
	categoriesVariables,
	collectionCreateVariables,
	collectionsRemoveVariables,
	collectionsVariables,
	collectionUpdateVariables,
	collectionVariables,
	commerceSettingsVariables,
	isCatalogGraphqlUnavailable,
	linkedCatalogEligibilityVariables,
	makeAppCatalogGraphqlTransport,
	productAddVariables,
	productAppealVariables,
	productDeleteVariables,
	productEditVariables,
	productListVariables,
	productReportVariables,
	productVariables,
	productVisibilityVariables,
	promotionsVariables
} from '../Utils/business-graphql'
import { applyFetchAgentToRequestOptions } from '../Utils/proxy-route'
import { type BinaryNode, jidNormalizedUser, S_WHATSAPP_NET } from '../WABinary'
import { getBinaryNodeChild } from '../WABinary/generic-utils'
import { makeMessagesRecvSocket } from './messages-recv'

export const makeBusinessSocket = (config: SocketConfig) => {
	const sock = makeMessagesRecvSocket(config)
	const { authState, query, waUploadToServer, ev } = sock
	const { logger } = config

	/**
	 * Edits the business profile as the app does (`X/C27421C9a.A02`): one field per
	 * IQ, in the app's order (see `businessProfileEditFields`).
	 */
	const updateBussinesProfile = async (args: UpdateBussinesProfileProps) => {
		let result: BinaryNode | undefined
		for (const content of businessProfileEditFields(args)) {
			result = await query(businessProfileIq(content))
		}

		return result!
	}

	const updateCoverPhoto = async (photo: WAMediaUpload) => {
		const { fileSha256, filePath } = await getRawMediaUploadData(photo, 'biz-cover-photo')
		const fileSha256B64 = fileSha256.toString('base64')

		const { meta_hmac, fbid, ts } = await waUploadToServer(filePath, {
			fileEncSha256B64: fileSha256B64,
			mediaType: 'biz-cover-photo'
		})

		// Only an uploaded cover is announced; ts and token go empty when the upload
		// gave none, as the app sends them (`X/C27421C9a.A02` case 8, smali `C9a.1`).
		if (!fbid) {
			throw new Boom('Cover photo upload failed: missing fbid', { statusCode: 502 })
		}

		await query(
			businessProfileIq([
				{
					tag: 'cover_photo',
					attrs: { op: 'update', id: String(fbid), ts: ts ? String(ts) : '', token: meta_hmac ?? '' }
				}
			])
		)

		return fbid
	}

	const removeCoverPhoto = async (id: string) => {
		return await query(businessProfileIq([{ tag: 'cover_photo', attrs: { op: 'delete', id } }]))
	}

	// ─── Catalog through the app's GraphQL ────────────────────────────────────
	// `catalogGraphql: 'app'` is the engine's transport; a function replaces it.
	const catalogTransport: CatalogGraphqlTransport | undefined =
		config.catalogGraphql === 'app' ? makeAppCatalogGraphqlTransport() : config.catalogGraphql

	const graphFetch: typeof fetch = (url, init) =>
		fetch(url, applyFetchAgentToRequestOptions(init ?? {}, config.fetchAgent))

	// The catalog's user token is the app's SMBBloks credential: the same `EAAG…`
	// the engine mints from the canonical credential and keeps in
	// `creds.bpAccessToken`. A missing or rejected one is minted again here, one
	// mint at a time.
	let catalogTokenMint: Promise<string | undefined> | undefined
	const catalogUserToken = async (refresh = false): Promise<string | undefined> => {
		const stored = authState.creds.bpAccessToken
		const usable =
			!!stored?.accessToken?.length && (!stored.expiresAt || stored.expiresAt > Math.floor(Date.now() / 1000))
		if (usable && !refresh) {
			return stored.accessToken
		}

		const canonicalToken = authState.creds.canonicalCredential?.accessToken
		if (!canonicalToken?.length) {
			return undefined
		}

		catalogTokenMint ??= (async () => {
			try {
				const bp = await mintBpAccessToken(canonicalToken, { fetchImpl: graphFetch })
				ev.emit('creds.update', {
					bpAccessToken: {
						accessToken: bp.accessToken,
						...(bp.sessionCookies ? { sessionCookies: bp.sessionCookies } : {})
					}
				})
				return bp.accessToken
			} catch (err) {
				logger.warn({ err }, 'catalog GraphQL: Business user token mint failed')
				return undefined
			} finally {
				catalogTokenMint = undefined
			}
		})()
		return catalogTokenMint
	}

	/** One catalog operation through the app's GraphQL. */
	const catalogGraphql = (
		operation: CatalogGraphqlOperation,
		variables: Record<string, unknown>,
		targetJid?: string
	): Promise<CatalogGraphqlResult> =>
		catalogTransport!({
			operation,
			name: CATALOG_GRAPHQL_OPERATION_NAMES[operation],
			variables,
			targetJid,
			context: {
				bizJid: jidNormalizedUser(authState.creds.me?.id),
				query,
				upload: async media => {
					const uploaded = await uploadingNecessaryImagesOfProduct(
						{ images: [media] } as unknown as ProductCreate,
						waUploadToServer
					)
					return uploaded.images[0] as { url: string }
				},
				userToken: catalogUserToken,
				canonicalToken: () => authState.creds.canonicalCredential?.accessToken,
				fetch: graphFetch,
				logger
			}
		})

	/**
	 * An operation that has a `w:biz:catalog` IQ: through the app's GraphQL when
	 * configured, the IQ otherwise or when the account holds no token for it.
	 */
	const viaCatalogGraphql = async <T>(
		operation: CatalogGraphqlOperation,
		graphql: () => Promise<T>,
		iq: () => Promise<T>
	): Promise<T> => {
		if (!catalogTransport) {
			return iq()
		}

		try {
			return await graphql()
		} catch (err) {
			if (!isCatalogGraphqlUnavailable(err)) {
				throw err
			}

			logger.debug({ operation }, 'catalog GraphQL token unavailable — w:biz:catalog IQ')
			return iq()
		}
	}

	/** An operation only the app's GraphQL has. */
	const graphqlOnly = (operation: CatalogGraphqlOperation, variables: Record<string, unknown>, targetJid?: string) => {
		if (!catalogTransport) {
			throw new Boom(
				`${CATALOG_GRAPHQL_OPERATION_NAMES[operation]} needs the app catalog (SocketConfig.catalogGraphql)`,
				{ statusCode: 501, data: { operation, reason: 'catalog_graphql_not_configured' } }
			)
		}

		return catalogGraphql(operation, variables, targetJid)
	}

	/**
	 * This account in a catalog mutation, as the app writes it (`X/H1O.A02`): its
	 * LID when it has one (gate 30797), the phone-number jid otherwise. Live, with
	 * the phone-number jid WhatsAppCatalogAddProduct answered "Bad Request Error
	 * while getting catalog"; the reads, which work with it, keep it.
	 */
	const ownCatalogJid = () => jidNormalizedUser(authState.creds.me?.lid || authState.creds.me?.id)

	const getCatalog = async ({ jid, limit, cursor }: GetCatalogOptions) => {
		jid = jid || authState.creds.me?.id
		jid = jidNormalizedUser(jid)

		return viaCatalogGraphql(
			'catalog',
			async () => {
				const result = await catalogGraphql(
					'catalog',
					catalogVariables({ jid: jid, limit: limit || 10, ...(cursor ? { cursor } : {}) }),
					jid
				)
				return { products: result.products ?? [], nextPageCursor: result.nextPageCursor }
			},
			() => getCatalogIq(jid, limit, cursor)
		)
	}

	const getCatalogIq = async (jid: string, limit?: number, cursor?: string) => {
		const queryParamNodes: BinaryNode[] = [
			{
				tag: 'limit',
				attrs: {},
				content: Buffer.from((limit || 10).toString())
			},
			{
				tag: 'width',
				attrs: {},
				content: Buffer.from('100')
			},
			{
				tag: 'height',
				attrs: {},
				content: Buffer.from('100')
			}
		]

		if (cursor) {
			queryParamNodes.push({
				tag: 'after',
				attrs: {},
				content: cursor
			})
		}

		const result = await query({
			tag: 'iq',
			attrs: {
				to: S_WHATSAPP_NET,
				type: 'get',
				xmlns: 'w:biz:catalog'
			},
			content: [
				{
					tag: 'product_catalog',
					attrs: {
						jid,
						allow_shop_source: 'true'
					},
					content: queryParamNodes
				}
			]
		})
		return parseCatalogNode(result)
	}

	const getCollections = async (jid?: string, limit = 51) => {
		jid = jid || authState.creds.me?.id
		jid = jidNormalizedUser(jid)
		return viaCatalogGraphql(
			'collections',
			async () => {
				const result = await catalogGraphql(
					'collections',
					collectionsVariables({ bizJid: jid, collectionLimit: limit }),
					jid
				)
				return { collections: result.collections ?? [] }
			},
			() => getCollectionsIq(jid, limit)
		)
	}

	const getCollectionsIq = async (jid: string, limit: number) => {
		const result = await query({
			tag: 'iq',
			attrs: {
				to: S_WHATSAPP_NET,
				type: 'get',
				xmlns: 'w:biz:catalog',
				smax_id: '35'
			},
			content: [
				{
					tag: 'collections',
					attrs: {
						biz_jid: jid
					},
					content: [
						{
							tag: 'collection_limit',
							attrs: {},
							content: Buffer.from(limit.toString())
						},
						{
							tag: 'item_limit',
							attrs: {},
							content: Buffer.from(limit.toString())
						},
						{
							tag: 'width',
							attrs: {},
							content: Buffer.from('100')
						},
						{
							tag: 'height',
							attrs: {},
							content: Buffer.from('100')
						}
					]
				}
			]
		})

		return parseCollectionsNode(result)
	}

	// The app asks for the order images at 400x400 (`X/C36570FzR.A01`).
	const getOrderDetails = async (orderId: string, tokenBase64: string) => {
		const result = await query({
			tag: 'iq',
			attrs: {
				to: S_WHATSAPP_NET,
				type: 'get',
				xmlns: 'fb:thrift_iq',
				smax_id: '5'
			},
			content: [
				{
					tag: 'order',
					attrs: {
						op: 'get',
						id: orderId
					},
					content: [
						{
							tag: 'image_dimensions',
							attrs: {},
							content: [
								{
									tag: 'width',
									attrs: {},
									content: Buffer.from('400')
								},
								{
									tag: 'height',
									attrs: {},
									content: Buffer.from('400')
								}
							]
						},
						{
							tag: 'token',
							attrs: {},
							content: Buffer.from(tokenBase64)
						}
					]
				}
			]
		})

		return parseOrderDetailsNode(result)
	}

	/** The product a product add or edit answers; the app reads it back the same way. */
	const mutationProduct = (operation: CatalogGraphqlMutation, result: CatalogGraphqlResult) => {
		if (!result.product) {
			throw new Boom(`${CATALOG_GRAPHQL_OPERATION_NAMES[operation]} answered without the product`, {
				statusCode: 502,
				data: { operation }
			})
		}

		return result.product
	}

	const productUpdate = async (productId: string, update: ProductUpdate) => {
		update = await uploadingNecessaryImagesOfProduct(update, waUploadToServer)
		return viaCatalogGraphql(
			'productEdit',
			async () => {
				const images = update.images.map(image => image as { url: string })
				const result = await catalogGraphql(
					'productEdit',
					productEditVariables(productId, update, ownCatalogJid(), images)
				)
				return mutationProduct('productEdit', result)
			},
			() => productUpdateIq(productId, update)
		)
	}

	const productUpdateIq = async (productId: string, update: ProductUpdate) => {
		const editNode = toProductNode(productId, update)

		const result = await query({
			tag: 'iq',
			attrs: {
				to: S_WHATSAPP_NET,
				type: 'set',
				xmlns: 'w:biz:catalog'
			},
			content: [
				{
					tag: 'product_catalog_edit',
					attrs: { v: '1' },
					content: [
						editNode,
						{
							tag: 'width',
							attrs: {},
							content: '100'
						},
						{
							tag: 'height',
							attrs: {},
							content: '100'
						}
					]
				}
			]
		})

		const productCatalogEditNode = getBinaryNodeChild(result, 'product_catalog_edit')
		const productNode = getBinaryNodeChild(productCatalogEditNode, 'product')

		if (!productNode) {
			throw new Error('Product node not found in catalog edit response')
		}

		return parseProductNode(productNode)
	}

	const productCreate = async (create: ProductCreate) => {
		// ensure isHidden is defined
		create.isHidden = !!create.isHidden
		create = await uploadingNecessaryImagesOfProduct(create, waUploadToServer)
		return viaCatalogGraphql(
			'productAdd',
			async () => {
				const images = create.images.map(image => image as { url: string })
				const result = await catalogGraphql('productAdd', productAddVariables(create, ownCatalogJid(), images))
				return mutationProduct('productAdd', result)
			},
			() => productCreateIq(create)
		)
	}

	const productCreateIq = async (create: ProductCreate) => {
		const createNode = toProductNode(undefined, create)

		const result = await query({
			tag: 'iq',
			attrs: {
				to: S_WHATSAPP_NET,
				type: 'set',
				xmlns: 'w:biz:catalog'
			},
			content: [
				{
					tag: 'product_catalog_add',
					attrs: { v: '1' },
					content: [
						createNode,
						{
							tag: 'width',
							attrs: {},
							content: '100'
						},
						{
							tag: 'height',
							attrs: {},
							content: '100'
						}
					]
				}
			]
		})

		const productCatalogAddNode = getBinaryNodeChild(result, 'product_catalog_add')
		const productNode = getBinaryNodeChild(productCatalogAddNode, 'product')

		if (!productNode) {
			throw new Error('Product node not found in catalog add response')
		}

		return parseProductNode(productNode)
	}

	const productDelete = async (productIds: string[]) =>
		viaCatalogGraphql(
			'productDelete',
			async () => {
				const result = await catalogGraphql('productDelete', productDeleteVariables(productIds, ownCatalogJid()))
				return { deleted: result.deleted ?? 0 }
			},
			() => productDeleteIq(productIds)
		)

	const productDeleteIq = async (productIds: string[]) => {
		const result = await query({
			tag: 'iq',
			attrs: {
				to: S_WHATSAPP_NET,
				type: 'set',
				xmlns: 'w:biz:catalog'
			},
			content: [
				{
					tag: 'product_catalog_delete',
					attrs: { v: '1' },
					content: productIds.map(id => ({
						tag: 'product',
						attrs: {},
						content: [
							{
								tag: 'id',
								attrs: {},
								content: Buffer.from(id)
							}
						]
					}))
				}
			]
		})

		const productCatalogDelNode = getBinaryNodeChild(result, 'product_catalog_delete')
		return {
			deleted: +(productCatalogDelNode?.attrs.deleted_count || 0)
		}
	}

	// ─── Operations only the app's GraphQL has ────────────────────────────────

	/** One product of a catalog (`X/G14`); `jid` defaults to this account. */
	const getProduct = async (productId: string, jid?: string) => {
		const target = jidNormalizedUser(jid || authState.creds.me?.id)
		const result = await graphqlOnly('product', productVariables({ jid: target, productId }), target)
		if (!result.product) {
			throw new Boom('Product not found', { statusCode: 404, data: { productId } })
		}

		return result.product
	}

	/** Several products of a catalog by id (`X/G15`). */
	const getProducts = async (productIds: string[], jid?: string) => {
		const target = jidNormalizedUser(jid || authState.creds.me?.id)
		const result = await graphqlOnly('productList', productListVariables({ jid: target, productIds }), target)
		return { products: result.products ?? [] }
	}

	/** One collection with its products, paged (`X/G12`). */
	const getCollection = async (
		collectionId: string,
		options: { jid?: string; limit?: number; cursor?: string } = {}
	) => {
		const target = jidNormalizedUser(options.jid || authState.creds.me?.id)
		const result = await graphqlOnly(
			'collection',
			collectionVariables({ bizJid: target, id: collectionId, limit: options.limit ?? 10, cursor: options.cursor }),
			target
		)
		if (!result.collection) {
			throw new Boom('Collection not found', { statusCode: 404, data: { collectionId } })
		}

		return { collection: result.collection, nextPageCursor: result.nextPageCursor }
	}

	/** The catalog's categories (`X/G11`), optionally only the given ones. */
	const getCatalogCategories = async (options: { jid?: string; categoryIds?: string[] } = {}) => {
		const target = jidNormalizedUser(options.jid || authState.creds.me?.id)
		const result = await graphqlOnly(
			'categories',
			categoriesVariables({ bizJid: target, categoryIds: options.categoryIds }),
			target
		)
		return { categories: result.categories ?? [] }
	}

	/** The catalog's promotions (`X/C36621G0y`). */
	const getCatalogPromotions = async (jid?: string) => {
		const target = jidNormalizedUser(jid || authState.creds.me?.id)
		const result = await graphqlOnly('promotions', promotionsVariables({ bizJid: target }), target)
		return { promotions: result.promotions ?? [] }
	}

	/** Creates this account's catalog (`WhatsAppCatalogCreateMutation`). */
	const createCatalog = async () => {
		const result = await graphqlOnly('catalogCreate', catalogCreateVariables(ownCatalogJid()))
		return { success: result.success ?? true }
	}

	/** Hides or shows products (`WhatsAppCatalogProductVisibilityUpdate`). */
	const productVisibility = async (productIds: string[], isHidden: boolean) => {
		const result = await graphqlOnly(
			'productVisibility',
			productVisibilityVariables(productIds, isHidden, ownCatalogJid())
		)
		return { success: result.success ?? true }
	}

	/** Appeals the review of a product (`WhatsappCatalogAppealProduct`). */
	const productAppeal = async (productId: string, reason: string) => {
		const result = await graphqlOnly('productAppeal', productAppealVariables(productId, ownCatalogJid(), reason))
		return { success: result.success ?? true }
	}

	/** Reports another business's product (`WhatsappCatalogReportProduct`, www). */
	const reportProduct = async (jid: string, productId: string, reason: string) => {
		const result = await graphqlOnly('productReport', productReportVariables(jidNormalizedUser(jid), productId, reason))
		return { success: result.success ?? true }
	}

	/** Creates a collection with products (`WhatsAppCatalogCreateCollections`). */
	const createCollection = async (name: string, productIds: string[]) => {
		const result = await graphqlOnly('collectionCreate', collectionCreateVariables(ownCatalogJid(), name, productIds))
		return { collection: result.collection, success: result.success ?? true }
	}

	/** Renames a collection and adds, removes or moves its products (`WhatsAppCatalogUpdateCollection`). */
	const updateCollection = async (
		collectionId: string,
		update: { name: string; add?: string[]; remove?: string[]; move?: CatalogCollectionMove[] }
	) => {
		const result = await graphqlOnly(
			'collectionUpdate',
			collectionUpdateVariables({ bizJid: ownCatalogJid(), id: collectionId, ...update })
		)
		return { collection: result.collection, success: result.success ?? true }
	}

	/** Removes collections (`WhatsAppCatalogUpdateCollectionList`); the products stay in the catalog. */
	const deleteCollections = async (collectionIds: string[]) => {
		const result = await graphqlOnly('collectionsRemove', collectionsRemoveVariables(ownCatalogJid(), collectionIds))
		return { success: result.success ?? true }
	}

	/** Whether a Facebook catalog can be linked to this account (`WhatsAppCatalogGetLinkedCatalogEligibility`). */
	const getLinkedCatalogEligibility = async () => {
		const result = await graphqlOnly('linkedCatalogEligibility', linkedCatalogEligibilityVariables())
		return result.eligibility ?? {}
	}

	/** Turns the catalog's cart on or off (`WhatsAppCatalogCommerceSettings`). */
	const setCatalogCartEnabled = async (enabled: boolean) => {
		const result = await graphqlOnly('commerceSettings', commerceSettingsVariables(ownCatalogJid(), enabled))
		return { success: result.success ?? true }
	}

	return {
		...sock,
		logger: config.logger,
		getOrderDetails,
		getCatalog,
		getCollections,
		productCreate,
		productDelete,
		productUpdate,
		getProduct,
		getProducts,
		getCollection,
		getCatalogCategories,
		getCatalogPromotions,
		createCatalog,
		productVisibility,
		productAppeal,
		reportProduct,
		createCollection,
		updateCollection,
		deleteCollections,
		setCatalogCartEnabled,
		getLinkedCatalogEligibility,
		/** Whether the catalog goes through the app's GraphQL (`SocketConfig.catalogGraphql`). */
		catalogGraphqlEnabled: !!catalogTransport,
		updateBussinesProfile,
		updateCoverPhoto,
		removeCoverPhoto
	}
}
