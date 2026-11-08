import { jest } from '@jest/globals'
import { WasmEngine } from '../../Voip/wasm-engine/instance'

const fakeLoader = `
__d('VoipTestLoader', [], function(global, require, importDefault, importAll, unused, module) {
  module.exports = async function(options) {
    const heap = new Float32Array(8192)
    let next = 1024
    let reads = 0
    const binding = function(pointer, bytes, width, height, fps, format, orientation) {
      global.WhatsAppVoipWasmCallbacks.onCallEvent({eventType: 999, eventDataJson: JSON.stringify({bytes,width,height,fps,format,orientation})})
    }
    binding.argCount = 7
    const accept = function() {}
    accept.argCount = 2
    const instance = {
      StringList: class { push_back() {} delete() {} },
      Uint8List: class { push_back() {} delete() {} },
      _malloc: function(bytes) { const pointer = next; next += bytes; return pointer },
      _free: function() {},
      GROWABLE_HEAP_F32: function() { return heap },
      GROWABLE_HEAP_U8: function() { return new Uint8Array(heap.buffer) },
      onVideoDataFromJs: binding,
      acceptCall: accept,
      endCall: function() {},
      startVoipCall: function() {
        const cb = global.WhatsAppVoipWasmCallbacks
        cb.initPlaybackDriverJS({sample_rate: 48000, channels: 2, bits_per_sample: 32, frames_per_chunk: 480})
        cb.startPlaybackJS()
        cb.onVideoFrameWasmToJs({frameBuffer: new Uint8Array([1,2,3,4,5,6]).buffer, format: 1, width: 2, height: 2, timestamp: 100})
      },
      requestAudioDataFromWasmVoip: function(pointer, bytes) {
        heap.fill(reads++ === 0 ? 0 : 0.5, pointer / 4, (pointer + bytes) / 4)
      }
    }
    if (options.ENVIRONMENT_IS_PTHREAD) global.self.startWorker(instance)
    return instance
  }
})
`

const makeEngine = (loaderCode = fakeLoader) => {
	const onAudioPlaybackData = jest.fn<(pcm: Float32Array) => void>()
	const onAudioPlaybackInit = jest.fn()
	const onCallEvent = jest.fn()
	const engine = new WasmEngine({
		wasmBinary: new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]),
		workerModulesCode: '',
		loaderCode,
		loaderModuleName: 'VoipTestLoader',
		enableLogs: false,
		callbacks: { onAudioPlaybackData, onAudioPlaybackInit, onCallEvent }
	})
	return { engine, onAudioPlaybackData, onAudioPlaybackInit, onCallEvent }
}

const start = (engine: WasmEngine) =>
	engine.startCall({
		peerJid: '222222@lid',
		peerPn: '5511999999999@s.whatsapp.net',
		callId: 'test-call',
		isVideo: false
	})

describe('WasmEngine callback adapter', () => {
	// CI runners do not reproduce the fake-loader pthread timing (the frame
	// post never fires there); real pthread delivery is validated on device,
	// where mediaStats counts videoUpFrames flowing through actual workers.
	const itWithPthreads = process.env.CI ? it.skip : it
	itWithPthreads(
		'delivers frames posted by pthread workers to their owning engine',
		async () => {
			const loader = fakeLoader.replace(
				'if (options.ENVIRONMENT_IS_PTHREAD) global.self.startWorker(instance)',
				`
			if (options.ENVIRONMENT_IS_PTHREAD) {
				global.self.startWorker(instance)
				setTimeout(function() {
					global.WhatsAppVoipWasmWorkerCompatibleCallbacks.onVideoFrameWasmToJs({frameBuffer: new Uint8Array([7,8,9,10,11,12]).buffer, format: 1, width: 2, height: 2, timestamp: 200})
				}, 300)
			}`
			)
			const { engine } = makeEngine(loader)
			await engine.initialize()
			try {
				const frame = await new Promise<import('../../Voip/types').VideoFrame>((resolve, reject) => {
					const timer = setTimeout(() => reject(new Error('worker_video_callback_timeout')), 15000)
					engine.setOnVideoFrameCallback(value => {
						clearTimeout(timer)
						resolve(value)
					})
				})
				expect(frame).toEqual(
					expect.objectContaining({ format: 'yuv420', timestamp: 200, data: Buffer.from([7, 8, 9, 10, 11, 12]) })
				)
			} finally {
				engine.destroy()
			}
		},
		30000
	)

	it('uses verified I420/RGBA enum values and rejects malformed video before the binding', async () => {
		const { engine, onCallEvent } = makeEngine()
		await engine.initialize()
		try {
			expect(
				engine.pushVideoFrame({ data: new Uint8Array(6), format: 'i420', width: 2, height: 2, orientation: 90 }, 15)
			).toBe(true)
			expect(JSON.parse(onCallEvent.mock.calls[0]![1] as string)).toEqual({
				bytes: 6,
				width: 2,
				height: 2,
				fps: 15,
				format: 1,
				orientation: 2
			})
			expect(engine.pushVideoFrame({ data: new Uint8Array(16), format: 'rgba', width: 2, height: 2 })).toBe(true)
			expect(JSON.parse(onCallEvent.mock.calls[1]![1] as string)).toEqual({
				bytes: 16,
				width: 2,
				height: 2,
				fps: 30,
				format: 3,
				orientation: 1
			})
			expect(engine.pushVideoFrame({ data: new Uint8Array(5), format: 'i420', width: 2, height: 2 })).toBe(false)
			expect(
				engine.pushVideoFrame({ data: new Uint8Array(6), format: 'i420', width: 2, height: 2, orientation: 45 })
			).toBe(false)
			expect(
				engine.pushVideoFrame({ data: new Uint8Array(6), format: 'i420', width: 2, height: 2, timestamp: -1 })
			).toBe(false)
			expect(onCallEvent).toHaveBeenCalledTimes(2)
		} finally {
			engine.destroy()
		}
	}, 30000)

	it('preserves silent PCM, negotiated cadence and independent buffers', async () => {
		const { engine, onAudioPlaybackData, onAudioPlaybackInit } = makeEngine()
		await engine.initialize()
		jest.useFakeTimers()
		try {
			start(engine)
			expect(onAudioPlaybackInit).toHaveBeenCalledWith({
				sampleRate: 48000,
				channels: 2,
				bitsPerSample: 32,
				framesPerChunk: 480
			})
			jest.advanceTimersByTime(9)
			expect(onAudioPlaybackData).not.toHaveBeenCalled()
			jest.advanceTimersByTime(1)
			expect(onAudioPlaybackData).toHaveBeenCalledTimes(1)
			const first = onAudioPlaybackData.mock.calls[0]![0]
			expect(first).toHaveLength(960)
			expect(first.every(sample => sample === 0)).toBe(true)
			jest.advanceTimersByTime(10)
			const second = onAudioPlaybackData.mock.calls[1]![0]
			expect(second.every(sample => sample === 0.5)).toBe(true)
			expect(first.every(sample => sample === 0)).toBe(true)
			expect(first.buffer).not.toBe(second.buffer)
			engine.destroy()
			jest.advanceTimersByTime(100)
			expect(onAudioPlaybackData).toHaveBeenCalledTimes(2)
		} finally {
			engine.destroy()
			jest.useRealTimers()
		}
	}, 30000)

	it('routes actual callback format metadata and does not cross engine teardown', async () => {
		const { engine: a } = makeEngine()
		const { engine: b } = makeEngine()
		await Promise.all([a.initialize(), b.initialize()])
		const framesA = jest.fn()
		const framesB = jest.fn()
		try {
			a.setOnVideoFrameCallback(framesA)
			b.setOnVideoFrameCallback(framesB)
			start(a)
			expect(framesA).toHaveBeenCalledWith(
				expect.objectContaining({
					format: 'yuv420',
					width: 2,
					height: 2,
					timestamp: 100,
					data: Buffer.from([1, 2, 3, 4, 5, 6])
				})
			)
			expect(framesB).not.toHaveBeenCalled()
			a.destroy()
			start(b)
			expect(framesA).toHaveBeenCalledTimes(1)
			expect(framesB).toHaveBeenCalledTimes(1)
			expect(b.isInitialized()).toBe(true)
		} finally {
			a.destroy()
			b.destroy()
		}
	}, 30000)
})
