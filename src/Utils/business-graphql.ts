/**
 * The catalog of a WhatsApp Business account through the GraphQL operations of
 * the Android app (w4b 2.26.40.73).
 *
 * ╭──────────────────────────────────────────────────────────────────────────╮
 * │ READS — GraphqlRequestBase (`X/AbstractC131955se`, path `/catalog` set    │
 * │ by `X/G86`), POST `{variables, access_token, doc_id, lang,               │
 * │ Content-Type}` as JSON. The request object goes under                    │
 * │ `variables.request.<name>` (`X/H1O.A01`).                                │
 * │                                                                          │
 * │ Two routes per read (`X/C39945HfS`, `X/HHC`), chosen by `MeManager.Bfa`:  │
 * │ • another business: static app token `WA|787118555984857|…`,            │
 * │   `https://graph.<pref_graphql_domain>/graphql/catalog` (default         │
 * │   whatsapp.com), the first doc_id below;                                 │
 * │ • this account's own catalog: the SMBBloks user token (`C19750ta.A0A`,   │
 * │   the `EAAG…` the engine mints from the canonical credential),           │
 * │   `https://graph.facebook.com/graphql/`, the second doc_id, and the     │
 * │   answer under the `xfb_whatsapp_catalog*` roots.                        │
 * │ Categories (`X/G11`) and promotions (`X/C36621G0y`) only have the first. │
 * │                                                                          │
 * │ MUTATIONS — Pando persisted operations (`X/C22770zU`): the `facebook`    │
 * │ schema goes to graph.facebook.com with the SMBBloks token, the `www`     │
 * │ one (`whatsapp` schema) to graph.whatsapp.com with the canonical token.  │
 * │ doc_ids from `assets/whatsapp-android-{facebook-schema,www}_client_      │
 * │ persist_ids.json`. Variables under `variables.request`.                  │
 * ╰──────────────────────────────────────────────────────────────────────────╯
 */
import { Boom } from '@hapi/boom'
import { randomUUID } from 'crypto'
import type { CatalogCollection, Product, ProductCreate, ProductUpdate, WAMediaUpload } from '../Types'
import type { BinaryNode } from '../WABinary'
import { defaultCreateFlowLang } from './flow-create'
import type { ILogger } from './logger'

/** The catalog reads of the app (GraphqlRequestBase, `X/G11`–`X/G16`, `X/C36621G0y`). */
export type CatalogGraphqlReadOperation =
	| 'catalog'
	| 'collections'
	| 'collection'
	| 'product'
	| 'productList'
	| 'categories'
	| 'promotions'

/** The catalog mutations of the app (Pando persisted operations). */
export type CatalogGraphqlMutation =
	| 'catalogCreate'
	| 'productAdd'
	| 'productEdit'
	| 'productDelete'
	| 'productVisibility'
	| 'productAppeal'
	| 'productReport'
	| 'collectionCreate'
	| 'collectionUpdate'
	| 'collectionsRemove'
	| 'commerceSettings'

/** The catalog queries the app sends like the mutations (Pando persisted operations). */
export type CatalogGraphqlPersistedQuery = 'linkedCatalogEligibility'

export type CatalogGraphqlOperation =
	| CatalogGraphqlReadOperation
	| CatalogGraphqlMutation
	| CatalogGraphqlPersistedQuery

/**
 * Every catalog persisted operation the app registers, by its name, with its
 * doc_id and schema (`assets/whatsapp-android-{facebook-schema,www}_client_
 * persist_ids.json`, w4b 2.26.40.73). The engine sends the ones the app builds
 * in its catalog screens (see {@link CATALOG_GRAPHQL_MUTATIONS}); the others are
 * listed for reference: the app builds their variables elsewhere (ads, Business
 * AI, orders and cart).
 */
export const CATALOG_GRAPHQL_PERSISTED_OPERATIONS = {
	WhatsAppCatalogCreateMutation: { docId: '25005211779097265', schema: 'facebook' },
	WhatsAppCatalogAddProduct: { docId: '9735933396509473', schema: 'facebook' },
	WhatsAppCatalogEditProduct: { docId: '25704393325829015', schema: 'facebook' },
	WhatsAppCatalogDeleteProduct: { docId: '24423009320692882', schema: 'facebook' },
	WhatsAppCatalogProductVisibilityUpdate: { docId: '24881601054766348', schema: 'facebook' },
	WhatsappCatalogAppealProduct: { docId: '25467552092847917', schema: 'facebook' },
	WhatsAppCatalogCreateCollections: { docId: '24301872919504682', schema: 'facebook' },
	WhatsAppCatalogUpdateCollection: { docId: '24088405774171273', schema: 'facebook' },
	WhatsAppCatalogUpdateCollectionList: { docId: '24238450032502699', schema: 'facebook' },
	WhatsAppCatalogCommerceSettings: { docId: '24724481910510191', schema: 'facebook' },
	WhatsAppCatalogGetLinkedCatalogEligibility: { docId: '24637763362509719', schema: 'facebook' },
	WACatalogGetLinkedCatalogEligibility: { docId: '24380844011557648', schema: 'facebook' },
	CatalogRecommendationsQuery: { docId: '28847018021551526', schema: 'facebook' },
	MaibaGetCurrentCatalog: { docId: '24265518369798518', schema: 'facebook' },
	WhatsappCatalogReportProduct: { docId: '31943750621890740', schema: 'whatsapp' },
	WAWebBizCreateOrderJobMutation: { docId: '26504097415860764', schema: 'whatsapp' },
	WAWebBizGraphQLRefreshCartJob: { docId: '25888664220811280', schema: 'whatsapp' },
	WAWebBizQueryOrderJobQuery: { docId: '26400495852915746', schema: 'whatsapp' }
} as const satisfies Record<string, { docId: string; schema: 'facebook' | 'whatsapp' }>

export type CatalogGraphqlReadSpec = {
	/** the request's name under `variables.request` (`X/H1O.A01`) */
	envelope: string
	/** doc_id of the read of another business's catalog (static app token) */
	docId: string
	/** where that read answers */
	root: string
	/** doc_id of the read of this account's own catalog (SMBBloks token, graph.facebook.com) */
	ownDocId?: string
	/** where the own read answers */
	ownRoot?: string
}

export type CatalogGraphqlMutationSpec = {
	/** the operation name, as the app declares it */
	name: string
	docId: string
	/** `facebook`: graph.facebook.com with the SMBBloks token; `whatsapp` (www): graph.whatsapp.com with the canonical token */
	schema: 'facebook' | 'whatsapp'
	/** where the mutation answers */
	root: string
}

export const CATALOG_GRAPHQL_READS: Record<CatalogGraphqlReadOperation, CatalogGraphqlReadSpec> = {
	// X/G16
	catalog: {
		envelope: 'product_catalog',
		docId: '9524738300898788',
		root: 'xwa_product_catalog_get_product_catalog',
		ownDocId: '9217321394996173',
		ownRoot: 'xfb_whatsapp_catalog'
	},
	// X/G13
	collections: {
		envelope: 'collections',
		docId: '9726358344070398',
		root: 'xwa_product_catalog_get_collections',
		ownDocId: '29701034512829011',
		ownRoot: 'xfb_whatsapp_catalog_collections'
	},
	// X/G12
	collection: {
		envelope: 'collection',
		docId: '9320784948004624',
		root: 'xwa_product_catalog_get_single_collection',
		ownDocId: '28681641428147631',
		ownRoot: 'xfb_whatsapp_catalog_collection'
	},
	// X/G14
	product: {
		envelope: 'product',
		docId: '9388492241271506',
		root: 'xwa_product_catalog_get_product',
		ownDocId: '9159904174077365',
		ownRoot: 'xfb_whatsapp_catalog_product'
	},
	// X/G15
	productList: {
		envelope: 'product_list',
		docId: '9783524571659779',
		root: 'xwa_product_catalog_get_product_list',
		ownDocId: '9325267020859779',
		ownRoot: 'xfb_whatsapp_catalog_product_list'
	},
	// X/G11
	categories: { envelope: 'categories', docId: '4761338647311214', root: 'xwa_product_catalog_get_categories' },
	// X/C36621G0y
	promotions: { envelope: 'promotions', docId: '5773368456121168', root: 'xwa_product_catalog_get_promotions' }
}

export const CATALOG_GRAPHQL_MUTATIONS: Record<
	CatalogGraphqlMutation | CatalogGraphqlPersistedQuery,
	CatalogGraphqlMutationSpec
> = {
	// X/C3YT (MaibaGraphQlClient): no variables
	linkedCatalogEligibility: {
		name: 'WhatsAppCatalogGetLinkedCatalogEligibility',
		docId: '24637763362509719',
		schema: 'facebook',
		root: 'xfb_catalog_linking_to_wa_eligibility'
	},
	// X/HTF
	catalogCreate: {
		name: 'WhatsAppCatalogCreateMutation',
		docId: '25005211779097265',
		schema: 'facebook',
		root: 'xfb_whatsapp_catalog_create'
	},
	// X/TSK
	productAdd: {
		name: 'WhatsAppCatalogAddProduct',
		docId: '9735933396509473',
		schema: 'facebook',
		root: 'xfb_whatsapp_catalog_add_product'
	},
	productEdit: {
		name: 'WhatsAppCatalogEditProduct',
		docId: '25704393325829015',
		schema: 'facebook',
		root: 'xfb_whatsapp_catalog_edit_product'
	},
	// X/H1R.A03
	productDelete: {
		name: 'WhatsAppCatalogDeleteProduct',
		docId: '24423009320692882',
		schema: 'facebook',
		root: 'xfb_whatsapp_catalog_delete_product'
	},
	// X/C39923Hf3
	productVisibility: {
		name: 'WhatsAppCatalogProductVisibilityUpdate',
		docId: '24881601054766348',
		schema: 'facebook',
		root: 'xfb_whatsapp_catalog_product_visibility_update'
	},
	// X/C39904Hej
	productAppeal: {
		name: 'WhatsappCatalogAppealProduct',
		docId: '25467552092847917',
		schema: 'facebook',
		root: 'xfb_whatsapp_catalog_appeal_product'
	},
	// CatalogManager.A0G
	productReport: {
		name: 'WhatsappCatalogReportProduct',
		docId: '31943750621890740',
		schema: 'whatsapp',
		root: 'xwa_whatsapp_catalog_report_product'
	},
	// X/C39921Hf1
	collectionCreate: {
		name: 'WhatsAppCatalogCreateCollections',
		docId: '24301872919504682',
		schema: 'facebook',
		root: 'xfb_whatsapp_catalog_create_collection'
	},
	// X/Kdn (w4b 2.26.39.72)
	collectionUpdate: {
		name: 'WhatsAppCatalogUpdateCollection',
		docId: '24088405774171273',
		schema: 'facebook',
		root: 'xfb_whatsapp_catalog_update_collection'
	},
	// X/HST
	collectionsRemove: {
		name: 'WhatsAppCatalogUpdateCollectionList',
		docId: '24238450032502699',
		schema: 'facebook',
		root: 'xfb_whatsapp_catalog_update_collection_list'
	},
	// X/RunnableC134985yE
	commerceSettings: {
		name: 'WhatsAppCatalogCommerceSettings',
		docId: '24724481910510191',
		schema: 'facebook',
		root: 'xfb_whatsapp_catalog_commerce_settings'
	}
}

/** The operation names, as the app declares the mutations and names the read services. */
export const CATALOG_GRAPHQL_OPERATION_NAMES: Record<CatalogGraphqlOperation, string> = {
	catalog: 'GetProductCatalog',
	collections: 'GetCollections',
	collection: 'GetSingleCollection',
	product: 'GetProduct',
	productList: 'GetProductList',
	categories: 'GetCategories',
	promotions: 'GetCatalogPromotions',
	...(Object.fromEntries(Object.entries(CATALOG_GRAPHQL_MUTATIONS).map(([op, spec]) => [op, spec.name])) as Record<
		CatalogGraphqlMutation | CatalogGraphqlPersistedQuery,
		string
	>)
}

/** Whether a linked Facebook catalog can be used (`xfb_catalog_linking_to_wa_eligibility`). */
export type LinkedCatalogEligibility = {
	status?: string
	businessId?: string
	businessName?: string
	wabaId?: string
}

export const isCatalogGraphqlRead = (operation: CatalogGraphqlOperation): operation is CatalogGraphqlReadOperation =>
	operation in CATALOG_GRAPHQL_READS

/** The app token of the catalog reads (`X/C39945HfS`, `X/G11`, `X/C36621G0y`) — Meta's app id, not an account credential. */
export const CATALOG_READ_APP_TOKEN = 'WA|787118555984857|7bb1544a3599aa180ac9a3f7688ba243'

/** `pref_graphql_domain` default (`X/C017208c.A0j`). */
export const CATALOG_GRAPHQL_DOMAIN = 'whatsapp.com'

/** `https://graph.<domain>/graphql<path>` (`X/AbstractC131955se.A04`). */
export const catalogGraphqlEndpoint = (domain: string, path = '') => `https://graph.${domain}/graphql${path}`

/** A category of the catalog (`xwa_product_catalog_get_categories`). */
export type CatalogCategory = {
	id: string
	name?: string
	isLastLevel?: boolean
	subCategories?: CatalogCategory[]
}

/** What a catalog operation answers, in the engine's shapes. */
export type CatalogGraphqlResult = {
	products?: Product[]
	nextPageCursor?: string
	collections?: CatalogCollection[]
	collection?: CatalogCollection
	product?: Product
	deleted?: number
	success?: boolean
	categories?: CatalogCategory[]
	promotions?: Record<string, unknown>[]
	cartEnabled?: boolean
	catalogId?: string
	eligibility?: LinkedCatalogEligibility
}

export type CatalogGraphqlContext = {
	/** this account's business jid */
	bizJid: string
	/** sends an IQ on this session */
	query: (node: BinaryNode) => Promise<BinaryNode>
	/** stores media on the WhatsApp servers */
	upload: (media: WAMediaUpload, mediaType: 'image') => Promise<{ url: string; directPath?: string }>
	/** this account's SMBBloks user token (`EAAG…`); `refresh` re-mints it */
	userToken?: (refresh?: boolean) => Promise<string | undefined>
	/** this account's canonical token (`WAAV…`), for the www operations */
	canonicalToken?: () => string | undefined
	/** `fetch` through the socket's proxy agent */
	fetch?: typeof fetch
	logger?: ILogger
}

export type CatalogGraphqlRequest = {
	operation: CatalogGraphqlOperation
	name: string
	variables: Record<string, unknown>
	/** the business whose catalog a read targets */
	targetJid?: string
	context: CatalogGraphqlContext
}

/**
 * Sends one catalog operation with the variables the app builds and answers it
 * in the engine's shapes. The built-in one is {@link makeAppCatalogGraphqlTransport};
 * a custom one may replace it.
 */
export type CatalogGraphqlTransport = (request: CatalogGraphqlRequest) => Promise<CatalogGraphqlResult>

/** A catalog session, as the app tags each catalog visit (`catalog_session_id`). */
export const newCatalogSessionId = () => randomUUID()

/** `variables.request.<name>` (`X/H1O.A01`). */
const requestEnvelope = (name: string, request: Record<string, unknown>) => ({ request: { [name]: request } })

/** Drops the fields the app leaves out when empty. */
const defined = (fields: Record<string, unknown>) =>
	Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined && value !== null))

/** Catalog page (`X/G16`): limit and image size as text, the cursor, the session and, for a collection, `belongs_to`. */
export const catalogVariables = (options: {
	jid: string
	limit: number
	cursor?: string
	width?: number
	height?: number
	sessionId?: string
	collectionId?: string
}): Record<string, unknown> =>
	requestEnvelope(
		'product_catalog',
		defined({
			jid: options.jid,
			limit: String(options.limit),
			width: String(options.width ?? 100),
			height: String(options.height ?? 100),
			after: options.cursor,
			catalog_session_id: options.sessionId ?? newCatalogSessionId(),
			belongs_to: options.collectionId ? { collection_id: options.collectionId } : undefined
		})
	)

/** Collections page (`X/G13`): collection and item limits and image size as numbers, the session and the cursor. */
export const collectionsVariables = (options: {
	bizJid: string
	collectionLimit: number
	itemLimit?: number
	cursor?: string
	width?: number
	height?: number
	sessionId?: string
}): Record<string, unknown> =>
	requestEnvelope(
		'collections',
		defined({
			biz_jid: options.bizJid,
			collection_limit: options.collectionLimit,
			item_limit: options.itemLimit ?? options.collectionLimit,
			width: options.width ?? 100,
			height: options.height ?? 100,
			catalog_session_id: options.sessionId ?? newCatalogSessionId(),
			after: options.cursor
		})
	)

/** One collection with its products (`X/G12`). */
export const collectionVariables = (options: {
	bizJid: string
	id: string
	limit: number
	cursor?: string
	width?: number
	height?: number
	isCategory?: boolean
	sessionId?: string
}): Record<string, unknown> =>
	requestEnvelope(
		'collection',
		defined({
			biz_jid: options.bizJid,
			id: options.id,
			limit: options.limit,
			width: options.width ?? 100,
			height: options.height ?? 100,
			is_category: options.isCategory ?? false,
			catalog_session_id: options.sessionId ?? newCatalogSessionId(),
			after: options.cursor
		})
	)

/** One product (`X/G14`, serializer `X/HaS`): image size as text, compliance only when asked. */
export const productVariables = (options: {
	jid: string
	productId: string
	width?: number
	height?: number
	sessionId?: string
	fetchComplianceInfo?: boolean
}): Record<string, unknown> =>
	requestEnvelope(
		'product',
		defined({
			jid: options.jid,
			product_id: options.productId,
			width: String(options.width ?? 100),
			height: String(options.height ?? 100),
			catalog_session_id: options.sessionId ?? newCatalogSessionId(),
			fetch_compliance_info: options.fetchComplianceInfo ? 'true' : undefined
		})
	)

/** Several products by id (`X/G15`, serializer `X/HaU`). */
export const productListVariables = (options: {
	jid: string
	productIds: string[]
	width?: number
	height?: number
	sessionId?: string
}): Record<string, unknown> =>
	requestEnvelope('product_list', {
		jid: options.jid,
		products: options.productIds.map(id => ({ id })),
		width: String(options.width ?? 100),
		height: String(options.height ?? 100),
		catalog_session_id: options.sessionId ?? newCatalogSessionId()
	})

/** The catalog's categories (`X/G11`), optionally only the given ones. */
export const categoriesVariables = (options: {
	bizJid: string
	categoryIds?: string[]
	width?: number
	height?: number
	sessionId?: string
}): Record<string, unknown> =>
	requestEnvelope(
		'categories',
		defined({
			biz_jid: options.bizJid,
			image_dimensions: { width: options.width ?? 100, height: options.height ?? 100 },
			category_ids: options.categoryIds?.length
				? options.categoryIds.map(categoryId => ({ category_id: categoryId }))
				: undefined,
			catalog_session_id: options.sessionId ?? newCatalogSessionId()
		})
	)

/** The catalog's promotions (`X/C36621G0y`): images always 100×100. */
export const promotionsVariables = (options: { bizJid: string; sessionId?: string }): Record<string, unknown> =>
	requestEnvelope('promotions', {
		biz_jid: options.bizJid,
		image_dimensions: { width: 100, height: 100 },
		catalog_session_id: options.sessionId ?? newCatalogSessionId()
	})

/** The value the app sends for a product marked exempt from the country of origin (`X/LAz.A02`). */
export const COUNTRY_ORIGIN_EXEMPT = 'COUNTRY_ORIGIN_EXEMPT'

/** The country of origin the app treats as exempt (`X/TSK`: `"N/A".equals(...)`). */
export const COUNTRY_ORIGIN_NOT_APPLICABLE = 'N/A'

/** A product image or video in a mutation (`X/SNS.A01`): the stored id when it has one, and its url. */
export type CatalogGraphqlMedia = { url: string; id?: string }

/**
 * A product's `product_info` (`X/TSK.A00`, `X/TSK.A01`): name, description,
 * url, price and sale price as text (×1000), currency, visibility, retailer id,
 * media (`X/SNS.A01`: each list only when it has items) and compliance
 * (`X/SNS.A00`). The app fills compliance only from its compliance form
 * (`X/TLI`: `Qvp.A01`, `Qvp.A0B`): a country of origin goes as
 * `compliance_info`, "N/A" as `COUNTRY_ORIGIN_EXEMPT`; without either it sends
 * none. When the server turns the form on (AB prop 13415, off by default; on in
 * Brazil) the item screen shows a country picker and `Qvp.A11` refuses to save
 * without a country, so there the caller supplies `originCountryCode`.
 */
const productInfo = (
	product: ProductCreate | ProductUpdate,
	images: CatalogGraphqlMedia[],
	videos: CatalogGraphqlMedia[] = []
) => {
	const salePrice = (product as { salePrice?: number }).salePrice
	const origin = 'originCountryCode' in product ? product.originCountryCode : undefined
	const exempt = origin === COUNTRY_ORIGIN_NOT_APPLICABLE
	const media = (items: CatalogGraphqlMedia[]) => items.map(item => defined({ id: item.id, url: item.url }))
	return defined({
		name: product.name,
		description: product.description,
		url: product.url,
		price: product.price !== undefined ? String(product.price) : undefined,
		sale_price: salePrice !== undefined ? String(salePrice) : undefined,
		currency: product.currency,
		is_hidden: product.isHidden ?? false,
		retailer_id: product.retailerId,
		media: defined({
			image: images.length ? media(images) : undefined,
			video: videos.length ? media(videos) : undefined
		}),
		compliance_info: origin && !exempt ? { country_code_origin: origin } : undefined,
		compliance_category: exempt ? COUNTRY_ORIGIN_EXEMPT : undefined
	})
}

/** `request.product` of a product add or edit (`X/TSK.A00`). */
const productRequest = (
	productId: string | undefined,
	product: ProductCreate | ProductUpdate,
	bizJid: string,
	images: CatalogGraphqlMedia[],
	sessionId?: string
) =>
	requestEnvelope(
		'product',
		defined({
			product_id: productId,
			biz_jid: bizJid,
			product_info: productInfo(product, images),
			width: 100,
			height: 100,
			catalog_session_id: sessionId ?? newCatalogSessionId()
		})
	)

/** `WhatsAppCatalogAddProduct` variables. */
export const productAddVariables = (
	product: ProductCreate,
	bizJid: string,
	images: CatalogGraphqlMedia[],
	sessionId?: string
): Record<string, unknown> => productRequest(undefined, product, bizJid, images, sessionId)

/** `WhatsAppCatalogEditProduct` variables. */
export const productEditVariables = (
	productId: string,
	product: ProductUpdate,
	bizJid: string,
	images: CatalogGraphqlMedia[],
	sessionId?: string
): Record<string, unknown> => productRequest(productId, product, bizJid, images, sessionId)

/** `WhatsAppCatalogDeleteProduct` variables (`X/H1R.A03`). */
export const productDeleteVariables = (
	productIds: string[],
	bizJid: string,
	sessionId?: string
): Record<string, unknown> => ({
	request: {
		catalog_session_id: sessionId ?? newCatalogSessionId(),
		product_ids: productIds,
		biz_jid: bizJid
	}
})

/** `WhatsAppCatalogProductVisibilityUpdate` variables (`X/C39923Hf3`): one visibility for every product. */
export const productVisibilityVariables = (
	productIds: string[],
	isHidden: boolean,
	jid: string,
	sessionId?: string
): Record<string, unknown> => ({
	request: {
		catalog_session_id: sessionId ?? newCatalogSessionId(),
		products: productIds.map(productId => ({ product_id: productId, is_hidden: isHidden })),
		jid
	}
})

/** `WhatsappCatalogAppealProduct` variables (`X/C39904Hej`): the product, its catalog, the reason. */
export const productAppealVariables = (
	productId: string,
	jid: string,
	reason: string,
	sessionId?: string
): Record<string, unknown> => ({
	request: {
		product_id: productId,
		jid,
		reason,
		catalog_session_id: sessionId ?? newCatalogSessionId()
	}
})

/** `WhatsappCatalogReportProduct` variables (`CatalogManager.A0G`): another business's product and the reason. */
export const productReportVariables = (
	jid: string,
	productId: string,
	reason: string,
	sessionId?: string
): Record<string, unknown> => ({
	request: {
		jid,
		product_id: productId,
		catalog_session_id: sessionId ?? newCatalogSessionId(),
		reason
	}
})

/** `WhatsAppCatalogCreateCollections` variables (`X/C39921Hf1`). */
export const collectionCreateVariables = (
	bizJid: string,
	name: string,
	productIds: string[],
	sessionId?: string
): Record<string, unknown> =>
	requestEnvelope('collection', {
		biz_jid: bizJid,
		catalog_session_id: sessionId ?? newCatalogSessionId(),
		name,
		product_ids: productIds
	})

/** A product moved inside a collection (`X/JV1`): its id, from and to positions. */
export type CatalogCollectionMove = { productId: string; from: number; to: number }

/**
 * `WhatsAppCatalogUpdateCollection` variables (`X/Kdn`, w4b 2.26.39.72): the
 * name and the products added, removed and moved (`move` empty unless the
 * order changed).
 */
export const collectionUpdateVariables = (options: {
	bizJid: string
	id: string
	name: string
	add?: string[]
	remove?: string[]
	move?: CatalogCollectionMove[]
	sessionId?: string
}): Record<string, unknown> =>
	requestEnvelope('collection', {
		id: options.id,
		biz_jid: options.bizJid,
		name: options.name,
		catalog_session_id: options.sessionId ?? newCatalogSessionId(),
		add: { ids: options.add ?? [] },
		remove: { ids: options.remove ?? [] },
		move: {
			ids: (options.move ?? []).map(move => ({
				element_value: move.productId,
				to_idx: String(move.to),
				from_idx: String(move.from)
			}))
		}
	})

/** `WhatsAppCatalogUpdateCollectionList` variables (`X/HST`): the collections removed. */
export const collectionsRemoveVariables = (
	bizJid: string,
	collectionIds: string[],
	sessionId?: string
): Record<string, unknown> => ({
	request: {
		biz_jid: bizJid,
		catalog_session_id: sessionId ?? newCatalogSessionId(),
		remove: collectionIds.map(collectionId => ({ collection_id: collectionId }))
	}
})

/** `WhatsAppCatalogCreateMutation` variables (`X/HTF`). */
export const catalogCreateVariables = (bizJid: string, sessionId?: string): Record<string, unknown> =>
	requestEnvelope('product_catalog', { biz_jid: bizJid, catalog_session_id: sessionId ?? newCatalogSessionId() })

/** `WhatsAppCatalogGetLinkedCatalogEligibility` variables (`X/C3YT`): none. */
export const linkedCatalogEligibilityVariables = (): Record<string, unknown> => ({})

/** `WhatsAppCatalogCommerceSettings` variables (`X/RunnableC134985yE`): the cart button. */
export const commerceSettingsVariables = (bizJid: string, cartEnabled: boolean): Record<string, unknown> => ({
	request: { cart_enabled: cartEnabled, biz_jid: bizJid }
})

/**
 * The JSON body (`X/AbstractC131955se.Cbr`). The doc_ids exceed
 * `Number.MAX_SAFE_INTEGER`, so `doc_id` is kept as text and written as a bare
 * JSON number, like the app's `long`.
 */
export const serializeCatalogGraphqlBody = (body: {
	variables: Record<string, unknown>
	accessToken: string
	docId: string
	lang: string
}): string =>
	JSON.stringify({
		variables: body.variables,
		access_token: body.accessToken,
		doc_id: body.docId,
		lang: body.lang,
		'Content-Type': 'application/json'
	}).replace(/"doc_id":"(\d+)"/, '"doc_id":$1')

/** The catalog errors the app maps (`CatalogManager`, `X/G17`), with the HTTP status the engine answers. */
export const CATALOG_GRAPHQL_ERRORS: Record<number, { status: number; reason: string }> = {
	2498048: { status: 451, reason: 'legal_block' },
	2498049: { status: 404, reason: 'not_found' },
	2498050: { status: 404, reason: 'not_found' },
	2498051: { status: 404, reason: 'not_found' },
	2498052: { status: 404, reason: 'not_found' },
	2498053: { status: 406, reason: 'outside_business_market' },
	2498054: { status: 421, reason: 'direct_connection_required' },
	2498055: { status: 500, reason: 'internal_error' },
	2498101: { status: 403, reason: 'account_error' }
}

/** The product validation errors of an add or edit (`X/H1R.A00`): field, rule and limit. */
export const CATALOG_PRODUCT_FIELD_ERRORS: Record<number, { field: string; rule: string; limit: number }> = {
	3095050: { field: 'name', rule: 'too-long', limit: 150 },
	3095052: { field: 'name', rule: 'too-short', limit: 1 },
	3095054: { field: 'name', rule: 'too-short', limit: 1 },
	3095053: { field: 'description', rule: 'too-long', limit: 5000 },
	3095055: { field: 'media', rule: 'too-few', limit: 1 },
	3095056: { field: 'media', rule: 'too-many', limit: 10 },
	3095066: { field: 'media', rule: 'too-many', limit: 9 },
	3095057: { field: 'url', rule: 'too-long', limit: 512 },
	3095058: { field: 'retailer-id', rule: 'too-long', limit: 100 },
	3095068: { field: 'media', rule: 'duplicate', limit: 0 },
	3095069: { field: 'retailer-id', rule: 'duplicate', limit: 0 },
	3095071: { field: 'price', rule: 'too-low', limit: 0 }
}

/** OAuth "invalid token" (`GraphqlRequestBase`: the only error it does not report as unknown). */
export const GRAPH_INVALID_TOKEN_CODE = 190

type GraphqlErrorJson = {
	message?: string
	summary?: string
	description?: string
	code?: number | string
	error_subcode?: number | string
	api_error_code?: number | string
	extensions?: { error_code?: number | string }
}

/** The error of a GraphQL answer (`errors[]` or `error`), as a Boom with the app's code; none when it succeeded. */
export const catalogGraphqlError = (json: unknown, operation: string): Boom | undefined => {
	const body = json as { errors?: GraphqlErrorJson[]; error?: GraphqlErrorJson } | undefined
	const error = body?.errors?.[0] ?? body?.error
	if (!error) {
		return undefined
	}

	const code = Number(error.extensions?.error_code ?? error.code ?? error.api_error_code ?? error.error_subcode)
	const message = error.message ?? error.summary ?? error.description ?? 'GraphQL error'
	const known = CATALOG_GRAPHQL_ERRORS[code]
	const field = CATALOG_PRODUCT_FIELD_ERRORS[code]
	const statusCode = code === GRAPH_INVALID_TOKEN_CODE ? 401 : known ? known.status : field ? 400 : 502
	// Graph's generic "A server error X occured" only says that something failed;
	// which field or variable it was rides in path/description/summary/extensions.
	const rest: Record<string, unknown> = { ...(error as Record<string, unknown>) }
	delete rest.message
	const extra = Object.keys(rest).length ? ` ${JSON.stringify(rest).slice(0, 1500)}` : ''
	return new Boom(
		`catalog GraphQL ${operation}: ${message} (code ${Number.isFinite(code) ? code : 'unknown'})${extra}`,
		{
			statusCode,
			data: {
				operation,
				code: Number.isFinite(code) ? code : undefined,
				...(known ? { reason: known.reason } : {}),
				...(field ? { field: field.field, rule: field.rule, limit: field.limit } : {}),
				...(Object.keys(rest).length ? { graphqlError: rest } : {})
			}
		}
	)
}

/** Why a catalog GraphQL operation could not go: the account holds no token for it. */
export const CATALOG_GRAPHQL_UNAVAILABLE = 'catalog_graphql_token_unavailable'

export const catalogGraphqlUnavailable = (operation: string, token: 'user' | 'canonical') =>
	new Boom(
		`catalog GraphQL ${operation}: the account has no ${token === 'user' ? 'Business user (SMBBloks)' : 'canonical'} token — pair it by QR on a native Android connection`,
		{ statusCode: 412, data: { operation, reason: CATALOG_GRAPHQL_UNAVAILABLE } }
	)

export const isCatalogGraphqlUnavailable = (err: unknown) =>
	(err as Boom | undefined)?.isBoom === true &&
	((err as Boom).data as { reason?: string } | undefined)?.reason === CATALOG_GRAPHQL_UNAVAILABLE

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonObject = Record<string, any>

const asObject = (value: unknown): JsonObject | undefined =>
	value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : undefined

const asText = (value: unknown): string | undefined =>
	typeof value === 'string'
		? value.length && value.toLowerCase() !== 'null'
			? value
			: undefined
		: typeof value === 'number'
			? String(value)
			: undefined

/** `is_hidden` as the app reads it (`X/InW`): "ISHIDDEN_TRUE", "TRUE" or a boolean. */
const readHidden = (value: unknown) =>
	value === true || (typeof value === 'string' && ['ISHIDDEN_TRUE', 'TRUE'].includes(value.toUpperCase()))

/**
 * A product of a GraphQL answer (`X/InW`), in the engine's `Product`: price
 * stays ×1000 as the server sends it, the first image's requested and original
 * urls, the review status.
 */
export const parseGraphqlProduct = (json: JsonObject): Product => {
	const image = asObject(asObject(json.media)?.images?.[0])
	const statusInfo = asObject(json.status_info)
	const price = asText(json.price)
	return {
		id: asText(json.id)!,
		imageUrls: {
			requested: asText(image?.request_image_url)!,
			original: asText(image?.original_image_url)!
		},
		reviewStatus: { whatsapp: asText(statusInfo?.status)! },
		availability: 'in stock',
		name: asText(json.name)!,
		retailerId: asText(json.retailer_id),
		url: asText(json.url),
		description: asText(json.description)!,
		price: price !== undefined ? Number(price) : (undefined as unknown as number),
		currency: asText(json.currency)!,
		isHidden: readHidden(json.is_hidden)
	}
}

/** A collection of a GraphQL answer, in the engine's `CatalogCollection`. */
export const parseGraphqlCollection = (json: JsonObject): CatalogCollection => {
	const statusInfo = asObject(json.status_info)
	const products = Array.isArray(json.products) ? json.products : []
	return {
		id: asText(json.id)!,
		name: asText(json.name)!,
		products: products
			.map(asObject)
			.filter(Boolean)
			.map(product => parseGraphqlProduct(product!)),
		status: {
			status: asText(statusInfo?.status)!,
			canAppeal: statusInfo?.can_appeal === true || statusInfo?.can_appeal === 'true'
		}
	}
}

const parseCategory = (json: JsonObject): CatalogCategory => {
	const category = asObject(json.category) ?? json
	const subCategories = Array.isArray(json.sub_categories) ? json.sub_categories : []
	return defined({
		id: asText(category.id) ?? asText(json.id),
		name: asText(category.name) ?? asText(json.name),
		isLastLevel: typeof json.is_last_level === 'boolean' ? json.is_last_level : undefined,
		subCategories: subCategories.length
			? subCategories
					.map(asObject)
					.filter(Boolean)
					.map(sub => parseCategory(sub!))
			: undefined
	}) as CatalogCategory
}

const nextCursor = (holder: JsonObject | undefined) => asText(asObject(holder?.paging)?.after)

/** The read's answer under its root (`X/KIJ`, `X/KII`, `X/KIK`, `X/KIL`), in the engine's shapes. */
export const parseCatalogGraphqlRead = (
	operation: CatalogGraphqlReadOperation,
	data: JsonObject,
	root: string
): CatalogGraphqlResult => {
	const answer = asObject(data[root])
	switch (operation) {
		case 'catalog': {
			const catalog = asObject(answer?.product_catalog)
			const products = Array.isArray(catalog?.products) ? catalog.products : []
			return defined({
				products: products
					.map(asObject)
					.filter(Boolean)
					.map(product => parseGraphqlProduct(product!)),
				nextPageCursor: nextCursor(catalog),
				catalogId: asText(catalog?.catalog_id),
				cartEnabled:
					catalog?.cart_enabled === undefined
						? undefined
						: catalog.cart_enabled === true || catalog.cart_enabled === 'CARTENABLED_TRUE'
			})
		}

		case 'collections': {
			const collections = Array.isArray(answer?.collections) ? answer.collections : []
			return defined({
				collections: collections
					.map(asObject)
					.filter(Boolean)
					.map(collection => parseGraphqlCollection(collection!)),
				nextPageCursor: nextCursor(answer)
			})
		}

		case 'collection': {
			const collection = asObject(answer?.collection)
			return defined({
				collection: collection ? parseGraphqlCollection(collection) : undefined,
				nextPageCursor: nextCursor(collection) ?? nextCursor(answer)
			})
		}

		case 'product': {
			const product = asObject(asObject(answer?.product_catalog)?.product)
			return defined({ product: product ? parseGraphqlProduct(product) : undefined })
		}

		case 'productList': {
			const list = asObject(answer?.product_list)
			const products = Array.isArray(list?.products) ? list.products : []
			return {
				products: products
					.map(asObject)
					.filter(Boolean)
					.map(product => parseGraphqlProduct(product!))
			}
		}

		case 'categories': {
			const categories = Array.isArray(answer?.categories) ? answer.categories : []
			return {
				categories: categories
					.map(asObject)
					.filter(Boolean)
					.map(category => parseCategory(category!))
			}
		}

		case 'promotions': {
			const promotions = Array.isArray(answer?.promotions) ? answer.promotions : []
			return { promotions: promotions.map(asObject).filter(Boolean) as Record<string, unknown>[] }
		}
	}
}

/** The mutation's answer under its root (the `xfb_whatsapp_catalog_*` trees), in the engine's shapes. */
export const parseCatalogGraphqlMutation = (
	operation: CatalogGraphqlMutation | CatalogGraphqlPersistedQuery,
	data: JsonObject
): CatalogGraphqlResult => {
	const answer = asObject(data[CATALOG_GRAPHQL_MUTATIONS[operation].root]) ?? {}
	if (operation === 'linkedCatalogEligibility') {
		return {
			eligibility: defined({
				status: asText(answer.eligibility_status),
				businessId: asText(answer.eligible_business_id),
				businessName: asText(answer.eligible_business_name),
				wabaId: asText(answer.eligible_waba_id)
			})
		}
	}

	const product = asObject(answer.product)
	const collection = asObject(answer.collection)
	return defined({
		product: product ? parseGraphqlProduct(product) : undefined,
		collection: collection ? parseGraphqlCollection(collection) : undefined,
		deleted: typeof answer.deleted_count === 'number' ? answer.deleted_count : undefined,
		success: typeof answer.success === 'boolean' ? answer.success : true
	})
}

/** POSTs one GraphQL body and answers its `data`; a GraphQL or HTTP error becomes a Boom. */
const postCatalogGraphql = async (
	fetchImpl: typeof fetch,
	url: string,
	body: string,
	operation: string
): Promise<JsonObject> => {
	const res = await fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })
	let text = ''
	try {
		text = await res.text()
	} catch {
		// an unreadable body leaves the status alone to explain
	}

	let json: unknown
	try {
		json = text ? JSON.parse(text) : undefined
	} catch {
		json = undefined
	}

	const error = catalogGraphqlError(json, operation)
	if (error) {
		throw error
	}

	if (!res.ok) {
		throw new Boom(`catalog GraphQL ${operation}: HTTP ${res.status}${text ? ` ${text.slice(0, 500)}` : ''}`, {
			statusCode: res.status >= 400 ? res.status : 502,
			data: { operation }
		})
	}

	const data = asObject((json as JsonObject | undefined)?.data)
	if (!data) {
		throw new Boom(`catalog GraphQL ${operation}: answer without data`, { statusCode: 502, data: { operation } })
	}

	return data
}

const isInvalidToken = (err: unknown) =>
	((err as Boom).data as { code?: number } | undefined)?.code === GRAPH_INVALID_TOKEN_CODE

const sameUser = (a: string | undefined, b: string) =>
	!!a && a.split('@')[0]!.split(':')[0] === b.split('@')[0]!.split(':')[0]

export type AppCatalogGraphqlOptions = {
	/** `pref_graphql_domain` (default whatsapp.com) */
	graphqlDomain?: string
	/** the `lang` field (`Locale.getDefault()`, e.g. "pt_BR"); defaults to this process's locale */
	lang?: string
}

/**
 * The app's catalog transport: the reads by GraphqlRequestBase on the route of
 * their target (own catalog with the SMBBloks token, another business with the
 * app token), the mutations by their schema. The user token is re-minted once
 * when Graph rejects it (OAuth 190). Without the token an operation needs, it
 * fails with {@link CATALOG_GRAPHQL_UNAVAILABLE}.
 */
export const makeAppCatalogGraphqlTransport =
	(options: AppCatalogGraphqlOptions = {}): CatalogGraphqlTransport =>
	async ({ operation, name, variables, targetJid, context }) => {
		const fetchImpl = context.fetch ?? fetch
		const lang = options.lang ?? defaultCreateFlowLang()
		const domain = options.graphqlDomain ?? CATALOG_GRAPHQL_DOMAIN

		const withUserToken = async (url: string, docId: string) => {
			const token = await context.userToken?.()
			if (!token) {
				return undefined
			}

			const send = (accessToken: string) =>
				postCatalogGraphql(fetchImpl, url, serializeCatalogGraphqlBody({ variables, accessToken, docId, lang }), name)
			try {
				return await send(token)
			} catch (err) {
				if (!isInvalidToken(err)) {
					throw err
				}

				context.logger?.warn({ operation: name }, 'catalog GraphQL rejected the user token — re-minting')
				const refreshed = await context.userToken?.(true)
				if (!refreshed) {
					throw err
				}

				return await send(refreshed)
			}
		}

		if (isCatalogGraphqlRead(operation)) {
			const spec = CATALOG_GRAPHQL_READS[operation]
			if (spec.ownDocId && sameUser(targetJid, context.bizJid)) {
				const data = await withUserToken(catalogGraphqlEndpoint('facebook.com', '/'), spec.ownDocId)
				if (data) {
					return parseCatalogGraphqlRead(operation, data, spec.ownRoot!)
				}

				context.logger?.debug({ operation: name }, 'no user token — own catalog read on the app-token route')
			}

			const data = await postCatalogGraphql(
				fetchImpl,
				catalogGraphqlEndpoint(domain, '/catalog'),
				serializeCatalogGraphqlBody({ variables, accessToken: CATALOG_READ_APP_TOKEN, docId: spec.docId, lang }),
				name
			)
			return parseCatalogGraphqlRead(operation, data, spec.root)
		}

		const spec = CATALOG_GRAPHQL_MUTATIONS[operation]
		if (spec.schema === 'facebook') {
			const data = await withUserToken(catalogGraphqlEndpoint('facebook.com'), spec.docId)
			if (!data) {
				throw catalogGraphqlUnavailable(name, 'user')
			}

			return parseCatalogGraphqlMutation(operation, data)
		}

		const canonical = context.canonicalToken?.()
		if (!canonical) {
			throw catalogGraphqlUnavailable(name, 'canonical')
		}

		const data = await postCatalogGraphql(
			fetchImpl,
			catalogGraphqlEndpoint(domain),
			serializeCatalogGraphqlBody({ variables, accessToken: canonical, docId: spec.docId, lang }),
			name
		)
		return parseCatalogGraphqlMutation(operation, data)
	}
