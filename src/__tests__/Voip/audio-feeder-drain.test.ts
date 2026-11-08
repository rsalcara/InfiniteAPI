import { jest } from '@jest/globals'
import { spawnSync } from 'node:child_process'
import { AudioFeeder, PlaybackClock } from '../../Voip/audio-feeder'

// CI runners have no FFmpeg: skip the real-decoder tests there.
const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { timeout: 5000 }).status === 0

const timeout = (ms: number) =>
	new Promise<never>((_, reject) => setTimeout(() => reject(new Error('feeder_timeout')), ms).unref())

const describeFfmpeg = hasFfmpeg ? describe : describe.skip

describeFfmpeg('AudioFeeder real FFmpeg drain', () => {
	it('retains the final partial chunk and signals completion after its duration', async () => {
		const chunks: Float32Array[] = []
		let finalAt = 0
		let endedAt = 0
		let feeder: AudioFeeder
		try {
			await Promise.race([
				new Promise<void>((resolve, reject) => {
					feeder = new AudioFeeder(
						16000,
						1,
						320,
						chunk => {
							chunks.push(chunk)
							finalAt = performance.now()
						},
						'lavfi:sine=frequency=440:duration=0.053',
						{
							onEnd: () => {
								endedAt = performance.now()
								resolve()
							},
							onError: reject
						}
					)
					feeder.start()
				}),
				timeout(5000)
			])
			expect(chunks).toHaveLength(3)
			expect(chunks.every(chunk => chunk.length === 320)).toBe(true)
			expect(chunks[2]!.slice(-100).every(value => value === 0)).toBe(true)
			expect(chunks[2]!.some(value => value !== 0)).toBe(true)
			expect(endedAt - finalAt).toBeGreaterThanOrEqual(15)
		} finally {
			feeder!.stop()
		}
	}, 10000)

	it('does not consume a shared clock before its explicit start', async () => {
		const clock = new PlaybackClock()
		const onChunk = jest.fn()
		let readyResolve!: () => void
		const ready = new Promise<void>(resolve => {
			readyResolve = resolve
		})
		let endResolve!: () => void
		let failure!: (error: Error) => void
		const ended = new Promise<void>((resolve, reject) => {
			endResolve = resolve
			failure = reject
		})
		const feeder = new AudioFeeder(16000, 1, 320, onChunk, 'lavfi:sine=frequency=440:duration=0.04', {
			clock,
			onReady: readyResolve,
			onEnd: endResolve,
			onError: failure
		})
		try {
			feeder.start()
			await Promise.race([ready, timeout(5000)])
			await new Promise(resolve => setTimeout(resolve, 50))
			expect(onChunk).not.toHaveBeenCalled()
			clock.start()
			await Promise.race([ended, timeout(5000)])
			expect(onChunk).toHaveBeenCalledTimes(2)
		} finally {
			feeder.stop()
		}
	}, 10000)

	it('surfaces an invalid file without reporting successful completion', async () => {
		const onEnd = jest.fn()
		let feeder: AudioFeeder
		try {
			const error = await Promise.race([
				new Promise<Error>(resolve => {
					feeder = new AudioFeeder(16000, 1, 320, () => {}, '/nonexistent-call-media-test.wav', {
						localOnly: true,
						onError: resolve,
						onEnd
					})
					feeder.start()
				}),
				timeout(5000)
			])
			expect(error.message).toMatch(/FFmpeg/)
			expect(onEnd).not.toHaveBeenCalled()
		} finally {
			feeder!.stop()
		}
	}, 10000)
})
