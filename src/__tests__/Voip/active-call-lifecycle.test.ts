import { jest } from '@jest/globals'
import { ActiveCall, CallState } from '../../Voip/index'
import type { WasmEngine } from '../../Voip/wasm-engine/instance'

const makeCall = (durationMs = 1000) => {
	const engine = {
		endCall: jest.fn(),
		setMute: jest.fn(),
		pushVideoFrame: jest.fn(() => true),
		getCapabilities: () => ({ videoInput: true, videoOutputFormats: ['yuv420'], acceptCall: true })
	}
	return { call: new ActiveCall('controlled-test-call', engine as unknown as WasmEngine, durationMs), engine }
}

describe('ActiveCall connected lifecycle', () => {
	afterEach(() => jest.useRealTimers())
	it('does not consume conversation duration while ringing and emits connected once', async () => {
		jest.useFakeTimers()
		const { call, engine } = makeCall()
		const connected = jest.fn()
		call.on('connected', connected)
		call._updateState(CallState.PreacceptReceived)
		jest.advanceTimersByTime(60000)
		expect(call.ended).toBe(false)
		call._updateState(CallState.Active)
		call._updateState(CallState.Active)
		expect(connected).toHaveBeenCalledTimes(1)
		jest.advanceTimersByTime(999)
		expect(call.ended).toBe(false)
		jest.advanceTimersByTime(1)
		await expect(call.waitForEnd()).resolves.toBe('timeout')
		expect(engine.endCall).toHaveBeenCalledTimes(1)
	})
	it('preserves a local reason and makes teardown idempotent', async () => {
		const { call, engine } = makeCall(0)
		engine.endCall.mockImplementation(() => {
			call._updateState(CallState.Ending)
		})
		const ended = jest.fn()
		call.on('ended', ended)
		call._endWithReason('media_end')
		call.end()
		await expect(call.waitForEnd()).resolves.toBe('media_end')
		expect(ended).toHaveBeenCalledTimes(1)
		expect(engine.endCall).toHaveBeenCalledTimes(1)
	})
	it('does not forward video before active, before the peer stream is ready, or after end', () => {
		const { call, engine } = makeCall(0)
		call._liveVideoSource = { kind: 'live', format: 'i420', maxFps: 15 }
		const frame = { data: new Uint8Array(6), width: 2, height: 2, format: 'i420' as const }
		expect(call.pushVideo(frame)).toBe(false)
		call._updateState(CallState.Active)
		// Active alone is not enough: the encoder blocks until 163/164.
		expect(call.pushVideo(frame)).toBe(false)
		call._videoReady = true
		expect(call.pushVideo(frame)).toBe(true)
		call.end()
		expect(call.pushVideo(frame)).toBe(false)
		expect(engine.pushVideoFrame).toHaveBeenCalledTimes(1)
	})
})
