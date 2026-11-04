import { jest } from '@jest/globals'
import { once } from 'events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { Agent, ClientRequest, createServer, type IncomingMessage, type Server, type ServerResponse } from 'http'
import { Agent as HttpsAgent, createServer as createHttpsServer } from 'https'
import { type AddressInfo, connect, createServer as createTcpServer, Socket } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import type { Duplex } from 'stream'
import { connect as connectTls, TLSSocket } from 'tls'
import { brotliCompressSync, deflateSync, gzipSync } from 'zlib'
import { getUrlInfo } from '../../Utils/link-preview'
import { prepareWAMessageMedia } from '../../Utils/messages'
import {
	generateProfilePicture,
	getHttpStream,
	getRawMediaUploadData,
	getStream,
	toBuffer
} from '../../Utils/messages-media'
import { type OutboundUrlGuard, setOutboundUrlGuard } from '../../Utils/outbound-url-guard'
import { prepareStickerPackMessage } from '../../Utils/sticker-pack'

class Refused extends Error {}

const listen = async (handler: (request: IncomingMessage, response: ServerResponse) => void) => {
	const hits: string[] = []
	const server: Server = createServer((request, response) => {
		hits.push(request.url ?? '')
		handler(request, response)
	})
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
	return {
		server,
		hits,
		port: (server.address() as AddressInfo).port,
		origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	}
}

describe('prazo de conexão HTTP/TLS do guard', () => {
	const allowLoopback: OutboundUrlGuard = { assertUrl: () => {} }
	// Certificado e chave estáticos, públicos e exclusivos desta fixture loopback de teste.
	const credentials = {
		key: readFileSync(new URL('../fixtures/tls/loopback-key.pem', import.meta.url)),
		cert: readFileSync(new URL('../fixtures/tls/loopback-cert.pem', import.meta.url))
	}
	let silent: ReturnType<typeof createTcpServer>
	let secure: ReturnType<typeof createHttpsServer>
	let sockets: Set<Socket>
	let agents: Agent[]
	let controllers: AbortController[]
	let reply: (request: IncomingMessage, response: ServerResponse) => void
	let request: ClientRequest | undefined

	const track = <T extends Socket>(socket: T): T => {
		sockets.add(socket)
		socket.on('error', () => {})
		return socket
	}

	const port = (server: ReturnType<typeof createTcpServer>) => (server.address() as AddressInfo).port
	const tickIo = () => new Promise<void>(resolve => setImmediate(resolve))

	beforeEach(async () => {
		sockets = new Set()
		agents = []
		controllers = []
		request = undefined
		reply = (_request, response) => response.end('corpo local')
		silent = createTcpServer(socket => track(socket).resume())
		secure = createHttpsServer(credentials, (incoming, response) => reply(incoming, response))
		secure.on('connection', track)
		await Promise.all(
			[silent, secure].map(server => new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)))
		)
		const original = ClientRequest.prototype.setTimeout
		jest.spyOn(ClientRequest.prototype, 'setTimeout').mockImplementation(function (
			this: ClientRequest,
			ms: number,
			callback?: () => void
		) {
			request = this
			expect(ms).toBe(300_000)
			return original.call(this, ms, callback)
		})
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] })
	})

	afterEach(async () => {
		for (const controller of controllers) controller.abort()
		for (const agent of agents) agent.destroy()
		for (const socket of sockets) socket.destroy()
		await tickIo()
		jest.useRealTimers()
		jest.restoreAllMocks()
		await Promise.all([silent, secure].map(server => new Promise<void>(resolve => server.close(() => resolve()))))
	})

	/** Entrega o mesmo TLSSocket real que um túnel entregaria após conectar o TCP. */
	const start = (
		mode: 'tls-pendente' | 'tls-concluído' | 'tls-sucesso' | 'http-concluído' | 'http-pendente' = 'tls-pendente',
		options: { timeout?: number; waitForAgent?: boolean; signal?: AbortSignal } = {}
	) => {
		const isTls = mode.startsWith('tls')
		const agent = isTls ? new HttpsAgent() : new Agent()
		agents.push(agent)
		const controller = new AbortController()
		controllers.push(controller)
		let release!: () => void
		let assigned!: (socket: Socket) => void
		let entered!: () => void
		const assignment = new Promise<Socket>(resolve => {
			assigned = resolve
		})
		const entering = new Promise<void>(resolve => {
			entered = resolve
		})
		agent.createConnection = (_options, callback) => {
			const open = async () => {
				const tcp = track(
					connect(port(mode === 'tls-concluído' || mode === 'tls-sucesso' ? secure : silent), '127.0.0.1')
				)
				if (mode !== 'http-pendente') await once(tcp, 'connect')
				const socket = isTls ? track(connectTls({ socket: tcp, rejectUnauthorized: false })) : tcp
				if (mode === 'tls-concluído') await once(socket, 'secureConnect')
				handshakeListeners = socket.listeners('secureConnect')
				callback!(null, socket)
				assigned(socket)
			}

			release = () => {
				void open().catch(error => callback!(error as Error, undefined as unknown as Duplex))
			}

			entered()
			if (!options.waitForAgent) release()
			return undefined
		}

		let handshakeListeners: ReturnType<Socket['listeners']> = []
		let settled = false
		const result = getHttpStream(`${isTls ? 'https' : 'http'}://127.0.0.1/file`, {
			agent,
			urlGuard: allowLoopback,
			signal: options.signal ?? controller.signal,
			timeout: options.timeout
		})
			.then(stream => toBuffer(stream))
			.then(
				body => {
					settled = true
					return body
				},
				error => {
					settled = true
					return error as Error
				}
			)
		return {
			assignment,
			entering,
			result,
			release: () => release(),
			settled: () => settled,
			handshakeListeners: () => handshakeListeners
		}
	}

	it('mantém os 10 segundos enquanto TCP conectado ainda negocia TLS', async () => {
		const pending = start()
		const socket = await pending.assignment
		expect(socket).toBeInstanceOf(TLSSocket)
		expect(socket.connecting).toBe(false)
		expect('secureConnecting' in socket && socket.secureConnecting).toBe(true)
		await jest.advanceTimersByTimeAsync(9_999)
		expect(pending.settled()).toBe(false)
		await jest.advanceTimersByTimeAsync(1)
		await tickIo()
		expect(pending.settled()).toBe(true)
		if (pending.settled())
			expect(await pending.result).toEqual(expect.objectContaining({ message: expect.stringContaining('Timed out') }))
	})

	it('inclui a espera pelo agente no prazo original de 10 segundos', async () => {
		const pending = start('tls-pendente', { waitForAgent: true })
		await pending.entering
		await jest.advanceTimersByTimeAsync(6_000)
		pending.release()
		await pending.assignment
		await jest.advanceTimersByTimeAsync(3_999)
		expect(pending.settled()).toBe(false)
		await jest.advanceTimersByTimeAsync(1)
		await tickIo()
		expect(pending.settled()).toBe(true)
	})

	it('mantém o timeout menor do chamador durante o handshake', async () => {
		const pending = start('tls-pendente', { timeout: 250 })
		await pending.assignment
		await jest.advanceTimersByTimeAsync(249)
		expect(pending.settled()).toBe(false)
		await jest.advanceTimersByTimeAsync(1)
		expect(await pending.result).toEqual(expect.objectContaining({ message: expect.stringContaining('Timed out') }))
	})

	it('remove listeners de handshake quando há abort durante TLS', async () => {
		const controller = new AbortController()
		const pending = start('tls-pendente', { signal: controller.signal })
		const socket = await pending.assignment
		controller.abort()
		expect(await pending.result).toEqual(expect.objectContaining({ name: 'AbortError' }))
		await tickIo()
		expect(socket.listeners('secureConnect').filter(listener => listener.name === 'onConnected')).toHaveLength(0)
		expect(socket.listeners('secureConnect')).toEqual(pending.handshakeListeners())
		expect(jest.getTimerCount()).toBe(0)
	})

	it('limpa timers quando o sinal já chega abortado antes do socket', async () => {
		const controller = new AbortController()
		controller.abort()
		const pending = start('tls-pendente', { waitForAgent: true, signal: controller.signal })
		await pending.entering
		pending.release()
		await pending.assignment
		expect(await pending.result).toEqual(expect.objectContaining({ name: 'AbortError' }))
		await tickIo()
		expect(jest.getTimerCount()).toBe(0)
	})

	it('remove listeners e timers quando o handshake falha', async () => {
		const pending = start()
		const socket = await pending.assignment
		socket.destroy(new Error('falha TLS local'))
		expect(await pending.result).toEqual(expect.objectContaining({ message: 'falha TLS local' }))
		await tickIo()
		expect(socket.listeners('secureConnect')).toEqual(pending.handshakeListeners())
		expect(jest.getTimerCount()).toBe(0)
	})

	it.each(['http-concluído', 'tls-concluído'] as const)('não mantém prazo de conexão para %s', async mode => {
		reply = () => {}

		const pending = start(mode, { timeout: 20_000 })
		await pending.assignment
		await jest.advanceTimersByTimeAsync(10_000)
		expect(pending.settled()).toBe(false)
		expect(jest.getTimerCount()).toBe(1)
		await jest.advanceTimersByTimeAsync(10_000)
		expect(await pending.result).toEqual(expect.objectContaining({ message: expect.stringContaining('Timed out') }))
	})

	it('aguarda connect HTTP e remove seu listener ao conectar', async () => {
		const pending = start('http-pendente', { timeout: 20_000 })
		const socket = await pending.assignment
		if (socket.connecting) await once(socket, 'connect')
		await jest.advanceTimersByTimeAsync(10_000)
		expect(pending.settled()).toBe(false)
		expect(socket.listeners('connect').filter(listener => listener.name === 'onConnected')).toHaveLength(0)
		expect(jest.getTimerCount()).toBe(1)
	})

	it('handshake bem-sucedido cancela só conexão, preservando timeout da resposta', async () => {
		reply = () => {}

		const pending = start('tls-sucesso', { timeout: 20_000 })
		const socket = await pending.assignment
		await once(socket, 'secureConnect')
		await jest.advanceTimersByTimeAsync(10_000)
		expect(pending.settled()).toBe(false)
		expect(jest.getTimerCount()).toBe(1)
		await jest.advanceTimersByTimeAsync(10_000)
		expect(await pending.result).toEqual(expect.objectContaining({ message: expect.stringContaining('Timed out') }))
	})

	it('resposta TLS bem-sucedida limpa callbacks e timers sem cortar o corpo', async () => {
		const pending = start('tls-sucesso', { timeout: 20_000 })
		await pending.assignment
		expect(await pending.result).toEqual(Buffer.from('corpo local'))
		await tickIo()
		expect(jest.getTimerCount()).toBe(0)
		expect(request!.listeners('socket').filter(listener => listener.name === 'onSocket')).toHaveLength(0)
		expect(request!.listeners('response').filter(listener => listener.name === 'onResponse')).toHaveLength(0)
		expect(request!.listeners('error').filter(listener => listener.name === 'stopWaiting')).toHaveLength(0)
		expect(request!.listeners('close').filter(listener => listener.name === 'stopWaiting')).toHaveLength(0)
	})
})

describe('outbound url guard', () => {
	let internal: Awaited<ReturnType<typeof listen>>
	let outside: Awaited<ReturnType<typeof listen>>
	/** Refuses the internal server only: the outside one stands for a public host. */
	let guard: OutboundUrlGuard
	let asserted: string[]

	beforeEach(async () => {
		internal = await listen((_request, response) => {
			response.setHeader('content-type', 'image/png')
			response.end('internal secret')
		})
		outside = await listen((request, response) => {
			if (request.url === '/redirect') {
				response.statusCode = 302
				response.setHeader('location', `${internal.origin}/secret`)
				response.end()
				return
			}

			response.end('public body')
		})
		asserted = []
		guard = {
			assertUrl: url => {
				asserted.push(url.toString())
				if (url.port === String(internal.port)) throw new Refused(`refused ${url}`)
			}
		}
	})

	afterEach(async () => {
		setOutboundUrlGuard(undefined)
		internal.server.closeAllConnections()
		outside.server.closeAllConnections()
		await Promise.all([internal, outside].map(({ server }) => new Promise(resolve => server.close(resolve))))
	})

	const redirecting = () => ({ url: `${outside.origin}/redirect` })

	describe('redirects', () => {
		it('without a guard, a redirect is followed, as it always was', async () => {
			const { stream } = await getStream(redirecting())
			expect((await toBuffer(stream)).toString()).toBe('internal secret')
		})

		it('a redirect to a refused host is not followed', async () => {
			setOutboundUrlGuard(guard)
			await expect(getStream(redirecting())).rejects.toBeInstanceOf(Refused)
			expect(internal.hits).toEqual([])
		})

		it('every URL goes through the guard, the first one and each redirect', async () => {
			setOutboundUrlGuard(guard)
			await expect(getStream(redirecting())).rejects.toBeInstanceOf(Refused)
			expect(asserted).toEqual([`${outside.origin}/redirect`, `${internal.origin}/secret`])
		})

		it('a URL the guard accepts still arrives', async () => {
			setOutboundUrlGuard(guard)
			const { stream, type } = await getStream({ url: `${outside.origin}/file` })
			expect(type).toBe('remote')
			expect((await toBuffer(stream)).toString()).toBe('public body')
		})

		it('downloads from WhatsApp keep their own path', async () => {
			setOutboundUrlGuard(guard)
			const stream = await getHttpStream(redirecting().url)
			expect((await toBuffer(stream)).toString()).toBe('internal secret')
			expect(asserted).toEqual([])
		})
	})

	describe('the address connected to', () => {
		it('the connection resolves through the lookup of the guard', async () => {
			const looked: string[] = []
			setOutboundUrlGuard({
				assertUrl: () => undefined,
				lookup: (hostname, options, callback) => {
					looked.push(hostname)
					if (options.all) callback(null, [{ address: '127.0.0.1', family: 4 }])
					else callback(null, '127.0.0.1', 4)
				}
			})
			const { stream } = await getStream({ url: `http://public.example.test:${outside.port}/file` })
			expect((await toBuffer(stream)).toString()).toBe('public body')
			expect(looked).toEqual(['public.example.test'])
		})

		it('a name that now resolves to a refused address does not connect', async () => {
			const refusal = new Refused('private address')
			setOutboundUrlGuard({
				assertUrl: () => undefined,
				lookup: (_hostname, _options, callback) => callback(refusal, '', 0)
			})
			await expect(getStream({ url: `http://rebinding.example.test:${internal.port}/secret` })).rejects.toBe(refusal)
			expect(internal.hits).toEqual([])
		})
	})

	describe('local files', () => {
		let directory: string
		let file: string

		beforeEach(() => {
			directory = mkdtempSync(join(tmpdir(), 'url-guard-'))
			file = join(directory, 'secret.txt')
			writeFileSync(file, 'local secret')
		})

		afterEach(() => rmSync(directory, { recursive: true, force: true }))

		it('without a guard, a path is read as a local file, as it always was', async () => {
			const { stream, type } = await getStream({ url: file })
			expect(type).toBe('file')
			expect((await toBuffer(stream)).toString()).toBe('local secret')
		})

		it('with a guard, a URL is never read as a local file', async () => {
			setOutboundUrlGuard(guard)
			for (const url of [file, `file://${file}`, new URL(`file:///${file.replace(/\\/g, '/')}`)]) {
				await expect(getStream({ url })).rejects.toThrow('local file')
			}
		})

		it('with a guard, a data URL and a buffer still work', async () => {
			setOutboundUrlGuard(guard)
			const fromData = await getStream({ url: `data:text/plain;base64,${Buffer.from('inline').toString('base64')}` })
			expect((await toBuffer(fromData.stream)).toString()).toBe('inline')
			const fromBuffer = await getStream(Buffer.from('buffer'))
			expect((await toBuffer(fromBuffer.stream)).toString()).toBe('buffer')
		})
	})

	describe('every way a URL reaches the download', () => {
		beforeEach(() => setOutboundUrlGuard(guard))

		it('media of a message', async () => {
			const upload = jest.fn()
			await expect(prepareWAMessageMedia({ image: redirecting() }, { upload } as never)).rejects.toBeInstanceOf(Refused)
			expect(internal.hits).toEqual([])
			expect(upload).not.toHaveBeenCalled()
		})

		it('media of a newsletter and a business cover', async () => {
			await expect(getRawMediaUploadData(redirecting(), 'image')).rejects.toBeInstanceOf(Refused)
			expect(internal.hits).toEqual([])
		})

		it('a profile or group picture', async () => {
			await expect(generateProfilePicture(redirecting())).rejects.toBeInstanceOf(Refused)
			expect(internal.hits).toEqual([])
		})

		it('a sticker pack', async () => {
			const sticker = { data: redirecting() }
			const pack = { name: 'p', publisher: 'q', stickers: [sticker, sticker, sticker], cover: redirecting() }
			await expect(prepareStickerPackMessage(pack as never, { upload: jest.fn() } as never)).rejects.toThrow()
			expect(asserted).toContain(`${outside.origin}/redirect`)
			expect(internal.hits).toEqual([])
		})
	})

	describe('link preview', () => {
		const fetchOpts = { timeout: 2_000 }
		const page = (head: string) => `<html><head><title>Titulo</title>${head}</head><body></body></html>`
		let site: Awaited<ReturnType<typeof listen>>
		let html: string

		beforeEach(async () => {
			html = page('')
			site = await listen((request, response) => {
				if (request.url === '/moved') {
					response.statusCode = 302
					response.setHeader('location', '/final/page')
					response.end()
					return
				}

				if (request.url === '/to-internal') {
					response.statusCode = 302
					response.setHeader('location', `${internal.origin}/secret`)
					response.end()
					return
				}

				response.setHeader('content-type', 'text/html')
				response.end(html)
			})
		})

		afterEach(async () => {
			site.server.closeAllConnections()
			await new Promise(resolve => site.server.close(resolve))
		})

		it('the page goes through the guard', async () => {
			setOutboundUrlGuard(guard)
			const info = await getUrlInfo(`${site.origin}/page`, { thumbnailWidth: 32, fetchOpts })
			expect(info?.title).toBe('Titulo')
			expect(asserted.filter(url => url.startsWith(site.origin))).toEqual([`${site.origin}/page`])
		})

		it('a page that redirects to a refused host is not read', async () => {
			setOutboundUrlGuard(guard)
			await expect(getUrlInfo(`${site.origin}/to-internal`, { thumbnailWidth: 32, fetchOpts })).rejects.toBeInstanceOf(
				Refused
			)
			expect(internal.hits).toEqual([])
		})

		it('an image in a refused host is not fetched, and the preview goes without it', async () => {
			html = page(`<meta property="og:image" content="${internal.origin}/secret.png">`)
			setOutboundUrlGuard(guard)
			const info = await getUrlInfo(`${site.origin}/page`, { thumbnailWidth: 32, fetchOpts })
			expect(info?.title).toBe('Titulo')
			expect(info?.jpegThumbnail).toBeUndefined()
			expect(internal.hits).toEqual([])
		})

		it('a relative image resolves against the page it came from after redirects', async () => {
			html = page('<meta property="og:image" content="pic.png">')
			setOutboundUrlGuard(guard)
			const info = await getUrlInfo(`${site.origin}/moved`, { thumbnailWidth: 32, fetchOpts })
			expect(info?.originalThumbnailUrl).toBe(`${site.origin}/final/pic.png`)
			expect(info?.['canonical-url']).toBe(`${site.origin}/final/page`)
		})

		it('a page too big is read only up to the limit', async () => {
			html = page('') + 'x'.repeat(4 * 1024 * 1024)
			setOutboundUrlGuard(guard)
			const info = await getUrlInfo(`${site.origin}/page`, { thumbnailWidth: 32, fetchOpts })
			expect(info?.title).toBe('Titulo')
		})

		it('an image that is not http is ignored, with or without a guard', async () => {
			html = page('<meta property="og:image" content="file:///etc/hosts">')
			for (const current of [undefined, guard]) {
				setOutboundUrlGuard(current)
				const uploadImage = jest.fn()
				const info = await getUrlInfo(`${site.origin}/page`, {
					thumbnailWidth: 32,
					fetchOpts,
					uploadImage: uploadImage as never
				}).catch(error => (error as Error).message)
				expect(typeof info === 'string' ? info : info?.originalThumbnailUrl).not.toBe('file:///etc/hosts')
				expect(uploadImage).not.toHaveBeenCalled()
			}
		})
	})

	describe('a URL behind a guard gets what it got with fetch', () => {
		const allowAll: OutboundUrlGuard = { assertUrl: () => {} }
		let site: Awaited<ReturnType<typeof listen>>
		let reply: (request: IncomingMessage, response: ServerResponse) => void
		let received: IncomingMessage['headers'][]

		beforeEach(async () => {
			received = []
			site = await listen((request, response) => {
				received.push(request.headers)
				reply(request, response)
			})
		})

		afterEach(async () => {
			jest.useRealTimers()
			jest.restoreAllMocks()
			site.server.closeAllConnections()
			await new Promise(resolve => site.server.close(resolve))
		})

		const guardedBody = async (path = '/file', options: Parameters<typeof getHttpStream>[1] = {}) =>
			toBuffer(await getHttpStream(`${site.origin}${path}`, { ...options, urlGuard: allowAll }))

		/** The 5 minutes of fetch, shortened only here so a test can see them act. */
		const shortenIdleLimit = () => {
			const original = ClientRequest.prototype.setTimeout
			jest.spyOn(ClientRequest.prototype, 'setTimeout').mockImplementation(function (
				this: ClientRequest,
				ms: number,
				callback?: () => void
			) {
				return original.call(this, ms === 300_000 ? 100 : ms, callback)
			})
		}

		describe('what is sent', () => {
			it('a host that refuses a request with no user agent still answers', async () => {
				reply = (request, response) => {
					response.statusCode = request.headers['user-agent'] ? 200 : 403
					response.end('public body')
				}

				await expect(guardedBody()).resolves.toEqual(Buffer.from('public body'))
			})

			it('the request looks like the one fetch makes', async () => {
				reply = (_request, response) => response.end('public body')
				await toBuffer(await getHttpStream(`${site.origin}/file`))
				await guardedBody()
				const [viaFetch, viaGuard] = received
				for (const name of ['accept', 'accept-language', 'sec-fetch-mode', 'user-agent']) {
					expect(viaGuard![name]).toBeDefined()
					expect(viaGuard![name]).toBe(viaFetch![name])
				}
			})

			it("the caller's own headers win", async () => {
				reply = (_request, response) => response.end('public body')
				await guardedBody('/file', { headers: { 'User-Agent': 'caller' } })
				expect(received[0]!['user-agent']).toBe('caller')
			})

			it('each redirect sends them too', async () => {
				reply = (request, response) => {
					if (request.url === '/moved') {
						response.statusCode = 302
						response.setHeader('location', '/file')
						response.end()
						return
					}

					response.end('public body')
				}

				await expect(guardedBody('/moved')).resolves.toEqual(Buffer.from('public body'))
				expect(received.map(headers => headers['user-agent'])).toEqual(['node', 'node'])
			})

			it('without a guard, a request through an agent stays as it was', async () => {
				reply = (_request, response) => response.end('public body')
				const agent = new Agent()
				await toBuffer(await getHttpStream(`${site.origin}/file`, { agent }))
				agent.destroy()
				expect(received[0]!['user-agent']).toBeUndefined()
				expect(received[0]!['accept-encoding']).toBeUndefined()
			})
		})

		describe('what is read', () => {
			const original = Buffer.from('conteudo original '.repeat(200))

			it.each([
				['gzip', gzipSync(original)],
				['x-gzip', gzipSync(original)],
				['GZIP', gzipSync(original)],
				['deflate', deflateSync(original)],
				['br', brotliCompressSync(original)],
				['gzip, br', brotliCompressSync(gzipSync(original))]
			])('a body with content-encoding %s arrives decoded', async (coding, body) => {
				reply = (_request, response) => {
					response.setHeader('content-encoding', coding)
					response.end(body)
				}

				await expect(guardedBody()).resolves.toEqual(original)
			})

			it('a body with no content-encoding is not touched', async () => {
				reply = (_request, response) => response.end(gzipSync(original))
				await expect(guardedBody()).resolves.toEqual(gzipSync(original))
			})

			it('a coding it does not know arrives as it is, as with fetch', async () => {
				reply = (_request, response) => {
					response.setHeader('content-encoding', 'unknown-coding')
					response.end('public body')
				}

				await expect(guardedBody()).resolves.toEqual(Buffer.from('public body'))
			})

			it('a chain of codings too long is refused', async () => {
				reply = (_request, response) => {
					response.setHeader('content-encoding', 'gzip,gzip,gzip,gzip,gzip,gzip')
					response.end(gzipSync(original))
				}

				await expect(guardedBody()).rejects.toThrow('content encodings')
			})

			it('a compressed body that is not what it claims fails', async () => {
				reply = (_request, response) => {
					response.setHeader('content-encoding', 'gzip')
					response.end('this is not gzip')
				}

				await expect(guardedBody()).rejects.toThrow()
			})

			it('a connection cut in a compressed body fails instead of hanging', async () => {
				reply = (_request, response) => {
					const body = gzipSync(original)
					response.setHeader('content-encoding', 'gzip')
					response.setHeader('content-length', body.length)
					response.write(body.subarray(0, 8), () => response.destroy())
				}

				await expect(guardedBody()).rejects.toThrow()
			})
		})

		describe('a response it no longer needs', () => {
			/** Keeps writing until the connection closes, like a body with no end. */
			const endlessBody = (response: ServerResponse) => {
				const timer = setInterval(() => response.write('x'.repeat(1024)), 10)
				return new Promise<void>(resolve => {
					response.once('close', () => {
						clearInterval(timer)
						resolve()
					})
				})
			}

			const closedSoon = (closed: Promise<void>) =>
				Promise.race([
					closed.then(() => 'closed'),
					new Promise(resolve => setTimeout(() => resolve('still open'), 1_000))
				])

			it('the body of a redirect does not keep its connection open', async () => {
				let closed!: Promise<void>
				reply = (request, response) => {
					if (request.url !== '/moved') {
						response.end('public body')
						return
					}

					response.writeHead(302, { location: '/file' })
					closed = endlessBody(response)
				}

				await expect(guardedBody('/moved')).resolves.toEqual(Buffer.from('public body'))
				await expect(closedSoon(closed)).resolves.toBe('closed')
			})

			it('the body of a redirect to a refused host does not keep its connection open', async () => {
				let closed!: Promise<void>
				reply = (_request, response) => {
					response.writeHead(302, { location: '/refused' })
					closed = endlessBody(response)
				}

				const refusing: OutboundUrlGuard = {
					assertUrl: url => {
						if (url.pathname === '/refused') throw new Refused('refused')
					}
				}
				await expect(getHttpStream(`${site.origin}/moved`, { urlGuard: refusing })).rejects.toBeInstanceOf(Refused)
				await expect(closedSoon(closed)).resolves.toBe('closed')
			})

			it('the body of an error does not keep its connection open', async () => {
				let closed!: Promise<void>
				reply = (_request, response) => {
					response.writeHead(500)
					closed = endlessBody(response)
				}

				await expect(guardedBody()).rejects.toThrow('Failed to fetch stream')
				await expect(closedSoon(closed)).resolves.toBe('closed')
			})
		})

		describe('how long it waits', () => {
			/** A connection that never completes, like an address that does not answer. */
			const deadAddress: OutboundUrlGuard = { assertUrl: () => {}, lookup: () => {} }

			it('a dead address respects the timeout of the caller', async () => {
				const started = Date.now()
				await expect(
					getHttpStream('http://dead.example/file', { urlGuard: deadAddress, timeout: 100 })
				).rejects.toThrow('Timed out')
				expect(Date.now() - started).toBeLessThan(2_000)
			})

			it('a dead address gives up after 10 seconds with no timeout, as with fetch', async () => {
				jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] })
				let settled = false
				const result = getHttpStream('http://dead.example/file', { urlGuard: deadAddress }).catch(error => {
					settled = true
					return error as Error
				})
				await jest.advanceTimersByTimeAsync(9_999)
				expect(settled).toBe(false)
				await jest.advanceTimersByTimeAsync(1)
				expect(((await result) as Error).message).toContain('Timed out')
			})

			it('a server that never answers gives up, even with no timeout', async () => {
				shortenIdleLimit()
				reply = () => {}

				await expect(guardedBody()).rejects.toThrow('Timed out')
			})

			it('a body that stops in the middle gives up, even with no timeout', async () => {
				shortenIdleLimit()
				reply = (_request, response) => {
					response.setHeader('content-length', '100')
					response.write('only a part')
				}

				await expect(guardedBody()).rejects.toThrow()
			})

			it('the timeout covers the wait for the answer, not a body longer than it', async () => {
				reply = (_request, response) => {
					response.write('public ')
					setTimeout(() => response.end('body'), 300)
				}

				await expect(guardedBody('/file', { timeout: 100 })).resolves.toEqual(Buffer.from('public body'))
			})

			it('a slow answer within the timeout is not cut', async () => {
				reply = (_request, response) => {
					setTimeout(() => response.end('public body'), 150)
				}

				await expect(guardedBody('/file', { timeout: 2_000 })).resolves.toEqual(Buffer.from('public body'))
			})
		})
	})
})
