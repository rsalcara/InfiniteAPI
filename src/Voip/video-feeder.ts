import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import type { PlaybackClock } from './audio-feeder.js'
import type { VideoInputFrame } from './types.js'

/** FFmpeg raw I420 uplink only; not an inbound video decoder. */
export class VideoFeeder {
	#proc: ChildProcessWithoutNullStreams | null = null
	#pending = Buffer.alloc(0)
	#queue: Uint8Array[] = []
	#timer: NodeJS.Timeout | null = null
	#stopped = false
	#started = false
	#closed = false
	#ready = false
	#stderr = ''
	#frames = 0
	constructor(
		private readonly config: {
			source: string
			width: number
			height: number
			fps: number
			/** Pixel rotation before scaling; the peer receives an upright frame. */
			orientation?: 0 | 90 | 180 | 270
			clock: PlaybackClock
			onFrame: (frame: VideoInputFrame) => boolean
			onReady: () => void
			onEnd: () => void
			onError: (error: Error) => void
		}
	) {
		if (
			!config.source ||
			![config.width, config.height].every(value => Number.isInteger(value) && value > 0 && value % 2 === 0) ||
			config.width > 1920 ||
			config.height > 1080 ||
			!Number.isInteger(config.fps) ||
			config.fps < 1 ||
			config.fps > 30
		) {
			throw new Error('Invalid playback video dimensions or frame rate')
		}
	}

	start(): void {
		if (this.#started || this.#stopped) return
		this.#started = true
		const c = this.config
		const orientation = c.orientation ?? 0
		// Official contract: the receiver rotates the frame 90° clockwise when
		// orientation is Rotate90. Pixels must therefore be pre-rotated 90°
		// counter-clockwise so the display shows them upright.
		const rotate =
			orientation === 90
				? ['transpose=2']
				: orientation === 270
					? ['transpose=1']
					: orientation === 180
						? ['transpose=1', 'transpose=1']
						: []
		const filter = [
			...rotate,
			`scale=${c.width}:${c.height}:force_original_aspect_ratio=increase`,
			`crop=${c.width}:${c.height}`,
			`fps=${c.fps}`
		].join(',')
		try {
			const proc = spawn('ffmpeg', [
				'-nostdin',
				'-hide_banner',
				'-loglevel',
				'error',
				'-threads',
				'1',
				'-protocol_whitelist',
				'file,pipe',
				'-i',
				c.source,
				'-map',
				'0:v:0',
				'-an',
				'-vf',
				filter,
				'-pix_fmt',
				'yuv420p',
				'-f',
				'rawvideo',
				'pipe:1'
			])
			this.#proc = proc
			proc.on('error', error => this.#fail(new Error(`FFmpeg video spawn failed: ${error.message}`)))
			proc.stdout.on('error', error => this.#fail(new Error(`FFmpeg video output failed: ${error.message}`)))
			proc.stdout.on('data', (data: Buffer) => {
				if (this.#stopped) return
				this.#pending = Buffer.concat([this.#pending, data])
				this.#pump()
			})
			proc.stderr.on('data', (data: Buffer) => {
				this.#stderr = (this.#stderr + data.toString()).slice(-8192)
			})
			proc.on('close', (code, signal) => {
				if (this.#stopped) return
				if (code !== 0) {
					this.#fail(new Error(`FFmpeg video decode failed (${code ?? signal}): ${this.#stderr.trim()}`))
					return
				}

				this.#closed = true
				this.#pump()
				this.#markReady()
			})
			this.#schedule()
		} catch (error) {
			this.#fail(new Error(`FFmpeg video spawn failed: ${String(error)}`))
		}
	}
	stop(): void {
		if (this.#stopped) return
		this.#stopped = true
		if (this.#timer) clearTimeout(this.#timer)
		this.#timer = null
		// The decoder outpaces real time, so stdout is usually paused: destroy it
		// first or SIGTERM never lands. SIGKILL as the belt-and-braces fallback.
		this.#proc?.stdout?.destroy()
		this.#proc?.kill('SIGTERM')
		const proc = this.#proc
		if (!proc) return
		setTimeout(() => {
			try {
				proc.kill('SIGKILL')
			} catch {}
		}, 2_000).unref?.()
		this.#proc = null
		this.#pending = Buffer.alloc(0)
		this.#queue = []
	}
	#fail(error: Error): void {
		if (this.#stopped) return
		this.stop()
		this.config.onError(error)
	}
	#markReady(): void {
		if (this.#ready || this.#stopped) return
		this.#ready = true
		this.config.onReady()
	}
	#pump(): void {
		const bytes = (this.config.width * this.config.height * 3) / 2
		while (this.#pending.length >= bytes && this.#queue.length < 16) {
			this.#queue.push(Uint8Array.from(this.#pending.subarray(0, bytes)))
			this.#pending = this.#pending.subarray(bytes)
		}

		if (this.#queue.length >= 16) this.#proc?.stdout.pause()
		else if (this.#proc?.stdout.isPaused()) this.#proc.stdout.resume()
		if (this.#queue.length >= 2) this.#markReady()
	}
	#schedule(): void {
		if (this.#stopped) return
		const now = this.config.clock.elapsedMs
		const due = (this.#frames * 1000) / this.config.fps
		this.#timer = setTimeout(
			() => {
				this.#timer = null
				if (this.#stopped) return
				const elapsed = this.config.clock.elapsedMs
				if (elapsed === null || !this.#ready) {
					this.#schedule()
					return
				}

				// After a hiccup, skip missed slots instead of bursting them into
				// the WASM encoder (a burst can wedge its queue).
				if (elapsed - due > 2000 / this.config.fps) {
					this.#frames = Math.floor((elapsed * this.config.fps) / 1000)
					this.#schedule()
					return
				}

				if (elapsed < due) {
					this.#schedule()
					return
				}

				const data = this.#queue.shift()
				if (!data) {
					if (this.#closed) {
						if (this.#pending.length) {
							this.#fail(new Error('FFmpeg video output ended with a partial frame'))
							return
						}

						this.stop()
						this.config.onEnd()
						return
					}

					this.#schedule()
					return
				}

				try {
					if (
						!this.config.onFrame({
							data,
							format: 'i420',
							width: this.config.width,
							height: this.config.height,
							timestamp: Math.round((this.#frames * 1e6) / this.config.fps),
							orientation: this.config.orientation ?? 0
						})
					) {
						this.#fail(new Error('Video playback frame rejected by the runtime'))
						return
					}
				} catch (error) {
					this.#fail(error instanceof Error ? error : new Error(String(error)))
					return
				}

				this.#frames++
				this.#pump()
				this.#schedule()
			},
			now === null || !this.#ready ? 5 : Math.max(1, due - now)
		)
	}
}
