import { Boom } from '@hapi/boom'
import { execFile } from 'child_process'
import * as Crypto from 'crypto'
import { once } from 'events'
import {
	createReadStream,
	createWriteStream,
	existsSync,
	mkdtempSync,
	promises as fs,
	readdirSync,
	rmSync,
	statSync,
	WriteStream
} from 'fs'
import * as http from 'http'
import * as https from 'https'
import type { IAudioMetadata } from 'music-metadata'
import type { Socket } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { pipeline, Readable, Transform } from 'stream'
import type { ReadableStream as NodeWebReadableStream } from 'stream/web'
import { URL } from 'url'
import * as zlib from 'zlib'
import { proto } from '../../WAProto/index.js'
import {
	DEFAULT_ORIGIN,
	MEDIA_HKDF_KEY_MAPPING,
	MEDIA_PATH_MAP,
	type MediaType,
	NEWSLETTER_MEDIA_PATH_MAP
} from '../Defaults'
import type {
	BaileysEventMap,
	DownloadableMessage,
	HttpRequestAgent,
	MediaConnInfo,
	MediaDecryptionKeyInfo,
	MessageType,
	SocketConfig,
	WAGenericMediaMessage,
	WAMediaUpload,
	WAMediaUploadFunction,
	WAMessageContent,
	WAMessageKey
} from '../Types'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildBuffer, jidNormalizedUser } from '../WABinary'
import { aesDecryptGCM, aesEncryptGCM, hkdf } from './crypto'
import { generateMessageIDV2 } from './generics'
import type { ILogger } from './logger'
import { getOutboundUrlGuard, type OutboundUrlGuard } from './outbound-url-guard'
import { isFetchDispatcher } from './proxy-route'

/**
 * Media temporaries (including the decrypted original) live in a directory
 * private to this process (mkdtemp creates it 0700) instead of the shared
 * tmpdir root with umask permissions (audit G-03).
 *
 * The directory name carries the owner PID. When the first directory of this
 * process is created, directories left by other processes are swept only if
 * their owner is gone AND they are older than a day: age alone does not prove
 * the owner died (an idle instance under the same UID must keep its files).
 */
const MEDIA_TMP_PREFIX = 'infiniteapi-media-'
const MEDIA_TMP_OWNER = /^infiniteapi-media-(\d+)-/
const MEDIA_TMP_STALE_MS = 24 * 60 * 60 * 1000
export const MEDIA_TMP_FILE_MODE = 0o600
let mediaTmpDirectory: string | undefined

const isProcessAlive = (pid: number) => {
	try {
		process.kill(pid, 0)
		return true
	} catch (error) {
		// EPERM: it exists but belongs to another user. Only ESRCH proves it is gone.
		return (error as NodeJS.ErrnoException).code !== 'ESRCH'
	}
}

/** @internal exported for tests */
export const sweepStaleMediaTmpDirectories = () => {
	const root = tmpdir()
	let entries: string[]
	try {
		entries = readdirSync(root)
	} catch {
		return
	}

	const cutoff = Date.now() - MEDIA_TMP_STALE_MS
	for (const entry of entries) {
		const owner = MEDIA_TMP_OWNER.exec(entry)?.[1]
		if (!owner) continue
		const pid = Number(owner)
		if (pid === process.pid || isProcessAlive(pid)) continue
		const fullPath = join(root, entry)
		try {
			if (statSync(fullPath).mtimeMs < cutoff) rmSync(fullPath, { recursive: true, force: true })
		} catch {
			// Another process may be removing it; never fail a send for this.
		}
	}
}

export const getTmpFilesDirectory = () => {
	if (mediaTmpDirectory && existsSync(mediaTmpDirectory)) return mediaTmpDirectory
	if (!mediaTmpDirectory) sweepStaleMediaTmpDirectories()
	mediaTmpDirectory = mkdtempSync(join(tmpdir(), `${MEDIA_TMP_PREFIX}${process.pid}-`))
	return mediaTmpDirectory
}

/** Removes every path independently: one failure never leaves the others behind. */
export const removeTmpFiles = async (paths: Array<string | undefined>, logger?: ILogger) => {
	const results = await Promise.allSettled(
		paths.filter((path): path is string => !!path).map(path => fs.rm(path, { force: true }))
	)
	for (const result of results) {
		if (result.status === 'rejected') logger?.warn({ err: result.reason }, 'failed to remove media tmp file')
	}
}

/**
 * Get available image processing library (Sharp or Jimp)
 * Exported for use in sticker pack processing
 * @returns Object with sharp or jimp property, or throws if neither available
 */
export const getImageProcessingLibrary = async () => {
	//@ts-ignore
	const [jimp, sharp] = await Promise.all([import('jimp').catch(() => {}), import('sharp').catch(() => {})])

	if (sharp) {
		return { sharp }
	}

	if (jimp) {
		return { jimp }
	}

	throw new Boom('No image processing library available')
}

export const hkdfInfoKey = (type: MediaType) => {
	const hkdfInfo = MEDIA_HKDF_KEY_MAPPING[type]
	return `WhatsApp ${hkdfInfo} Keys`
}

export const getRawMediaUploadData = async (media: WAMediaUpload, mediaType: MediaType, logger?: ILogger) => {
	const { stream } = await getStream(media)
	logger?.debug('got stream for raw upload')

	const hasher = Crypto.createHash('sha256')
	const filePath = join(getTmpFilesDirectory(), mediaType + generateMessageIDV2())
	const fileWriteStream = createWriteStream(filePath, { mode: MEDIA_TMP_FILE_MODE })

	let fileLength = 0
	try {
		for await (const data of stream) {
			fileLength += data.length
			hasher.update(data)
			if (!fileWriteStream.write(data)) {
				await once(fileWriteStream, 'drain')
			}
		}

		fileWriteStream.end()
		await once(fileWriteStream, 'finish')
		stream.destroy()
		const fileSha256 = hasher.digest()
		logger?.debug('hashed data for raw upload')
		return {
			filePath: filePath,
			fileSha256,
			fileLength
		}
	} catch (error) {
		fileWriteStream.destroy()
		stream.destroy()
		await removeTmpFiles([filePath], logger)

		throw error
	}
}

/** generates all the keys required to encrypt/decrypt & sign a media message */
export function getMediaKeys(
	buffer: Uint8Array | string | null | undefined,
	mediaType: MediaType
): MediaDecryptionKeyInfo {
	if (!buffer) {
		throw new Boom('Cannot derive from empty media key')
	}

	if (typeof buffer === 'string') {
		buffer = Buffer.from(buffer.replace('data:;base64,', ''), 'base64')
	}

	// expand using HKDF to 112 bytes, also pass in the relevant app info
	const expandedMediaKey = hkdf(buffer, 112, { info: hkdfInfoKey(mediaType) })
	return {
		iv: expandedMediaKey.slice(0, 16),
		cipherKey: expandedMediaKey.slice(16, 48),
		macKey: expandedMediaKey.slice(48, 80)
	}
}

/** Extracts video thumb using FFMPEG */
const extractVideoThumb = async (
	path: string,
	destPath: string,
	time: string,
	size: { width: number; height: number }
) =>
	new Promise<void>((resolve, reject) => {
		execFile(
			'ffmpeg',
			['-ss', time, '-i', path, '-y', '-vf', `scale=${size.width}:-1`, '-vframes', '1', '-f', 'image2', destPath],
			err => {
				if (err) {
					reject(err)
				} else {
					resolve()
				}
			}
		)
	})

export const extractImageThumb = async (bufferOrFilePath: Readable | Buffer | string, width = 32) => {
	// TODO: Move entirely to sharp, removing jimp as it supports readable streams
	// This will have positive speed and performance impacts as well as minimizing RAM usage.
	if (bufferOrFilePath instanceof Readable) {
		bufferOrFilePath = await toBuffer(bufferOrFilePath)
	}

	const lib = await getImageProcessingLibrary()
	if ('sharp' in lib && typeof lib.sharp?.default === 'function') {
		const img = lib.sharp.default(bufferOrFilePath)
		const dimensions = await img.metadata()

		const buffer = await img.resize(width).jpeg({ quality: 50 }).toBuffer()
		return {
			buffer,
			original: {
				width: dimensions.width,
				height: dimensions.height
			}
		}
	} else if ('jimp' in lib && typeof lib.jimp?.Jimp === 'function') {
		const jimp = await lib.jimp.Jimp.read(bufferOrFilePath)
		const dimensions = {
			width: jimp.width,
			height: jimp.height
		}
		const buffer = await jimp
			.resize({ w: width, mode: lib.jimp.ResizeStrategy.BILINEAR })
			.getBuffer('image/jpeg', { quality: 50 })
		return {
			buffer,
			original: dimensions
		}
	} else {
		throw new Boom('No image processing library available')
	}
}

export const encodeBase64EncodedStringForUpload = (b64: string) =>
	encodeURIComponent(b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/\=+$/, ''))

export const generateProfilePicture = async (
	mediaUpload: WAMediaUpload,
	dimensions?: { width: number; height: number }
) => {
	let buffer: Buffer

	const { width: w = 640, height: h = 640 } = dimensions || {}

	if (Buffer.isBuffer(mediaUpload)) {
		buffer = mediaUpload
	} else {
		// Use getStream to handle all WAMediaUpload types (Buffer, Stream, URL)
		const { stream } = await getStream(mediaUpload)
		// Convert the resulting stream to a buffer
		buffer = await toBuffer(stream)
	}

	const lib = await getImageProcessingLibrary()
	let img: Promise<Buffer>
	if ('sharp' in lib && typeof lib.sharp?.default === 'function') {
		img = lib.sharp
			.default(buffer)
			.resize(w, h)
			.jpeg({
				quality: 50
			})
			.toBuffer()
	} else if ('jimp' in lib && typeof lib.jimp?.Jimp === 'function') {
		const jimp = await lib.jimp.Jimp.read(buffer)
		const min = Math.min(jimp.width, jimp.height)
		const cropped = jimp.crop({ x: 0, y: 0, w: min, h: min })

		img = cropped.resize({ w, h, mode: lib.jimp.ResizeStrategy.BILINEAR }).getBuffer('image/jpeg', { quality: 50 })
	} else {
		throw new Boom('No image processing library available')
	}

	return {
		img: await img
	}
}

/** gets the SHA256 of the given media message */
export const mediaMessageSHA256B64 = (message: WAMessageContent) => {
	const media = Object.values(message)[0] as WAGenericMediaMessage
	return media?.fileSha256 && Buffer.from(media.fileSha256).toString('base64')
}

export async function getAudioDuration(buffer: Buffer | string | Readable) {
	const musicMetadata = await import('music-metadata')
	let metadata: IAudioMetadata
	const options = {
		duration: true
	}
	if (Buffer.isBuffer(buffer)) {
		metadata = await musicMetadata.parseBuffer(buffer, undefined, options)
	} else if (typeof buffer === 'string') {
		metadata = await musicMetadata.parseFile(buffer, options)
	} else {
		metadata = await musicMetadata.parseStream(buffer, undefined, options)
	}

	return metadata.format.duration
}

/**
  referenced from and modifying https://github.com/wppconnect-team/wa-js/blob/main/src/chat/functions/prepareAudioWaveform.ts
 */
export async function getAudioWaveform(buffer: Buffer | string | Readable, logger?: ILogger) {
	try {
		// @ts-ignore
		const { default: decoder } = await import('audio-decode')
		let audioData: Buffer
		if (Buffer.isBuffer(buffer)) {
			audioData = buffer
		} else if (typeof buffer === 'string') {
			const rStream = createReadStream(buffer)
			audioData = await toBuffer(rStream)
		} else {
			audioData = await toBuffer(buffer)
		}

		const audioBuffer = await decoder(audioData)

		const rawData = audioBuffer.getChannelData(0) // We only need to work with one channel of data
		const samples = 64 // Number of samples we want to have in our final data set
		const blockSize = Math.floor(rawData.length / samples) // the number of samples in each subdivision
		const filteredData: number[] = []
		for (let i = 0; i < samples; i++) {
			const blockStart = blockSize * i // the location of the first sample in the block
			let sum = 0
			for (let j = 0; j < blockSize; j++) {
				sum = sum + Math.abs(rawData[blockStart + j]) // find the sum of all the samples in the block
			}

			filteredData.push(sum / blockSize) // divide the sum by the block size to get the average
		}

		// This guarantees that the largest data point will be set to 1, and the rest of the data will scale proportionally.
		const multiplier = Math.pow(Math.max(...filteredData), -1)
		const normalizedData = filteredData.map(n => n * multiplier)

		// Generate waveform like WhatsApp
		const waveform = new Uint8Array(normalizedData.map(n => Math.floor(100 * n)))

		return waveform
	} catch (e) {
		logger?.debug('Failed to generate waveform: ' + e)
	}
}

export const toReadable = (buffer: Buffer) => {
	const readable = new Readable({ read: () => {} })
	readable.push(buffer)
	readable.push(null)
	return readable
}

export const toBuffer = async (stream: Readable) => {
	const chunks: Buffer[] = []
	for await (const chunk of stream) {
		chunks.push(chunk)
	}

	stream.destroy()
	return Buffer.concat(chunks)
}

export const getStream = async (item: WAMediaUpload, opts?: RequestInit & { maxContentLength?: number }) => {
	if (Buffer.isBuffer(item)) {
		return { stream: toReadable(item), type: 'buffer' } as const
	}

	if ('stream' in item) {
		return { stream: item.stream, type: 'readable' } as const
	}

	const urlStr = item.url.toString()

	if (urlStr.startsWith('data:')) {
		const buffer = Buffer.from(urlStr.split(',')[1]!, 'base64')
		return { stream: toReadable(buffer), type: 'buffer' } as const
	}

	if (urlStr.startsWith('http://') || urlStr.startsWith('https://')) {
		return { stream: await getOutboundHttpStream(item.url, opts), type: 'remote' } as const
	}

	if (getOutboundUrlGuard()) {
		throw new Boom('Refused to read a media URL as a local file', { statusCode: 400 })
	}

	return { stream: createReadStream(item.url), type: 'file' } as const
}

/** generates a thumbnail for a given media, if required */
export async function generateThumbnail(
	file: string,
	mediaType: 'video' | 'image',
	options: {
		logger?: ILogger
	}
) {
	let thumbnail: string | undefined
	let originalImageDimensions: { width: number; height: number } | undefined
	if (mediaType === 'image') {
		const { buffer, original } = await extractImageThumb(file)
		thumbnail = buffer.toString('base64')
		if (original.width && original.height) {
			originalImageDimensions = {
				width: original.width,
				height: original.height
			}
		}
	} else if (mediaType === 'video') {
		const imgFilename = join(getTmpFilesDirectory(), generateMessageIDV2() + '.jpg')
		try {
			// ffmpeg runs with -y and overwrites in place, so the file it writes
			// keeps the 0600 created here instead of the umask default.
			await fs.writeFile(imgFilename, '', { mode: MEDIA_TMP_FILE_MODE })
			await extractVideoThumb(file, imgFilename, '00:00:00', { width: 32, height: 32 })
			const buff = await fs.readFile(imgFilename)
			thumbnail = buff.toString('base64')
		} catch (err) {
			options.logger?.debug('could not generate video thumb: ' + err)
		} finally {
			await removeTmpFiles([imgFilename], options.logger)
		}
	}

	return {
		thumbnail,
		originalImageDimensions
	}
}

const MAX_HTTP_REDIRECTS = 5
const SENSITIVE_REDIRECT_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'cookie2', 'host'])

export const normalizeRequestHeaders = (headers?: HeadersInit): Record<string, string> => {
	if (!headers) return {}

	const normalized: Record<string, string> = {}
	new Headers(headers).forEach((value, key) => {
		normalized[key] = value
	})
	return normalized
}

const headersForRedirect = (
	headers: HeadersInit | undefined,
	currentUrl: URL,
	redirectUrl: URL
): Record<string, string> => {
	const normalized = normalizeRequestHeaders(headers)
	if (currentUrl.origin === redirectUrl.origin) return normalized

	for (const name of Object.keys(normalized)) {
		if (SENSITIVE_REDIRECT_HEADERS.has(name.toLowerCase())) delete normalized[name]
	}

	return normalized
}

const parseRedirectUrl = (location: string, currentUrl: URL): URL => {
	try {
		return new URL(location, currentUrl)
	} catch (error) {
		throw Object.assign(
			new Boom(`Invalid redirect URL from ${currentUrl}`, { statusCode: 502, data: { url: currentUrl } }),
			{ cause: error }
		)
	}
}

/**
 * Third-party agents may report the proxy transport in `protocol` while
 * tunnelling a different target protocol through CONNECT, SOCKS or PAC. Only
 * reject a known built-in Node agent here; custom agents negotiate their own
 * transport and Node remains the final protocol guard.
 */
const assertNodeAgentProtocol = (agent: http.Agent, targetUrl: URL) => {
	const protocol = (agent as http.Agent & { protocol?: unknown }).protocol
	const prototype = Object.getPrototypeOf(agent)
	const isBuiltInNodeAgent = prototype === http.Agent.prototype || prototype === https.Agent.prototype
	if (isBuiltInNodeAgent && typeof protocol === 'string' && protocol !== targetUrl.protocol) {
		throw new Boom(`Configured Node HTTP agent does not support ${targetUrl.protocol} URLs`, {
			statusCode: 502,
			data: { url: targetUrl }
		})
	}
}

const requestSignal = (
	signal: AbortSignal | null | undefined,
	timeout?: number
): { signal?: AbortSignal; clearTimeout: () => void; cleanup: () => void } => {
	if (!timeout) return { signal: signal ?? undefined, clearTimeout: () => {}, cleanup: () => {} }

	const controller = new AbortController()
	const onSignalAbort = () => controller.abort(signal?.reason)
	if (signal?.aborted) onSignalAbort()
	else signal?.addEventListener('abort', onSignalAbort, { once: true })
	const timer = setTimeout(
		() => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
		timeout
	)
	let cleaned = false
	const clearRequestTimeout = () => clearTimeout(timer)
	return {
		signal: controller.signal,
		clearTimeout: clearRequestTimeout,
		cleanup: () => {
			if (cleaned) return
			cleaned = true
			clearRequestTimeout()
			signal?.removeEventListener('abort', onSignalAbort)
		}
	}
}

export type HttpStreamOptions = RequestInit & {
	isStream?: true
	timeout?: number
	urlGuard?: OutboundUrlGuard
	/** Reports the URL and headers of the response finally read, after any redirect. */
	onResponse?: (response: { url: URL; headers: Record<string, string> }) => void
}

// What fetch does on its own and Node's request does not. A URL behind a guard must get the
// answer it got with fetch, or the guard refuses more than it was asked to.
const GUARDED_REQUEST_HEADERS = {
	accept: '*/*',
	'accept-language': '*',
	'accept-encoding': 'gzip',
	'sec-fetch-mode': 'cors',
	'user-agent': 'node'
}
const GUARDED_CONNECT_TIMEOUT_MS = 10_000
const GUARDED_IDLE_TIMEOUT_MS = 300_000
const GUARDED_MAX_CONTENT_CODINGS = 5

// Um agente pode entregar o TLSSocket depois de conectar TCP, mas antes de concluir TLS.
// O estado secureConnecting do Node distingue essa espera; @types/node omite a propriedade.
const guardedSocketConnecting = (socket: Socket, isTls: boolean) =>
	socket.connecting || (isTls && 'secureConnecting' in socket && socket.secureConnecting === true)

/** Node's request waits for the operating system on a dead address and forever on a silent server. */
const limitGuardedRequest = (request: http.ClientRequest, url: string | URL, isTls: boolean, timeout?: number) => {
	const timedOut = () => new Error(`Timed out fetching stream from ${url}`)
	const giveUp = () => request.destroy(timedOut())
	const connecting = setTimeout(giveUp, GUARDED_CONNECT_TIMEOUT_MS)
	// As with fetch, the timeout of the caller covers the wait for the answer, not the body.
	const answering = timeout ? setTimeout(giveUp, timeout) : undefined
	const connectedEvent = isTls ? 'secureConnect' : 'connect'
	let socket: Socket | undefined
	let response: http.IncomingMessage | undefined
	let waiting = true

	const onConnected = () => {
		clearTimeout(connecting)
		socket?.removeListener(connectedEvent, onConnected)
	}

	const stopWaiting = () => {
		if (!waiting) return
		waiting = false
		onConnected()
		clearTimeout(answering)
		request.removeListener('socket', onSocket)
		request.removeListener('response', onResponse)
		request.removeListener('error', stopWaiting)
		request.removeListener('close', stopWaiting)
	}

	const onSocket = (assigned: Socket) => {
		socket = assigned
		if (guardedSocketConnecting(socket, isTls)) socket.once(connectedEvent, onConnected)
		else onConnected()
	}

	const onResponse = (received: http.IncomingMessage) => {
		response = received
		stopWaiting()
	}

	request.once('socket', onSocket)
	request.once('response', onResponse)
	request.once('error', stopWaiting)
	request.once('close', stopWaiting)
	request.setTimeout(GUARDED_IDLE_TIMEOUT_MS, () => (response ?? request).destroy(timedOut()))
}

const decodeGuardedResponse = (response: http.IncomingMessage): Readable => {
	const codings = (response.headers['content-encoding'] ?? '')
		.toLowerCase()
		.split(',')
		.map(coding => coding.trim())
		.filter(Boolean)
		.reverse()
	if (codings.length > GUARDED_MAX_CONTENT_CODINGS) {
		throw new Boom(`Too many content encodings: ${codings.length}`, { statusCode: 502 })
	}

	const decoders: Transform[] = []
	for (const coding of codings) {
		if (coding === 'gzip' || coding === 'x-gzip' || coding === 'deflate') {
			decoders.push(zlib.createUnzip({ flush: zlib.constants.Z_SYNC_FLUSH, finishFlush: zlib.constants.Z_SYNC_FLUSH }))
		} else if (coding === 'br') {
			decoders.push(
				zlib.createBrotliDecompress({
					flush: zlib.constants.BROTLI_OPERATION_FLUSH,
					finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH
				})
			)
		} else {
			return response
		}
	}

	if (!decoders.length) return response
	pipeline([response, ...decoders], () => {})
	return decoders.at(-1)!
}

const getHttpStreamWithNodeAgent = async (
	url: string | URL,
	options: HttpStreamOptions,
	redirectCount = 0
): Promise<Readable> => {
	if (redirectCount > MAX_HTTP_REDIRECTS) {
		throw new Boom(`Too many redirects fetching stream from ${url}`, { statusCode: 508, data: { url } })
	}

	const parsedUrl = new URL(url.toString())
	await options.urlGuard?.assertUrl(parsedUrl)
	const requestModule = parsedUrl.protocol === 'https:' ? https : http
	if (options.agent) assertNodeAgentProtocol(options.agent, parsedUrl)
	const lookup = options.urlGuard?.lookup

	return new Promise((resolve, reject) => {
		const request = requestModule.request(
			parsedUrl,
			{
				method: 'GET',
				headers: {
					...(options.urlGuard ? GUARDED_REQUEST_HEADERS : {}),
					...normalizeRequestHeaders(options.headers)
				},
				// No pooled connection: each URL connects to the address its own lookup accepted.
				agent: options.agent ?? (options.urlGuard ? false : undefined),
				...(lookup ? { lookup } : {}),
				signal: options.signal ?? undefined
			},
			response => {
				if (!options.urlGuard) request.setTimeout(0)
				const statusCode = response.statusCode ?? 0
				const location = response.headers.location
				if (statusCode >= 300 && statusCode < 400 && location) {
					// Not read to its end: a body with no end would keep the connection after the answer.
					response.destroy()
					let redirectUrl: URL
					try {
						redirectUrl = parseRedirectUrl(location, parsedUrl)
					} catch (error) {
						reject(error)
						return
					}

					void getHttpStreamWithNodeAgent(
						redirectUrl,
						{ ...options, headers: headersForRedirect(options.headers, parsedUrl, redirectUrl) },
						redirectCount + 1
					).then(resolve, reject)
					return
				}

				if (statusCode < 200 || statusCode >= 300) {
					response.destroy()
					reject(
						new Boom(`Failed to fetch stream from ${url}`, {
							statusCode,
							data: { url, responseStatus: statusCode }
						})
					)
					return
				}

				options.onResponse?.({
					url: parsedUrl,
					headers: Object.fromEntries(
						Object.entries(response.headers).map(([name, value]) => [
							name,
							Array.isArray(value) ? value.join(', ') : (value ?? '')
						])
					)
				})
				if (!options.urlGuard) {
					resolve(response)
					return
				}

				try {
					resolve(decodeGuardedResponse(response))
				} catch (error) {
					response.destroy()
					reject(error)
				}
			}
		)

		request.once('error', reject)
		if (options.urlGuard) {
			limitGuardedRequest(request, url, parsedUrl.protocol === 'https:', options.timeout)
		} else if (options.timeout !== undefined) {
			request.setTimeout(options.timeout, () => {
				request.destroy(new Error(`Timed out fetching stream from ${url}`))
			})
		}

		request.end()
	})
}

const getHttpStreamWithFetch = async (
	url: string | URL,
	options: HttpStreamOptions,
	redirectCount = 0
): Promise<Readable> => {
	if (redirectCount > MAX_HTTP_REDIRECTS) {
		throw new Boom(`Too many redirects fetching stream from ${url}`, { statusCode: 508, data: { url } })
	}

	const parsedUrl = new URL(url.toString())
	await options.urlGuard?.assertUrl(parsedUrl)
	let response: Response
	const requestAbort = requestSignal(options.signal, options.timeout)
	try {
		response = await fetch(parsedUrl, {
			dispatcher: options.dispatcher,
			method: 'GET',
			headers: normalizeRequestHeaders(options.headers),
			redirect: 'manual',
			signal: requestAbort.signal
		})
	} catch (error) {
		requestAbort.cleanup()
		if ((error as { name?: unknown } | undefined)?.name === 'TimeoutError') {
			throw Object.assign(new Error(`Timed out fetching stream from ${url}`), { cause: error })
		}

		throw error
	} finally {
		requestAbort.clearTimeout()
	}

	const location = response.headers.get('location')
	if (response.status >= 300 && response.status < 400 && location) {
		await response.body?.cancel()
		requestAbort.cleanup()
		const redirectUrl = parseRedirectUrl(location, parsedUrl)
		return getHttpStreamWithFetch(
			redirectUrl,
			{ ...options, headers: headersForRedirect(options.headers, parsedUrl, redirectUrl) },
			redirectCount + 1
		)
	}

	if (!response.ok) {
		await response.body?.cancel()
		requestAbort.cleanup()
		throw new Boom(`Failed to fetch stream from ${url}`, {
			statusCode: response.status,
			data: { url, responseStatus: response.status }
		})
	}

	if (!response.body) {
		requestAbort.cleanup()
		throw new Boom(`Failed to fetch stream from ${url}: empty response body`, {
			statusCode: 502,
			data: { url }
		})
	}

	// @ts-ignore Node18+ Readable.fromWeb exists
	const readable =
		response.body instanceof Readable
			? response.body
			: Readable.fromWeb(response.body as unknown as NodeWebReadableStream)
	readable.once('close', requestAbort.cleanup)
	options.onResponse?.({ url: parsedUrl, headers: normalizeRequestHeaders(response.headers) })
	return readable
}

export const getHttpStream = async (url: string | URL, options: HttpStreamOptions = {}) => {
	if (isFetchDispatcher(options.agent)) {
		const { agent, ...fetchOptions } = options
		return getHttpStreamWithFetch(url, { ...fetchOptions, dispatcher: agent })
	}

	// Node's request is what lets a guard decide the address of the connection.
	if (options.agent || options.urlGuard) {
		return getHttpStreamWithNodeAgent(url, options)
	}

	return getHttpStreamWithFetch(url, options)
}

/** For URLs that do not come from WhatsApp: they go through the guard of this process, if any. */
export const getOutboundHttpStream = async (url: string | URL, options: HttpStreamOptions = {}) => {
	const urlGuard = getOutboundUrlGuard()
	return getHttpStream(url, urlGuard ? { ...options, urlGuard } : options)
}

type EncryptedStreamOptions = {
	saveOriginalFileIfRequired?: boolean
	logger?: ILogger
	opts?: RequestInit & { maxContentLength?: number }
	/** Optional mediaKey to reuse (required for sticker pack thumbnail to match ZIP encryption) */
	mediaKey?: Uint8Array
}

export const encryptedStream = async (
	media: WAMediaUpload,
	mediaType: MediaType,
	{ logger, saveOriginalFileIfRequired, opts, mediaKey: providedMediaKey }: EncryptedStreamOptions = {}
) => {
	const { stream, type } = await getStream(media, opts)

	logger?.debug('fetched media stream')

	// Use provided mediaKey or generate new one
	const mediaKey = providedMediaKey || Crypto.randomBytes(32)
	const { cipherKey, iv, macKey } = getMediaKeys(mediaKey, mediaType)

	const encFilePath = join(getTmpFilesDirectory(), mediaType + generateMessageIDV2() + '-enc')
	const encFileWriteStream = createWriteStream(encFilePath, { mode: MEDIA_TMP_FILE_MODE })

	let originalFileStream: WriteStream | undefined
	let originalFilePath: string | undefined

	if (saveOriginalFileIfRequired) {
		originalFilePath = join(getTmpFilesDirectory(), mediaType + generateMessageIDV2() + '-original')
		originalFileStream = createWriteStream(originalFilePath, { mode: MEDIA_TMP_FILE_MODE })
	}

	let fileLength = 0
	const aes = Crypto.createCipheriv('aes-256-cbc', cipherKey, iv)
	if (!macKey) {
		throw new Boom('Failed to derive media mac key')
	}

	const hmac = Crypto.createHmac('sha256', macKey).update(iv)
	const sha256Plain = Crypto.createHash('sha256')
	const sha256Enc = Crypto.createHash('sha256')

	const onChunk = async (buff: Buffer) => {
		sha256Enc.update(buff)
		hmac.update(buff)
		// Handle backpressure: if write returns false, wait for drain
		if (!encFileWriteStream.write(buff)) {
			await once(encFileWriteStream, 'drain')
		}
	}

	try {
		for await (const data of stream) {
			fileLength += data.length

			// fileLength already includes this chunk; adding it again refused
			// content at or just under the limit.
			if (type === 'remote' && opts?.maxContentLength && fileLength > opts.maxContentLength) {
				throw new Boom(`content length exceeded when encrypting "${type}"`, {
					data: { media, type }
				})
			}

			if (originalFileStream) {
				if (!originalFileStream.write(data)) {
					await once(originalFileStream, 'drain')
				}
			}

			sha256Plain.update(data)
			await onChunk(aes.update(data))
		}

		await onChunk(aes.final())

		const mac = hmac.digest().slice(0, 10)
		sha256Enc.update(mac)

		const fileSha256 = sha256Plain.digest()
		const fileEncSha256 = sha256Enc.digest()

		encFileWriteStream.write(mac)

		const encFinishPromise = once(encFileWriteStream, 'finish')
		const originalFinishPromise = originalFileStream ? once(originalFileStream, 'finish') : Promise.resolve()

		encFileWriteStream.end()
		originalFileStream?.end?.()
		stream.destroy()

		// Wait for write streams to fully flush to disk
		// This helps reduce memory pressure by allowing OS to release buffers
		await encFinishPromise
		await originalFinishPromise

		logger?.debug('encrypted data successfully')

		return {
			mediaKey,
			originalFilePath,
			encFilePath,
			mac,
			fileEncSha256,
			fileSha256,
			fileLength
		}
	} catch (error) {
		// destroy all streams with error
		encFileWriteStream.destroy()
		originalFileStream?.destroy?.()
		aes.destroy()
		hmac.destroy()
		sha256Plain.destroy()
		sha256Enc.destroy()
		stream.destroy()

		await removeTmpFiles([encFilePath, originalFilePath], logger)

		throw error
	}
}

/**
 * Default WhatsApp media CDN host. Upstream #2432 renamed `DEF_HOST` to
 * `DEF_MEDIA_HOST` and exported it so per-socket callers can use it as a
 * baseline fallback when the server hasn't published an explicit host yet.
 */
export const DEF_MEDIA_HOST = 'mmg.whatsapp.net'

const AES_CHUNK_SIZE = 16

const toSmallestChunkSize = (num: number) => {
	return Math.floor(num / AES_CHUNK_SIZE) * AES_CHUNK_SIZE
}

export type MediaDownloadOptions = {
	startByte?: number
	endByte?: number
	options?: RequestInit
	/**
	 * Optional media host override (Upstream #2432). Falls back to
	 * `DEF_MEDIA_HOST` when the caller doesn't pass one — preserves the
	 * historical default behavior for every consumer that hasn't migrated
	 * to passing a per-socket host yet.
	 */
	host?: string
}

export const getUrlFromDirectPath = (directPath: string, host: string = DEF_MEDIA_HOST) =>
	`https://${host}${directPath}`

/**
 * SSRF allowlist (PR #490 review — Codex P1 / Copilot P1 / Cubic P2):
 *
 * The `url` field on a `DownloadableMessage` is the proto field populated by
 * the message SENDER. Treating an arbitrary host parsed from that field as
 * trusted enables a sender-controlled SSRF: send a message with
 * `url='https://attacker.example/track'` + `directPath='/v/t62...'`, and our
 * client would fetch `https://attacker.example/v/t62...`, leaking the
 * recipient's IP and the directPath (and exposing internal network reach
 * on any environment where ${ATTACKER} resolves to a private range).
 *
 * Restrict the host derived from `url` to the WhatsApp media CDN family —
 * any subdomain of `whatsapp.net`. CDN regional balancers (`mmg-fna.whatsapp.net`,
 * `media-gru1-1.cdn.whatsapp.net`, etc) still match; arbitrary attacker hosts
 * do not. Explicit `opts.host` from the caller bypasses this check because
 * callers are trusted (they decide what host to use).
 */
const WHATSAPP_HOST_SUFFIX = /(^|\.)whatsapp\.net$/i

/**
 * Best-effort parse of the hostname from a media URL. Used by
 * `downloadContentFromMessage` as a fallback when `opts.host` isn't
 * provided but the proto carried a full `url`. Silently returns undefined
 * for malformed inputs (the caller decides what to do).
 *
 * Returns `hostname` (not `host`) so URLs with explicit ports
 * (`https://mmg.whatsapp.net:443/...`) collapse to the bare hostname —
 * `getUrlFromDirectPath` re-applies the canonical `https://` scheme and an
 * embedded port would produce malformed URLs.
 */
const extractHost = (url: string | null | undefined): string | undefined => {
	if (!url) return undefined
	try {
		return new URL(url).hostname
	} catch {
		return undefined
	}
}

export const downloadContentFromMessage = async (
	{ mediaKey, directPath, url }: DownloadableMessage,
	type: MediaType,
	opts: MediaDownloadOptions = {}
) => {
	// PR #493 review P1-001 fix — restore the pre-port preference for the
	// proto's `url` when it is a WhatsApp CDN URL. Server-issued URLs for
	// `IExternalBlobReference` (app state) and `IHistorySyncNotification`
	// (history sync) carry SIGNED query params (`?ccb=&oh=&oe=&_nc_sid=`)
	// that `getUrlFromDirectPath` cannot reconstruct from `directPath`
	// alone — dropping them causes the CDN to return HTTP 403 on those
	// signed-URL paths.
	//
	// SSRF gate (PR #490): only trust `url` when its hostname matches the
	// `*.whatsapp.net` allowlist. Sender-controlled hostnames outside the
	// allowlist are still rejected (the old behavior `startsWith('https://mmg.whatsapp.net/')`
	// was stricter — this allowlist accepts regional balancers like
	// `mmg-fna.whatsapp.net` and `media-gru1-1.cdn.whatsapp.net` too).
	const downloadUrl = resolveMediaDownloadUrl(url, directPath, opts.host)
	const keys = getMediaKeys(mediaKey, type)

	return withDirectPathFallback(downloadUrl, directPath, opts.host, target =>
		downloadEncryptedContent(target, keys, opts)
	)
}

/**
 * `*.whatsapp.net` hosts that never serve media. Stickers can carry
 * `https://a.whatsapp.net/...`, which has no DNS record, next to a valid
 * `directPath`: the allowlist accepts the host and the download dies with
 * ENOTFOUND, while the same path answers on the media host.
 */
const NON_MEDIA_WHATSAPP_HOSTS = new Set(['a.whatsapp.net'])

const resolveMediaDownloadUrl = (
	url: string | null | undefined,
	directPath: string | null | undefined,
	host: string | undefined
): string => {
	const urlHost = extractHost(url)
	if (url && urlHost && WHATSAPP_HOST_SUFFIX.test(urlHost) && !(directPath && NON_MEDIA_WHATSAPP_HOSTS.has(urlHost))) {
		// Preserve the server-signed URL verbatim — query params included.
		return url
	}

	if (directPath) {
		// Fallback: build the URL from `directPath`. Honor `host` if a caller
		// passed one (trusted); otherwise `getUrlFromDirectPath` defaults to
		// `DEF_MEDIA_HOST`. The sender-controlled host parsed from `url` is NOT
		// used here as a fallback — that was a separate upstream #2432 path that
		// we deliberately drop in favor of the signed-URL preservation above (the
		// two are mutually exclusive: either we have a trusted full URL, or we
		// build one from scratch).
		return getUrlFromDirectPath(directPath, host)
	}

	throw new Boom('No valid media URL or directPath present in message', { statusCode: 400 })
}

const isUnknownHostError = (error: unknown): boolean => {
	const failure = error as { code?: unknown; cause?: { code?: unknown } } | null | undefined
	return failure?.code === 'ENOTFOUND' || failure?.cause?.code === 'ENOTFOUND'
}

/**
 * A host without DNS does not mean the media is gone: the same path may answer on the media
 * host. Only that failure moves on. HTTP errors, a bad hash or an abort say nothing about the
 * host and go to the caller as they are.
 */
const withDirectPathFallback = async <T>(
	downloadUrl: string,
	directPath: string | null | undefined,
	host: string | undefined,
	download: (target: string) => Promise<T>
): Promise<T> => {
	try {
		return await download(downloadUrl)
	} catch (error) {
		if (!directPath || !isUnknownHostError(error)) throw error
		return download(getUrlFromDirectPath(directPath, host))
	}
}

/**
 * Downloads channel (newsletter) media, which travels unencrypted: the plain
 * bytes are at `directPath`, and `fileSha256` proves their integrity when the
 * message carries it.
 */
export const downloadPlainContent = async (
	{
		url,
		directPath,
		fileSha256
	}: {
		url?: string | null
		directPath?: string | null
		fileSha256?: Uint8Array | string | null
	},
	opts: MediaDownloadOptions = {}
) => {
	const downloadUrl = resolveMediaDownloadUrl(url, directPath, opts.host)
	const expected = !fileSha256?.length
		? null
		: typeof fileSha256 === 'string'
			? Buffer.from(fileSha256, 'base64')
			: Buffer.from(fileSha256)
	const hash = expected ? Crypto.createHash('sha256') : null
	const fetched = await withDirectPathFallback(downloadUrl, directPath, opts.host, target =>
		getHttpStream(target, {
			...(opts.options || {}),
			headers: { ...normalizeRequestHeaders(opts.options?.headers), Origin: DEFAULT_ORIGIN }
		})
	)
	const output = new Transform({
		transform(chunk, _, callback) {
			hash?.update(chunk)
			callback(null, chunk)
		},
		final(callback) {
			if (expected && hash) {
				const actual = hash.digest()
				if (actual.length !== expected.length || !Crypto.timingSafeEqual(actual, expected)) {
					callback(new Boom('media hash verification failed', { statusCode: 401 }))
					return
				}
			}

			callback()
		}
	})
	return pipeBody(fetched, output)
}

/**
 * Connects the HTTP body to its transform. `Readable.pipe` does not forward a
 * source failure: a connection dropped or aborted mid-download would leave the
 * consumer waiting forever on a stream that never ends.
 */
const pipeBody = (source: Readable, output: Transform): Transform => {
	pipeline(source, output, () => undefined)
	return output
}

/**
 * Decrypts and downloads an AES256-CBC encrypted file given the keys.
 * Assumes the SHA256 of the plaintext is appended to the end of the ciphertext
 * */
// HMAC verification (audit UTL-01) — IMPLEMENTED below as of this PR.
// The WhatsApp media protocol appends a 10-byte
// HMAC-SHA256(macKey, iv || ciphertext)[:10] trailer to every encrypted
// blob (see `messageVerificationMacInfo` in `getMediaKeys`). The Transform
// below reserves the trailing 10 bytes of the stream, recomputes the HMAC
// across the ciphertext, and rejects with Boom 401 on mismatch.
//
// Verification is gated on `macKey && !range-request && !firstBlockIsIV`
// because the trailer is only present at the end of a full download —
// range fetches and IV-prefixed chunked downloads don't include it.
export const downloadEncryptedContent = async (
	downloadUrl: string,
	{ cipherKey, iv, macKey }: MediaDecryptionKeyInfo,
	{ startByte, endByte, options }: MediaDownloadOptions = {}
) => {
	let bytesFetched = 0
	let startChunk = 0
	let firstBlockIsIV = false
	// if a start byte is specified -- then we need to fetch the previous chunk as that will form the IV
	if (startByte) {
		const chunk = toSmallestChunkSize(startByte || 0)
		if (chunk) {
			startChunk = chunk - AES_CHUNK_SIZE
			bytesFetched = chunk

			firstBlockIsIV = true
		}
	}

	const endChunk = endByte ? toSmallestChunkSize(endByte || 0) + AES_CHUNK_SIZE : undefined

	const headers: Record<string, string> = {
		...normalizeRequestHeaders(options?.headers),
		Origin: DEFAULT_ORIGIN
	}
	if (startChunk || endChunk) {
		headers.Range = `bytes=${startChunk}-`
		if (endChunk) {
			headers.Range += endChunk
		}
	}

	// download the message
	const fetched = await getHttpStream(downloadUrl, {
		...(options || {}),
		headers
	})

	let remainingBytes = Buffer.from([])

	let aes: Crypto.Decipheriv

	const pushBytes = (bytes: Buffer, push: (bytes: Buffer) => void) => {
		if (startByte || endByte) {
			const start = bytesFetched >= (startByte ?? 0) ? undefined : Math.max((startByte ?? 0) - bytesFetched, 0)
			const end = bytesFetched + bytes.length < (endByte ?? 0) ? undefined : Math.max((endByte ?? 0) - bytesFetched, 0)

			push(bytes.slice(start, end))

			bytesFetched += bytes.length
		} else {
			push(bytes)
		}
	}

	// audit UTL-01 — HMAC verification:
	//   spec: trailer = HMAC-SHA256(macKey, iv || ciphertext)[:10]
	//
	// Verified only on FULL downloads. Range requests (`startByte`/`endByte`)
	// don't include the trailer, and `firstBlockIsIV` replaces the IV in-
	// stream so we can't deterministically reconstruct what was HMAC'd
	// without buffering the whole thing. Skipping there keeps the
	// streaming/range fast path intact while closing the gap for the
	// common full-download case the audit was concerned about.
	const isRangeRequest = !!startByte || !!endByte
	const verifyMac = !!macKey && !isRangeRequest && !firstBlockIsIV
	const HMAC_TRAILER_LEN = 10
	const hmac = verifyMac ? Crypto.createHmac('sha256', macKey).update(iv) : null
	let trailerBuf = Buffer.alloc(0)

	const output = new Transform({
		transform(chunk, _, callback) {
			// Reserve the trailing 10 bytes of the entire stream as the
			// HMAC trailer. Anything before that is real ciphertext.
			let chunkAfterTrailer: Buffer = chunk
			if (verifyMac) {
				const combined = trailerBuf.length ? Buffer.concat([trailerBuf, chunk]) : chunk
				if (combined.length <= HMAC_TRAILER_LEN) {
					trailerBuf = combined
					callback()
					return
				}

				chunkAfterTrailer = combined.subarray(0, combined.length - HMAC_TRAILER_LEN)
				trailerBuf = combined.subarray(combined.length - HMAC_TRAILER_LEN)
			}

			let data = remainingBytes.length ? Buffer.concat([remainingBytes, chunkAfterTrailer]) : chunkAfterTrailer

			const decryptLength = toSmallestChunkSize(data.length)
			remainingBytes = data.slice(decryptLength)
			data = data.slice(0, decryptLength)

			if (!aes) {
				let ivValue = iv
				if (firstBlockIsIV) {
					ivValue = data.slice(0, AES_CHUNK_SIZE)
					data = data.slice(AES_CHUNK_SIZE)
				}

				aes = Crypto.createDecipheriv('aes-256-cbc', cipherKey, ivValue)
				// if an end byte that is not EOF is specified
				// stop auto padding (PKCS7) -- otherwise throws an error for decryption
				if (endByte) {
					aes.setAutoPadding(false)
				}
			}

			try {
				hmac?.update(data)
				pushBytes(aes.update(data), b => this.push(b))
				callback()
			} catch (error) {
				callback(error as Error)
			}
		},
		final(callback) {
			try {
				if (verifyMac && hmac) {
					// Feed the tail bytes (the 0–15 bytes left in
					// `remainingBytes` from the very last chunk after the
					// AES-block-size alignment) into the HMAC before we
					// digest. Without this, the trailing bytes that
					// `aes.final()` will decrypt are NOT covered by the MAC,
					// leaving a small but real window for an attacker who
					// can flip those bytes without us noticing.
					// (audit thread 13)
					if (remainingBytes.length) {
						hmac.update(remainingBytes)
					}

					const expected = hmac.digest().subarray(0, HMAC_TRAILER_LEN)
					if (trailerBuf.length !== HMAC_TRAILER_LEN || !Crypto.timingSafeEqual(expected, trailerBuf)) {
						return callback(
							new Boom('media HMAC verification failed', {
								statusCode: 401,
								data: { gotLen: trailerBuf.length, want: HMAC_TRAILER_LEN }
							})
						)
					}
				}

				// audit UTL-P0 — if the entire stream was ≤ HMAC_TRAILER_LEN
				// bytes, `transform` never reached the `aes` initialiser
				// (all incoming bytes were held back as trailer candidates).
				// `aes.final()` would then throw `TypeError: Cannot read
				// properties of undefined` and crash the consumer. Surface
				// it as a typed Boom 400 so the caller can handle it.
				if (!aes) {
					return callback(
						new Boom('media stream too short — no ciphertext bytes received', {
							statusCode: 400
						})
					)
				}

				pushBytes(aes.final(), b => this.push(b))
				callback()
			} catch (error) {
				callback(error as Error)
			}
		}
	})
	return pipeBody(fetched, output)
}

export function extensionForMediaMessage(message: WAMessageContent) {
	const getExtension = (mimetype: string) => mimetype.split(';')[0]?.split('/')[1]
	const type = Object.keys(message)[0] as Exclude<MessageType, 'toJSON'>
	let extension: string
	if (type === 'locationMessage' || type === 'liveLocationMessage' || type === 'productMessage') {
		extension = '.jpeg'
	} else {
		const messageContent = message[type] as WAGenericMediaMessage
		extension = getExtension(messageContent.mimetype!)!
	}

	return extension
}

const isNodeRuntime = (): boolean => {
	return (
		typeof process !== 'undefined' &&
		process.versions?.node !== null &&
		typeof process.versions.bun === 'undefined' &&
		typeof (globalThis as { Deno?: unknown }).Deno === 'undefined'
	)
}

type MediaUploadResult = {
	url?: string
	direct_path?: string
	meta_hmac?: string
	ts?: number
	fbid?: number
}

export type UploadParams = {
	url: string
	filePath: string
	headers: Record<string, string>
	timeoutMs?: number
	agent?: HttpRequestAgent
}

export const uploadWithNodeHttp = async (
	{ url, filePath, headers, timeoutMs, agent }: UploadParams,
	redirectCount = 0
): Promise<MediaUploadResult | undefined> => {
	if (redirectCount > MAX_HTTP_REDIRECTS) {
		throw new Error('Too many redirects')
	}

	// A dispatcher is valid for Fetch, but not for Node's http.request agent slot.
	// Keep the exported helper safe for direct consumers as well as internal callers.
	if (isFetchDispatcher(agent)) {
		return uploadWithFetch({ url, filePath, headers, timeoutMs, agent }, redirectCount)
	}

	const parsedUrl = new URL(url)
	const httpModule = parsedUrl.protocol === 'https:' ? await import('https') : await import('http')
	if (agent) assertNodeAgentProtocol(agent, parsedUrl)

	// Get file size for Content-Length header (required for Node.js streaming)
	const fileStats = await fs.stat(filePath)
	const fileSize = fileStats.size

	return new Promise((resolve, reject) => {
		const req = httpModule.request(
			{
				hostname: parsedUrl.hostname,
				port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
				path: parsedUrl.pathname + parsedUrl.search,
				method: 'POST',
				headers: {
					...headers,
					'Content-Length': fileSize
				},
				agent,
				timeout: timeoutMs
			},
			res => {
				// Handle redirects (3xx)
				if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
					res.resume() // Consume response to free resources
					let redirectUrl: URL
					try {
						redirectUrl = parseRedirectUrl(res.headers.location, parsedUrl)
					} catch (error) {
						reject(error)
						return
					}

					resolve(
						uploadWithNodeHttp(
							{
								url: redirectUrl.toString(),
								filePath,
								headers: headersForRedirect(headers, parsedUrl, redirectUrl),
								timeoutMs,
								agent
							},
							redirectCount + 1
						)
					)
					return
				}

				let body = ''
				res.on('data', chunk => (body += chunk))
				res.on('end', () => {
					try {
						resolve(JSON.parse(body))
					} catch {
						resolve(undefined)
					}
				})
			}
		)

		req.on('error', reject)
		req.on('timeout', () => {
			req.destroy()
			reject(new Error('Upload timeout'))
		})

		const stream = createReadStream(filePath)
		stream.pipe(req)
		stream.on('error', err => {
			req.destroy()
			reject(err)
		})
	})
}

const uploadWithFetch = async (
	{ url, filePath, headers, timeoutMs, agent }: UploadParams,
	redirectCount = 0
): Promise<MediaUploadResult | undefined> => {
	if (redirectCount > MAX_HTTP_REDIRECTS) {
		throw new Error('Too many redirects')
	}

	// Convert Node.js Readable to Web ReadableStream
	const nodeStream = createReadStream(filePath)
	const webStream = Readable.toWeb(nodeStream) as ReadableStream
	// Native fetch only accepts Undici-style dispatchers, not generic https Agents.
	const dispatcher = isFetchDispatcher(agent) ? agent : undefined

	let response: Response
	try {
		response = await fetch(url, {
			...(dispatcher ? { dispatcher } : {}),
			method: 'POST',
			body: webStream,
			headers,
			duplex: 'half',
			redirect: 'manual',
			signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined
		})
	} catch (error) {
		nodeStream.destroy()
		throw error
	}

	const location = response.headers.get('location')
	if (response.status >= 300 && response.status < 400 && location) {
		try {
			await response.body?.cancel()
		} finally {
			nodeStream.destroy()
		}

		const parsedUrl = new URL(url)
		const redirectUrl = parseRedirectUrl(location, parsedUrl)
		return uploadWithFetch(
			{
				url: redirectUrl.toString(),
				filePath,
				headers: headersForRedirect(headers, parsedUrl, redirectUrl),
				timeoutMs,
				agent
			},
			redirectCount + 1
		)
	}

	try {
		return (await response.json()) as MediaUploadResult
	} catch {
		return undefined
	}
}

/**
 * Uploads media to WhatsApp servers.
 *
 * ## Why we have two upload implementations:
 *
 * Node.js's native `fetch` (powered by undici) has a known bug where it buffers
 * the entire request body in memory before sending, even when using streams.
 * This causes memory issues with large files (e.g., 1GB file = 1GB+ memory usage).
 * See: https://github.com/nodejs/undici/issues/4058
 *
 * Other runtimes (Bun, Deno, browsers) correctly stream the request body without
 * buffering, so we can use the web-standard Fetch API there.
 *
 * ## Future considerations:
 * Once the undici bug is fixed, we can simplify this to use only the Fetch API
 * across all runtimes. Monitor the GitHub issue for updates.
 */
const uploadMedia = async (params: UploadParams, logger?: ILogger): Promise<MediaUploadResult | undefined> => {
	if (isNodeRuntime() && !isFetchDispatcher(params.agent)) {
		logger?.debug('Using Node.js https module for upload (avoids undici buffering bug)')
		return uploadWithNodeHttp(params)
	} else {
		logger?.debug('Using web-standard Fetch API for upload')
		return uploadWithFetch(params)
	}
}

export const getWAUploadToServer = (
	{ customUploadHosts, fetchAgent, logger, options }: SocketConfig,
	refreshMediaConn: (force: boolean) => Promise<MediaConnInfo>
): WAMediaUploadFunction => {
	return async (filePath, { mediaType, fileEncSha256B64, timeoutMs, newsletter }) => {
		// send a query JSON to obtain the url & auth token to upload our media
		let uploadInfo = await refreshMediaConn(false)

		let urls: { mediaUrl: string; directPath: string; meta_hmac?: string; ts?: number; fbid?: number } | undefined
		const hosts = [...customUploadHosts, ...uploadInfo.hosts]

		fileEncSha256B64 = encodeBase64EncodedStringForUpload(fileEncSha256B64)

		// Prepare common headers
		const customHeaders = normalizeRequestHeaders(options?.headers)

		const headers = {
			...customHeaders,
			'Content-Type': 'application/octet-stream',
			Origin: DEFAULT_ORIGIN
		}

		const pathMap = newsletter ? NEWSLETTER_MEDIA_PATH_MAP : MEDIA_PATH_MAP
		const pathSegment = pathMap[mediaType]
		// Use explicit `=== undefined` rather than falsy check: some valid map
		// entries are empty strings (e.g. `md-app-state: ''`). Treating those
		// as "missing path" would throw an unintended error for callers that
		// hit those flows.
		if (pathSegment === undefined) {
			throw new Error(
				`No upload path configured for mediaType=${mediaType}` +
					(newsletter ? ' in NEWSLETTER_MEDIA_PATH_MAP' : ' in MEDIA_PATH_MAP')
			)
		}

		for (const [index, { hostname }] of hosts.entries()) {
			logger.debug(`uploading to "${hostname}"`)

			const auth = encodeURIComponent(uploadInfo.auth)
			let url = `https://${hostname}${pathSegment}/${fileEncSha256B64}?auth=${auth}&token=${fileEncSha256B64}`

			// Newsletter upload hints, mirroring upstream PR #2434.
			//
			// Empirically grounded against WA Web 2.3000.x JS source on
			// 2026-06-05 — both literals are present in chunk MEhTUFr43MH.js:
			//
			//   server_thumb_gen: (c?.server_thumb_gen) != null ? "1" : void 0
			//   server_transcode: m === "newsletter-video" &&
			//                     o("WAWebABProps").getABPropConfigVa(...)
			//
			// In the official client, `server_thumb_gen=1` is gated on a per-
			// upload config and `server_transcode=1` is gated on an A/B test
			// firing only for `newsletter-video`. In our 5-minute CDP capture
			// neither toggle was set, so the official traffic did not include
			// either param — and the upload still succeeded. The server treats
			// both as hints, so always sending them is the safe default and
			// matches the behavior @alesdi documented on PR #2434.
			//
			// We send `server_transcode=1` for video / gif / ptv (slightly
			// broader than the JS literal, which only mentions newsletter-video)
			// to preserve parity with the upstream PR.
			if (newsletter) {
				url += '&server_thumb_gen=1'
				if (mediaType === 'video' || mediaType === 'gif' || mediaType === 'ptv') {
					url += '&server_transcode=1'
				}
			}

			let result: MediaUploadResult | undefined
			try {
				result = await uploadMedia(
					{
						url,
						filePath,
						headers,
						timeoutMs,
						agent: fetchAgent
					},
					logger
				)

				if (result?.url || result?.direct_path) {
					urls = {
						mediaUrl: result.url!,
						directPath: result.direct_path!,
						meta_hmac: result.meta_hmac,
						fbid: result.fbid,
						ts: result.ts
					}
					break
				} else {
					uploadInfo = await refreshMediaConn(true)
					throw new Error(`upload failed, reason: ${JSON.stringify(result)}`)
				}
			} catch (error) {
				// hosts = custom + media_conn, so the last one is at hosts.length - 1
				const isLast = index === hosts.length - 1
				logger.warn(
					{ trace: (error as Error | null | undefined)?.stack, uploadResult: result },
					`Error in uploading to ${hostname} ${isLast ? '' : ', retrying...'}`
				)
			}
		}

		if (!urls) {
			throw new Boom('Media upload failed on all hosts', { statusCode: 500 })
		}

		return urls
	}
}

const getMediaRetryKey = (mediaKey: Buffer | Uint8Array) => {
	return hkdf(mediaKey, 32, { info: 'WhatsApp Media Retry Notification' })
}

/**
 * Generate a binary node that will request the phone to re-upload the media & return the newly uploaded URL
 */
export const encryptMediaRetryRequest = (key: WAMessageKey, mediaKey: Buffer | Uint8Array, meId: string) => {
	if (!key.id) {
		throw new Boom('Missing message ID for media retry request')
	}

	if (!key.remoteJid) {
		throw new Boom('Missing remote JID for media retry request')
	}

	const recp: proto.IServerErrorReceipt = { stanzaId: key.id }
	const recpBuffer = proto.ServerErrorReceipt.encode(recp).finish()

	const iv = Crypto.randomBytes(12)
	const retryKey = getMediaRetryKey(mediaKey)
	const ciphertext = aesEncryptGCM(recpBuffer, retryKey, iv, Buffer.from(key.id))

	const req: BinaryNode = {
		tag: 'receipt',
		attrs: {
			id: key.id,
			to: jidNormalizedUser(meId),
			type: 'server-error'
		},
		content: [
			// this encrypt node is actually pretty useless
			// the media is returned even without this node
			// keeping it here to maintain parity with WA Web
			{
				tag: 'encrypt',
				attrs: {},
				content: [
					{ tag: 'enc_p', attrs: {}, content: ciphertext },
					{ tag: 'enc_iv', attrs: {}, content: iv }
				]
			},
			{
				tag: 'rmr',
				attrs: {
					jid: key.remoteJid,
					from_me: (!!key.fromMe).toString(),
					// @ts-ignore
					participant: key.participant || undefined
				}
			}
		]
	}

	return req
}

/**
 * Official history-sync reupload receipt. Unlike a normal media retry it is a
 * peer receipt addressed to our own account and intentionally has no rmr node.
 */
export const encryptHistorySyncRetryRequest = (
	messageId: string,
	mediaKey: Buffer | Uint8Array,
	meId: string
): BinaryNode => {
	if (!messageId) throw new Boom('Missing message ID for history sync retry request')
	const receipt = proto.ServerErrorReceipt.encode({ stanzaId: messageId }).finish()
	const iv = Crypto.randomBytes(12)
	const ciphertext = aesEncryptGCM(receipt, getMediaRetryKey(mediaKey), iv, Buffer.from(messageId))

	return {
		tag: 'receipt',
		attrs: {
			id: messageId,
			to: jidNormalizedUser(meId),
			type: 'server-error',
			category: 'peer'
		},
		content: [
			{
				tag: 'encrypt',
				attrs: {},
				content: [
					{ tag: 'enc_p', attrs: {}, content: ciphertext },
					{ tag: 'enc_iv', attrs: {}, content: iv }
				]
			}
		]
	}
}

export const decodeMediaRetryNode = (node: BinaryNode) => {
	const rmrNode = getBinaryNodeChild(node, 'rmr')
	if (!rmrNode) {
		throw new Boom('Missing rmr node in media retry response')
	}

	const event: BaileysEventMap['messages.media-update'][number] = {
		key: {
			id: node.attrs.id,
			remoteJid: rmrNode.attrs.jid,
			fromMe: rmrNode.attrs.from_me === 'true',
			participant: rmrNode.attrs.participant
		}
	}

	const errorNode = getBinaryNodeChild(node, 'error')
	if (errorNode) {
		const errorCode = +(errorNode.attrs.code ?? '0')
		event.error = new Boom(`Failed to re-upload media (${errorCode})`, {
			data: errorNode.attrs,
			statusCode: getStatusCodeForMediaRetry(errorCode)
		})
	} else {
		const encryptedInfoNode = getBinaryNodeChild(node, 'encrypt')
		const ciphertext = getBinaryNodeChildBuffer(encryptedInfoNode, 'enc_p')
		const iv = getBinaryNodeChildBuffer(encryptedInfoNode, 'enc_iv')
		if (ciphertext && iv) {
			event.media = { ciphertext, iv }
		} else {
			event.error = new Boom('Failed to re-upload media (missing ciphertext)', { statusCode: 404 })
		}
	}

	return event
}

export const decryptMediaRetryData = (
	{ ciphertext, iv }: { ciphertext: Uint8Array; iv: Uint8Array },
	mediaKey: Uint8Array,
	msgId: string
) => {
	const retryKey = getMediaRetryKey(mediaKey)
	const plaintext = aesDecryptGCM(ciphertext, retryKey, iv, Buffer.from(msgId))
	return proto.MediaRetryNotification.decode(plaintext)
}

export const getStatusCodeForMediaRetry = (code: number) =>
	MEDIA_RETRY_STATUS_MAP[code as proto.MediaRetryNotification.ResultType]

const MEDIA_RETRY_STATUS_MAP = {
	[proto.MediaRetryNotification.ResultType.SUCCESS]: 200,
	[proto.MediaRetryNotification.ResultType.DECRYPTION_ERROR]: 412,
	[proto.MediaRetryNotification.ResultType.NOT_FOUND]: 404,
	[proto.MediaRetryNotification.ResultType.GENERAL_ERROR]: 418
} as const
