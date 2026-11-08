import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import type { PlaybackClock } from './audio-feeder.js'

type EncodedFrame = {
	data: Uint8Array
	width: number
	height: number
	timestamp: number
	keyFrame: boolean
	orientation: 0 | 90 | 180 | 270
}

const START = Buffer.from([0, 0, 0, 1])
const START3 = Buffer.from([0, 0, 1])

/** Annex-B start codes come in 3- and 4-byte flavors; libx264 emits both. */
const findStartCode = (buffer: Buffer, from: number): { index: number; header: number } | null => {
	const four = buffer.indexOf(START, from)
	const three = buffer.indexOf(START3, from)
	if (four >= 0 && (three < 0 || four <= three)) return { index: four, header: 4 }
	if (three >= 0) return { index: three, header: 3 }
	return null
}

/**
 * H.264 playback uplink through the official WebCodecs passthrough binding.
 * FFmpeg only encodes (Annex-B); frames are paced by the shared clock.
 */
export class EncodedVideoFeeder {
	#proc: ChildProcessWithoutNullStreams | null = null
	#pending = Buffer.alloc(0)
	#nals: Buffer[] = []
	#hasVcl = false
	#keyFrame = false
	#queue: EncodedFrame[] = []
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
			orientation?: 0 | 90 | 180 | 270
			clock: PlaybackClock
			onFrame: (frame: EncodedFrame) => boolean
			onReady: () => void
			onEnd: () => void
			onError: (error: Error) => void
		}
	) {
		if (
			!config.source ||
			![config.width, config.height].every(value => Number.isInteger(value) && value > 0 && value % 2 === 0) ||
			!Number.isInteger(config.fps) ||
			config.fps < 1 ||
			config.fps > 30
		) {
			throw new Error('Invalid encoded playback video dimensions or frame rate')
		}
	}

	start(): void {
		if (this.#started || this.#stopped) return
		this.#started = true
		const c = this.config
		const orientation = c.orientation ?? 0
		// Same contract as the raw feeder: Rotate90 means the receiver rotates
		// 90° clockwise, so pixels are pre-rotated counter-clockwise here.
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
				'-c:v',
				'libx264',
				'-preset',
				'veryfast',
				'-tune',
				'zerolatency',
				'-profile:v',
				'baseline',
				'-g',
				String(c.fps * 2),
				'-pix_fmt',
				'yuv420p',
				// Repeat SPS/PPS with every IDR so the peer can join mid-stream.
				'-x264-params',
				'repeat-headers=1',
				'-f',
				'h264',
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
				if (code !== 0)
					return this.#fail(new Error(`FFmpeg video encode failed (${code ?? signal}): ${this.#stderr.trim()}`))
				// The final NAL has no following start code.
				const tail = findStartCode(this.#pending, 0)
				if (tail) {
					const nal = this.#pending.subarray(tail.index + tail.header)
					const type = nal.length ? nal[0]! & 0x1f : 0
					if (type === 1 || type === 5) {
						if (this.#hasVcl) this.#flush()
						this.#nals.push(Buffer.from(nal))
						this.#hasVcl = true
						if (type === 5) this.#keyFrame = true
					} else if (nal.length) this.#nals.push(Buffer.from(nal))
					this.#pending = Buffer.alloc(0)
				}

				this.#flush()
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
		this.#nals = []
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

	/** Split Annex-B into access units; SPS/PPS/SEI stay with the next VCL. */
	#pump(): void {
		for (;;) {
			const head = findStartCode(this.#pending, 0)
			if (!head) break
			if (head.index > 0) this.#pending = this.#pending.subarray(head.index)
			const next = findStartCode(this.#pending, head.header)
			if (!next) break
			const nal = this.#pending.subarray(head.header, next.index)
			this.#pending = this.#pending.subarray(next.index)
			if (!nal.length) continue
			const type = nal[0]! & 0x1f
			const vcl = type === 1 || type === 5
			if (vcl && this.#hasVcl) this.#flush()
			this.#nals.push(Buffer.from(nal))
			if (vcl) this.#hasVcl = true
			if (type === 5) this.#keyFrame = true
		}

		if (this.#queue.length >= 32) this.#proc?.stdout.pause()
		else if (this.#proc?.stdout.isPaused()) this.#proc.stdout.resume()
	}

	#flush(): void {
		if (!this.#hasVcl || !this.#nals.length) {
			this.#nals = []
			this.#hasVcl = false
			this.#keyFrame = false
			return
		}

		const size = this.#nals.reduce((total, nal) => total + nal.length + 4, 0)
		const data = new Uint8Array(size)
		let at = 0
		for (const nal of this.#nals) {
			data.set(START, at)
			at += 4
			data.set(nal, at)
			at += nal.length
		}

		this.#queue.push({
			data,
			width: this.config.width,
			height: this.config.height,
			timestamp: Math.round((this.#frames * 1000) / this.config.fps),
			keyFrame: this.#keyFrame,
			orientation: this.config.orientation ?? 0
		})
		this.#nals = []
		this.#hasVcl = false
		this.#keyFrame = false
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
				if (elapsed === null || !this.#ready) return this.#schedule()
				if (elapsed - due > 2000 / this.config.fps) {
					this.#frames = Math.floor((elapsed * this.config.fps) / 1000)
					return this.#schedule()
				}

				if (elapsed < due) return this.#schedule()
				const frame = this.#queue.shift()
				if (!frame) {
					if (this.#closed) {
						this.stop()
						this.config.onEnd()
						return
					}

					return this.#schedule()
				}

				try {
					if (!this.config.onFrame(frame))
						return this.#fail(new Error('Encoded playback frame rejected by the runtime'))
				} catch (error) {
					return this.#fail(error instanceof Error ? error : new Error(String(error)))
				}

				this.#frames++
				this.#pump()
				this.#schedule()
			},
			now === null || !this.#ready ? 5 : Math.max(1, due - now)
		)
	}
}
