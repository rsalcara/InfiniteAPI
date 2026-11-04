import type { WAMediaUploadFunction, WAUrlInfo } from '../Types'
import type { ILogger } from './logger'
import { prepareWAMessageMedia } from './messages'
import { extractImageThumb, getOutboundHttpStream } from './messages-media'
import { getOutboundUrlGuard } from './outbound-url-guard'

const THUMBNAIL_WIDTH_PX = 192
/** Enough for the head of a page, where the preview comes from. */
const MAX_GUARDED_PAGE_BYTES = 2 * 1024 * 1024

/** Fetches an image and generates a thumbnail for it */
const getCompressedJpegThumbnail = async (url: string, { thumbnailWidth, fetchOpts }: URLGenerationOptions) => {
	const stream = await getOutboundHttpStream(url, fetchOpts)
	const result = await extractImageThumb(stream, thumbnailWidth)
	return result
}

/** The page read through the guard: the fetch inside link-preview-js is out of its reach. */
const getGuardedLinkPreview = async (url: string, fetchOpts: URLGenerationOptions['fetchOpts']) => {
	const { getPreviewFromContent } = await import('link-preview-js')
	let final: { url: URL; headers: Record<string, string> } | undefined
	const stream = await getOutboundHttpStream(url, {
		...fetchOpts,
		signal: AbortSignal.timeout(fetchOpts.timeout),
		onResponse: response => {
			final = response
		}
	})
	const chunks: Buffer[] = []
	let size = 0
	for await (const chunk of stream) {
		chunks.push(chunk)
		size += chunk.length
		if (size >= MAX_GUARDED_PAGE_BYTES) break
	}

	return getPreviewFromContent({
		url: final!.url.toString(),
		headers: final!.headers,
		data: Buffer.concat(chunks).toString()
	})
}

export type URLGenerationOptions = {
	thumbnailWidth: number
	fetchOpts: {
		/** Timeout in ms */
		timeout: number
		proxyUrl?: string
		headers?: HeadersInit
	}
	uploadImage?: WAMediaUploadFunction
	logger?: ILogger
}

/**
 * Given a piece of text, checks for any URL present, generates link preview for the same and returns it
 * Return undefined if the fetch failed or no URL was found
 * @param text first matched URL in text
 * @returns the URL info required to generate link preview
 */
export const getUrlInfo = async (
	text: string,
	opts: URLGenerationOptions = {
		thumbnailWidth: THUMBNAIL_WIDTH_PX,
		fetchOpts: { timeout: 3000 }
	}
): Promise<WAUrlInfo | undefined> => {
	try {
		// retries
		let retries = 0
		const maxRetry = 5

		let previewLink = text
		if (!text.startsWith('https://') && !text.startsWith('http://')) {
			previewLink = 'https://' + previewLink
		}

		const info = getOutboundUrlGuard()
			? await getGuardedLinkPreview(previewLink, opts.fetchOpts)
			: await (
					await import('link-preview-js')
				).getLinkPreview(previewLink, {
					...opts.fetchOpts,
					followRedirects: 'follow',
					handleRedirects: (baseURL: string, forwardedURL: string) => {
						const urlObj = new URL(baseURL)
						const forwardedURLObj = new URL(forwardedURL)
						if (retries >= maxRetry) {
							return false
						}

						if (
							forwardedURLObj.hostname === urlObj.hostname ||
							forwardedURLObj.hostname === 'www.' + urlObj.hostname ||
							'www.' + forwardedURLObj.hostname === urlObj.hostname
						) {
							retries += 1
							return true
						} else {
							return false
						}
					},
					headers: opts.fetchOpts?.headers as {}
				})
		if (info && 'title' in info && info.title) {
			// A page decides this URL, so it must never become a path on this disk.
			const image = info.images.find(candidate => /^https?:\/\//i.test(candidate))

			const urlInfo: WAUrlInfo = {
				'canonical-url': info.url,
				'matched-text': text,
				title: info.title,
				description: info.description,
				originalThumbnailUrl: image
			}

			if (opts.uploadImage && image) {
				const { imageMessage } = await prepareWAMessageMedia(
					{ image: { url: image } },
					{
						upload: opts.uploadImage,
						mediaTypeOverride: 'thumbnail-link',
						options: opts.fetchOpts
					}
				)
				urlInfo.jpegThumbnail = imageMessage?.jpegThumbnail ? Buffer.from(imageMessage.jpegThumbnail) : undefined
				urlInfo.highQualityThumbnail = imageMessage || undefined
			} else {
				try {
					urlInfo.jpegThumbnail = image ? (await getCompressedJpegThumbnail(image, opts)).buffer : undefined
				} catch (error) {
					opts.logger?.debug({ err: (error as Error).stack, url: previewLink }, 'error in generating thumbnail')
				}
			}

			return urlInfo
		}
	} catch (error) {
		if (!(error as Error).message.includes('receive a valid')) {
			throw error
		}
	}
}
