import { EventEmitter } from 'node:events'
import { VoipClient } from './index.js'

type ActiveCallLike = Awaited<ReturnType<VoipClient['call']>>
type VoipSocketLike = NonNullable<ConstructorParameters<typeof VoipClient>[0]['socket']>

/** Grace period before tearing down a retired engine. `worker.terminate()`
 * cannot preempt JS/WASM busy loops, so disconnecting right at `ended` leaves
 * the pthreads spinning in the encoder drain and they never exit; letting the
 * drain yield first makes termination effective. */
const RETIRE_GRACE_MS = 3_000

/**
 * Owns the VoipClient for a WhatsApp session and hides the engine lifecycle
 * from the application. Repeating a video playback on the same WASM engine
 * wedges its video ingest, so after every playback call ends the engine is
 * retired and a replacement is pre-warmed off the dialing path: the next
 * call starts clean and rings without the WASM init delay. Outgoing calls go
 * through `call()`; anything else the application needs it takes from
 * `ready()` (the live `VoipClient`).
 */
export class ManagedVoipClient extends EventEmitter {
	#socket: VoipSocketLike
	#current: VoipClient | undefined
	#warming: Promise<VoipClient> | undefined
	#generation = 0
	#activeCalls = 0
	/** Engines detached but not yet destroyed (drain grace), with their timers. */
	readonly #retired = new Map<VoipClient, NodeJS.Timeout>()
	#closed = false

	constructor(config: { socket: VoipSocketLike }) {
		super()
		this.#socket = config.socket
	}

	/** Resolve the live client, booting (or re-warming) the engine off the dialing path. */
	ready(): Promise<VoipClient> {
		if (this.#closed) return Promise.reject(new Error('voip_closed'))
		if (this.#current) return Promise.resolve(this.#current)
		if (this.#warming) return this.#warming
		const generation = this.#generation
		const warmup = (async () => {
			const voip = new VoipClient({ socket: this.#socket as never })
			try {
				await voip.connect()
			} catch (error) {
				// A half-mounted client (engine booted, listeners attached) must not
				// linger: tear it down before surfacing the failure.
				try {
					voip.disconnect()
				} catch {}

				throw error
			}

			if (generation !== this.#generation || this.#closed) {
				try {
					voip.disconnect()
				} catch {}

				throw new Error('voip_closed')
			}

			this.#current = voip
			this.#warming = undefined
			return voip
		})()
		this.#warming = warmup
		warmup.catch(error => {
			if (this.#warming === warmup) this.#warming = undefined
			this.emit('warm-error', error)
		})
		return warmup
	}

	/** Tear the engine down for good (session closing). A pre-warm still in
	 * flight is discarded, not attached. */
	/** Terminal: the current engine, every retired engine and any pre-warm in
	 * flight die now; `ready()` and `call()` reject afterwards. */
	close(): void {
		this.#closed = true
		this.#generation += 1
		try {
			this.#current?.disconnect()
		} catch {}

		this.#current = undefined
		this.#warming = undefined
		for (const [retired, timer] of this.#retired) {
			clearTimeout(timer)
			try {
				retired.destroyEngine()
			} catch {}
		}

		this.#retired.clear()
	}

	get isClosed(): boolean {
		return this.#closed
	}

	/** Dial through the live client. Playback calls recycle the engine when they reach a terminal state. */
	async call(phoneNumber: string, opts: import('./types.js').CallOptions = {}): Promise<ActiveCallLike> {
		if (this.#closed) throw new Error('voip_closed')
		const voip = await this.ready()
		this.#activeCalls += 1
		const call = await voip.call(phoneNumber, opts)
		const settle = () => {
			this.#activeCalls = Math.max(0, this.#activeCalls - 1)
			if (opts.playback) this.#recycle()
		}

		call.on('ended', settle)
		return call
	}

	/** Retire the engine that just finished a playback and pre-warm a fresh
	 * replacement in the background. The old client stays referenced until the
	 * grace timer fires so its drain can finish before termination. */
	#recycle(): void {
		if (this.#closed) return
		const retired = this.#current
		if (!retired) return
		this.#current = undefined
		// Detach immediately: the fresh engine must wrap a clean authState (a
		// buried keys.set wrapper never gets restored) and a retiring client must
		// not observe the next call. The engine itself is destroyed after its
		// encoder drain grace.
		try {
			retired.detachNow()
		} catch {}

		this.emit('recycled')
		void this.ready()
		const drop = () => {
			this.#retired.delete(retired)
			const trace = (message: string) => {
				if (process.env.CALL_TRACE === '1')
					process.stderr.write(`[call-trace] retire ${message}
`)
			}

			trace('begin')
			const started = performance.now()
			try {
				retired.destroyEngine()
			} catch {}

			trace(`done ${Math.round(performance.now() - started)}ms`)
		}

		const timer = setTimeout(() => drop(), RETIRE_GRACE_MS)
		timer.unref?.()
		this.#retired.set(retired, timer)
	}

	/** Whether an engine is currently live (pre-warm in progress or not). */
	get warm(): boolean {
		return Boolean(this.#current) || Boolean(this.#warming)
	}
}
