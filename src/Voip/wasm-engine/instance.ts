/**
 * WhatsApp VoIP WASM engine.
 *
 * Loads the WhatsApp Web VoIP WASM stack inside a Node.js `vm.Context`,
 * spawns a 20-thread `worker_threads` pool to mirror the browser's pthread
 * model, and exposes a callback-based audio/video JS bridge.
 *
 */
import { randomFillSync } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as vm from 'node:vm'
import { type TransferListItem, Worker } from 'node:worker_threads'

const voipStorageDir = (): string => path.join(os.tmpdir(), 'voip')

// NOTE: tsc-esm-fix runs a global `replace(/__filename/g, ...)` and
// `replace(/_voipDirname/g, ...)` on the compiled .js. The replacement target
// is a template literal that, when substituted on the LEFT-HAND SIDE of
// `const X = ...`, produces unparseable JS — Workers then fail silently
// with "0 ready workers" timing out after 15s. Pick non-magic names and
// wrap `import.meta.url` in `new URL(...)` so neither the var name nor the
// trigger pattern appears in the output.
const _voipDirname = fileURLToPath(new URL('.', import.meta.url))

const CALL_WASM_AB_PROPS_JSON = process.env.CALL_WASM_AB_PROPS_JSON ?? ''
const PTHREAD_POOL_SIZE = 20
const VOIP_READY_TIMEOUT_MS = 15_000

const parseJsonObjectEnv = (raw: string): Record<string, boolean | number | string> => {
	if (!raw) return {}
	try {
		const parsed = JSON.parse(raw)
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
	} catch {}

	return {}
}

export type WasmAudioConfig = {
	sampleRate: number
	channels: number
	bitsPerSample: number
	framesPerChunk: number
}

export type WasmEngineCapabilities = {
	videoInput: boolean
	videoOutputFormats: Array<import('../types.js').VideoFrameFormat>
	acceptCall: boolean
}

// Verified in WAWebVoipMediaEnums and the capture call site in the bundled JS.
const VIDEO_FORMAT = { nv12: 0, i420: 1, rgba: 3, h264: 100 } as const
/** The phone uplinks NV12 (interleaved UV); the browser needs planar I420. */
const nv12ToI420 = (data: Uint8Array, width: number, height: number): Uint8Array => {
	const ySize = width * height
	const uvSize = ySize / 2
	const out = new Uint8Array(ySize + uvSize)
	out.set(data.subarray(0, ySize), 0)
	const uv = data.subarray(ySize)
	const u = out.subarray(ySize, ySize + uvSize / 2)
	const v = out.subarray(ySize + uvSize / 2)
	for (let i = 0; i < uvSize / 2; i++) {
		u[i] = uv[i * 2] ?? 128
		v[i] = uv[i * 2 + 1] ?? 128
	}

	return out
}

const validTimestamp = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
const videoByteLength = (width: number, height: number, rgba: boolean): number =>
	rgba ? width * height * 4 : width * height + 2 * Math.ceil(width / 2) * Math.ceil(height / 2)
const validDimensions = (width: unknown, height: unknown): boolean =>
	Number.isSafeInteger(width) &&
	Number.isSafeInteger(height) &&
	(width as number) > 0 &&
	(height as number) > 0 &&
	Number.isSafeInteger(videoByteLength(width as number, height as number, true))

type EmbindFunction = Function & { argCount?: number; numArguments?: number }
const bindingArity = (fn: unknown): number | undefined =>
	typeof fn === 'function' ? ((fn as EmbindFunction).argCount ?? (fn as EmbindFunction).numArguments) : undefined

export type WasmEngineCallbacks = {
	onSignalingXmpp?: (peerJid: string, callId: string, xmlPayload: Uint8Array) => void
	onCallEvent?: (eventType: number, eventData?: string) => void
	onVoipReady?: () => void
	sendDataToRelay?: (data: Uint8Array, ip: string, port: number) => number
	onLog?: (level: string, message: string) => void
	onAudioCaptureInit?: (config: WasmAudioConfig) => void
	onAudioCaptureStart?: () => void
	onAudioCaptureStop?: () => void
	onAudioPlaybackInit?: (config: WasmAudioConfig) => void
	onAudioPlaybackStart?: () => void
	onAudioPlaybackStop?: () => void
	onAudioPlaybackData?: (audioData: Float32Array) => void
	onVideoCaptureStart?: (config?: unknown) => void
	onVideoCaptureStop?: () => void
	cryptoHkdf?: (key: Uint8Array, salt: Uint8Array | null, info: Uint8Array, length: number) => Uint8Array
	hmacSha256?: (data: Uint8Array, key: Uint8Array) => Uint8Array
}

export type WasmEngineConfig = {
	resourcesPath?: string
	wasmPath?: string
	wasmBinary?: Uint8Array
	loaderCode?: string
	workerModulesCode?: string
	loaderModuleName?: string
	callbacks?: WasmEngineCallbacks
	enableLogs?: boolean
	options?: {
		heartbeatInterval?: number
		lobbyTimeout?: number
		maxParticipantsScreenShare?: number
		maxGroupSizeLongRingtone?: number
		logLevel?: number
	}
}

/**
 * Loose shape of the messages exchanged with the pthread workers. Only the
 * control fields read by this wrapper are declared; callback arguments ride
 * along as extra keys.
 */
type WorkerMessage = {
	[key: string]: unknown
	cmd?: string
	type?: string
	workerID?: number
	error?: unknown
	__name?: string
	name?: string
	args?: CallbackPayload
	payload?: { name?: string; args?: CallbackPayload }
}

type WorkerMessageHandler = (data: WorkerMessage) => void

/** Arguments of a WASM → JS callback, keyed by parameter name. */
type CallbackPayload = Record<string, unknown>

/** `loggingCallback` arguments. */
type LoggingPayload = { level?: number; message?: string }

/**
 * `initCaptureDriverJS` / `initPlaybackDriverJS` arguments. The WASM sends
 * snake_case; the camelCase spelling is accepted as a fallback.
 */
type AudioDriverInitPayload = {
	sample_rate: number
	channels: number
	bits_per_sample: number
	frames_per_chunk: number
	sampleRate?: number
	bitsPerSample?: number
	framesPerChunk?: number
}

/** `onSignalingXmpp` arguments as the WASM hands them to the main thread. */
type SignalingXmppPayload = { peerJid: string; callId: string; xmlPayload: Uint8Array }

/** `onSignalingXmpp` arguments forwarded by a worker (structured-cloned). */
type ForwardedSignalingXmppPayload = Omit<SignalingXmppPayload, 'xmlPayload'> & {
	xmlPayload: Uint8Array | number[]
	args?: Partial<ForwardedSignalingXmppPayload>
}

/** `onCallEvent` arguments. */
type CallEventPayload = { eventType: number; eventDataJson?: string }

/** `sendDataToRelay` arguments as the WASM hands them to the main thread. */
type RelayDataPayload = { data: Uint8Array; ip: string; port: number }

/** Relay bytes forwarded by a worker, in any of the shapes a clone can take. */
type ForwardedRelayBytes =
	| Uint8Array
	| number[]
	| ArrayBuffer
	| { buffer: ArrayBufferLike; byteOffset?: number; byteLength?: number; length?: number }

/** `sendDataToRelay` arguments forwarded by a worker. */
type ForwardedRelayDataPayload = {
	data?: ForwardedRelayBytes
	ip?: string
	port?: number
	args?: ForwardedRelayDataPayload
}

/** Embind `std::vector` wrapper exposed by the WASM (`StringList`, `Uint8List`). */
type EmbindList<T> = { push_back(value: T): void; delete(): void }

/**
 * The Emscripten module instance resolved by the VoIP WASM loader. Only the
 * bindings this wrapper calls are declared; optional members vary between
 * WASM builds and are probed at runtime.
 */
type WasmVoipInstance = {
	StringList: new () => EmbindList<string>
	Uint8List?: new () => EmbindList<number>
	HEAPU8?: Uint8Array
	GROWABLE_HEAP_U8?: () => Uint8Array
	GROWABLE_HEAP_F32?: () => Float32Array
	PThread?: { pthreads?: Record<number, NodeWorkerMessagePort> }
	_malloc: (size: number) => number
	_free: (ptr: number) => void
	malloc?: (size: number) => number
	/** Arity differs between WASM builds (3 vs 8 arguments). */
	initVoipStack: (...args: unknown[]) => void
	/** Arity differs between WASM builds (7 vs 8 arguments). */
	startVoipCall: (...args: unknown[]) => unknown
	acceptCall?: (isMicEnabled: boolean, isCameraEnabled: boolean) => unknown
	onVideoDataFromJs?: (...args: number[]) => void
	/** Official WebCodecs passthrough: already encoded H.264/H.265 frames. */
	onEncodedVideoDataFromJsForStream?: (...args: number[]) => number
	endCall: (reason: number, sendTerminate: boolean) => void
	setCallMute: (muted: boolean) => number
	updateNetworkMedium?: (networkMedium: number, networkMtu: number) => void
	handleIncomingSignalingOffer: (
		payload: string,
		peerPlatform: string,
		peerAppVersion: string,
		epochId: string,
		timestamp: string,
		isOffline: boolean,
		isOfferNotContact: boolean,
		peerJid: string,
		tcToken: EmbindList<number> | null
	) => void
	handleIncomingSignalingMessage: (
		payload: string,
		peerPlatform: string,
		peerAppVersion: string,
		epochId: string,
		timestamp: string,
		isOffline: boolean,
		peerJid: string,
		tcToken: EmbindList<number> | null
	) => void
	handleIncomingSignalingAck: (
		payload: string,
		ackError: string,
		msgType: string,
		peerJid: string,
		extraData: EmbindList<number> | null
	) => void
	handleIncomingSignalingReceipt?: (payload: string, peerJid: string, tcToken: EmbindList<number> | null) => void
	handleOnMessageFromHeap?: (ptr: number, length: number, ip: string, port: number) => void
	handleOnMessage?: (data: EmbindList<number> | null, ip: string, port: number) => void
	updateIceRtt?: (rttMs: number, relayIp: string, relayPort: number) => void
	onAudioDataFromJs?: (ptr: number, length: number) => void
	requestAudioDataFromWasmVoip?: (ptr: number, size: number) => void
	setABPropInt?: (key: string, value: number) => void
	setABPropBool?: (key: string, value: boolean) => void
	setABPropString?: (key: string, value: string) => void
}

/** Default export of the `WAWebVoipWebWasmLoader*` bundle modules. */
type WasmLoader = (options: {
	wasmBinary: Buffer
	wasmMemory: WebAssembly.Memory
	locateFile: () => string
	onRuntimeInitialized: () => void
}) => Promise<WasmVoipInstance>

/** What the bundled module system may export (CommonJS / ES-interop shapes). */
type ModuleExportsLike = { [key: string]: unknown; __esModule?: boolean; default?: unknown } | null | undefined

/** `Error`-shaped values thrown by Embind (`BindingError`, …). */
type ErrorLike = { name?: string; message?: string } | null | undefined

/** Subset of a Node `Worker` (or a web-style worker) wrapped by the port. */
type PortWorker = {
	postMessage(message: unknown, transferList?: readonly TransferListItem[]): void
	terminate(): Promise<number> | void
	on?(event: 'message' | 'error', listener: (data: WorkerMessage) => void): unknown
	addEventListener?(event: 'message', listener: (event: { data?: WorkerMessage } | null | undefined) => void): unknown
}

/** Babel-compiled class constructor, as seen by `babelHelpers.inheritsLoose`. */
type BabelClass = { prototype: { constructor?: unknown }; __proto__?: unknown }

type AtomicsWithWaitAsync = typeof Atomics & { waitAsync?: (...args: unknown[]) => unknown }

const toByteArray = (input: unknown): Uint8Array => {
	if (!input) return new Uint8Array(0)
	if (input instanceof Uint8Array) return input
	if (typeof input === 'string') return new TextEncoder().encode(input)
	if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
	if (input instanceof ArrayBuffer) return new Uint8Array(input)
	if (typeof input === 'object' && typeof (input as { length?: unknown }).length === 'number') {
		const arrayLike = input as ArrayLike<number | undefined>
		const arr = new Uint8Array(arrayLike.length)
		for (let i = 0; i < arrayLike.length; i += 1) arr[i] = arrayLike[i] ?? 0
		return arr
	}

	return new Uint8Array(0)
}

const filterWorkerStderr = (chunk: Buffer): void => {
	const line = chunk.toString().trim()
	if (line && !line.startsWith('voip:') && !line.startsWith('still waiting')) {
		process.stderr.write(chunk)
	}
}

const resolveWorkerScriptPath = (): string => {
	// 1. Same-dir compiled .js — production / after `yarn build`.
	//    worker-bootstrap lives in the parent dir of wasm-engine/.
	const sameDirJs = path.join(_voipDirname, '..', 'worker-bootstrap.js')
	if (fs.existsSync(sameDirJs)) return sameDirJs

	// 2. Dev mode (consumer runs the source tree directly via tsx/ts-node):
	//    `_voipDirname` points at .../src/Voip/wasm-engine/. The .ts worker
	//    won't load inside a plain Node Worker (its module hooks are isolated
	//    and `--import tsx` does not reliably propagate), so we look for the
	//    compiled .js sitting in the parallel lib/ tree if a previous build
	//    dropped it there. Regex (not path.sep) to tolerate normalized seps.
	if (/[\\/]src[\\/]/.test(_voipDirname)) {
		const libDirname = _voipDirname.replace(/([\\/])src([\\/])/, '$1lib$2')
		const libEquivalent = path.join(libDirname, '..', 'worker-bootstrap.js')
		if (fs.existsSync(libEquivalent)) return libEquivalent
	}

	// 3. Fall back to the same-dir path so the resulting ENOENT names the
	//    expected location (lib/Voip/worker-bootstrap.js) instead of a
	//    misleading source-tree path. If you hit this in dev, run
	//    `yarn build` once to populate lib/.
	return sameDirJs
}

class NodeWorkerMessagePort {
	readonly #listeners = new Map<string, Set<WorkerMessageHandler>>()
	readonly #worker: PortWorker
	readonly fullyConnected: Promise<NodeWorkerMessagePort>
	readonly name: string
	workerID = 0
	pthread_ptr = 0

	constructor(
		worker: PortWorker,
		name = 'WAWebVoipWebWasmWorker',
		private readonly notifyCallback: (name: string, data: CallbackPayload) => void = () => {}
	) {
		this.#worker = worker
		this.name = name
		this.fullyConnected = new Promise((resolve, reject) => {
			const loadedHandler = (msg: WorkerMessage) => {
				if (msg?.cmd === 'loaded') {
					this.workerID = msg.workerID ?? 0
					this.removeMessageListener('cmd', loadedHandler)
					this.removeMessageListener('cmd', errorHandler)
					resolve(this)
				}
			}

			const errorHandler = (msg: WorkerMessage): void => {
				if (msg?.cmd === 'error') {
					this.removeMessageListener('cmd', loadedHandler)
					this.removeMessageListener('cmd', errorHandler)
					reject(new Error(`VoIP worker init failed: ${String(msg.error ?? 'unknown')}`))
				}
			}

			this.addMessageListener('cmd', loadedHandler)
			this.addMessageListener('cmd', errorHandler)
		})
		// Error already surfaces via #loadWasmModuleToWorker (which is awaited).
		// Suppress the orphan rejection so Node doesn't emit unhandledRejection.
		this.fullyConnected.catch(() => {})
		if (typeof worker.on === 'function') {
			worker.on('message', data => this.#handleMessage(data))
			worker.on('error', error => this.#handleMessage({ type: 'cmd', cmd: 'error', error: error.message }))
		} else if (typeof worker.addEventListener === 'function') {
			worker.addEventListener('message', ev => this.#handleMessage(ev?.data ?? ev))
		}
	}

	postMessage = (msg: WorkerMessage | null | undefined, transferList?: readonly TransferListItem[]): void => {
		const out = msg && typeof msg === 'object' && msg.cmd && !msg.type ? { ...msg, type: 'cmd' } : msg
		this.#worker.postMessage(out, transferList)
	}

	addMessageListener = (type: string, handler: WorkerMessageHandler): typeof handler => {
		let set = this.#listeners.get(type)
		if (!set) {
			set = new Set()
			this.#listeners.set(type, set)
		}

		set.add(handler)
		return handler
	}

	removeMessageListener = (type: string, handler: WorkerMessageHandler): boolean =>
		this.#listeners.get(type)?.delete(handler) ?? false

	removeAllMessageListeners = (type?: string): void => {
		if (type) this.#listeners.get(type)?.clear()
		else this.#listeners.clear()
	}

	terminate = (): void => {
		void this.#worker.terminate()
	}
	close = (): void => {}
	isWrappingVirtualMessagePort = (): boolean => false
	getWorker = (): PortWorker => this.#worker

	#handleMessage = (data: WorkerMessage | null | undefined): void => {
		if (!data || typeof data !== 'object') return

		if (data.type === 'callback' || data.type === 'waWasmWorkerCompatibleCallback') {
			let callbackName: string
			let callbackArgs: CallbackPayload

			if (data.__name) {
				callbackName = data.__name
				callbackArgs = { ...data.args }
				for (const key in data) {
					if (key !== 'type' && key !== '__name' && key !== 'prototype' && key !== 'args' && !key.startsWith('__')) {
						callbackArgs[key] = data[key]
					}
				}
			} else if (data.name) {
				callbackName = data.name
				callbackArgs = data.args ?? {}
			} else if (data.payload?.name) {
				callbackName = data.payload.name
				callbackArgs = data.payload.args ?? {}
			} else {
				return
			}

			if (callbackName === 'onSignalingXmpp' && (!callbackArgs || Object.keys(callbackArgs).length === 0)) {
				callbackArgs = {
					peerJid: data.peerJid,
					callId: data.callId,
					xmlPayload: data.xmlPayload
				}
			}

			let listenerData: CallbackPayload = callbackArgs
			if (
				!callbackArgs ||
				Object.keys(callbackArgs).length === 0 ||
				(Object.keys(callbackArgs).length === 1 && callbackArgs.prototype)
			) {
				listenerData = {}
				for (const key in data) {
					if (key !== 'type' && key !== '__name' && key !== 'prototype' && key !== 'args' && !key.startsWith('__')) {
						listenerData[key] = data[key]
					}
				}
			} else if (callbackName === 'sendDataToRelay') {
				listenerData = { ...callbackArgs }
				if (data.data !== undefined) listenerData.data = data.data
				if (data.len !== undefined) listenerData.len = data.len
				if (data.ip !== undefined) listenerData.ip = data.ip
				if (data.port !== undefined) listenerData.port = data.port
			} else if (callbackName === 'onCallEvent') {
				listenerData = { ...callbackArgs }
				if (data.eventType !== undefined) listenerData.eventType = data.eventType
				if (data.userData !== undefined) listenerData.userData = data.userData
				if (data.eventDataJson !== undefined) listenerData.eventDataJson = data.eventDataJson
			}

			this.notifyCallback(callbackName, listenerData)
			return
		}

		const dispatch = (key?: string): void => {
			if (!key) return
			for (const handler of this.#listeners.get(key) ?? []) {
				try {
					handler(data)
				} catch {}
			}
		}

		dispatch(data.type)
		if (data.cmd !== data.type) dispatch(data.cmd)
	}
}

export class WasmEngine {
	readonly #callbackListeners = new Map<string, Set<(data: CallbackPayload) => void>>()
	#destroyed = false
	/** One endCall per call: a repeated endCall can deadlock an active drain. */
	#endCalled = false
	#videoOutputAvailable = false
	#videoInputAvailable = false

	/** `T` is the argument shape the named WASM callback is known to send. */
	#registerCallbackListener = <T = CallbackPayload>(callbackName: string, handler: (data: T) => void): void => {
		const key = `callback:${callbackName}`
		let set = this.#callbackListeners.get(key)
		if (!set) {
			set = new Set()
			this.#callbackListeners.set(key, set)
		}

		set.add(handler as (data: CallbackPayload) => void)
	}

	#notifyCallbackListeners = (callbackName: string, data: CallbackPayload): void => {
		if (this.#destroyed) return
		const set = this.#callbackListeners.get(`callback:${callbackName}`)
		if (!set) return
		for (const handler of set) {
			try {
				handler(data)
			} catch {}
		}
	}

	readonly #config: Required<Pick<WasmEngineConfig, 'resourcesPath' | 'wasmPath' | 'enableLogs'>> & WasmEngineConfig
	#instance: WasmVoipInstance | null = null
	#initialized = false
	readonly #moduleRegistry = new Map<string, { deps: string[]; factory: Function; exports?: unknown }>()
	#vmContext: vm.Context | null = null

	#unusedWorkers: NodeWorkerMessagePort[] = []
	#runningWorkers: NodeWorkerMessagePort[] = []
	readonly #pthreads: Record<number, NodeWorkerMessagePort> = {}
	readonly #dedicatedWorkers = new Set<Worker>()
	#nextWorkerID = 1

	#wasmModule: WebAssembly.Module | null = null
	#wasmMemory: WebAssembly.Memory | null = null
	#removeRunDependencyCallback: ((dep: string) => void) | null = null
	#workersLoadedCount = 0

	#audioPlaybackLoopInterval: NodeJS.Timeout | null = null
	#audioPlaybackBuffer: number | null = null
	#audioPlaybackConfig: WasmAudioConfig | null = null
	#isPlaybackActive = false

	#voipStackInitialized = false
	#voipStackInitPromise: Promise<void> | null = null
	#voipStackInitError: Error | null = null
	#voipReadyResolver: (() => void) | null = null
	#voipReadyPromise: Promise<void> | null = null

	#workerModulesCode = ''
	#loaderCode = ''

	constructor(config: WasmEngineConfig = {}) {
		const basePath = config.resourcesPath
			? path.isAbsolute(config.resourcesPath)
				? config.resourcesPath
				: path.resolve(process.cwd(), config.resourcesPath)
			: path.resolve(_voipDirname, '..')
		const wasmPath = config.wasmPath
			? path.isAbsolute(config.wasmPath)
				? config.wasmPath
				: path.resolve(process.cwd(), config.wasmPath)
			: path.join(basePath, 'assets', 'wasm', 'whatsapp.wasm')

		this.#config = {
			...config,
			wasmPath,
			resourcesPath: basePath,
			enableLogs: config.enableLogs ?? true,
			options: {
				heartbeatInterval: 30,
				lobbyTimeout: 1,
				maxParticipantsScreenShare: 32,
				maxGroupSizeLongRingtone: 32,
				...config.options
			}
		}
	}

	initialize = async (): Promise<void> => {
		if (this.#initialized) throw new Error('WasmEngine already initialized')
		if (this.#destroyed) throw new Error('WasmEngine was destroyed; create a new engine')

		const storageDir = voipStorageDir()
		try {
			if (!fs.existsSync(storageDir)) fs.mkdirSync(storageDir, { recursive: true })
		} catch {}

		const loaderFile = path.join(this.#config.resourcesPath, 'assets', 'wasm', 'loader.js')
		const workerFile = path.join(this.#config.resourcesPath, 'assets', 'wasm', 'worker-modules.js')

		if (!this.#config.wasmBinary && !fs.existsSync(this.#config.wasmPath)) {
			throw new Error(`WASM file not found: ${this.#config.wasmPath}`)
		}

		const wasmBuffer = this.#config.wasmBinary
			? Buffer.from(this.#config.wasmBinary)
			: fs.readFileSync(this.#config.wasmPath)

		const diskWorkerCode = fs.existsSync(workerFile) ? fs.readFileSync(workerFile, 'utf8') : ''
		this.#workerModulesCode = this.#config.workerModulesCode ?? diskWorkerCode
		const workerBundleHasLoader =
			typeof this.#workerModulesCode === 'string' && /WAWebVoipWebWasmLoader/.test(this.#workerModulesCode)

		// Skip the on-disk loader.js if the worker bundle already has a loader —
		// the standalone loader.js is older and would clobber the freshly fetched
		// bindings inside worker-modules.js.
		this.#loaderCode =
			this.#config.loaderCode ??
			(workerBundleHasLoader ? '' : fs.existsSync(loaderFile) ? fs.readFileSync(loaderFile, 'utf8') : '')

		if (!this.#loaderCode && !this.#workerModulesCode) {
			throw new Error('No loader/worker code available to initialize VoIP')
		}

		const memory = new WebAssembly.Memory({ initial: 256, maximum: 32768, shared: true })
		this.#wasmMemory = memory
		this.#wasmModule = await WebAssembly.compile(wasmBuffer)
		this.#vmContext = this.#createVMContext(memory)

		const runModuleCode = (code: string) => {
			if (code) vm.runInContext(code, this.#vmContext!)
		}

		runModuleCode(this.#workerModulesCode)
		runModuleCode(this.#loaderCode)
		this.#vmContext.WAWebVoipWebWasmWorkerResource = this.#requireModule('WAWebVoipWebWasmWorkerResource')

		const loaderModuleNames = [
			this.#config.loaderModuleName,
			'WAWebVoipWebWasmLoader',
			'WAWebVoipWebWasmLoader.worker',
			'WAWebVoipWebWasmLoader_ProdLab_internal.worker',
			'WAWebVoipWebWasmLoader_ProdLabvideo_internal.worker'
		].filter((v, i, a): v is string => !!v && a.indexOf(v) === i)

		let wasmLoader: WasmLoader | null = null
		for (const moduleName of loaderModuleNames) {
			const candidate = this.#requireModule(moduleName)
			if (typeof candidate === 'function') {
				wasmLoader = candidate as WasmLoader
				break
			}

			const candidateModule = candidate as ModuleExportsLike
			if (typeof candidateModule?.default === 'function') {
				wasmLoader = candidateModule.default as WasmLoader
				break
			}
		}

		if (typeof wasmLoader !== 'function') {
			throw new Error(`No compatible WASM loader found. Tried: ${loaderModuleNames.join(', ')}`)
		}

		// Worker ports and VM callbacks share only this engine's dispatcher.
		this.#registerGlobalCallbacks()
		await this.#initPThreadPool()
		const workersLoadingPromise = this.#loadWasmModuleToAllWorkers()

		const readyPromise = wasmLoader({
			wasmBinary: wasmBuffer,
			wasmMemory: memory,
			locateFile: () => this.#config.wasmPath,
			onRuntimeInitialized: () => {}
		})

		const [instance] = await Promise.all([readyPromise, workersLoadingPromise])
		if (this.#destroyed) throw new Error('WasmEngine destroyed during initialization')
		this.#instance = instance
		this.#initialized = true
		this.#videoInputAvailable =
			typeof instance.onVideoDataFromJs === 'function' && bindingArity(instance.onVideoDataFromJs) === 7
		// Check the compiled module's actual import, not a string in the binary.
		this.#videoOutputAvailable = WebAssembly.Module.imports(this.#wasmModule).some(
			entry => entry.kind === 'function' && entry.name === 'renderVideoFrame_js'
		)
		if (this.#isPlaybackActive) this.#startAudioPlaybackLoop()
	}

	isInitialized = (): boolean => this.#initialized

	destroy = (): void => {
		const trace = (message: string) => {
			if (process.env.CALL_TRACE === '1') process.stderr.write(`[call-trace] destroy ${message}\n`)
		}

		this.#destroyed = true
		this.#h264FrameCallback = null
		this.#stopAudioPlaybackLoop()
		// The call already sent its terminate (endCall once per call); a second
		// endCall into an active encoder drain can block the event loop.
		if (this.#instance && typeof this.#instance.endCall === 'function' && !this.#endCalled) {
			trace('endCall begin')
			this.#endCalled = true
			try {
				this.#instance.endCall(0, false)
			} catch {}

			trace('endCall done')
		}

		trace('terminate begin')
		for (const worker of [...this.#runningWorkers, ...this.#unusedWorkers]) {
			try {
				worker.terminate()
			} catch {}
		}

		trace('terminate done')

		for (const worker of this.#dedicatedWorkers) void worker.terminate()
		this.#dedicatedWorkers.clear()
		this.#runningWorkers = []
		this.#unusedWorkers = []
		this.#instance = null
		this.#vmContext = null
		this.#moduleRegistry.clear()
		this.#wasmModule = null
		this.#wasmMemory = null
		this.#initialized = false
		this.#callbackListeners.clear()
		this.#videoInputAvailable = false
		this.#videoOutputAvailable = false
		this.#audioPlaybackConfig = null
		this.#voipStackInitialized = false
		for (const key of Object.keys(this.#pthreads)) delete this.#pthreads[Number(key)]
	}

	initVoipStack = (selfJid: string, meUserJid: string, selfLid: string): void => {
		this.#ensureInitialized()
		if (this.#voipStackInitialized || this.#voipStackInitPromise) return

		// Clear any error from a previous failed init so a fresh attempt
		// can be observed cleanly.
		this.#voipStackInitError = null

		this.#voipStackInitPromise = new Promise<void>(resolveInit => {
			this.#voipReadyPromise = new Promise<void>(readyResolve => {
				this.#voipReadyResolver = () => {
					this.#voipStackInitialized = true
					this.#voipReadyResolver = null
					this.#voipReadyPromise = null
					readyResolve()
				}
			})

			try {
				this.#applyDefaultAbProps()
				try {
					this.#instance!.initVoipStack(selfJid, meUserJid, selfLid)
				} catch (modernErr) {
					const bindingErr = modernErr as ErrorLike
					if (
						bindingErr?.name === 'BindingError' &&
						(String(bindingErr?.message ?? '').includes('expected 8 args') ||
							String(bindingErr?.message ?? '').includes('takes 8'))
					) {
						this.#instance!.initVoipStack(selfJid, meUserJid, selfLid, true, 5, 0, 8, 16)
					} else {
						throw modernErr
					}
				}

				Promise.race([
					this.#voipReadyPromise,
					new Promise<void>(r =>
						setTimeout(() => {
							this.#voipStackInitialized = true
							r()
						}, VOIP_READY_TIMEOUT_MS)
					)
				])
					.finally(() => {
						this.#voipStackInitPromise = null
						resolveInit()
					})
					.catch((err: unknown) => {
						const onLog = this.#config.callbacks?.onLog
						const msg = `voip: VoIP stack ready wait failed — ${(err as Error)?.message ?? String(err)}`
						if (onLog) onLog('error', msg)
						else process.stderr.write(msg + '\n')
					})
			} catch (initErr) {
				// Stash the error so `waitForVoipStackReady` can re-throw it
				// instead of pretending init succeeded. Earlier this swallowed
				// the failure and `waitForVoipStackReady()` returned cleanly,
				// leaving the stack in a "ready but actually broken" state —
				// downstream call setup would then crash with cryptic errors.
				this.#voipStackInitError = initErr instanceof Error ? initErr : new Error(String(initErr))
				this.#voipReadyResolver = null
				this.#voipReadyPromise = null
				this.#voipStackInitPromise = null
				resolveInit()
			}
		})
	}

	waitForVoipStackReady = async (): Promise<void> => {
		if (this.#voipStackInitialized) {
			if (this.#voipStackInitError) throw this.#voipStackInitError
			return
		}

		if (this.#voipStackInitPromise) {
			await this.#voipStackInitPromise
		} else {
			await new Promise(r => setTimeout(r, 100))
		}

		if (this.#voipStackInitError) throw this.#voipStackInitError
	}

	isVoipStackReady = (): boolean => this.#voipStackInitialized

	/**
	 * Place an outbound group call. Mirrors `WAWebVoipStartCall.startWAWebVoipGroupCallFromWids`
	 * from the WA Web source (extracted via CDP for reference; not bundled).
	 *
	 * Behaviour:
	 *   - Tries `this.#instance.startGroupCall(...)` first — that's the
	 *     dedicated multi-party entrypoint the WASM exposes when the build
	 *     supports group calls.
	 *   - If `startGroupCall` is absent (older WASM builds, or the bundle
	 *     bundled with this package), falls back to `startVoipCall(...)`
	 *     with the participant list passed as `peers`. The WASM internally
	 *     handles the rest of the SFU bring-up — `WAWebVoipGroupCallFromChat`
	 *     in WA Web's source just calls `startVoipCall` with an N-element
	 *     peer list and lets the engine sort it out.
	 *   - If neither path works (very old WASM), throws a descriptive
	 *     `Error` so the caller knows the runtime needs updating.
	 *
	 * The set of methods this caller relies on (`startGroupCall`,
	 * `startVoipCall`) is checked dynamically. The TS bindings can't
	 * promise the WASM has them — they're exposed only when the build
	 * includes the multi-party stack.
	 */
	startGroupCall = (options: {
		callId: string
		participants: string[] // peer JIDs (LIDs preferred)
		isVideo?: boolean
		/** For SFU rekey flows. Defaults to the WASM-known self JID — the WA
		 *  Web source uses `meUser.toString(0)` here, NOT the first participant. */
		callCreator?: string
		linkToken?: string // present when joining via call link
		extraData?: Uint8Array
	}): unknown => {
		this.#ensureInitialized()

		this.#endCalled = false
		if (!options.participants.length) {
			throw new Error('startGroupCall: at least one participant JID is required')
		}

		const peers = this.#makeStringList(options.participants)
		const tcToken = this.#createUint8List(options.extraData)
		const isVideo = !!options.isVideo
		// Fall back to OUR own JID (kept by `initVoipStack`) rather than to
		// participants[0] — the latter is metadata-wrong (a remote can't be
		// the local creator) and breaks SFU rekey downstream.
		const selfCallCreator = (this.#instance as Record<string, unknown>)?.['getSelfJid'] as (() => string) | undefined
		const callCreator =
			options.callCreator ||
			(typeof selfCallCreator === 'function' ? selfCallCreator.call(this.#instance) : '') ||
			options.participants[0]!
		const isLid = options.participants[0]!.includes('@lid')

		try {
			// Path 1: dedicated group-call binding (preferred when present)
			const groupFn = (this.#instance as Record<string, unknown>).startGroupCall
			if (typeof groupFn === 'function') {
				return (groupFn as (...args: unknown[]) => unknown).call(
					this.#instance,
					options.callId,
					peers,
					isVideo,
					callCreator,
					options.linkToken ?? '',
					tcToken
				)
			}

			// Path 2: fall back to the generic startVoipCall with N peers.
			// WAWebVoipGroupCallFromChat in WA Web's source does effectively this:
			// it pushes the chat's participant JIDs into the peer list and lets the
			// WASM figure out it's group from len(peers) > 1.
			const firstPeer = options.participants[0]!
			try {
				return this.#instance!.startVoipCall(
					firstPeer,
					peers,
					options.callId,
					isVideo,
					firstPeer.replace(/@lid$/, '@s.whatsapp.net'),
					isLid,
					false,
					tcToken
				)
			} catch (error: unknown) {
				const isBindingError = (error as { name?: string })?.name === 'BindingError'
				if (!isBindingError) throw error
				return this.#instance!.startVoipCall(
					firstPeer,
					peers,
					options.callId,
					isVideo,
					firstPeer.replace(/@lid$/, '@s.whatsapp.net'),
					false,
					tcToken
				)
			}
		} finally {
			peers?.delete?.()
			tcToken?.delete?.()
		}
	}

	/** Capabilities describe wired runtime entry points, not successful call negotiation. */
	getCapabilities = (): WasmEngineCapabilities => ({
		videoInput: this.#initialized && this.#videoInputAvailable,
		videoOutputFormats: this.#initialized && this.#videoOutputAvailable ? ['yuv420', 'rgba', 'h264-raw'] : [],
		acceptCall:
			this.#initialized &&
			typeof this.#instance?.acceptCall === 'function' &&
			bindingArity(this.#instance.acceptCall) === 2
	})

	/** Incoming frames use the loader's renderVideoFrame_js → worker callback. */
	setOnVideoFrameCallback = (cb: ((frame: import('../types.js').VideoFrame) => void) | null): boolean => {
		if (cb) this.#ensureInitialized()
		this.#h264FrameCallback = cb
		return this.#initialized && this.#videoOutputAvailable
	}

	/** Verified in WAWebVoipWorkerHandler: acceptCall(micEnabled, cameraEnabled). */
	acceptCall = (isMicEnabled = true, isCameraEnabled = false): unknown => {
		this.#endCalled = false
		this.#ensureInitialized()
		if (!this.getCapabilities().acceptCall)
			throw new Error('WASM does not expose the verified acceptCall(bool, bool) binding')
		return this.#instance!.acceptCall!(isMicEnabled, isCameraEnabled)
	}

	#remoteVideoCallbacks = 0
	#remoteVideoDrops = 0
	#remoteVideoDelivered = 0
	#onVideoFrame = (raw: CallbackPayload): void => {
		this.#remoteVideoCallbacks += 1
		if (this.#remoteVideoCallbacks <= 3 && process.env.CALL_TRACE === '1') {
			process.stderr
				.write(`[call-trace] remote-video n=${this.#remoteVideoCallbacks} format=${raw.format} width=${raw.width} height=${raw.height} bytes=${(raw.frameBuffer as ArrayBufferLike | undefined)?.byteLength ?? -1} user=${String(raw.userJid).slice(0, 24)}
`)
		}

		if (!this.#h264FrameCallback || raw.userJid === 'selfPreviewJid' || !validTimestamp(raw.timestamp)) {
			this.#remoteVideoDrops += 1
			return
		}

		const bytes = raw.frameBuffer
		if (!(bytes instanceof ArrayBuffer) && !ArrayBuffer.isView(bytes)) return
		const data = ArrayBuffer.isView(bytes)
			? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
			: new Uint8Array(bytes)
		if (!data.length) return
		const format =
			raw.format === VIDEO_FORMAT.i420 || raw.format === VIDEO_FORMAT.nv12
				? 'yuv420'
				: raw.format === VIDEO_FORMAT.rgba
					? 'rgba'
					: raw.format === VIDEO_FORMAT.h264
						? 'h264-raw'
						: null
		if (!format) return
		if (
			format !== 'h264-raw' &&
			(!validDimensions(raw.width, raw.height) ||
				data.length !== videoByteLength(raw.width as number, raw.height as number, format === 'rgba'))
		)
			return
		this.#videoOutputAvailable = true
		const payload =
			format === 'yuv420' && raw.format === VIDEO_FORMAT.nv12
				? nv12ToI420(data, raw.width as number, raw.height as number)
				: data
		this.#remoteVideoDelivered += 1
		if (this.#remoteVideoDelivered <= 3 && process.env.CALL_TRACE === '1') {
			process.stderr.write(`[call-trace] remote-video delivered format=${format}
`)
		}

		const degrees = Number(raw.orientation)
		const orientation = [0, 90, 180, 270].includes(degrees) ? degrees : 0
		if (this.#remoteVideoDelivered <= 3 && process.env.CALL_TRACE === '1') {
			process.stderr.write(`[call-trace] remote-video delivered format=${format} orientation=${orientation}
`)
		}

		this.#h264FrameCallback({
			format,
			data: Buffer.from(payload),
			timestamp: raw.timestamp,
			...(format === 'h264-raw'
				? { isKeyframe: raw.isKeyFrame === true || raw.isKeyFrame === 1 }
				: { width: raw.width as number, height: raw.height as number, orientation })
		})
	}

	/** @internal — call this from your RTP demuxer when a video packet arrives
	 *  in builds where the WASM-side `setVideoFrameCallback` isn't exported. */
	_onH264Packet = (nalu: Uint8Array, timestamp: number, isKeyframe: boolean): void => {
		if (!this.#h264FrameCallback) return
		this.#h264FrameCallback({
			format: 'h264-raw',
			data: Buffer.from(nalu),
			timestamp,
			isKeyframe
		})
	}

	/** Callback installed by `setOnVideoFrameCallback`. */
	#h264FrameCallback: ((frame: import('../types.js').VideoFrame) => void) | null = null

	startCall = (options: {
		peerJid: string
		peerPn: string
		peerList?: string[]
		callId: string
		isVideo: boolean
		isLidCall?: boolean
		isFromDialer?: boolean
		extraData?: Uint8Array
	}): unknown => {
		this.#ensureInitialized()
		// A fresh call resets end-call idempotency: one endCall per call, so the
		// destroy() teardown never issues a second endCall into an active drain.
		this.#endCalled = false
		const peers = this.#makeStringList(options.peerList ?? [options.peerJid])
		const tcToken = this.#createUint8List(options.extraData)
		const isLidCall = options.isLidCall ?? options.peerJid.includes('@lid')
		const isFromDialer = options.isFromDialer ?? false
		const peerJid = String(options.peerJid)

		try {
			try {
				return this.#instance!.startVoipCall(
					peerJid,
					peers,
					options.callId,
					options.isVideo,
					options.peerPn,
					isLidCall,
					isFromDialer,
					tcToken
				)
			} catch (error: unknown) {
				if ((error as ErrorLike)?.name !== 'BindingError') throw error
				return this.#instance!.startVoipCall(
					peerJid,
					peers,
					options.callId,
					options.isVideo,
					options.peerPn,
					isFromDialer,
					tcToken
				)
			}
		} finally {
			peers?.delete?.()
			tcToken?.delete?.()
		}
	}

	/** The WASM reported the call ended (event 38): further endCall is a no-op. */
	markEnded = (): void => {
		this.#endCalled = true
	}

	endCall = (reason = 0, sendTerminate = true): void => {
		this.#ensureInitialized()
		if (this.#endCalled) {
			if (process.env.CALL_TRACE === '1') process.stderr.write('[call-trace] endCall skipped (already sent)\n')
			return
		}

		this.#endCalled = true
		this.#instance!.endCall(reason, sendTerminate)
	}

	setMute = (muted: boolean): number => {
		this.#ensureInitialized()
		return this.#instance!.setCallMute(muted)
	}

	updateNetworkMedium = (networkMedium: number, networkMtu = 0): void => {
		this.#ensureInitialized()
		this.#instance!.updateNetworkMedium?.(networkMedium, networkMtu)
	}

	handleSignalingOffer = (msg: {
		payload: string
		peerPlatform?: number
		peerAppVersion?: string
		epochId?: string
		timestamp?: string
		isOffline?: boolean
		isOfferNotContact?: boolean
		peerJid: string
		tcToken?: Uint8Array
	}): void => {
		this.#ensureInitialized()
		const tcTokenList = this.#createUint8List(msg.tcToken)
		try {
			this.#instance!.handleIncomingSignalingOffer(
				msg.payload,
				String(msg.peerPlatform ?? 0),
				String(msg.peerAppVersion ?? '0'),
				String(msg.epochId ?? '0'),
				String(msg.timestamp ?? '0'),
				msg.isOffline ?? false,
				msg.isOfferNotContact ?? false,
				String(msg.peerJid),
				tcTokenList
			)
		} finally {
			tcTokenList?.delete?.()
		}
	}

	handleSignalingMessage = (msg: {
		payload: string
		peerPlatform?: string | number
		peerAppVersion?: string
		epochId?: string
		timestamp?: string
		isOffline?: boolean
		peerJid: string
		tcToken?: Uint8Array
	}): void => {
		this.#ensureInitialized()
		const tcTokenList = this.#createUint8List(msg.tcToken)
		try {
			this.#instance!.handleIncomingSignalingMessage(
				msg.payload,
				String(msg.peerPlatform ?? '0'),
				String(msg.peerAppVersion ?? '0'),
				String(msg.epochId ?? '0'),
				String(msg.timestamp ?? '0'),
				msg.isOffline ?? false,
				String(msg.peerJid),
				tcTokenList
			)
		} finally {
			tcTokenList?.delete?.()
		}
	}

	handleSignalingAck = (msg: {
		payload: string
		ackError?: string
		msgType?: string
		peerJid?: string
		extraData?: Uint8Array
	}): void => {
		this.#ensureInitialized()
		const options = this.#createUint8List(msg.extraData)
		try {
			this.#instance!.handleIncomingSignalingAck(
				msg.payload,
				String(msg.ackError ?? '0'),
				String(msg.msgType ?? ''),
				msg.peerJid ?? '',
				options
			)
		} finally {
			options?.delete?.()
		}
	}

	handleSignalingReceipt = (msg: { payload: string; peerJid: string; tcToken?: Uint8Array }): void => {
		this.#ensureInitialized()
		const tcTokenList = this.#createUint8List(msg.tcToken)
		try {
			this.#instance!.handleIncomingSignalingReceipt?.(msg.payload, msg.peerJid, tcTokenList)
		} finally {
			tcTokenList?.delete?.()
		}
	}

	handleOnTransportMessage = (data: Uint8Array, ip: string, port: number): void => {
		this.#ensureInitialized()
		if (typeof this.#instance!.handleOnMessageFromHeap === 'function') {
			const ptr = this.malloc(data.byteLength)
			if (!ptr) return
			try {
				const heapU8 = this.#instance!.GROWABLE_HEAP_U8?.() ?? this.#instance!.HEAPU8
				if (!heapU8) return
				heapU8.set(data, ptr)
				this.#instance!.handleOnMessageFromHeap(ptr, data.byteLength, ip, port)
			} finally {
				this.free(ptr)
			}

			return
		}

		if (typeof this.#instance!.handleOnMessage !== 'function') return
		const dataList = this.#createUint8List(data)
		try {
			this.#instance!.handleOnMessage(dataList, ip, port)
		} finally {
			dataList?.delete?.()
		}
	}

	updateIceRtt = (rttMs: number, relayIp: string, relayPort: number): void => {
		this.#ensureInitialized()
		this.#instance!.updateIceRtt?.(rttMs, relayIp, relayPort)
	}

	sendAudioData = (data: Float32Array, ptr: number): void => {
		this.#ensureInitialized()
		if (!data || data.length === 0 || !ptr) return
		if (typeof this.#instance!.onAudioDataFromJs !== 'function') {
			if (process.env.CALL_TRACE === '1') process.stderr.write('[call-trace] audio-binding-missing\n')
			return
		}

		try {
			const heapF32 = this.#instance!.GROWABLE_HEAP_F32?.()
			if (!heapF32) {
				if (process.env.CALL_TRACE === '1') process.stderr.write('[call-trace] audio-heap-missing\n')
				return
			}

			const index = Math.floor(ptr / 4)
			if (index < 0 || index + data.length > heapF32.length) return
			heapF32.set(data, index)
			this.#instance!.onAudioDataFromJs(ptr, data.length)
			if (process.env.CALL_TRACE === '1') process.stderr.write(`[call-trace] audio-up ${data.length}\n`)
		} catch {}
	}

	/**
	 * Submit a raw video frame when the loaded Web/WASM build exposes its
	 * capture binding. Android's JNI camera pipeline is a separate transport
	 * and is intentionally not emulated by this Node wrapper.
	 */
	pushVideoFrame = (frame: import('../types.js').VideoInputFrame, maxFps = 30): boolean => {
		let ptr = 0
		try {
			this.#ensureInitialized()
			if (!frame || !(frame.data instanceof Uint8Array) || frame.data.byteLength === 0) return false
			if (!validDimensions(frame.width, frame.height) || frame.width > 1920 || frame.height > 1080) return false
			if (frame.format !== 'i420' && frame.format !== 'rgba') return false
			if (frame.data.byteLength !== videoByteLength(frame.width, frame.height, frame.format === 'rgba')) return false
			if (frame.timestamp !== undefined && !validTimestamp(frame.timestamp)) return false
			const degrees = frame.orientation ?? 0
			if (![0, 90, 180, 270].includes(degrees)) return false

			const sendFrame = this.#instance!.onVideoDataFromJs
			if (typeof sendFrame !== 'function' || bindingArity(sendFrame) !== 7) return false

			const fps = Math.max(1, Math.min(30, Math.trunc(maxFps) || 30))
			const format = frame.format === 'rgba' ? VIDEO_FORMAT.rgba : VIDEO_FORMAT.i420
			const orientation = degrees / 90 + 1
			ptr = this.#instance!._malloc(frame.data.byteLength)
			if (!ptr) return false

			const heapU8 = this.#instance!.GROWABLE_HEAP_U8?.() ?? this.#instance!.HEAPU8
			if (!heapU8 || ptr + frame.data.byteLength > heapU8.length) return false
			heapU8.set(frame.data, ptr)

			sendFrame.call(this.#instance, ptr, frame.data.byteLength, frame.width, frame.height, fps, format, orientation)

			return true
		} catch {
			return false
		} finally {
			if (ptr) {
				try {
					this.#instance!._free(ptr)
				} catch {}
			}
		}
	}

	/**
	 * Submit an already encoded frame through the official WebCodecs passthrough.
	 * Returns false when the build lacks the binding so the caller can fall back
	 * to raw I420.
	 */
	get supportsEncodedVideoInput(): boolean {
		try {
			this.#ensureInitialized()
			const send = this.#instance?.onEncodedVideoDataFromJsForStream
			return typeof send === 'function' && bindingArity(send) === 9
		} catch {
			return false
		}
	}

	pushEncodedVideoFrame = (
		frame: {
			data: Uint8Array
			width: number
			height: number
			timestamp: number
			keyFrame: boolean
			rotation?: 0 | 90 | 180 | 270
			orientation?: 0 | 90 | 180 | 270
		},
		streamId = 0
	): boolean => {
		let ptr = 0
		try {
			this.#ensureInitialized()
			if (!frame || !(frame.data instanceof Uint8Array) || frame.data.byteLength === 0) return false
			if (!validDimensions(frame.width, frame.height) || frame.width > 1920 || frame.height > 1080) return false
			if (!validTimestamp(frame.timestamp)) return false
			const rotation = frame.rotation ?? 0
			const orientation = frame.orientation ?? 0
			if (![0, 90, 180, 270].includes(rotation) || ![0, 90, 180, 270].includes(orientation)) return false
			const send = this.#instance!.onEncodedVideoDataFromJsForStream
			if (typeof send !== 'function' || bindingArity(send) !== 9) return false

			ptr = this.#instance!._malloc(frame.data.byteLength)
			if (!ptr) return false
			const heapU8 = this.#instance!.GROWABLE_HEAP_U8?.() ?? this.#instance!.HEAPU8
			if (!heapU8 || ptr + frame.data.byteLength > heapU8.length) return false
			heapU8.set(frame.data, ptr)
			send.call(
				this.#instance,
				streamId,
				ptr,
				frame.data.byteLength,
				frame.width,
				frame.height,
				frame.timestamp,
				frame.keyFrame ? 1 : 0,
				0, // encode latency (ms); the caller can supply it once measured
				orientation / 90 + 1
			)
			return true
		} catch {
			return false
		} finally {
			if (ptr) {
				try {
					this.#instance!._free(ptr)
				} catch {}
			}
		}
	}

	malloc = (size: number): number => {
		this.#ensureInitialized()
		return this.#instance!._malloc(size)
	}

	free = (ptr: number): void => {
		this.#ensureInitialized()
		this.#instance!._free(ptr)
	}

	// ─── private ──────────────────────────────────────────────────────────────

	#ensureInitialized = (): void => {
		if (!this.#initialized || !this.#instance) {
			throw new Error('WasmEngine not initialized. Call initialize() first.')
		}
	}

	#makeStringList = (arr: string[]): EmbindList<string> => {
		const list = new this.#instance!.StringList()
		for (const v of arr) list.push_back(v)
		return list
	}

	#createUint8List = (data?: Uint8Array): EmbindList<number> | null => {
		if (!this.#instance?.Uint8List) return null
		const list = new this.#instance.Uint8List()
		if (data) data.forEach(byte => list.push_back(byte))
		return list
	}

	#startAudioPlaybackLoop = (): void => {
		if (this.#audioPlaybackLoopInterval) return
		this.#ensureInitialized()
		this.#isPlaybackActive = true
		if (typeof this.#instance!.requestAudioDataFromWasmVoip !== 'function') return

		const config = this.#audioPlaybackConfig
		if (!config) return
		const sampleCount = config.framesPerChunk * config.channels
		const bufferSize = sampleCount * Float32Array.BYTES_PER_ELEMENT
		const intervalMs = (config.framesPerChunk / config.sampleRate) * 1000
		try {
			const _malloc = this.#instance!._malloc ?? this.#instance!.malloc
			if (!_malloc) return
			this.#audioPlaybackBuffer = _malloc(bufferSize)
		} catch {
			return
		}

		if (!this.#audioPlaybackBuffer || this.#audioPlaybackBuffer <= 0) return

		this.#audioPlaybackLoopInterval = setInterval(() => {
			if (!this.#isPlaybackActive || !this.#instance || !this.#initialized) {
				this.#stopAudioPlaybackLoop()
				return
			}

			try {
				this.#instance.requestAudioDataFromWasmVoip!(this.#audioPlaybackBuffer!, bufferSize)
				const heapF32 = this.#instance.GROWABLE_HEAP_F32?.()
				if (!heapF32) {
					if (process.env.CALL_TRACE === '1') process.stderr.write('[call-trace] audio-heap-missing\n')
					return
				}

				const index = Math.floor(this.#audioPlaybackBuffer! / 4)
				const numFloats = Math.floor(bufferSize / 4)
				if (index < 0 || index + numFloats > heapF32.length) return
				const audioData = new Float32Array(numFloats)
				audioData.set(new Float32Array(heapF32.buffer, heapF32.byteOffset + index * 4, numFloats))
				this.#config.callbacks?.onAudioPlaybackData?.(audioData)
			} catch {}
		}, intervalMs)
	}

	#stopAudioPlaybackLoop = (): void => {
		this.#isPlaybackActive = false
		if (this.#audioPlaybackLoopInterval) {
			clearInterval(this.#audioPlaybackLoopInterval)
			this.#audioPlaybackLoopInterval = null
		}

		if (this.#audioPlaybackBuffer && this.#audioPlaybackBuffer > 0) {
			try {
				this.#instance?._free?.(this.#audioPlaybackBuffer)
			} catch {}

			this.#audioPlaybackBuffer = null
		}
	}

	#applyDefaultAbProps = (): void => {
		if (!this.#instance) return
		const setInt =
			typeof this.#instance.setABPropInt === 'function'
				? (k: string, v: number): void => {
						this.#instance!.setABPropInt!(k, v)
					}
				: null
		const setBool =
			typeof this.#instance.setABPropBool === 'function'
				? (k: string, v: boolean): void => {
						this.#instance!.setABPropBool!(k, v)
					}
				: null
		const setString =
			typeof this.#instance.setABPropString === 'function'
				? (k: string, v: string): void => {
						this.#instance!.setABPropString!(k, v)
					}
				: null
		if (!setInt && !setBool && !setString) return

		const opts = this.#config.options ?? {}
		const intProps: Record<string, number> = {
			heartbeat_interval_s: opts.heartbeatInterval ?? 30,
			lobby_timeout_min: opts.lobbyTimeout ?? 1,
			max_num_participants_for_ss: opts.maxParticipantsScreenShare ?? 32,
			max_group_size_for_long_ringtone: opts.maxGroupSizeLongRingtone ?? 32,
			app_exit_reason_version: 1,
			log_level: opts.logLevel ?? 3,
			calling_rust_migration_bitmap: 0,
			calling_rust_migration_incoming_stanza_bitmap: 0,
			default_endpoint_thread_poll_timeout: 0,
			aigc_version: 0,
			call_admin_version: 0,
			vid_stream_pause_resume_jb_reset_threshold_ms: 0,
			// Opus: max bandwidth WB (16 kHz). FB (48 kHz) needs native audio device
			// hooks not available in this JS-only WASM context.
			opus_max_bandwidth: 1103 // OPUS_BANDWIDTH_WIDEBAND
		}
		const boolProps: Record<string, boolean> = {
			enable_av_downgrade: false,
			enable_new_user_action_stanza_for_raise_hand_sender: false,
			enable_webcodec_video_encode: false,
			enable_init_bwe_for_group_call: false,
			enable_ring_for_gc_on_offer_expire: false,
			allow_reporting_call_replayer_id: false,
			enable_offer_v2_upgrade: false,
			enable_silent_offer: false,
			voice_ai_conversation_starter_latency_tracking: false,
			enable_waiting_room_logging: false,
			attach_transport_rtx: false,
			ignore_joinable_terminate_on_expired_offer: false,
			enable_passthrough_video_decoder: false
		}

		for (const [key, value] of Object.entries(intProps)) {
			if (setInt && Number.isFinite(value))
				try {
					setInt(key, value)
				} catch {}
		}

		for (const [key, value] of Object.entries(boolProps)) {
			if (setBool)
				try {
					setBool(key, value)
				} catch {}
		}

		const overrideProps = parseJsonObjectEnv(CALL_WASM_AB_PROPS_JSON)
		for (const [key, value] of Object.entries(overrideProps)) {
			try {
				if (typeof value === 'boolean' && setBool) setBool(key, value)
				else if (typeof value === 'number' && setInt) setInt(key, value)
				else if (typeof value === 'string' && setString) setString(key, value)
			} catch {}
		}
	}

	#allocateUnusedWorker = (): void => {
		const workerScriptPath = resolveWorkerScriptPath()
		if (!fs.existsSync(workerScriptPath)) {
			// audit VOIP-P1 — earlier this was a silent `return`. A missing
			// worker bootstrap (incomplete build, wrong resourcesPath) would
			// then leave the pthread pool at 0 workers and the WASM init
			// would time out after 15 s with no clue what went wrong.
			const onLog = this.#config.callbacks?.onLog
			if (onLog) onLog('error', `voip: worker bootstrap not found at ${workerScriptPath}`)
			else process.stderr.write(`voip: worker bootstrap not found at ${workerScriptPath}\n`)
			return
		}

		try {
			const worker = new Worker(workerScriptPath, {
				stdout: true,
				stderr: true,
				workerData: {
					wasmPath: this.#config.wasmPath,
					wasmBinary: this.#config.wasmBinary,
					workerModulesCode: this.#workerModulesCode,
					loaderCode: this.#loaderCode,
					loaderModuleName: this.#config.loaderModuleName,
					resourcesPath: this.#config.resourcesPath,
					enableLogs: this.#config.enableLogs
				}
			})
			const port = new NodeWorkerMessagePort(worker, 'WAWebVoipWebWasmWorker', this.#notifyCallbackListeners)
			worker.stdout?.on('data', () => {}) // suppress noisy worker stdout
			worker.stderr?.on('data', filterWorkerStderr)
			this.#unusedWorkers.push(port)
		} catch (err) {
			// audit VOIP-P1 — earlier this was a bare `catch {}`. Spawn
			// errors (resource exhaustion, ENOENT for the bootstrap script,
			// V8 OOM creating the isolate) used to vanish here and the pool
			// silently came up short.
			const onLog = this.#config.callbacks?.onLog
			const msg = `voip: failed to spawn pthread worker — ${(err as Error)?.message ?? String(err)}`
			if (onLog) onLog('error', msg)
			else process.stderr.write(msg + '\n')
		}
	}

	#initPThreadPool = async (): Promise<void> => {
		for (let i = 0; i < PTHREAD_POOL_SIZE; i += 1) this.#allocateUnusedWorker()
	}

	#loadWasmModuleToWorker = (worker: NodeWorkerMessagePort): Promise<void> =>
		new Promise((resolve, reject) => {
			// Worker can crash before sending `loaded` (OOM, native segfault,
			// `importScripts` failure). Without a timeout the outer engine
			// init would hang indefinitely. 30 s is generous — a healthy
			// load usually finishes in single-digit seconds.
			const WORKER_LOAD_TIMEOUT_MS = 30_000
			let timer: NodeJS.Timeout | null = null

			const cleanup = (): void => {
				if (timer) {
					clearTimeout(timer)
					timer = null
				}

				worker.removeMessageListener('cmd', loadedHandler)
				worker.removeMessageListener('cmd', errorHandler)
			}

			const loadedHandler = (msg: WorkerMessage): void => {
				if (msg?.cmd === 'loaded') {
					cleanup()
					this.#workersLoadedCount += 1
					if (this.#workersLoadedCount >= PTHREAD_POOL_SIZE && this.#removeRunDependencyCallback) {
						this.#removeRunDependencyCallback('loading-workers')
					}

					resolve()
				}
			}

			const errorHandler = (msg: WorkerMessage): void => {
				if (msg?.cmd === 'error') {
					cleanup()
					reject(new Error(`VoIP worker WASM load failed: ${String(msg.error ?? 'unknown')}`))
				}
			}

			timer = setTimeout(() => {
				cleanup()
				reject(new Error(`VoIP worker WASM load timed out after ${WORKER_LOAD_TIMEOUT_MS}ms`))
			}, WORKER_LOAD_TIMEOUT_MS)

			worker.addMessageListener('cmd', loadedHandler)
			worker.addMessageListener('cmd', errorHandler)
			worker.workerID = this.#nextWorkerID++
			worker.postMessage({
				cmd: 'load',
				type: 'cmd',
				wasmMemory: this.#wasmMemory,
				wasmModule: this.#wasmModule,
				workerID: worker.workerID,
				handlers: []
			})
		})

	#loadWasmModuleToAllWorkers = async (): Promise<void> => {
		this.#workersLoadedCount = 0
		await Promise.all(this.#unusedWorkers.map(w => this.#loadWasmModuleToWorker(w)))
	}

	#registerGlobalCallbacks = (): void => {
		const callbacks = this.#config.callbacks ?? {}

		this.#registerCallbackListener('loggingCallback', (data: LoggingPayload) => {
			if (!this.#config.enableLogs) return
			const level = data?.level
			const msg = data?.message ?? ''
			const mapped = level === 1 ? 'error' : level === 2 ? 'warn' : level === 3 ? 'log' : 'debug'
			callbacks.onLog?.(mapped, msg)
		})

		if (callbacks.onAudioCaptureInit) {
			this.#registerCallbackListener('initCaptureDriverJS', (data: AudioDriverInitPayload) => {
				callbacks.onAudioCaptureInit!({
					sampleRate: data?.sample_rate ?? data?.sampleRate,
					channels: data?.channels,
					bitsPerSample: data?.bits_per_sample ?? data?.bitsPerSample,
					framesPerChunk: data?.frames_per_chunk ?? data?.framesPerChunk
				})
			})
		}

		this.#registerCallbackListener('startCaptureJS', () => callbacks.onAudioCaptureStart?.())
		this.#registerCallbackListener('stopCaptureJS', () => callbacks.onAudioCaptureStop?.())
		this.#registerCallbackListener('startVideoCaptureJS', data => callbacks.onVideoCaptureStart?.(data))
		this.#registerCallbackListener('stopVideoCaptureJS', () => callbacks.onVideoCaptureStop?.())

		this.#registerCallbackListener('onVideoFrameWasmToJs', data => this.#onVideoFrame(data))
		this.#registerCallbackListener('initPlaybackDriverJS', (data: AudioDriverInitPayload) => {
			const config = {
				sampleRate: data?.sample_rate ?? data?.sampleRate,
				channels: data?.channels,
				bitsPerSample: data?.bits_per_sample ?? data?.bitsPerSample,
				framesPerChunk: data?.frames_per_chunk ?? data?.framesPerChunk
			}
			if (
				![config.sampleRate, config.channels, config.framesPerChunk].every(
					value => Number.isInteger(value) && value > 0
				)
			)
				return
			const restart = this.#isPlaybackActive
			if (restart) this.#stopAudioPlaybackLoop()
			this.#audioPlaybackConfig = config
			callbacks.onAudioPlaybackInit?.(config)
			if (restart) this.#startAudioPlaybackLoop()
		})

		this.#registerCallbackListener('startPlaybackJS', () => {
			callbacks.onAudioPlaybackStart?.()
			this.#startAudioPlaybackLoop()
		})
		this.#registerCallbackListener('stopPlaybackJS', () => {
			this.#stopAudioPlaybackLoop()
			callbacks.onAudioPlaybackStop?.()
		})

		if (callbacks.onSignalingXmpp) {
			this.#registerCallbackListener('onSignalingXmpp', (data: ForwardedSignalingXmppPayload) => {
				const peerJid = data.peerJid ?? data.args?.peerJid
				const callId = data.callId ?? data.args?.callId
				let xmlPayload = data.xmlPayload ?? data.args?.xmlPayload
				if (Array.isArray(xmlPayload)) xmlPayload = new Uint8Array(xmlPayload)
				else if (
					xmlPayload &&
					typeof xmlPayload === 'object' &&
					!(xmlPayload instanceof Uint8Array) &&
					!Buffer.isBuffer(xmlPayload)
				) {
					xmlPayload = new Uint8Array(xmlPayload)
				}

				callbacks.onSignalingXmpp!(peerJid, callId, xmlPayload)
			})
		}

		if (callbacks.onCallEvent) {
			this.#registerCallbackListener('onCallEvent', (data: CallEventPayload) => {
				callbacks.onCallEvent!(data.eventType, data.eventDataJson)
			})
		}

		if (callbacks.sendDataToRelay) {
			this.#registerCallbackListener('sendDataToRelay', (data: ForwardedRelayDataPayload) => {
				const rawRelayData = data.data ?? data.args?.data
				const ip = data.ip ?? data.args?.ip
				const portNum = data.port ?? data.args?.port
				let relayData: Uint8Array
				if (rawRelayData instanceof Uint8Array) relayData = rawRelayData
				else if (Array.isArray(rawRelayData)) relayData = new Uint8Array(rawRelayData)
				else if (Buffer.isBuffer(rawRelayData)) relayData = new Uint8Array(rawRelayData)
				else if (rawRelayData && typeof rawRelayData === 'object' && 'buffer' in rawRelayData && rawRelayData.buffer) {
					relayData = new Uint8Array(
						rawRelayData.buffer,
						rawRelayData.byteOffset ?? 0,
						rawRelayData.byteLength ?? rawRelayData.length
					)
				} else if (rawRelayData instanceof ArrayBuffer) relayData = new Uint8Array(rawRelayData)
				else return 0
				if (!ip || !portNum) return 0
				callbacks.sendDataToRelay!(relayData, ip, portNum)
				return relayData.byteLength
			})
		}
	}

	#requireModule = (name: string): unknown => {
		const preDefinedModules: Record<string, unknown> = {
			Promise,
			WAWebVoipWebWasmWorkerResource: {
				resourcePath: resolveWorkerScriptPath(),
				name: 'WAWebVoipWebWasmWorker'
			},
			WorkerBundleResource: {
				createDedicatedWebWorker: (resource: { resourcePath?: string } | null | undefined) => {
					const scriptPath =
						resource?.resourcePath && fs.existsSync(resource.resourcePath)
							? resource.resourcePath
							: resolveWorkerScriptPath()
					const worker = new Worker(scriptPath, {
						stdout: true,
						stderr: true,
						workerData: {
							wasmPath: this.#config.wasmPath,
							wasmBinary: this.#config.wasmBinary,
							workerModulesCode: this.#workerModulesCode,
							loaderCode: this.#loaderCode,
							loaderModuleName: this.#config.loaderModuleName,
							resourcesPath: this.#config.resourcesPath,
							enableLogs: this.#config.enableLogs
						}
					})
					worker.stdout?.on('data', () => {})
					worker.stderr?.on('data', filterWorkerStderr)
					this.#dedicatedWorkers.add(worker)
					worker.once('exit', () => this.#dedicatedWorkers.delete(worker))
					return worker
				}
			},
			WorkerClient: { init: () => {} },
			WorkerMessagePort: (() => {
				const notify = this.#notifyCallbackListeners
				class EngineWorkerPort extends NodeWorkerMessagePort {
					constructor(worker: PortWorker, name?: string) {
						super(worker, name, notify)
					}
				}
				return {
					WorkerMessagePort: EngineWorkerPort,
					CastWorkerMessagePort: <T>(w: T): T => w,
					WorkerSyncedMessagePort: EngineWorkerPort
				}
			})(),
			bx: Object.assign((id: string | number) => String(id), { getURL: () => '' }),
			HasteSupportData: { handle: () => {} },
			ServiceWorkerDynamicModules: { handle: () => {} },
			WhatsAppWebServiceWorker: { default: true },
			WAWebLogger: { initializeWAWebLogger: () => {} },
			WAWebSw: { initHandlers: () => {} },
			WAWebWamRuntimeProvider: { setWamRuntime: () => {} },
			WAWebWamWorkerInterface: { commit: () => {}, set: () => {} },
			ServerJSDefine: { handleDefine: () => {} },
			ix: { add: () => {} },
			MetaConfigMap: { add: () => {} },
			QPLHasteSupportDataStorage: { default: { add: () => {}, get: () => null } },
			getFalcoLogPolicy_DO_NOT_USE: { add: () => {} },
			gkx: { add: () => {} },
			justknobx: { add: () => {} },
			qex: { add: () => {} }
		}

		if (preDefinedModules[name]) return preDefinedModules[name]
		const mod = this.#moduleRegistry.get(name)
		if (!mod) return {}
		if (mod.exports !== undefined) return mod.exports

		const requireFn = this.#requireModule
		const normalizeModuleResult = (value: unknown): unknown => {
			if (value && typeof value === 'object' && 'exports' in value && Object.keys(value).length === 1) {
				return value.exports
			}

			return value
		}

		const importDefaultFn = (dep: string): unknown => {
			const v = requireFn(dep) as ModuleExportsLike
			return v?.__esModule ? v.default : v
		}

		const importAllFn = (dep: string): unknown => {
			const v = requireFn(dep) as ModuleExportsLike
			if (v == null) return { default: v }
			if (v.__esModule) return v
			if (typeof v !== 'object' && typeof v !== 'function') return { default: v }
			const ns: Record<string, unknown> = {}
			for (const key of Object.keys(v)) ns[key] = v[key]
			ns.default = v
			return ns
		}

		const tryMetro = (): unknown => {
			const module: { exports: unknown } = { exports: {} }
			mod.factory(this.#vmContext ?? globalThis, requireFn, importDefaultFn, importAllFn, null, module, module.exports)
			return normalizeModuleResult(module.exports)
		}

		const tryLegacy = (): unknown => {
			const exports: Record<string, unknown> = {}
			const module = { exports }
			const resolvedDeps = mod.deps.map(dep => requireFn(dep))
			mod.factory(this.#vmContext ?? globalThis, requireFn, requireFn, requireFn, module, exports, ...resolvedDeps)
			return normalizeModuleResult(module.exports)
		}

		let result: unknown = {}
		let metroError: unknown = null
		try {
			result = tryMetro()
		} catch (e) {
			metroError = e
		}

		if (metroError != null || (result && typeof result === 'object' && Object.keys(result).length === 0)) {
			try {
				const legacyResult = tryLegacy()
				if (typeof legacyResult === 'function' || (legacyResult && Object.keys(legacyResult).length > 0)) {
					result = legacyResult
				}
			} catch {}
		}

		mod.exports = result
		return result
	}

	#createVMContext = (memory: WebAssembly.Memory): vm.Context => {
		const callbacks = this.#config.callbacks ?? {}

		const wasmCallbacks = {
			onVoipReady: (): void => {
				this.#voipReadyResolver?.()
				callbacks.onVoipReady?.()
			},
			onSignalingXmpp: (data: SignalingXmppPayload) =>
				callbacks.onSignalingXmpp?.(data?.peerJid, data?.callId, data?.xmlPayload),
			onCallEvent: (data: CallEventPayload) => callbacks.onCallEvent?.(data?.eventType, data?.eventDataJson),
			sendDataToRelay: (data: RelayDataPayload) => callbacks.sendDataToRelay?.(data?.data, data?.ip, data?.port),
			loggingCallback: (data: LoggingPayload): void => {
				if (!this.#config.enableLogs) return
				const level = data?.level
				const msg = data?.message ?? ''
				const mapped = level === 1 ? 'error' : level === 2 ? 'warn' : level === 3 ? 'log' : 'debug'
				callbacks.onLog?.(mapped, msg)
			},
			initCaptureDriverJS: (data: AudioDriverInitPayload): number => {
				callbacks.onAudioCaptureInit?.({
					sampleRate: data?.sample_rate,
					channels: data?.channels,
					bitsPerSample: data?.bits_per_sample,
					framesPerChunk: data?.frames_per_chunk
				})
				return 0
			},
			startCaptureJS: (): number => {
				callbacks.onAudioCaptureStart?.()
				return 0
			},
			stopCaptureJS: (): number => {
				callbacks.onAudioCaptureStop?.()
				return 0
			},
			initPlaybackDriverJS: (data: AudioDriverInitPayload): number => {
				this.#notifyCallbackListeners('initPlaybackDriverJS', data)
				return 0
			},
			onVideoFrameWasmToJs: (data: CallbackPayload): void => this.#onVideoFrame(data),
			startPlaybackJS: (): number => {
				callbacks.onAudioPlaybackStart?.()
				this.#startAudioPlaybackLoop()
				return 0
			},
			stopPlaybackJS: (): number => {
				this.#stopAudioPlaybackLoop()
				callbacks.onAudioPlaybackStop?.()
				return 0
			},
			startVideoCaptureJS: (data: unknown) => {
				callbacks.onVideoCaptureStart?.(data)
				return 0
			},
			stopVideoCaptureJS: () => {
				callbacks.onVideoCaptureStop?.()
				return 0
			},
			startDesktopCaptureJS: () => 0,
			stopDesktopCaptureJS: () => 0,
			dataChannelStateCallback: () => 0,
			getBrowserAudioProcessingStatus: () => 7,
			getBweModelPath: () => null,
			videoFrameConsumed: () => 0,
			cryptoHkdfExtractWithSaltAndExpand: (data: {
				key_?: unknown
				salt_?: unknown
				info_?: unknown
				length?: number
			}): Uint8Array => {
				const key = toByteArray(data?.key_)
				const salt = data?.salt_ ? toByteArray(data.salt_) : new Uint8Array(0)
				const info = toByteArray(data?.info_)
				const length = data?.length ?? 32
				return callbacks.cryptoHkdf?.(key, salt, info, length) ?? new Uint8Array(length)
			},
			hmacSha256KeyGenerator: (data: {
				data_?: ArrayLike<number> | ArrayBuffer
				key_?: ArrayLike<number> | ArrayBuffer
			}): Uint8Array => {
				const hmacData = new Uint8Array(data?.data_ ?? [])
				const hmacKey = new Uint8Array(data?.key_ ?? [])
				return callbacks.hmacSha256?.(hmacData, hmacKey) ?? new Uint8Array(32)
			},
			isParticipantKnownContact: () => true,
			getPersistentDirectoryPath: (): string => {
				const dir = voipStorageDir()
				try {
					if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
				} catch {}

				return dir
			}
		}

		const __d = (name: string, deps: string[], factory: Function): void => {
			this.#moduleRegistry.set(name, { deps, factory, exports: undefined })
		}

		const babelHelpers = {
			extends: Object.assign,
			inheritsLoose: (sub: BabelClass, sup: { prototype: object | null }): void => {
				sub.prototype = Object.create(sup.prototype)
				sub.prototype.constructor = sub
				sub.__proto__ = sup
			},
			objectWithoutPropertiesLoose: (
				source: Record<string, unknown> | null | undefined,
				excluded: string[]
			): Record<string, unknown> => {
				if (source == null) return {}
				const target: Record<string, unknown> = {}
				for (const key of Object.keys(source)) {
					if (excluded.indexOf(key) >= 0) continue
					target[key] = source[key]
				}

				return target
			},
			taggedTemplateLiteralLoose: (strings: TemplateStringsArray, raw?: string[]): TemplateStringsArray => {
				if (!raw) raw = strings.slice(0) as unknown as string[]
				;(strings as { raw: readonly string[] }).raw = raw
				return strings
			},
			wrapNativeSuper: <T>(Class: T): T => Class
		}

		const addRunDependency = (dep: string): void => {
			if (dep === 'loading-workers' && this.#workersLoadedCount >= PTHREAD_POOL_SIZE) {
				setImmediate(() => this.#removeRunDependencyCallback?.(dep))
			}
		}

		const removeRunDependency = (_dep: string): void => {}

		this.#removeRunDependencyCallback = removeRunDependency

		const webCrypto = {
			getRandomValues: <T extends ArrayBufferView>(arr: T): T => {
				if (!arr || !ArrayBuffer.isView(arr)) {
					throw new TypeError('crypto.getRandomValues expects a TypedArray')
				}

				const bytes = Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength)
				randomFillSync(bytes)
				return arr
			}
		}

		const selfObj: Record<string, unknown> = {
			__swData: { dynamic_data: { hsdp: {}, dynamic_modules: [] } },
			WhatsAppVoipWasmCallbacks: wasmCallbacks,
			WhatsAppVoipWasmWorkerCompatibleCallbacks: wasmCallbacks,
			crypto: webCrypto
		}
		selfObj.self = selfObj
		selfObj.window = selfObj
		selfObj.globalThis = selfObj

		const context = vm.createContext({
			self: selfObj,
			globalThis: selfObj,
			global: selfObj,
			window: selfObj,
			console,
			setTimeout,
			setInterval,
			clearTimeout,
			clearInterval,
			queueMicrotask,
			performance,
			babelHelpers,
			__d,
			require: this.#requireModule,
			addRunDependency,
			removeRunDependency,
			WebAssembly,
			SharedArrayBuffer,
			Atomics: this.#createAtomicsWrapper(memory),
			Int8Array,
			Uint8Array,
			Int16Array,
			Uint16Array,
			Int32Array,
			Uint32Array,
			Float32Array,
			Float64Array,
			BigInt64Array,
			BigUint64Array,
			ArrayBuffer,
			DataView,
			Error,
			TypeError,
			RangeError,
			Promise,
			Map,
			Set,
			WeakMap,
			WeakSet,
			Symbol,
			Object,
			Array,
			String,
			Number,
			Boolean,
			Math,
			Date,
			JSON,
			RegExp,
			Function,
			Proxy,
			Reflect,
			crypto: webCrypto,
			WhatsAppVoipWasmCallbacks: wasmCallbacks,
			WhatsAppVoipWasmWorkerCompatibleCallbacks: wasmCallbacks,
			navigator: {
				userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
				hardwareConcurrency: 4
			},
			process: undefined,
			document: { currentScript: null },
			location: { href: 'file:///wasm' },
			Worker: class {
				constructor() {}
				postMessage() {}
				terminate() {}
				addEventListener() {}
			},
			fetch: async () => {
				throw new Error('fetch not supported')
			},
			XMLHttpRequest: class {
				open() {}
				send() {}
				setRequestHeader() {}
			},
			Blob: class {
				constructor() {}
			},
			URL: { createObjectURL: () => 'blob:fake', revokeObjectURL: () => {} },
			Image: class {
				src = ''
				onload = null
				onerror = null
			},
			Audio: class {
				src = ''
				addEventListener() {}
			},
			__NODE_PTHREAD: {
				getUnusedWorker: (): NodeWorkerMessagePort | null => {
					if (this.#unusedWorkers.length === 0) return null
					const worker = this.#unusedWorkers.pop()!
					this.#runningWorkers.push(worker)
					return worker
				},
				returnWorkerToPool: (worker: NodeWorkerMessagePort): void => {
					const idx = this.#runningWorkers.indexOf(worker)
					if (idx >= 0) {
						this.#runningWorkers.splice(idx, 1)
						this.#unusedWorkers.push(worker)
					}
				},
				spawnThread: (params: { pthread_ptr: number; startRoutine: unknown; arg: unknown }): number => {
					const worker = this.#unusedWorkers.pop()
					if (!worker) return 6
					this.#runningWorkers.push(worker)
					this.#pthreads[params.pthread_ptr] = worker
					worker.pthread_ptr = params.pthread_ptr
					const pthreadTable = this.#instance?.PThread?.pthreads
					if (pthreadTable) pthreadTable[params.pthread_ptr] = worker
					worker.postMessage({
						cmd: 'run',
						start_routine: params.startRoutine,
						arg: params.arg,
						pthread_ptr: params.pthread_ptr
					})
					return 0
				},
				unusedWorkersCount: () => this.#unusedWorkers.length,
				runningWorkersCount: () => this.#runningWorkers.length
			},
			__IS_NODE_PTHREAD_ENV: true
		})

		context.self = context
		context.globalThis = context
		context.global = context
		context.window = context
		return context
	}

	#createAtomicsWrapper = (_memory: WebAssembly.Memory): typeof Atomics => {
		const atomicsWithWaitAsync = Atomics as AtomicsWithWaitAsync
		const atomicsWrapper = {
			add: Atomics.add.bind(Atomics),
			and: Atomics.and.bind(Atomics),
			compareExchange: Atomics.compareExchange.bind(Atomics),
			exchange: Atomics.exchange.bind(Atomics),
			isLockFree: Atomics.isLockFree.bind(Atomics),
			load: Atomics.load.bind(Atomics),
			or: Atomics.or.bind(Atomics),
			store: Atomics.store.bind(Atomics),
			sub: Atomics.sub.bind(Atomics),
			xor: Atomics.xor.bind(Atomics),
			notify: (typedArray: Int32Array, index: number, count?: number): number => {
				try {
					return Atomics.notify(typedArray, index, count)
				} catch (e: unknown) {
					const error = e as ErrorLike
					if (error?.message?.includes('futex_wake') || error?.message?.includes('main_browser_thread')) return 0
					throw e
				}
			},
			waitAsync: atomicsWithWaitAsync.waitAsync
				? atomicsWithWaitAsync.waitAsync.bind(Atomics)
				: (): { async: boolean; value: Promise<'ok'> } => ({ async: true, value: Promise.resolve('ok') }),
			wait: (
				typedArray: Int32Array,
				index: number,
				value: number,
				timeout?: number
			): 'ok' | 'not-equal' | 'timed-out' => {
				const currentValue = Atomics.load(typedArray, index)
				if (currentValue !== value) return 'not-equal'
				if (timeout !== undefined && timeout <= 0) return 'timed-out'
				return 'timed-out'
			},
			[Symbol.toStringTag]: 'Atomics'
		}
		return atomicsWrapper as unknown as typeof Atomics
	}
}

export default WasmEngine
