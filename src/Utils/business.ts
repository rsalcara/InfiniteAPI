import { Boom } from '@hapi/boom'
import { createHash } from 'crypto'
import { once } from 'events'
import { createWriteStream } from 'fs'
import { join } from 'path'
import type {
	CatalogCollection,
	CatalogStatus,
	OrderDetails,
	OrderProduct,
	Product,
	ProductCreate,
	ProductUpdate,
	WAMediaUpload,
	WAMediaUploadFunction
} from '../Types'
import type { UpdateBussinesProfileProps } from '../Types/Bussines'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildren, getBinaryNodeChildString } from '../WABinary'
import { generateMessageIDV2 } from './generics'
import {
	getStream,
	getTmpFilesDirectory,
	getUrlFromDirectPath,
	MEDIA_TMP_FILE_MODE,
	removeTmpFiles
} from './messages-media'

/** A business profile edit, as the app sends it: no `to`, the IQ id added by `query`. */
export const businessProfileIq = (content: BinaryNode[]): BinaryNode => ({
	tag: 'iq',
	attrs: {
		type: 'set',
		xmlns: 'w:biz'
	},
	content: [
		{
			tag: 'business_profile',
			attrs: {
				v: '3',
				mutation_type: 'delta'
			},
			content
		}
	]
})

/** A coordinate as the app writes it (`Double.toString`), "0.0" when unknown. */
const businessCoordinate = (value: number | undefined) =>
	typeof value === 'number' && Number.isFinite(value)
		? Number.isInteger(value)
			? value.toFixed(1)
			: String(value)
		: '0.0'

/** The opening hours of the business profile (`X/AbstractC37140GRs`): minutes, timezone when set. */
const businessHoursNode = (hours: NonNullable<UpdateBussinesProfileProps['hours']>): BinaryNode => ({
	tag: 'business_hours',
	attrs: hours.timezone ? { timezone: hours.timezone } : {},
	content: hours.days.map((dayConfig): BinaryNode => {
		const attrs: Record<string, string> = { day_of_week: dayConfig.day, mode: dayConfig.mode }
		if (dayConfig.mode === 'specific_hours') {
			attrs.open_time = dayConfig.openTimeInMinutes
			attrs.close_time = dayConfig.closeTimeInMinutes
		}

		return { tag: 'business_hours_config', attrs }
	})
})

/**
 * The fields of a business profile edit, one IQ each, as the app sends them
 * (`X/C27421C9a.A02`), in its order: description, categories, address, hours,
 * email, websites. The address always goes with its latitude and longitude
 * ("0.0" when unknown); an empty list of websites sends an empty `<website/>`
 * and `hours: null` an empty `<business_hours/>`, which clear them.
 */
export const businessProfileEditFields = (args: UpdateBussinesProfileProps): BinaryNode[][] => {
	const fields: BinaryNode[][] = []
	if (args.description !== undefined && args.description !== null) {
		fields.push([{ tag: 'description', attrs: {}, content: args.description }])
	}

	if (args.categories !== undefined) {
		if (args.categories.length < 1 || args.categories.length > 3) {
			throw new Boom('A business profile has 1 to 3 categories', { statusCode: 400 })
		}

		fields.push([
			{
				tag: 'categories',
				attrs: {},
				content: args.categories.map(id => ({ tag: 'category', attrs: { id: String(id) } }))
			}
		])
	}

	if (args.address !== undefined && args.address !== null) {
		fields.push([
			{ tag: 'address', attrs: {}, content: args.address },
			{ tag: 'latitude', attrs: {}, content: businessCoordinate(args.latitude) },
			{ tag: 'longitude', attrs: {}, content: businessCoordinate(args.longitude) }
		])
	}

	if (args.hours !== undefined) {
		fields.push([args.hours ? businessHoursNode(args.hours) : { tag: 'business_hours', attrs: {} }])
	}

	if (args.email !== undefined && args.email !== null) {
		fields.push([{ tag: 'email', attrs: {}, content: args.email }])
	}

	if (args.websites !== undefined) {
		fields.push(
			args.websites.length
				? args.websites.map(website => ({ tag: 'website', attrs: {}, content: website }))
				: [{ tag: 'website', attrs: {} }]
		)
	}

	if (!fields.length) {
		throw new Boom('A business profile edit needs at least one field', { statusCode: 400 })
	}

	return fields
}

export const parseCatalogNode = (node: BinaryNode) => {
	const catalogNode = getBinaryNodeChild(node, 'product_catalog')
	const products = getBinaryNodeChildren(catalogNode, 'product').map(parseProductNode)
	const paging = getBinaryNodeChild(catalogNode, 'paging')

	return {
		products,
		nextPageCursor: paging ? getBinaryNodeChildString(paging, 'after') : undefined
	}
}

export const parseCollectionsNode = (node: BinaryNode) => {
	const collectionsNode = getBinaryNodeChild(node, 'collections')
	const collections = getBinaryNodeChildren(collectionsNode, 'collection').map<CatalogCollection>(collectionNode => {
		const id = getBinaryNodeChildString(collectionNode, 'id')!
		const name = getBinaryNodeChildString(collectionNode, 'name')!

		const products = getBinaryNodeChildren(collectionNode, 'product').map(parseProductNode)
		return {
			id,
			name,
			products,
			status: parseStatusInfo(collectionNode)
		}
	})

	return {
		collections
	}
}

export const parseOrderDetailsNode = (node: BinaryNode) => {
	const orderNode = getBinaryNodeChild(node, 'order')
	const products = getBinaryNodeChildren(orderNode, 'product').map<OrderProduct>(productNode => {
		const imageNode = getBinaryNodeChild(productNode, 'image')!
		return {
			id: getBinaryNodeChildString(productNode, 'id')!,
			name: getBinaryNodeChildString(productNode, 'name')!,
			imageUrl: getBinaryNodeChildString(imageNode, 'url')!,
			price: +getBinaryNodeChildString(productNode, 'price')!,
			currency: getBinaryNodeChildString(productNode, 'currency')!,
			quantity: +getBinaryNodeChildString(productNode, 'quantity')!
		}
	})

	const priceNode = getBinaryNodeChild(orderNode, 'price')

	const orderDetails: OrderDetails = {
		price: {
			total: +getBinaryNodeChildString(priceNode, 'total')!,
			currency: getBinaryNodeChildString(priceNode, 'currency')!
		},
		products
	}

	return orderDetails
}

export const toProductNode = (productId: string | undefined, product: ProductCreate | ProductUpdate) => {
	const attrs: BinaryNode['attrs'] = {}
	const content: BinaryNode[] = []

	if (typeof productId !== 'undefined') {
		content.push({
			tag: 'id',
			attrs: {},
			content: Buffer.from(productId)
		})
	}

	if (typeof product.name !== 'undefined') {
		content.push({
			tag: 'name',
			attrs: {},
			content: Buffer.from(product.name)
		})
	}

	if (typeof product.description !== 'undefined') {
		content.push({
			tag: 'description',
			attrs: {},
			content: Buffer.from(product.description)
		})
	}

	if (typeof product.retailerId !== 'undefined') {
		content.push({
			tag: 'retailer_id',
			attrs: {},
			content: Buffer.from(product.retailerId)
		})
	}

	// The product link, which the app sends with the product (its `url`) and the
	// catalog reads back (parseProductNode `url`).
	if (typeof product.url !== 'undefined') {
		content.push({
			tag: 'url',
			attrs: {},
			content: Buffer.from(product.url)
		})
	}

	if (product.images.length) {
		content.push({
			tag: 'media',
			attrs: {},
			content: product.images.map(img => {
				if (!('url' in img)) {
					throw new Boom('Expected img for product to already be uploaded', { statusCode: 400 })
				}

				return {
					tag: 'image',
					attrs: {},
					content: [
						{
							tag: 'url',
							attrs: {},
							content: Buffer.from(img.url.toString())
						}
					]
				}
			})
		})
	}

	if (typeof product.price !== 'undefined') {
		content.push({
			tag: 'price',
			attrs: {},
			content: Buffer.from(product.price.toString())
		})
	}

	if (typeof product.currency !== 'undefined') {
		content.push({
			tag: 'currency',
			attrs: {},
			content: Buffer.from(product.currency)
		})
	}

	if ('originCountryCode' in product) {
		if (typeof product.originCountryCode === 'undefined') {
			attrs['compliance_category'] = 'COUNTRY_ORIGIN_EXEMPT'
		} else {
			content.push({
				tag: 'compliance_info',
				attrs: {},
				content: [
					{
						tag: 'country_code_origin',
						attrs: {},
						content: Buffer.from(product.originCountryCode)
					}
				]
			})
		}
	}

	if (typeof product.isHidden !== 'undefined') {
		attrs['is_hidden'] = product.isHidden.toString()
	}

	const node: BinaryNode = {
		tag: 'product',
		attrs,
		content
	}
	return node
}

export const parseProductNode = (productNode: BinaryNode) => {
	const isHidden = productNode.attrs.is_hidden === 'true'
	const id = getBinaryNodeChildString(productNode, 'id')!

	const mediaNode = getBinaryNodeChild(productNode, 'media')!
	const statusInfoNode = getBinaryNodeChild(productNode, 'status_info')!

	const product: Product = {
		id,
		imageUrls: parseImageUrls(mediaNode),
		reviewStatus: {
			whatsapp: getBinaryNodeChildString(statusInfoNode, 'status')!
		},
		availability: 'in stock',
		name: getBinaryNodeChildString(productNode, 'name')!,
		retailerId: getBinaryNodeChildString(productNode, 'retailer_id'),
		url: getBinaryNodeChildString(productNode, 'url'),
		description: getBinaryNodeChildString(productNode, 'description')!,
		price: +getBinaryNodeChildString(productNode, 'price')!,
		currency: getBinaryNodeChildString(productNode, 'currency')!,
		isHidden
	}

	return product
}

/**
 * Uploads images not already uploaded to WA's servers
 */
export async function uploadingNecessaryImagesOfProduct<T extends ProductUpdate | ProductCreate>(
	product: T,
	waUploadToServer: WAMediaUploadFunction,
	timeoutMs = 30_000
) {
	product = {
		...product,
		images: product.images
			? await uploadingNecessaryImages(product.images, waUploadToServer, timeoutMs)
			: product.images
	}
	return product
}

/**
 * Uploads images not already uploaded to WA's servers
 */
export const uploadingNecessaryImages = async (
	images: WAMediaUpload[],
	waUploadToServer: WAMediaUploadFunction,
	timeoutMs = 30_000
) => {
	const results = await Promise.all(
		images.map<Promise<{ url: string }>>(async img => {
			if ('url' in img) {
				const url = img.url.toString()
				if (url.includes('.whatsapp.net')) {
					return { url }
				}
			}

			const { stream } = await getStream(img)
			const hasher = createHash('sha256')

			const filePath = join(getTmpFilesDirectory(), 'img' + generateMessageIDV2())
			const encFileWriteStream = createWriteStream(filePath, { mode: MEDIA_TMP_FILE_MODE })

			try {
				for await (const block of stream) {
					hasher.update(block)
					if (!encFileWriteStream.write(block)) await once(encFileWriteStream, 'drain')
				}

				// The upload reads the file from disk: it must be complete and closed.
				encFileWriteStream.end()
				await once(encFileWriteStream, 'finish')

				const sha = hasher.digest('base64')
				const { directPath } = await waUploadToServer(filePath, {
					mediaType: 'product-catalog-image',
					fileEncSha256B64: sha,
					timeoutMs
				})

				return { url: getUrlFromDirectPath(directPath) }
			} finally {
				// Success or failure, the image never stays behind (audit G-03);
				// the descriptor is released first so removal also works on Windows.
				if (!encFileWriteStream.closed) {
					const closed = once(encFileWriteStream, 'close').catch(() => undefined)
					encFileWriteStream.destroy()
					await closed
				}

				await removeTmpFiles([filePath])
			}
		})
	)
	return results
}

const parseImageUrls = (mediaNode: BinaryNode) => {
	const imgNode = getBinaryNodeChild(mediaNode, 'image')
	return {
		requested: getBinaryNodeChildString(imgNode, 'request_image_url')!,
		original: getBinaryNodeChildString(imgNode, 'original_image_url')!
	}
}

const parseStatusInfo = (mediaNode: BinaryNode): CatalogStatus => {
	const node = getBinaryNodeChild(mediaNode, 'status_info')
	return {
		status: getBinaryNodeChildString(node, 'status')!,
		canAppeal: getBinaryNodeChildString(node, 'can_appeal') === 'true'
	}
}
