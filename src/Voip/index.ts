/**
 * VoIP module — WhatsApp voice calling for Node.js.
 *
 * Wraps WhatsApp Web's official VoIP WASM stack and routes signaling through
 * the fork's own socket. Public surface:
 *
 *   const client = new VoipClient({ authDir })
 *   await client.connect()
 *   const call = await client.call("12345678901", { audioSource: "./hi.mp3" })
 *
 * `@roamhq/wrtc` + `qrcode-terminal` are declared as OPTIONAL peer
 * dependencies so the published package doesn't force ~50MB of native WebRTC
 * bindings on users who never place a call. `ffmpeg` on PATH is also
 * required for MP3/WAV source decoding.
 *
 * The `whatsapp.wasm` / `loader.js` / `worker-modules.js` blobs in
 * `assets/wasm/` originate from WhatsApp Web's own VoIP module
 * (Meta-authored binaries).
 */
import type { Boom } from '@hapi/boom'
import { createHmac, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { resolve } from 'node:path'
import type { AbstractSocketClient } from '../Socket/Client/types'
import type { ILogger } from '../Utils/logger'
import type { BinaryNode } from '../WABinary/types'
import type { BaileysSocket } from './signaling/bridge.js'
import { SignalingBridge } from './signaling/index.js'
import { WasmEngine } from './wasm-engine/index.js'
import { AudioFeeder, PlaybackClock } from './audio-feeder.js'
import { makePcmResampler, type PcmResampler, remoteAudioOutputRate } from './audio-resample.js'
import { EncodedVideoFeeder } from './encoded-video-feeder.js'
import { LiveAudioBuffer } from './live-audio-buffer.js'
import { assertLocalMediaPath, derivePlaybackVideo, probeMediaFile } from './media-probe.js'
import { type RelayListUpdatePayload, RelayRtcTransport } from './relay-transport.js'
import { RelayRtcTransport as RelayUdpTransport } from './relay-udp-transport.js'
import { CallState, type VoipSdkConfig, type VoipSocketLike } from './types.js'
import { VideoFeeder } from './video-feeder.js'
import { portraitLandscapeI420, rotateI420 } from './video-transform.js'

export type {
	VoipSdkConfig,
	CallOptions,
	CallEvents,
	AudioConfig,
	VoipConnectionUpdate,
	PlaybackOptions,
	MediaCapabilities,
	VideoConfig,
	VideoFrame,
	ActiveCallHandle,
	IncomingCallHandle
} from './types.js'
export type { LiveAudioSource, LiveVideoSource, AudioInputFrame, VideoInputFrame, AcceptOptions } from './types.js'
export { CallState } from './types.js'

// Direct imports from our own InfiniteAPI codebase — the third-party
// version lazy-loaded `@whiskeysockets/baileys` as a peer dep. Inside the fork
// we ship as part of the same package, so static imports are cleaner and
// remove the runtime `import()` ceremony.
import makeWASocket from '../Socket/index'
import { DisconnectReason } from '../Types/index'
import { useMultiFileAuthState } from '../Utils/use-multi-file-auth-state'

const SHA256_LEN = 32

const loadBaileys = async () => ({
	default: makeWASocket,
	makeWASocket,
	useMultiFileAuthState,
	DisconnectReason
})

type BaileysModule = Awaited<ReturnType<typeof loadBaileys>>

/**
 * The socket the client drives at runtime. `VoipSdkConfig.socket` is typed as
 * the structural `VoipSocketLike`, but in practice it is what `makeWASocket()`
 * returns (see the note on `VoipSocketLike`): the signaling bridge also needs
 * the key store / signal repository, and the direct `CB:*` hooks go through
 * the underlying socket client.
 */
type VoipSocket = VoipSocketLike & BaileysSocket & { readonly ws?: AbstractSocketClient }

const toBareJid = (jid: string): string => {
	if (!jid) return jid
	const at = jid.indexOf('@')
	if (at < 0) return jid
	const user = jid.slice(0, at).split(':')[0]
	return `${user}@${jid.slice(at + 1)}`
}

const computeHkdf = (key: Uint8Array, salt: Uint8Array | null, info: Uint8Array, length: number): Uint8Array => {
	const effectiveSalt = salt && salt.length > 0 ? Buffer.from(salt) : Buffer.alloc(SHA256_LEN, 0)
	const prk = createHmac('sha256', effectiveSalt).update(key).digest()
	const blocks = Math.ceil(length / SHA256_LEN)
	const okm = Buffer.alloc(blocks * SHA256_LEN)
	let prev = Buffer.alloc(0)
	for (let i = 1; i <= blocks; i += 1) {
		prev = createHmac('sha256', prk)
			.update(prev)
			.update(info)
			.update(Buffer.from([i]))
			.digest()
		prev.copy(okm, (i - 1) * SHA256_LEN)
	}

	return new Uint8Array(okm.buffer, okm.byteOffset, length)
}

const computeHmacSha256 = (data: Uint8Array, key: Uint8Array): Uint8Array => {
	const result = createHmac('sha256', Buffer.from(key)).update(data).digest()
	return new Uint8Array(result.buffer, result.byteOffset, result.byteLength)
}

const isCallReceiptNode = (node: BinaryNode): boolean => {
	if (node?.tag !== 'receipt') return false
	const child = Array.isArray(node.content) ? node.content[0] : null
	return !!(child?.attrs?.['call-id'] || child?.attrs?.call_id)
}

/** A live or recently-ended call. */
export class ActiveCall extends EventEmitter {
	#state: CallState = CallState.Idle
	#endResolver!: (reason: string) => void
	readonly #endPromise: Promise<string>
	#endTimer: NodeJS.Timeout | null = null
	#ended = false
	#connected = false
	#endReason: string | null = null
	#durationMs: number
	#frameAt = -Infinity
	audioConfig: import('./types.js').AudioConfig | null = null
	playbackConfig: import('./types.js').AudioConfig | null = null
	_playback: import('./types.js').PlaybackOptions | null = null
	/** Source duration in seconds, set when the playback file was auto-probed. */
	playbackDuration: number | undefined = undefined

	get ended(): boolean {
		return this.#ended
	}
	get capabilities(): import('./types.js').MediaCapabilities {
		return this.engine.getCapabilities()
	}

	/** @internal mirrors the source path for the audio feeder */
	_audioSource = 'silence'

	/** @internal live audio source config when kind === 'live' */
	_liveAudioSource: import('./types.js').LiveAudioSource | null = null

	/** @internal peer configured the video stream (163/164): frames may pass */
	_videoReady = false

	/** @internal live video source config when kind === 'live' */
	_liveVideoSource: import('./types.js').LiveVideoSource | null = null

	/** @internal circular buffer for live audio uplink */
	#liveAudioBuffer: LiveAudioBuffer | null = null

	/** @internal whether the local camera is enabled */
	#videoEnabled = true

	/** @internal '0' portrait | '1' landscape, derived from the pushed frames. */
	#videoOrientation = '1'

	/** @internal — optional video stream configuration. When set, the engine
	 *  routes inbound video frames through `_emitVideoFrame` so the caller's
	 *  `'video-frame'` listener fires. */
	_videoConfig: import('./types.js').VideoConfig | null = null

	/** @internal — group/link callId for the call-creator field used by
	 *  `sendHeartbeat`. Populated by `_setGroupContext` when the call is a
	 *  group / call-link join. */
	_callCreator: string | null = null

	/** @internal — heartbeat timer used for group/link calls. Cleared on end. */
	#heartbeatTimer: NodeJS.Timeout | null = null
	/** @internal — bound socket reference for the heartbeat send. Set by
	 *  `_setGroupContext`. */
	#socketForHeartbeat: { sendHeartbeat?: (callId: string, callCreator: string) => Promise<void> } | null = null

	/** @internal — target peer for one-to-one video-state signaling. */
	#videoStateTo: string | null = null

	/** @internal — bound socket reference for video-state signaling. */
	#socketForVideoState: {
		sendVideoState?: (
			callId: string,
			callCreator: string,
			to: string,
			enabled: boolean,
			orientation?: string
		) => Promise<void>
	} | null = null

	constructor(
		public readonly callId: string,
		private readonly engine: WasmEngine,
		durationMs: number
	) {
		super()
		this.#endPromise = new Promise(res => {
			this.#endResolver = res
		})
		this.#durationMs = durationMs
	}

	/** @internal — mark this call as a group/link call and provide the
	 *  socket reference so the heartbeat loop can fire. Heartbeats start
	 *  automatically on `connected` and stop on `ended`. */
	_setGroupContext = (
		callCreator: string,
		sock: { sendHeartbeat?: (callId: string, callCreator: string) => Promise<void> }
	): void => {
		this._callCreator = callCreator
		this.#socketForHeartbeat = sock
	}

	/** @internal — wire the one-to-one peer that receives camera state updates. */
	_setVideoStateContext = (
		callCreator: string,
		to: string,
		sock: {
			sendVideoState?: (
				callId: string,
				callCreator: string,
				to: string,
				enabled: boolean,
				orientation?: string
			) => Promise<void>
		}
	): void => {
		this._callCreator = callCreator
		this.#videoStateTo = to
		this.#socketForVideoState = sock
	}

	/** @internal Playback/frames can set the announced orientation before connect. */
	_setVideoOrientation = (orientation: '0' | '1'): void => {
		this.#videoOrientation = orientation
	}

	get state(): CallState {
		return this.#state
	}

	end = (): void => this._endWithReason('hangup')

	/** @internal Preserve a local reason even if endCall synchronously emits Idle. */
	_endWithReason = (reason: string): void => {
		if (this.#ended) return
		this.#endReason = reason
		try {
			this.engine.endCall(0, true)
		} catch (error) {
			this._emitError(error instanceof Error ? error : new Error(String(error)))
		} finally {
			this._forceEnd(reason)
		}
	}

	/** @internal An absent Node 'error' listener must never crash the host. */
	_emitError = (error: Error): void => {
		if (this.listenerCount('error')) this.emit('error', error)
	}

	mute = (muted: boolean): void => {
		try {
			this.engine.setMute(muted)
		} catch {}
	}

	pushAudio = (frame: import('./types.js').AudioInputFrame): boolean => {
		if (!this.#liveAudioBuffer || this.#ended) return false
		return this.#liveAudioBuffer.push(frame)
	}

	/** @internal — called by VoipClient when the WASM engine starts audio capture in live mode */
	_startLiveAudio = (buffer: LiveAudioBuffer): void => {
		this.#liveAudioBuffer = buffer
		buffer.start()
	}

	/** @internal — called by VoipClient when audio capture stops */
	_stopLiveAudio = (): void => {
		this.#liveAudioBuffer?.stop()
		this.#liveAudioBuffer = null
	}

	pushVideo = (frame: import('./types.js').VideoInputFrame): boolean => {
		if (this.#ended || !this._liveVideoSource || !this.#videoEnabled) return false
		if (frame.format !== this._liveVideoSource.format || this.#state !== CallState.Active) return false
		// A frame pushed before the peer configures the video stream (163/164)
		// blocks synchronously inside the WASM encoder and freezes the whole
		// process: drop camera frames until the stream is ready.
		if (!this._videoReady) return false
		const maxFps = Math.min(30, Math.max(1, this._liveVideoSource.maxFps ?? 15))
		const now = performance.now()
		if (now - this.#frameAt < 1000 / maxFps) return false
		let outgoing = frame
		// `portrait: true` hands the raw camera frame to the engine: center-crop
		// 9:16, rotate 90° counter-clockwise, announce Rotate90 — the official
		// full-screen portrait pipeline. The transformed buffer is landscape, so
		// the orientation derivation below still announces '1' as validated.
		if (this._liveVideoSource.portrait && frame.format === 'i420' && frame.width > frame.height) {
			const transformed = portraitLandscapeI420(frame)
			outgoing = {
				...frame,
				data: Buffer.from(transformed.data),
				width: transformed.width,
				height: transformed.height,
				orientation: 90
			}
		}

		const accepted = this.engine.pushVideoFrame(outgoing, maxFps)
		if (accepted) {
			this.#frameAt = now
			// Camera orientation follows the actual frame (validated on device:
			// landscape webcam buffer announces '1' and the peer renders upright
			// with the frame enum Rotate90).
			const orientation = frame.width < frame.height ? '0' : '1'
			if (orientation !== this.#videoOrientation) {
				this.#videoOrientation = orientation
				this.setVideoEnabled(true)
			}
		}

		return accepted
	}

	setVideoEnabled = (enabled: boolean): void => {
		const changed = this.#videoEnabled !== enabled
		this.#videoEnabled = enabled
		if (this.#ended) return
		// Always announce: WhatsApp only starts the media path once the peer
		// receives an explicit `<video state=1>` after the call is answered.
		// `setVideoEnabled(true)` right after connect is not a "change", so a
		// change-only check would silence the initial announcement.
		if (!changed && !this.#connected) return

		const sock = this.#socketForVideoState
		const callCreator = this._callCreator
		const to = this.#videoStateTo
		if (!sock?.sendVideoState || !callCreator || !to) return

		void sock.sendVideoState(this.callId, callCreator, to, enabled, this.#videoOrientation).catch(() => {
			if (this.listenerCount('error') > 0) {
				this.emit('error', new Error(`video-state update failed for ${this.callId}`))
			}
		})
	}

	waitForEnd = (): Promise<string> => this.#endPromise

	/** @internal — called by VoipClient on WASM call-state change */
	_updateState = (state: number): void => {
		if (this.#ended || state === this.#state) return
		this.#state = state as CallState
		if (state === CallState.PreacceptReceived) this.emit('ringing')
		else if (state === CallState.Active && !this.#connected) {
			this.#connected = true
			if (this.#durationMs > 0) this.#endTimer = setTimeout(() => this._endWithReason('timeout'), this.#durationMs)
			// O stanza de vídeo precisa sair antes do primeiro frame: empurrar
			// frames antes pode bloquear o encoder WASM no playback.
			if (this._videoConfig || this._liveVideoSource || this._playback?.video) this.setVideoEnabled(true)
			this.emit('connected')
			if (this._playback) this.emit('playback-ready')
			// F2: start the per-call heartbeat loop once we have a working session
			// for group/link calls. WhatsApp Web sends one heartbeat every ~10s
			// while a multi-party call is active; without it the server treats
			// the participant as having timed out after ~30s.
			this.#maybeStartHeartbeat()
		} else if (state === CallState.Idle || state === CallState.Ending) {
			this._forceEnd(this.#endReason ?? 'remote_end')
		}
	}

	/** @internal */
	_emitAudio = (pcm: Float32Array): void => {
		if (!this.#ended) this.emit('audio', pcm)
	}

	/** @internal — surface a video frame to the consumer. The engine wraps
	 *  the raw H.264 NAL units from RTP (when `format === 'h264-raw'`) or
	 *  delivers an already-decoded YUV420P / RGBA buffer when the consumer
	 *  asked for decoding. */
	_emitVideoFrame = (frame: import('./types.js').VideoFrame): void => {
		if (!this._videoConfig || this.#ended || frame.format !== this._videoConfig.output) return
		// Phone frames arrive in raw sensor orientation and carry no rotation
		// metadata; rotate to upright for display. Counter-clockwise is the
		// validated direction; config or env can flip it for other sensors.
		const remote =
			this._videoConfig.remoteOrientation ??
			(process.env.CALL_REMOTE_ROTATE as 'cw' | 'ccw' | 'none' | undefined) ??
			'ccw'
		if (frame.format === 'yuv420' && (remote === 'cw' || remote === 'ccw') && frame.width && frame.height) {
			const rotated = rotateI420({ data: frame.data, width: frame.width, height: frame.height }, remote === 'cw')
			this.emit('video-frame', {
				...frame,
				data: Buffer.from(rotated.data),
				width: rotated.width,
				height: rotated.height
			})
			return
		}

		this.emit('video-frame', frame)
	}

	/** @internal */
	_forceEnd = (reason: string): void => {
		if (this.#ended) return
		this.#ended = true
		this.#state = CallState.Idle
		this.#endReason = this.#endReason ?? reason
		this._stopLiveAudio()
		if (this.#endTimer) {
			clearTimeout(this.#endTimer)
			this.#endTimer = null
		}

		if (this.#heartbeatTimer) {
			clearInterval(this.#heartbeatTimer)
			this.#heartbeatTimer = null
		}

		this.#endResolver(this.#endReason)
		this.emit('ended', this.#endReason)
	}

	/** @internal — start a 10s heartbeat loop. Idempotent (no-op if already
	 *  running, or if this isn't a group call, or if the socket doesn't
	 *  expose `sendHeartbeat`). */
	#maybeStartHeartbeat = (): void => {
		if (this.#heartbeatTimer) return
		if (!this._callCreator) return // not a group/link call
		if (!this.#socketForHeartbeat?.sendHeartbeat) return
		const sock = this.#socketForHeartbeat
		const callCreator = this._callCreator
		const callId = this.callId
		// Fire one immediately, then every 10s. WhatsApp Web's interval is
		// configured via the WASM (`heartbeat_interval_s`, default 30s in the
		// engine wrapper) — we pick 10s for safety against tight server timeouts
		// seen in practice on group calls.
		const fire = () => {
			sock.sendHeartbeat?.(callId, callCreator).catch(() => {
				// network blips. emit() on `error` in Node throws when there are no
				// listeners — guard so a flaky heartbeat doesn't crash the host.
				if (this.listenerCount('error') > 0) {
					this.emit('error', new Error(`heartbeat failed for ${callId}`))
				}
			})
		}

		fire()
		this.#heartbeatTimer = setInterval(fire, 10_000)
	}
}

/** Top-level client. Connects to WhatsApp and lets you place calls. */
export class VoipClient extends EventEmitter {
	readonly #config: VoipSdkConfig
	#engine: WasmEngine | null = null
	#relay: import('./types.js').RelayTransportLike | null = null
	#signaling: SignalingBridge | null = null
	#sock: VoipSocket | null = null
	#activeCall: ActiveCall | null = null
	#pendingAudioCaptureStart = false
	/** Playback waits for the peer's video-state handshake before first frame. */
	#mediaStartTimer: NodeJS.Timeout | null = null
	/** Peer confirmed the video stream (163/164); gates the first pushed frame. */
	#videoReady = false
	#videoStart: (() => void) | null = null
	#videoFallback: NodeJS.Timeout | null = null
	/** Callback type requested by the WASM video capture start. */
	#videoCaptureType: string | null = null
	#baileys: BaileysModule | null = null
	/** Tracks incoming call IDs we have already surfaced as `'incoming'` to dedupe
	 *  re-emits when the same `<call>` stanza is delivered with multiple children
	 *  (e.g. offer + transport in the same node). */
	#seenIncomingIds = new Set<string>()
	/** True when we created the underlying socket (standalone mode). Embedded
	 *  mode passes a socket in; we must NOT close it on disconnect because the
	 *  caller still needs it for messaging. */
	readonly #ownsSocket: boolean

	// Capture state populated when WASM negotiates audio params
	#capturePtr = 0
	#captureChunkBytes = 0
	#captureSampleRate = 16000
	#captureChannels = 1
	#captureFramesPerChunk = 320
	#feeder: AudioFeeder | null = null
	#videoFeeder: { start(): void; stop(): void } | null = null
	#captureStarted = false
	#operation = false
	#generation = 0
	#incomingListener: ((calls: import('./types.js').VoipIncomingCallEvent[]) => void) | null = null
	#connectionListener: ((update: { connection?: string }) => void) | null = null
	#audioConfig: import('./types.js').AudioConfig | null = null
	#playbackConfig: import('./types.js').AudioConfig | null = null
	#audioResampler: PcmResampler | null = null
	#mediaStarted = false

	get capabilities(): import('./types.js').MediaCapabilities & { playback: boolean } {
		return {
			...(this.#engine?.getCapabilities() ?? { videoInput: false, videoOutputFormats: [], acceptCall: false }),
			playback: !!this.#engine
		}
	}

	// Observability only: counters never contain media or secrets.
	readonly mediaStats = { captureChunks: 0, audioUpCalls: 0, videoUpCalls: 0, audioUpSamples: 0, videoUpFrames: 0 }

	getMediaStats = () => ({ ...this.mediaStats })

	#configureCall = (call: ActiveCall, opts: import('./types.js').AcceptOptions): void => {
		if (opts.playback && (opts.audioSource || opts.videoSource))
			throw new Error('playback cannot be combined with audioSource or videoSource')
		if (opts.playback && !opts.playback.source.trim()) throw new Error('playback.source must be a non-empty file path')
		// Media sources are local files only: a string carrying a protocol (http:,
		// lavfi:, concat:, ...) is an SSRF/file-read vector when the consumer lets
		// external input reach it. Silence is a value, not a path.
		if (opts.playback) assertLocalMediaPath(opts.playback.source)
		if (typeof opts.audioSource === 'string' && opts.audioSource !== 'silence') assertLocalMediaPath(opts.audioSource)
		const caps = this.capabilities
		if ((opts.videoSource || opts.playback?.video) && !caps.videoInput)
			throw new Error('Runtime does not support video input')
		if (
			opts.video &&
			(!caps.videoOutputFormats.includes(opts.video.output) || (opts.video.decoder && opts.video.decoder !== 'auto'))
		) {
			throw new Error(`Runtime does not support requested video output/decoder: ${opts.video.output}`)
		}

		if (opts.playback?.video) {
			const { width = 640, height = 360, fps = 15 } = opts.playback.video
			if (
				![width, height].every(v => Number.isInteger(v) && v > 0 && v <= 1920 && v % 2 === 0) ||
				!Number.isFinite(fps) ||
				fps < 1 ||
				fps > 30
			) {
				throw new Error('Playback video requires even dimensions <=1920 and fps between 1 and 30')
			}
		}

		call._playback = opts.playback ?? null
		if (opts.playback?.video) {
			// Playback validated on device with the portrait canvas announced.
			call._setVideoOrientation('0')
		}

		this.#videoReady = false
		this.#videoStart = null
		if (this.#videoFallback) {
			clearTimeout(this.#videoFallback)
			this.#videoFallback = null
		}

		const source = opts.playback?.source ?? opts.audioSource ?? 'silence'
		call._audioSource = typeof source === 'string' ? source : 'live'
		call._liveAudioSource = typeof source === 'string' ? null : { ...source }
		call._liveVideoSource = opts.videoSource ? { ...opts.videoSource } : null
		call._videoConfig =
			opts.video ??
			(opts.playback?.video
				? {
						output: 'yuv420',
						maxFps: opts.playback.video.fps ?? 15
					}
				: null)
		call.audioConfig = this.#audioConfig ? { ...this.#audioConfig } : null
		call.playbackConfig = this.#playbackConfig ? { ...this.#playbackConfig } : null
	}

	constructor(config: VoipSdkConfig) {
		super()
		if (!config.authDir && !config.socket) {
			throw new Error('VoipSdkConfig: must provide either `authDir` (standalone) or `socket` (embedded).')
		}

		if (config.authDir && config.socket) {
			throw new Error('VoipSdkConfig: `authDir` and `socket` are mutually exclusive — pass one only.')
		}

		this.#config = config
		this.#ownsSocket = !config.socket
	}

	/**
	 * @internal — wire common call lifecycle: clear `#activeCall` when this
	 * call ends, and free its incoming-id dedupe slot. Idempotent: safe even
	 * if the call was already torn down before the listener fires.
	 */
	#attachCallLifecycle = (call: ActiveCall, incomingId?: string): void => {
		call.once('ended', () => {
			if (process.env.CALL_TRACE === '1')
				process.stderr.write(`[call-trace] media-stats=${JSON.stringify(this.mediaStats)}
`)
			if (this.#activeCall === call) {
				this.#handleAudioCaptureStop()
				this.#engine?.setOnVideoFrameCallback(null)
				this.#activeCall = null
			}

			if (incomingId) this.#seenIncomingIds.delete(incomingId)
		})
	}

	#activateCall = (call: ActiveCall, incomingId?: string): void => {
		this.#activeCall = call
		this.#attachCallLifecycle(call, incomingId)
		call.on('connected', () => {
			if ((call._liveAudioSource || call._playback) && !this.#capturePtr) {
				this.#handleAudioCaptureInit({ sampleRate: 16000, channels: 1, bitsPerSample: 32, framesPerChunk: 320 })
			}

			// Playback frames are ready immediately; give the `<video state=1>`
			// stanza a small head start so the WASM encoder has a live stream.
			if (call._playback?.video) {
				if (this.#mediaStartTimer) clearTimeout(this.#mediaStartTimer)
				this.#mediaStartTimer = setTimeout(() => {
					this.#mediaStartTimer = null
					this.#handleAudioCaptureStart()
				}, 750)
			} else {
				this.#handleAudioCaptureStart()
			}
		})
		this.#engine?.setOnVideoFrameCallback(call._videoConfig ? frame => call._emitVideoFrame(frame) : null)
		if (this.#pendingAudioCaptureStart) {
			this.#pendingAudioCaptureStart = false
			this.#handleAudioCaptureStart()
		}
	}

	/**
	 * Connect to WhatsApp and bring up the WASM VoIP stack.
	 *
	 * Two modes:
	 *  - **Embedded** (`config.socket` provided): skips auth/QR; reuses the
	 *    caller's socket. Returns once the WASM engine is up.
	 *  - **Standalone** (`config.authDir` provided): creates its own Baileys
	 *    socket, emits `connection.update` with the QR, and waits for connection.
	 */
	#connectPromise: Promise<void> | null = null

	/** Idempotent: concurrent or repeated calls share one boot. */
	connect = async (): Promise<void> => {
		if (this.#connectPromise) return this.#connectPromise
		this.#connectPromise = (async () => {
			await this.#connectInternal()
		})()
		try {
			await this.#connectPromise
		} catch (error) {
			this.#connectPromise = null
			throw error
		}
	}

	#connectInternal = async (): Promise<void> => {
		// Embedded mode: socket already provided by the caller. Skip the
		// auth/QR ceremony and go straight to wiring the WASM stack.
		if (this.#config.socket) {
			this.#sock = this.#config.socket as VoipSocket
			await this.#initEngineWithSocket()
			this.#wireIncomingCallListener()
			return
		}

		this.#baileys = await loadBaileys()
		const { useMultiFileAuthState, default: makeWASocket, DisconnectReason } = this.#baileys
		const makeSocket = makeWASocket ?? this.#baileys.makeWASocket ?? this.#baileys

		// `authDir` is required in standalone mode — the constructor guard above
		// already rejected configs that have neither `authDir` nor `socket`, so
		// by the time we get here the non-null assertion is sound.
		const authDir = resolve(this.#config.authDir!)
		const { state, saveCreds } = await useMultiFileAuthState(authDir)

		const silentLogger: ILogger & { fatal: () => void } = {
			level: 'silent',
			child: () => silentLogger,
			trace: () => {},
			debug: () => {},
			info: () => {},
			warn: () => {},
			error: () => {},
			fatal: () => {}
		}

		const createSocket = () =>
			makeSocket({
				auth: state,
				emitOwnEvents: true,
				logger: silentLogger
			})

		// Connect with auto-reconnect on the post-QR 515 stream-error path.
		await new Promise<void>((resolveOpen, rejectOpen) => {
			let opened = false
			let retries = 0
			const maxRetries = 5
			// No process-wide uncaughtException listener: any listener stops Node
			// from crashing on the host's own exceptions (audit G-04). The 515
			// restart arrives as connection.update close (socket end() with
			// restartRequired) and is retried below.
			const connectSocket = () => {
				const sock = createSocket()
				this.#sock = sock as VoipSocket
				sock.ev.on('creds.update', saveCreds)

				sock.ev.on('connection.update', update => {
					const connection = update.connection
					const lastDisconnect = update.lastDisconnect
					const statusCode = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode
					const publicUpdate = {
						...update,
						lastDisconnect: lastDisconnect ? { ...lastDisconnect } : lastDisconnect
					}

					if (update.qr) {
						console.log('[BAILEYS] QR generated; consume VoipClient connection.update in the application UI')
					}

					if (connection === 'open') {
						opened = true
						resolveOpen()
					} else if (connection === 'close' && !opened) {
						const shouldReconnect = statusCode === 515 || statusCode === DisconnectReason?.restartRequired
						if (shouldReconnect && retries < maxRetries) {
							retries += 1
							setTimeout(connectSocket, 1000)
						} else {
							rejectOpen(lastDisconnect?.error ?? new Error('socket closed before open'))
						}
					}

					// Lifecycle decisions above use immutable snapshots. Application
					// listeners receive a copy and cannot alter reconnect/open handling.
					this.emit('connection.update', publicUpdate)
				})
			}

			connectSocket()
		})

		await this.#initEngineWithSocket()
		this.#wireIncomingCallListener()
	}

	/**
	 * Spin up the WASM engine + RTP transport + signaling bridge against the
	 * already-attached `this.#sock`. Extracted from the original `connect()`
	 * body so it can be reused by the embedded-mode path (which skips the
	 * QR/auth ceremony and goes straight here).
	 */
	#initEngineWithSocket = async (): Promise<void> => {
		this.#signaling = new SignalingBridge({
			sock: this.#sock!,
			onError: (error, callId) => {
				const call = this.#activeCall
				if (call?.callId !== callId) return
				call._emitError(error)
				call._endWithReason('signaling_error')
			}
		})
		await this.#signaling.init()

		// Native clients send the WASM's datagrams straight to the relay over
		// UDP. The WebRTC DataChannel was only a browser workaround and never
		// carried media here, so UDP is the default (CALL_RELAY_TRANSPORT=webrtc
		// keeps the old path).
		const transportClass = process.env.CALL_RELAY_TRANSPORT === 'webrtc' ? RelayRtcTransport : RelayUdpTransport
		this.#relay = new transportClass({
			onTransportMessage: (data, ip, port) => this.#engine?.handleOnTransportMessage(data, ip, port),
			onIceRtt: (rttMs, ip, port) => this.#engine?.updateIceRtt(rttMs, ip, port),
			onError: (error: Error) => this.#activeCall?._emitError(error)
		})

		this.#engine = new WasmEngine({
			callbacks: {
				onSignalingXmpp: (peerJid, callId, xmlPayload) => this.#signaling!.sendSignaling(peerJid, callId, xmlPayload),
				onCallEvent: (eventType, eventData) => this.#handleCallEvent(eventType, eventData),
				sendDataToRelay: (data, ip, port) => this.#relay!.send(data, ip, port),
				onAudioCaptureInit: config => {
					if (process.env.CALL_TRACE === '1')
						process.stderr.write(
							`[call-trace] capture-init ${config.sampleRate}/${config.channels}/${config.framesPerChunk}\n`
						)
					this.#handleAudioCaptureInit(config)
				},
				onAudioCaptureStart: () => {
					if (process.env.CALL_TRACE === '1') process.stderr.write('[call-trace] capture-start\n')
					this.#handleAudioCaptureStart()
				},
				onAudioCaptureStop: () => {
					if (process.env.CALL_TRACE === '1') process.stderr.write('[call-trace] capture-stop\n')
					this.#handleAudioCaptureStop()
				},
				onVideoCaptureStart: config => {
					if (process.env.CALL_TRACE === '1')
						process.stderr.write(`[call-trace] video-capture-start ${JSON.stringify(config ?? null).slice(0, 400)}\n`)
					const type = (config as { onVideoDataFnType?: string } | undefined)?.onVideoDataFnType
					if (type) this.#videoCaptureType = type
				},
				onVideoCaptureStop: () => {
					if (process.env.CALL_TRACE === '1') process.stderr.write('[call-trace] video-capture-stop\n')
				},
				onAudioPlaybackInit: config => {
					this.#playbackConfig = { ...config }
					// Deliver remote audio at the browser-ready rate so consumers and
					// gateways never juggle sample-rate conversion themselves.
					const outputRate = remoteAudioOutputRate(config.sampleRate)
					this.#audioResampler =
						outputRate === config.sampleRate ? null : makePcmResampler(config.sampleRate, outputRate)
					const publicConfig = { ...config, sampleRate: outputRate }
					if (this.#activeCall) {
						this.#activeCall.playbackConfig = publicConfig
						this.#activeCall.emit('audio-config', publicConfig)
					}
				},
				onAudioPlaybackData: audioData => {
					const pcm = this.#audioResampler ? this.#audioResampler(audioData) : audioData
					this.#activeCall?._emitAudio(pcm)
				},
				cryptoHkdf: computeHkdf,
				hmacSha256: computeHmacSha256
			}
		})

		await this.#engine.initialize()
		this.#signaling.attachEngine(this.#engine)

		const selfPnJid = this.#sock!.authState.creds.me?.id
		const selfLidJid = this.#sock!.authState.creds.me?.lid
		// `creds.me` is populated once the socket is authenticated, which both
		// connect paths guarantee before reaching this point.
		this.#engine.initVoipStack(selfPnJid!, toBareJid(selfPnJid!), selfLidJid!)
		await this.#engine.waitForVoipStackReady()
		try {
			this.#engine.updateNetworkMedium(2, 0)
		} catch {}

		// Direct binary-node hooks used for incoming stanza processing. In embedded
		// mode the socket exposes `.ws` (the underlying ws.WebSocket); in standalone
		// mode it's the socket the client just built. Both expose the same handle.
		// Refs are stored so `disconnect()` can detach them — otherwise a stanza
		// arriving after teardown would run against `#engine = null`.
		if (this.#sock!.ws?.on) {
			this.#cbCallHandler = (node: BinaryNode) => {
				this.#signaling?.processIncomingCall(node, this.#engine!, this.#activeCall?.callId ?? '')
			}

			this.#cbReceiptHandler = (node: BinaryNode) => {
				if (!isCallReceiptNode(node)) return
				this.#signaling?.processIncomingReceipt(node, this.#engine!, this.#activeCall?.callId ?? '')
			}

			this.#sock!.ws.on('CB:call', this.#cbCallHandler)
			this.#sock!.ws.on('CB:receipt', this.#cbReceiptHandler)
		}
	}

	#cbCallHandler: ((node: BinaryNode) => void) | null = null
	#cbReceiptHandler: ((node: BinaryNode) => void) | null = null

	/**
	 * Subscribe to the socket's `'call'` event. When an offer arrives that we
	 * haven't already surfaced (dedupe by call-id), construct an
	 * `IncomingCallHandle` and emit `'incoming'` so the caller can
	 * `accept()` / `reject()`.
	 *
	 * Other call statuses (`terminate`, `transport`, `relaylatency`, etc.)
	 * are forwarded into the engine via the SignalingBridge — this listener
	 * only cares about the `offer` first-touch.
	 */
	#wireIncomingCallListener = (): void => {
		if (!this.#sock?.ev?.on) return
		if (this.#incomingListener) return
		this.#connectionListener = update => {
			if (update.connection === 'close') this.#activeCall?._forceEnd('disconnect')
		}

		this.#sock.ev.on('connection.update', this.#connectionListener)
		this.#incomingListener = calls => {
			for (const call of calls) {
				if (call?.status === 'terminate' || call?.status === 'reject' || call?.status === 'timeout') {
					if (this.#activeCall?.callId === call.id)
						this.#activeCall._forceEnd(
							call.status === 'reject' ? 'rejected' : call.status === 'timeout' ? 'timeout' : 'remote_end'
						)
					this.#seenIncomingIds.delete(call.id)
					continue
				}

				if (call?.status !== 'offer') continue
				const callId = String(call.id ?? '')
				if (!callId || this.#seenIncomingIds.has(callId)) continue
				this.#seenIncomingIds.add(callId)
				const incoming = this.#makeIncomingHandle(call)
				this.emit('incoming', incoming)
			}
		}

		this.#sock.ev.on('call', this.#incomingListener)
	}

	/**
	 * Build an `IncomingCallHandle` for an `'offer'` event from the socket.
	 * `accept()` performs the signaling stanza + sets up the active call;
	 * `reject()` just sends the rejection signaling and removes the dedupe
	 * marker so a re-offer with the same id can be surfaced again.
	 */
	#makeIncomingHandle = (call: Record<string, unknown>): import('./types.js').IncomingCallHandle => {
		const self = this
		const callId = String(call.id ?? '')
		const from = String(call.from ?? '')
		const fromPn = (call.callerPn as string | undefined) ?? undefined
		const isVideo = !!call.isVideo
		const isGroup = !!call.isGroup
		const arrivedAt = call.date instanceof Date ? call.date : new Date()
		const generation = this.#generation
		let handled = false

		return {
			callId,
			from,
			fromPn,
			isVideo,
			isGroup,
			arrivedAt,
			accept: async opts => {
				if (handled || generation !== self.#generation || !self.#seenIncomingIds.has(callId))
					throw new Error('Incoming call is no longer available')
				if (!self.#engine || !self.#sock) throw new Error('Not connected')
				if (self.#operation || self.#activeCall) throw new Error('A call is already active or being prepared')
				if (!self.capabilities.acceptCall) throw new Error('Runtime does not support accepting calls')
				self.#operation = true
				let active: ActiveCall | null = null
				try {
					active = new ActiveCall(callId, self.#engine, opts?.durationMs ?? 0)
					self.#configureCall(active, opts ?? {})
					if (isGroup) active._setGroupContext(from, self.#sock)
					active._setVideoStateContext(from, from, self.#sock)
					self.#activateCall(active, callId)
					handled = true
					await self.#sock.preacceptCall(callId, from, isVideo)
					if (active.ended || generation !== self.#generation) throw new Error('Call ended while accepting')
					// Engine emits the accept stanza and opens the actual media path.
					// Do not also send socket.acceptCall: that duplicates the accept.
					self.#engine.acceptCall(true, !!(opts?.videoSource || opts?.playback?.video))
					return active as import('./types.js').ActiveCallHandle
				} catch (error) {
					active?._forceEnd('setup_error')
					throw error
				} finally {
					self.#operation = false
				}
			},
			reject: async reason => {
				if (handled || generation !== self.#generation || !self.#seenIncomingIds.has(callId))
					throw new Error('Incoming call is no longer available')
				handled = true
				if (!self.#sock?.rejectCall) {
					throw new Error('Socket does not expose rejectCall — is the fork’s call signaling wired up?')
				}

				await self.#sock.rejectCall(callId, from)
				// Allow a re-offer with the same id to surface again (the server
				// sometimes redelivers an offer when the recipient ignored the
				// first attempt).
				self.#seenIncomingIds.delete(callId)
				if (reason) {
					// Surface as an `ended` event semantically — useful for logging.
					self.emit('rejected', { callId, reason })
				}
			}
		}
	}

	/**
	 * Place an outbound voice (or video) call.
	 *
	 * Pass `opts.video` to receive the remote peer's video frames via the
	 * `'video-frame'` event on the returned `ActiveCall`. See `VideoConfig`
	 * for the available output formats. Omitting `opts.video` means the call
	 * is treated as voice-only (matching the SheIITear baseline).
	 */
	call = async (phoneNumber: string, opts: import('./types.js').CallOptions = {}): Promise<ActiveCall> => {
		if (!this.#engine || !this.#signaling) throw new Error('Not connected. Call connect() first.')
		if (this.#activeCall || this.#operation) throw new Error('call_already_active')
		this.#operation = true
		const engine = this.#engine
		const signaling = this.#signaling
		const generation = this.#generation
		let active: ActiveCall | null = null
		try {
			const destination = phoneNumber.trim()
			if (!/^(?:\+?\d{8,15}|\d{5,20}@(s\.whatsapp\.net|lid|hosted\.lid))$/.test(destination))
				throw new Error('invalid_call_destination')
			const targetNumber = destination.split('@')[0]!.replace(/^\+/, '')
			const isLidDestination = destination.endsWith('@lid') || destination.endsWith('@hosted.lid')
			const targetPnJid = isLidDestination ? '' : `${targetNumber}@s.whatsapp.net`
			const durationMs = opts.durationMs ?? (opts.playback ? 0 : 120_000)
			if (!Number.isFinite(durationMs) || durationMs < 0) throw new Error('invalid_call_duration')
			// The application hands over a file path; the geometry, orientation
			// and audio requirements are probed here so the media contract stays
			// inside the engine. Explicit `video` keeps precedence.
			let probedDuration: number | undefined
			if (opts.playback && !opts.playback.video) {
				const probed = await probeMediaFile(opts.playback.source)
				if (probed.video) {
					if (!probed.audio) throw new Error('playback_video_requires_audio')
					opts = { ...opts, playback: { ...opts.playback, video: derivePlaybackVideo(probed.video) } }
				} else if (!probed.audio) {
					throw new Error('playback_missing_audio')
				}

				probedDuration = probed.duration
			}

			active = new ActiveCall(('00' + randomBytes(16).toString('hex').slice(2)).toUpperCase(), engine, durationMs)
			if (probedDuration !== undefined) active.playbackDuration = probedDuration
			this.#configureCall(active, opts)
			const peerLid = isLidDestination ? destination : await signaling.resolveLid(targetPnJid)
			// A restarted session may not have the PN→LID map yet; calling the PN
			// directly still works and avoids blocking the outbox on USync.
			const peerJid = peerLid || targetPnJid
			const isLidCall = Boolean(peerLid) || destination.endsWith('@lid')

			// Dialing latency matters: the phone must ring promptly. Presence,
			// device discovery, sessions and the TC token run concurrently and the
			// fixed waits were removed; ordering is preserved by the token coming
			// last for the offer payload.
			const presence = Promise.all(
				[targetPnJid, peerJid].map(jid => this.#sock!.presenceSubscribe(jid).catch(() => {}))
			)
			const discovery = this.#signaling
				.discoverPeerDevices(peerJid)
				.then(jids => (jids.length ? jids : [toBareJid(peerJid)]))
			const [, peerDeviceJids] = await Promise.all([presence, discovery])
			const deviceList = peerDeviceJids
			const sessions = this.#signaling.ensureSessionsForPeers(deviceList)
			const tcToken = await Promise.all([sessions, this.#signaling.ensureTcToken(peerJid, targetPnJid)]).then(
				([, token]) => token
			)

			if (generation !== this.#generation || this.#engine !== engine) throw new Error('call_session_changed')
			const call = active
			const callId = call.callId
			const selfJid = this.#sock!.authState.creds.me?.lid || this.#sock!.authState.creds.me?.id
			if (selfJid) call._setVideoStateContext(selfJid, peerJid, this.#sock!)
			this.#activateCall(call)

			// F3: surface video config so the call's `'video-frame'` listener gets
			// engaged when the WASM delivers a frame. `isVideo` on `startCall` tells
			// the engine to negotiate the video codec (H.264/H.265/AV1) with the peer.
			if (opts.video) {
				call._videoConfig = opts.video
				// Bridge engine → call: install the frame callback so frames the
				// engine pulls off the wire reach `_emitVideoFrame`.
				this.#engine.setOnVideoFrameCallback(frame => call._emitVideoFrame(frame))
			}

			try {
				this.#engine.startCall({
					peerJid,
					peerPn: targetPnJid || peerJid,
					peerList: deviceList,
					callId,
					isVideo: Boolean(opts.video || opts.videoSource || opts.playback?.video),
					isLidCall,
					isFromDialer: false,
					extraData: tcToken
				})
			} catch (err) {
				call._forceEnd('setup_error')
				throw err
			}

			return call
		} catch (error) {
			active?._forceEnd('setup_error')
			throw error
		} finally {
			this.#operation = false
		}
	}

	// ─── F2 — Group / Call-link orchestration ──────────────────────────────────
	//
	// Signaling for create / query / join + heartbeat / participant tracking is
	// already wired into the fork's socket via PR #245 (`createCallLink`,
	// `joinCallLink`, `queryCallLink`, `sendHeartbeat`, `extractParticipants`).
	// These wrappers just expose them as ergonomic `VoipClient` methods AND
	// start a per-call heartbeat loop once the call reaches the `Active` state.
	//
	// What's NOT covered here: the multi-party AUDIO ROUTING that mixes uplinks
	// from N participants downstream to each of them lives inside the WASM
	// binary itself (`whatsapp.wasm`). The bundled engine wrapper exposes
	// `startCall` for 1:1 — group-call init requires the WASM-side
	// `WAWebVoipGroupCallFromChat` / `WAWebVoipGroupCallFromWids` entrypoint
	// we identified via CDP. Surfacing those goes in a follow-up PR once the
	// WASM bindings are extended; today's wrappers below give consumers the
	// signaling path so they can at least RECEIVE / dial into a group call.

	/**
	 * Create a new call link. Returns the token + the `https://call.whatsapp.com/...`
	 * URL the recipient can use to join.
	 *
	 * Delegates to the fork's socket-level `createCallLink` (shipped in
	 * PR #245). Throws if the embedded socket doesn't expose it.
	 */
	createLink = async (media: 'voice' | 'video' = 'voice'): Promise<{ token: string; url: string }> => {
		if (!this.#sock?.createCallLink) {
			throw new Error('Socket does not expose createCallLink — is the fork’s call signaling wired up?')
		}

		return this.#sock.createCallLink(media === 'video' ? 'video' : 'audio')
	}

	/**
	 * Query an existing call link's metadata (creator, current participants,
	 * media type, etc.) without joining.
	 */
	queryLink = async (token: string, media: 'voice' | 'video' = 'voice'): Promise<unknown> => {
		if (!this.#sock?.queryCallLink) {
			throw new Error('Socket does not expose queryCallLink')
		}

		return this.#sock.queryCallLink(token, media === 'video' ? 'video' : 'audio')
	}

	/**
	 * Join an existing call link. Returns immediately after the signaling
	 * round-trip — the call lifecycle then flows through `'incoming'` /
	 * `ActiveCall` events the same way a regular call does.
	 *
	 * Future-work note: the WASM engine still needs `startGroupCall(...)`
	 * (or equivalent) to be wired for the inbound audio mixer to engage.
	 * For now this primes the signaling side and emits a `'group-joined'`
	 * event so the caller knows the join succeeded at the protocol layer.
	 */
	joinLink = async (token: string, media: 'voice' | 'video' = 'voice'): Promise<{ token: string }> => {
		if (!this.#sock?.joinCallLink) {
			throw new Error('Socket does not expose joinCallLink')
		}

		await this.#sock.joinCallLink(token, media === 'video' ? 'video' : 'audio')
		this.emit('group-joined', { token })
		return { token }
	}

	/**
	 * Send a manual heartbeat for an active group/link call. Most consumers
	 * won't need this — `ActiveCall` runs an internal heartbeat loop once
	 * the call enters the `Active` state. Exposed for advanced cases (manual
	 * keep-alive on stale sessions, debugging the protocol, etc.).
	 */
	sendHeartbeat = async (callId: string, callCreator: string): Promise<void> => {
		if (!this.#sock?.sendHeartbeat) {
			throw new Error('Socket does not expose sendHeartbeat')
		}

		await this.#sock.sendHeartbeat(callId, callCreator)
	}

	/**
	 * Place an outbound GROUP call to a list of participants.
	 *
	 * Drives `wasm-engine.startGroupCall` which mirrors WhatsApp Web's
	 * `WAWebVoipStartCall.startWAWebVoipGroupCallFromWids` — extracted via
	 * CDP for reference; not bundled. The engine picks between the
	 * dedicated `startGroupCall` WASM binding (when present) and the
	 * generic `startVoipCall` with an N-element peer list (the path
	 * WA Web itself falls back to). See the JSDoc on
	 * `WasmEngine.startGroupCall` for the routing details.
	 *
	 * Participants should be passed as LID-form JIDs (`<number>@lid`) when
	 * possible — that's what the WASM SFU bring-up expects. Bare phone
	 * numbers are resolved by the signaling layer the same way `call()` does.
	 *
	 * `opts.video` opts into video frame delivery on the returned
	 * `ActiveCall` (same shape as 1:1 `call()`).
	 */
	groupCall = async (
		participants: string[],
		opts: {
			audioSource?: string | import('./types.js').LiveAudioSource
			videoSource?: import('./types.js').LiveVideoSource
			durationMs?: number
			video?: import('./types.js').VideoConfig
			linkToken?: string
		} = {}
	): Promise<ActiveCall> => {
		if (!this.#engine || !this.#signaling) throw new Error('Not connected. Call connect() first.')
		if (this.#activeCall || this.#operation) throw new Error('call_already_active')
		if (!participants.length) throw new Error('groupCall: at least one participant is required')
		this.#operation = true
		try {
			const normalizedParticipants = participants.map(value => value.trim()).filter(Boolean)
			if (
				normalizedParticipants.length !== participants.length ||
				new Set(normalizedParticipants).size !== normalizedParticipants.length
			) {
				throw new Error('groupCall: participants must be non-empty and unique')
			}

			if (typeof opts.audioSource === 'string' && opts.audioSource !== 'silence') assertLocalMediaPath(opts.audioSource)

			const groupEngine = this.#engine
			const groupGeneration = this.#generation
			const resolved: string[] = []
			for (const p of normalizedParticipants) {
				// Both `@lid` and `@hosted.lid` are already resolved — only bare
				// phone numbers need the LID lookup. The earlier `endsWith('@lid')`
				// missed hosted-LID accounts (device 99) and tried to re-resolve
				// them as if they were PNs.
				if (p.endsWith('@lid') || p.endsWith('@hosted.lid')) {
					resolved.push(p)
				} else if (p.endsWith('@s.whatsapp.net')) {
					const lid = await this.#signaling.resolveLid(p)
					resolved.push(lid || p)
				} else {
					const digits = p.replace(/\D/g, '')
					const pnJid = `${digits}@s.whatsapp.net`
					const lid = await this.#signaling.resolveLid(pnJid)
					resolved.push(lid || pnJid)
				}
			}

			if (groupGeneration !== this.#generation || groupEngine !== this.#engine) throw new Error('call_session_changed')
			const callId = ('00' + randomBytes(16).toString('hex').slice(2)).toUpperCase()
			const durationMs = opts.durationMs ?? 0
			if (!Number.isFinite(durationMs) || durationMs < 0) throw new Error('invalid_call_duration')
			const audioSource = opts.audioSource ?? 'silence'
			const active = new ActiveCall(callId, groupEngine, durationMs)
			if (typeof audioSource === 'string') active._audioSource = audioSource
			else {
				active._audioSource = 'live'
				active._liveAudioSource = audioSource
			}

			if (opts.videoSource) active._liveVideoSource = opts.videoSource
			if (opts.video) active._videoConfig = opts.video
			// Group calls always run the heartbeat loop. The call creator for the
			// heartbeat is OUR own JID (we're the originator).
			const selfJid = this.#sock!.authState.creds.me?.lid || this.#sock!.authState.creds.me?.id
			if (selfJid) active._setGroupContext(selfJid, this.#sock!)
			this.#activateCall(active)

			// Hook the video frame stream into the active call (if opted-in).
			if (opts.video) {
				this.#engine.setOnVideoFrameCallback(frame => active._emitVideoFrame(frame))
			}

			try {
				this.#engine.startGroupCall({
					callId,
					participants: resolved,
					isVideo: Boolean(opts.video || opts.videoSource),
					callCreator: selfJid,
					linkToken: opts.linkToken
				})
			} catch (err) {
				active._forceEnd('setup_error')
				this.#engine.setOnVideoFrameCallback(null)
				throw err
			}

			return active
		} finally {
			this.#operation = false
		}
	}

	/** Tear down the WhatsApp socket and release resources. */
	disconnect = (): void => {
		this.#connectPromise = null
		this.detachNow()
		this.destroyEngine()
	}

	/** Detach socket hooks and the signaling bridge immediately, leaving the
	 * WASM engine alive for its encoder drain. Pair with `destroyEngine()` after
	 * the grace period — see ManagedVoipClient's retirement. */
	detachNow = (): void => {
		this.#generation++
		if (this.#incomingListener) this.#sock?.ev?.off?.('call', this.#incomingListener)
		if (this.#connectionListener) this.#sock?.ev?.off?.('connection.update', this.#connectionListener)
		this.#incomingListener = null
		this.#connectionListener = null
		this.#pendingAudioCaptureStart = false
		this.#activeCall?._forceEnd('disconnect')
		this.#activeCall = null
		// Detach the direct ws CB hooks BEFORE we null out the engine —
		// otherwise a stanza in flight when destroy() lands could invoke
		// the handler against a torn-down engine and throw into the host
		// process. We captured the refs at attach time so `removeListener`
		// targets the exact closure (a fresh arrow would not match).
		const ws = this.#sock?.ws
		const off = ws?.off ?? ws?.removeListener
		if (off) {
			if (this.#cbCallHandler) off.call(ws, 'CB:call', this.#cbCallHandler)
			if (this.#cbReceiptHandler) off.call(ws, 'CB:receipt', this.#cbReceiptHandler)
		}

		this.#cbCallHandler = null
		this.#cbReceiptHandler = null
		void this.#relay?.closeAll()
		this.#signaling?.dispose()
		this.#signaling = null
		// Only close the socket if we created it. In embedded mode the caller
		// still needs it for messaging after the VoIP teardown.
		if (this.#ownsSocket) this.#sock?.end?.()
		this.#sock = null
	}

	/** Destroy the WASM engine (all workers). Safe to call after detachNow(). */
	destroyEngine = (): void => {
		this.#engine?.destroy()
		this.#engine = null
		this.#capturePtr = 0
	}

	// ─── private ──────────────────────────────────────────────────────────────

	#handleCallEvent = (eventType: number, eventData?: string): void => {
		if (process.env.CALL_TRACE === '1') {
			const limit = eventType === 71 || eventType === 16 ? 20000 : 300
			const printable = (eventData ?? '')
				.replace(/"relay_key":"[^"]*"/g, '"relay_key":"[redacted]"')
				.replace(/"relay_tokens":\[[^\]]*\]/g, '"relay_tokens":"[redacted]"')
				.replace(/"auth_tokens":\[[^\]]*\]/g, '"auth_tokens":"[redacted]"')
			process.stderr.write(`[call-trace] event=${eventType} data=${printable.slice(0, limit)}\n`)
		}

		if (eventType === 38) {
			// The engine's own end-of-call report: further endCall would be a second
			// terminate into a drained engine.
			this.#engine?.markEnded?.()
		}

		if (eventType === 16 && eventData) {
			try {
				const parsed = JSON.parse(eventData)
				const info = parsed.call_info ?? parsed.callInfo ?? {}
				const callState = Number(info.call_state ?? info.callState ?? 0)
				if (process.env.CALL_TRACE === '1') process.stderr.write(`[call-trace] call-state=${callState}\n`)
				this.#activeCall?._updateState(callState)
			} catch {}
		} else if (eventType === 156 && eventData) {
			try {
				const update = JSON.parse(eventData) as RelayListUpdatePayload
				this.#relay?.updateRelayList(update)
			} catch {}
		} else if (eventType === 163 || eventType === 164) {
			// Video stream configured/keyframe requested: only now is the encoder
			// able to accept frames. Pushing earlier can block inside the WASM.
			if (this.#videoFallback) {
				clearTimeout(this.#videoFallback)
				this.#videoFallback = null
			}

			if (this.#activeCall) this.#activeCall._videoReady = true
			this.#videoStart?.()
			this.#videoStart = null
		} else if (eventType === 2) {
			this.#activeCall?._forceEnd('remote_end')
		}
	}

	#handleAudioCaptureInit = (config: {
		sampleRate: number
		channels: number
		bitsPerSample: number
		framesPerChunk: number
	}): void => {
		if (!this.#engine) return
		if (this.#capturePtr) this.#engine.free(this.#capturePtr)
		this.#captureSampleRate = config.sampleRate || 16000
		this.#captureChannels = config.channels || 1
		this.#captureFramesPerChunk = config.framesPerChunk || 320
		const chunkSamples = this.#captureFramesPerChunk * this.#captureChannels
		this.#captureChunkBytes = chunkSamples * Float32Array.BYTES_PER_ELEMENT
		this.#capturePtr = this.#engine.malloc(this.#captureChunkBytes)

		// Emit audio-config to the active call before the first frame arrives
		const audioConfig = {
			sampleRate: this.#captureSampleRate,
			channels: this.#captureChannels,
			bitsPerSample: config.bitsPerSample || 32,
			framesPerChunk: this.#captureFramesPerChunk
		}
		this.#audioConfig = audioConfig
		if (this.#activeCall) this.#activeCall.audioConfig = { ...audioConfig }
		if (this.#captureStarted) this.#handleAudioCaptureStart()
	}

	#handleAudioCaptureStart = (): void => {
		this.#captureStarted = true
		if (process.env.CALL_TRACE === '1') {
			process.stderr.write(
				`[call-trace] start-media engine=${!!this.#engine} ptr=${this.#capturePtr} media=${this.#mediaStarted} live=${this.#activeCall?._liveAudioSource?.kind ?? '-'} state=${this.#activeCall?.state}\n`
			)
		}

		if (!this.#engine || !this.#capturePtr || this.#mediaStarted) return
		const call = this.#activeCall
		if (!call) {
			this.#pendingAudioCaptureStart = true
			return
		}

		if (call.state !== CallState.Active || call.ended) return
		this.#mediaStarted = true
		// Live video also waits for 163/164 before accepting camera frames (see
		// pushVideo), with the same bounded fallback the playback path uses.
		if (call._liveVideoSource && !call._videoReady) {
			this.#videoFallback = setTimeout(() => {
				call._videoReady = true
				this.#videoFallback = null
			}, 3_000)
			this.#videoFallback.unref?.()
		}

		if (call._liveAudioSource?.kind === 'live') {
			// Live mode: consumer pushes PCM frames; no FFmpeg involved
			const buffer = new LiveAudioBuffer({
				targetSampleRate: this.#captureSampleRate,
				targetChannels: this.#captureChannels,
				framesPerChunk: this.#captureFramesPerChunk,
				maxBufferedMs: call._liveAudioSource.maxBufferedMs ?? 400,
				onChunk: chunk => {
					this.mediaStats.captureChunks += 1
					if (this.#engine && this.#capturePtr) {
						this.mediaStats.audioUpCalls += 1
						this.mediaStats.audioUpSamples += chunk.length
						this.#engine.sendAudioData(chunk, this.#capturePtr)
					}
				}
			})
			call._startLiveAudio(buffer)
		} else {
			// File/silence mode: existing AudioFeeder path unchanged
			const audioSource = call._audioSource ?? 'silence'
			const playback = call._playback
			const clock = new PlaybackClock()
			let audioReady = false
			let videoReady = !playback?.video
			let audioEnded = false
			let videoEnded = !playback?.video
			const ready = () => {
				if (audioReady && videoReady && !call.ended) clock.start()
			}

			const failed = (error: Error) => {
				call._emitError(error)
				call._endWithReason('media_error')
			}

			const ended = () => {
				if (!playback || !audioEnded || !videoEnded || call.ended) return
				call.emit('media-ended')
				if (playback.endCallOnFinish !== false) call._endWithReason('media_end')
			}

			if (playback?.video) {
				const width = playback.video.width ?? 640
				const height = playback.video.height ?? 360
				const fps = playback.video.fps ?? 15
				const orientation = playback.video.orientation ?? 0
				const hooks = {
					onReady: () => {
						videoReady = true
						ready()
					},
					onEnd: () => {
						videoEnded = true
						ended()
					},
					onError: failed
				}
				if (
					(process.env.CALL_VIDEO_TRANSPORT === 'encoded' ||
						this.#videoCaptureType === 'onEncodedVideoDataFromJsForStream') &&
					this.#engine?.supportsEncodedVideoInput
				) {
					if (process.env.CALL_TRACE === '1') process.stderr.write('[call-trace] video-path=encoded\n')
					this.#videoFeeder = new EncodedVideoFeeder({
						source: playback.source,
						width,
						height,
						fps,
						orientation,
						clock,
						onFrame: frame => {
							const ok = !call.ended && !!this.#engine?.pushEncodedVideoFrame(frame)
							if (ok) {
								this.mediaStats.videoUpCalls += 1
								this.mediaStats.videoUpFrames += 1
							}

							return ok
						},
						...hooks
					})
				} else {
					if (process.env.CALL_TRACE === '1') process.stderr.write('[call-trace] video-path=i420\n')
					this.#videoFeeder = new VideoFeeder({
						source: playback.source,
						width,
						height,
						fps,
						orientation,
						clock,
						onFrame: frame => {
							const ok = !call.ended && !!this.#engine?.pushVideoFrame(frame, fps)
							if (ok) {
								if (this.mediaStats.videoUpFrames === 0 && process.env.CALL_TRACE === '1') {
									process.stderr
										.write(`[call-trace] playback-frame w=${frame.width} h=${frame.height} orientation=${frame.orientation}
`)
								}

								this.mediaStats.videoUpCalls += 1
								this.mediaStats.videoUpFrames += 1
							}

							return ok
						},
						...hooks
					})
				}

				// The encoder blocks if a frame arrives before the peer configures
				// the video stream. Wait for 163/164, with a bounded fallback.
				let videoStarted = false
				const startVideo = () => {
					if (videoStarted || call.ended) return
					videoStarted = true
					if (this.#videoFallback) {
						clearTimeout(this.#videoFallback)
						this.#videoFallback = null
					}

					this.#videoFeeder?.start()
				}

				if (this.#videoReady) startVideo()
				else {
					this.#videoStart = startVideo
					this.#videoFallback = setTimeout(startVideo, 3_000)
					this.#videoFallback.unref()
				}
			}

			this.#feeder = new AudioFeeder(
				this.#captureSampleRate,
				this.#captureChannels,
				this.#captureFramesPerChunk,
				chunk => {
					if (this.#engine && this.#capturePtr) this.#engine.sendAudioData(chunk, this.#capturePtr)
				},
				audioSource,
				{
					clock,
					// Engine-driven sources are local files (validated above); the whitelist is defense in depth.
					localOnly: true,
					onReady: () => {
						audioReady = true
						ready()
					},
					onEnd: () => {
						audioEnded = true
						ended()
					},
					onError: failed
				}
			)
			this.#feeder.start()
		}
	}

	#handleAudioCaptureStop = (): void => {
		this.#pendingAudioCaptureStart = false
		if (this.#mediaStartTimer) {
			clearTimeout(this.#mediaStartTimer)
			this.#mediaStartTimer = null
		}

		if (this.#videoFallback) {
			clearTimeout(this.#videoFallback)
			this.#videoFallback = null
		}

		this.#videoStart = null
		this.#videoReady = false
		this.#captureStarted = false
		this.#mediaStarted = false
		this.#videoFeeder?.stop()
		this.#videoFeeder = null
		this.#feeder?.stop()
		this.#feeder = null
		this.#activeCall?._stopLiveAudio()
		if (this.#engine && this.#capturePtr) {
			try {
				this.#engine.free(this.#capturePtr)
			} catch {}

			this.#capturePtr = 0
		}
	}
}
