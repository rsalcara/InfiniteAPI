/** Bounded, lossless file PCM feeder. FFmpeg EOF is not playback completion. */
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'

export class PlaybackClock {
	#origin: number | null = null
	start(): void {
		this.#origin ??= performance.now()
	}
	get elapsedMs(): number | null {
		return this.#origin === null ? null : performance.now() - this.#origin
	}
}

export type AudioFeederOptions = {
	/** Prevent uploaded containers/playlists from opening network resources. */
	localOnly?: boolean
	clock?: PlaybackClock
	onReady?: () => void
	onEnd?: () => void
	onError?: (error: Error) => void
}

const MAX_QUEUED_CHUNKS = 128
const PREBUFFER_CHUNKS = 8

export class AudioFeeder {
	#proc: ChildProcessWithoutNullStreams | null = null
	#pending = Buffer.alloc(0)
	#queue: Float32Array[] = []
	#timer: NodeJS.Timeout | null = null
	#started = false
	#stopped = false
	#stdoutEnded = false
	#closed = false
	#ready = false
	#stderr = ''
	#nextAtMs = 0
	readonly #clock: PlaybackClock

	droppedChunks = 0
	underflowChunks = 0
	bytesProduced = 0
	chunksEmitted = 0

	constructor(
		private readonly sampleRate: number,
		private readonly channels: number,
		private readonly framesPerChunk: number,
		private readonly onChunk: (chunk: Float32Array) => void,
		private readonly source = 'silence',
		private readonly options: AudioFeederOptions = {}
	) {
		if (![sampleRate, channels, framesPerChunk].every(value => Number.isInteger(value) && value > 0)) {
			throw new Error('AudioFeeder requires positive integer PCM parameters')
		}

		this.#clock = options.clock ?? new PlaybackClock()
	}

	start = (): void => {
		if (this.#started || this.#stopped) return
		this.#started = true
		if (!this.source || this.source === 'silence') {
			this.#markReady()
			this.#schedule()
			return
		}

		const input = this.source.startsWith('lavfi:') ? ['-f', 'lavfi', '-i', this.source.slice(6)] : ['-i', this.source]
		try {
			const proc = spawn('ffmpeg', [
				'-nostdin',
				'-hide_banner',
				'-loglevel',
				'error',
				'-threads',
				'1',
				...(this.options.localOnly ? ['-protocol_whitelist', 'file,pipe'] : []),
				...input,
				'-map',
				'0:a:0',
				'-vn',
				'-f',
				'f32le',
				'-acodec',
				'pcm_f32le',
				'-ac',
				String(this.channels),
				'-ar',
				String(this.sampleRate),
				'pipe:1'
			])
			this.#proc = proc
			proc.on('error', error => this.#fail(new Error(`FFmpeg audio spawn failed: ${error.message}`)))
			proc.stdout.on('error', error => this.#fail(new Error(`FFmpeg audio output failed: ${error.message}`)))
			proc.stdout.on('data', (data: Buffer) => {
				if (this.#stopped) return
				this.#pending = Buffer.concat([this.#pending, data])
				this.#pump()
			})
			proc.stdout.on('end', () => {
				this.#stdoutEnded = true
				this.#pump()
			})
			proc.stderr.on('data', (data: Buffer) => {
				this.#stderr = (this.#stderr + data.toString()).slice(-8192)
			})
			// 'close', unlike 'exit', follows stdout EOF and therefore cannot cut the tail.
			proc.on('close', (code, signal) => {
				if (this.#stopped) return
				if (code !== 0) {
					this.#fail(new Error(`FFmpeg audio decode failed (${code ?? signal ?? 'unknown'}): ${this.#stderr.trim()}`))
					return
				}

				this.#closed = true
				this.#stdoutEnded = true
				this.#pump()
				this.#markReady()
			})
			this.#schedule()
		} catch (error) {
			this.#fail(new Error(`FFmpeg audio spawn failed: ${String(error)}`))
		}
	}

	stop = (): void => {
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
		this.options.onError?.(error)
	}

	#markReady(): void {
		if (this.#ready || this.#stopped) return
		this.#ready = true
		if (!this.options.clock) this.#clock.start()
		this.options.onReady?.()
	}

	#pump(): void {
		const samples = this.framesPerChunk * this.channels
		const bytes = samples * 4
		while (this.#pending.length >= bytes && this.#queue.length < MAX_QUEUED_CHUNKS) {
			const pcm = new Float32Array(samples)
			// Buffer chunks need not have a Float32-aligned byteOffset.
			for (let i = 0; i < samples; i++) pcm[i] = this.#pending.readFloatLE(i * 4)
			this.#pending = this.#pending.subarray(bytes)
			this.bytesProduced += bytes
			this.#queue.push(pcm)
		}

		if (
			this.#stdoutEnded &&
			this.#pending.length > 0 &&
			this.#pending.length < bytes &&
			this.#queue.length < MAX_QUEUED_CHUNKS
		) {
			if (this.#pending.length % (4 * this.channels) !== 0) {
				this.#fail(new Error('FFmpeg audio output ended with an incomplete PCM sample'))
				return
			}

			const pcm = new Float32Array(samples)
			for (let i = 0; i < this.#pending.length / 4; i++) pcm[i] = this.#pending.readFloatLE(i * 4)
			this.bytesProduced += this.#pending.length
			this.#pending = Buffer.alloc(0)
			this.#queue.push(pcm)
		}

		if (this.#queue.length >= MAX_QUEUED_CHUNKS) this.#proc?.stdout.pause()
		else if (this.#proc?.stdout.isPaused()) this.#proc.stdout.resume()
		if (this.#queue.length >= PREBUFFER_CHUNKS || this.#stdoutEnded) this.#markReady()
	}

	#schedule(): void {
		if (this.#stopped) return
		const elapsed = this.#clock.elapsedMs
		const delay = elapsed === null || !this.#ready ? 5 : Math.max(1, this.#nextAtMs - elapsed)
		this.#timer = setTimeout(() => {
			this.#timer = null
			if (this.#stopped) return
			const now = this.#clock.elapsedMs
			if (!this.#ready || now === null) {
				this.#schedule()
				return
			}

			const silence = !this.source || this.source === 'silence'
			const chunk = silence ? new Float32Array(this.framesPerChunk * this.channels) : this.#queue.shift()
			if (!chunk) {
				if (this.#closed && this.#pending.length === 0) {
					this.stop()
					this.options.onEnd?.()
					return
				}

				this.underflowChunks++
				this.#schedule()
				return
			}

			this.chunksEmitted++
			try {
				this.onChunk(chunk)
			} catch (error) {
				this.#fail(error instanceof Error ? error : new Error(String(error)))
				return
			}

			// Advance the schedule instead of letting a stalled host accumulate
			// delay; resync only when the stall exceeded three chunks.
			const chunkMs = (this.framesPerChunk / this.sampleRate) * 1000
			if (this.#nextAtMs < now - 3 * chunkMs) this.#nextAtMs = now
			this.#nextAtMs += chunkMs
			this.#pump()
			this.#schedule()
		}, delay)
	}
}
