import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PlaybackClock } from '../../Voip/audio-feeder'
import { VideoFeeder } from '../../Voip/video-feeder'

// CI runners have no FFmpeg: skip the real-decoder tests there.
const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { timeout: 5000 }).status === 0
const describeFfmpeg = hasFfmpeg ? describe : describe.skip

describeFfmpeg('VideoFeeder real FFmpeg playback', () => {
	it('drains a short file as valid I420 frames with integer timestamps', async () => {
		const directory = mkdtempSync(join(tmpdir(), 'infinite-call-video-test-'))
		const file = join(directory, 'source.mp4')
		let feeder: VideoFeeder | undefined
		try {
			const generated = spawnSync(
				'ffmpeg',
				[
					'-nostdin',
					'-hide_banner',
					'-loglevel',
					'error',
					'-f',
					'lavfi',
					'-i',
					'color=c=blue:s=32x24:r=15:d=0.2',
					'-c:v',
					'libx264',
					'-threads',
					'1',
					file
				],
				{ timeout: 10000 }
			)
			expect(generated.status).toBe(0)
			const clock = new PlaybackClock()
			const frames: { length: number; timestamp: number }[] = []
			await new Promise<void>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error('video_feeder_timeout')), 5000)
				feeder = new VideoFeeder({
					source: file,
					width: 32,
					height: 24,
					fps: 15,
					clock,
					onFrame: frame => {
						frames.push({ length: frame.data.length, timestamp: frame.timestamp! })
						return true
					},
					onReady: () => clock.start(),
					onEnd: () => {
						clearTimeout(timer)
						resolve()
					},
					onError: error => {
						clearTimeout(timer)
						reject(error)
					}
				})
				feeder.start()
			})
			expect(frames).toHaveLength(3)
			expect(frames.every(frame => frame.length === (32 * 24 * 3) / 2 && Number.isSafeInteger(frame.timestamp))).toBe(
				true
			)
			expect(frames.map(frame => frame.timestamp)).toEqual([0, 66667, 133333])
		} finally {
			feeder?.stop()
			// Only the synthetic file and the empty directory created by this test are removed.
			if (readdirSync(directory).includes('source.mp4')) rmSync(file)
			rmdirSync(directory)
		}
	}, 15000)
})
