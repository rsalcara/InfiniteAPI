import { createHash, randomBytes } from 'crypto'
import { EventEmitter } from 'events'
import { readFileSync, rmSync } from 'fs'
import type { WAMessage } from '../../Types'
import { bindWaitForEvent } from '../../Utils/generics'
import { downloadMediaMessage } from '../../Utils/messages'
import { downloadContentFromMessage, encryptedStream } from '../../Utils/messages-media'

const originalFetch = globalThis.fetch

type FetchCall = { url: string; init?: RequestInit }

const stubFetch = (respond: (call: FetchCall) => Response | Promise<Response>) => {
	const calls: FetchCall[] = []
	globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
		const call = { url: String(input), init }
		calls.push(call)
		return respond(call)
	}) as unknown as typeof fetch
	return calls
}

const within = async <T>(promise: Promise<T>, ms = 1500): Promise<T> => {
	let timer: NodeJS.Timeout | undefined
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error('still waiting: the download never settled')), ms)
			})
		])
	} finally {
		if (timer) clearTimeout(timer)
	}
}

const drain = async (stream: AsyncIterable<Buffer>) => {
	const chunks: Buffer[] = []
	for await (const chunk of stream) chunks.push(chunk)
	return Buffer.concat(chunks)
}

const encrypted = async (plain: Buffer, mediaType: 'image' | 'sticker') => {
	const { mediaKey, encFilePath } = await encryptedStream(plain, mediaType)
	const body = readFileSync(encFilePath)
	rmSync(encFilePath, { force: true })
	return { mediaKey, body }
}

afterEach(() => {
	globalThis.fetch = originalFetch
})

describe('a failed or aborted download ends instead of hanging', () => {
	it('a connection dropped mid-download rejects the consumer', async () => {
		stubFetch(
			() =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(new Uint8Array(32))
							setTimeout(() => controller.error(new Error('socket hang up')), 5)
						}
					})
				)
		)
		const stream = await downloadContentFromMessage(
			{ mediaKey: randomBytes(32), url: 'https://mmg.whatsapp.net/v/t62/x.enc' },
			'image'
		)
		await expect(within(drain(stream))).rejects.toThrow('socket hang up')
	})

	it('aborting the signal mid-download rejects the consumer', async () => {
		const abort = new AbortController()
		stubFetch(
			({ init }) =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(new Uint8Array(32))
							init?.signal?.addEventListener('abort', () => controller.error(new Error('aborted by caller')))
						}
					})
				)
		)
		const stream = await downloadContentFromMessage(
			{ mediaKey: randomBytes(32), url: 'https://mmg.whatsapp.net/v/t62/x.enc' },
			'image',
			{ options: { signal: abort.signal } }
		)
		setTimeout(() => abort.abort(), 5)
		await expect(within(drain(stream))).rejects.toThrow('aborted by caller')
	})
})

describe('media url that is not a media host', () => {
	it('a sticker whose url points to a.whatsapp.net downloads by directPath', async () => {
		const plain = randomBytes(2048)
		const { mediaKey, body } = await encrypted(plain, 'sticker')
		const calls = stubFetch(({ url }) => {
			if (new URL(url).hostname === 'a.whatsapp.net') {
				throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
			}

			return new Response(body)
		})
		const message = {
			key: { remoteJid: '120363000000000001@g.us', id: 'STICKER1' },
			message: {
				stickerMessage: {
					url: 'https://a.whatsapp.net/v/t62.15575-24/sticker.enc',
					directPath: '/v/t62.15575-24/sticker.enc',
					mediaKey,
					mimetype: 'image/webp'
				}
			}
		} as unknown as WAMessage
		const result = await within(downloadMediaMessage(message, 'buffer', {}))
		expect(result.equals(plain)).toBe(true)
		expect(calls.map(call => new URL(call.url).hostname)).toEqual(['mmg.whatsapp.net'])
	})

	it('a signed url of a real media host is kept verbatim', async () => {
		const plain = randomBytes(64)
		const { mediaKey, body } = await encrypted(plain, 'image')
		const calls = stubFetch(() => new Response(body))
		const url = 'https://media-gru1-1.cdn.whatsapp.net/v/t62/x.enc?ccb=1&oh=abc&oe=def'
		await drain(await downloadContentFromMessage({ mediaKey, url, directPath: '/v/t62/x.enc' }, 'image'))
		expect(calls[0]?.url).toBe(url)
	})

	it('any other host without DNS falls back to directPath', async () => {
		const plain = randomBytes(64)
		const { mediaKey, body } = await encrypted(plain, 'image')
		const calls = stubFetch(({ url }) => {
			if (new URL(url).hostname === 'gone.whatsapp.net') {
				throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
			}

			return new Response(body)
		})
		const result = await drain(
			await downloadContentFromMessage(
				{ mediaKey, url: 'https://gone.whatsapp.net/v/x.enc', directPath: '/v/x.enc' },
				'image'
			)
		)
		expect(result.equals(plain)).toBe(true)
		expect(calls.map(call => new URL(call.url).hostname)).toEqual(['gone.whatsapp.net', 'mmg.whatsapp.net'])
	})

	it('a host outside whatsapp.net never receives the request', async () => {
		const plain = randomBytes(64)
		const { mediaKey, body } = await encrypted(plain, 'image')
		const calls = stubFetch(() => new Response(body))
		await drain(
			await downloadContentFromMessage(
				{ mediaKey, url: 'https://evil.example.com/x.enc', directPath: '/v/x.enc' },
				'image'
			)
		)
		expect(calls.map(call => new URL(call.url).hostname)).toEqual(['mmg.whatsapp.net'])
	})
})

describe('channel media comes unencrypted', () => {
	const channelMessage = (media: Record<string, unknown>, remoteJid = '120363000000000001@newsletter') =>
		({ key: { remoteJid, id: 'CHANNEL1' }, message: media }) as unknown as WAMessage

	it('downloads by directPath and checks fileSha256, without a media key', async () => {
		const plain = randomBytes(4096)
		const calls = stubFetch(() => new Response(plain))
		const result = await within(
			downloadMediaMessage(
				channelMessage({
					stickerMessage: {
						directPath: '/m1/v/t24/sticker',
						fileSha256: createHash('sha256').update(plain).digest(),
						mimetype: 'image/webp'
					}
				}),
				'buffer',
				{}
			)
		)
		expect(result.equals(plain)).toBe(true)
		expect(calls[0]?.url).toBe('https://mmg.whatsapp.net/m1/v/t24/sticker')
	})

	it('falls back to directPath when the url host has no DNS, as encrypted media does', async () => {
		const plain = randomBytes(256)
		const calls = stubFetch(({ url }) => {
			if (new URL(url).hostname === 'gone.whatsapp.net') {
				throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
			}

			return new Response(plain)
		})
		const result = await within(
			downloadMediaMessage(
				channelMessage({
					imageMessage: {
						url: 'https://gone.whatsapp.net/m1/v/t24/image',
						directPath: '/m1/v/t24/image',
						fileSha256: createHash('sha256').update(plain).digest(),
						mimetype: 'image/jpeg'
					}
				}),
				'buffer',
				{}
			)
		)
		expect(result.equals(plain)).toBe(true)
		expect(calls.map(call => new URL(call.url).hostname)).toEqual(['gone.whatsapp.net', 'mmg.whatsapp.net'])
	})

	it('an HTTP error is not retried on another host', async () => {
		const calls = stubFetch(() => new Response('gone', { status: 404 }))
		await expect(
			within(
				downloadMediaMessage(
					channelMessage({
						imageMessage: {
							url: 'https://mmg.whatsapp.net/m1/v/t24/image',
							directPath: '/m1/v/t24/image',
							mimetype: 'image/jpeg'
						}
					}),
					'buffer',
					{}
				)
			)
		).rejects.toThrow()
		expect(calls).toHaveLength(1)
	})

	it('a bad hash after the fallback is still rejected', async () => {
		const calls = stubFetch(({ url }) => {
			if (new URL(url).hostname === 'gone.whatsapp.net') {
				throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
			}

			return new Response(randomBytes(64))
		})
		await expect(
			within(
				downloadMediaMessage(
					channelMessage({
						imageMessage: {
							url: 'https://gone.whatsapp.net/m1/v/t24/image',
							directPath: '/m1/v/t24/image',
							fileSha256: randomBytes(32),
							mimetype: 'image/jpeg'
						}
					}),
					'buffer',
					{}
				)
			)
		).rejects.toThrow('media hash verification failed')
		expect(calls).toHaveLength(2)
	})

	it('any other download failure is not retried on another host', async () => {
		const calls = stubFetch(() => {
			throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })
		})
		await expect(
			within(
				downloadMediaMessage(
					channelMessage({
						imageMessage: {
							url: 'https://mmg.whatsapp.net/m1/v/t24/image',
							directPath: '/m1/v/t24/image',
							mimetype: 'image/jpeg'
						}
					}),
					'buffer',
					{}
				)
			)
		).rejects.toThrow()
		expect(calls).toHaveLength(1)
	})

	it('takes the full file, not the thumbnail, when both paths are present', async () => {
		const plain = randomBytes(128)
		const calls = stubFetch(() => new Response(plain))
		await within(
			downloadMediaMessage(
				channelMessage({
					imageMessage: {
						directPath: '/m1/v/t24/full',
						thumbnailDirectPath: '/m1/v/t24/thumb',
						fileSha256: createHash('sha256').update(plain).digest()
					}
				}),
				'buffer',
				{}
			)
		)
		expect(calls[0]?.url).toBe('https://mmg.whatsapp.net/m1/v/t24/full')
	})

	it('comes plain even when the message carries a media key, and does not ask the phone again', async () => {
		const plain = randomBytes(256)
		stubFetch(() => new Response(plain))
		const result = await within(
			downloadMediaMessage(
				channelMessage({
					audioMessage: {
						directPath: '/m1/v/t24/audio',
						mediaKey: randomBytes(32),
						fileSha256: createHash('sha256').update(plain).digest()
					}
				}),
				'buffer',
				{}
			)
		)
		expect(result.equals(plain)).toBe(true)

		stubFetch(() => new Response('gone', { status: 410 }))
		let reuploads = 0
		await expect(
			within(
				downloadMediaMessage(
					channelMessage({ audioMessage: { directPath: '/m1/v/t24/audio' } }),
					'buffer',
					{},
					{
						reuploadRequest: async message => {
							reuploads++
							return message
						},
						logger: { info: () => undefined } as never
					}
				)
			)
		).rejects.toThrow('Failed to fetch stream')
		expect(reuploads).toBe(0)
	})

	it('rejects bytes that do not match fileSha256', async () => {
		stubFetch(() => new Response(randomBytes(64)))
		await expect(
			within(
				downloadMediaMessage(
					channelMessage({ stickerMessage: { directPath: '/m1/x', fileSha256: randomBytes(32) } }),
					'buffer',
					{}
				)
			)
		).rejects.toThrow('media hash verification failed')
	})

	it('a message outside a channel still needs its media key', async () => {
		const calls = stubFetch(() => new Response(randomBytes(64)))
		await expect(
			within(
				downloadMediaMessage(
					channelMessage(
						{ stickerMessage: { directPath: '/v/x', url: 'https://mmg.whatsapp.net/v/x' } },
						'5511@s.whatsapp.net'
					),
					'buffer',
					{}
				)
			)
		).rejects.toThrow('Cannot derive from empty media key')
		expect(calls).toHaveLength(0)
	})
})

describe('waiting for a media retry answer', () => {
	const emitter = () => {
		const ev = new EventEmitter()
		return ev as unknown as EventEmitter & Parameters<typeof bindWaitForEvent>[0]
	}

	it('an abort rejects the wait and removes its listeners', async () => {
		const ev = emitter()
		const abort = new AbortController()
		const wait = bindWaitForEvent(ev, 'messages.media-update')(async () => false, undefined, abort.signal)
		expect(ev.listenerCount('messages.media-update')).toBe(1)
		abort.abort(new Error('media budget exhausted'))
		await expect(within(wait)).rejects.toThrow('media budget exhausted')
		expect(ev.listenerCount('messages.media-update')).toBe(0)
		expect(ev.listenerCount('connection.update')).toBe(0)
	})

	it('a signal already aborted does not wait', async () => {
		const ev = emitter()
		const abort = new AbortController()
		abort.abort(new Error('already gone'))
		await expect(
			within(bindWaitForEvent(ev, 'messages.media-update')(async () => false, undefined, abort.signal))
		).rejects.toThrow('already gone')
		expect(ev.listenerCount('messages.media-update')).toBe(0)
	})
})
