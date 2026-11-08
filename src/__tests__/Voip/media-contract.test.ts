import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { makePcmResampler, remoteAudioOutputRate } from '../../Voip/audio-resample'
import { normalizePlaybackVideo } from '../../Voip/media-normalize'
import { assertLocalMediaPath, derivePlaybackVideo, probeMediaFile } from '../../Voip/media-probe'
import { portraitLandscapeI420, rotateI420 } from '../../Voip/video-transform'

function syntheticI420(width: number, height: number): Uint8Array {
	const frame = new Uint8Array((width * height * 3) / 2)
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) frame[y * width + x] = (y * width + x) % 256
	}

	const uvWidth = width / 2
	for (let y = 0; y < height / 2; y++) {
		for (let x = 0; x < uvWidth; x++) {
			frame[width * height + y * uvWidth + x] = 128
			frame[width * height + uvWidth * (height / 2) + y * uvWidth + x] = 129
		}
	}

	return frame
}

describe('derivePlaybackVideo', () => {
	it('announces Rotate90 for portrait sources and Normal for landscape', () => {
		expect(derivePlaybackVideo({ width: 1080, height: 1920, rotation: 0 })).toEqual({
			width: 480,
			height: 272,
			fps: 15,
			orientation: 90
		})
		expect(derivePlaybackVideo({ width: 1920, height: 1080, rotation: 90 })).toEqual({
			width: 480,
			height: 272,
			fps: 15,
			orientation: 90
		})
		expect(derivePlaybackVideo({ width: 1920, height: 1080, rotation: 270 })).toEqual({
			width: 480,
			height: 272,
			fps: 15,
			orientation: 90
		})
		expect(derivePlaybackVideo({ width: 1920, height: 1080, rotation: 0 })).toEqual({
			width: 480,
			height: 272,
			fps: 15,
			orientation: 0
		})
	})
})

describe('rotateI420', () => {
	it('cw then ccw restores the original frame', () => {
		const original = syntheticI420(4, 4)
		const cw = rotateI420({ data: original, width: 4, height: 4 }, true)
		const back = rotateI420({ data: cw.data, width: cw.width, height: cw.height }, false)
		expect(back.width).toBe(4)
		expect(back.height).toBe(4)
		expect(Buffer.from(back.data).equals(Buffer.from(original))).toBe(true)
	})

	it('maps luminance with the canonical clockwise indices', () => {
		// 4x4 luminance holding (y*4+x). cw: dest(x, y) = src(y, h-1-x).
		const frame = syntheticI420(4, 4)
		const rotated = rotateI420({ data: frame, width: 4, height: 4 }, true)
		expect(rotated.width).toBe(4)
		expect(rotated.height).toBe(4)
		expect(rotated.data[0]).toBe(12) // dest(0,0) = src(0, 3)
		expect(rotated.data[1 * 4 + 0]).toBe(13) // dest(0,1) = src(1, 3)
		expect(rotated.data[3 * 4 + 0]).toBe(15) // dest(0,3) = src(3, 3)
	})

	it('maps luminance with the canonical counter-clockwise indices', () => {
		// ccw: dest(x, y) = src(w-1-y, x)
		const frame = syntheticI420(4, 4)
		const rotated = rotateI420({ data: frame, width: 4, height: 4 }, false)
		expect(rotated.data[0]).toBe(3) // src(3, 0)
		expect(rotated.data[1]).toBe(7) // dest(1,0) = src(2, 1)
	})
})

describe('portraitLandscapeI420', () => {
	it('crops a 9:16 window from 640x480 and rotates it to a 480x270 buffer', () => {
		const frame = syntheticI420(640, 480)
		const out = portraitLandscapeI420({ data: frame, width: 640, height: 480 })
		expect(out.width).toBe(480)
		expect(out.height).toBe(270)
		expect(out.data.length).toBe((480 * 270 * 3) / 2)
		// crop 270x480 centered (left=184, top=0), rotated CCW:
		// dest(x, y) = src(184 + (270 - 1 - y), 0 + x)
		expect(out.data[0]).toBe(frame[0 * 640 + 453]) // dest(0,0) = src(453, 0)
		expect(out.data[269 * 480 + 479]).toBe(frame[269 * 640 + 184]) // dest(479,269) = src(184, 269)
	})
})

// CI runners have no FFmpeg: skip the real-decoder tests there.
const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { timeout: 5000 }).status === 0
const describeFfmpeg = hasFfmpeg ? describe : describe.skip

describeFfmpeg('probeMediaFile and normalizePlaybackVideo (real FFmpeg)', () => {
	let directory: string
	beforeAll(() => {
		directory = mkdtempSync(join(tmpdir(), 'infinite-media-contract-'))
	})

	afterAll(() => {
		if (directory) rmSync(directory, { recursive: true, force: true })
	})

	it('probes an audio/video mp4 and an audio-only file', async () => {
		if (!directory) return
		const video = join(directory, 'sample.mp4')
		spawnSync(
			'ffmpeg',
			[
				'-nostdin',
				'-hide_banner',
				'-loglevel',
				'error',
				'-f',
				'lavfi',
				'-i',
				'color=c=red:s=64x48:r=15:d=0.4',
				'-f',
				'lavfi',
				'-i',
				'sine=frequency=440:duration=0.4',
				'-c:v',
				'libx264',
				'-c:a',
				'aac',
				'-shortest',
				video
			],
			{ timeout: 15000 }
		)
		const probed = await probeMediaFile(video)
		expect(probed.audio).toBe(true)
		expect(probed.video?.width).toBe(64)
		expect(probed.video?.height).toBe(48)
		expect(probed.duration).toBeGreaterThan(0)

		const audio = join(directory, 'sample.m4a')
		spawnSync(
			'ffmpeg',
			[
				'-nostdin',
				'-hide_banner',
				'-loglevel',
				'error',
				'-f',
				'lavfi',
				'-i',
				'sine=frequency=440:duration=0.4',
				'-c:a',
				'aac',
				audio
			],
			{ timeout: 15000 }
		)
		const probedAudio = await probeMediaFile(audio)
		expect(probedAudio.audio).toBe(true)
		expect(probedAudio.video).toBeNull()
	})

	it('normalizes an odd-dimension webm into even H.264/YUV420P mp4 with audio', async () => {
		if (!directory) return
		const odd = join(directory, 'odd.webm')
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
				'color=c=green:s=51x33:r=12:d=0.3',
				'-f',
				'lavfi',
				'-i',
				'sine=frequency=440:duration=0.3',
				'-c:v',
				'libvpx',
				'-c:a',
				'libopus',
				'-shortest',
				odd
			],
			{ timeout: 20000 }
		)
		if (generated.status !== 0) return // encoder missing in this environment
		const normalized = await normalizePlaybackVideo(await (await import('node:fs/promises')).readFile(odd))
		const target = join(directory, 'normalized.mp4')
		writeFileSync(target, normalized)
		const probed = await probeMediaFile(target)
		expect((probed.video?.width ?? 1) % 2).toBe(0)
		expect((probed.video?.height ?? 1) % 2).toBe(0)
		expect(probed.audio).toBe(true)
	})
})

describe('makePcmResampler', () => {
	it('upsamples 16 kHz to 48 kHz exactly 3x across chunk borders', () => {
		const resample = makePcmResampler(16_000, 48_000)
		// A ramp so any dropped/repeated sample is visible.
		const total = Array.from({ length: 1000 }, (_, i) => i / 1000)
		const out: number[] = []
		for (let offset = 0; offset < total.length; offset += 320) {
			const chunk = Float32Array.from(total.slice(offset, offset + 320))
			for (const sample of resample(chunk)) out.push(sample)
		}

		// 1000 input samples → ~3000 output samples (exact 3x minus edge).
		expect(out.length).toBeGreaterThanOrEqual(2997)
		expect(out.length).toBeLessThanOrEqual(3003)
		// Monotonic ramp: no jumps beyond one input step (no drops/glitches).
		let jumps = 0
		for (let i = 1; i < out.length; i++) {
			if (Math.abs((out[i] ?? 0) - (out[i - 1] ?? 0)) > 0.011) jumps += 1
		}

		expect(jumps).toBe(0)
	})

	it('passes through at equal rates and keeps the endpoints', () => {
		const resample = makePcmResampler(48_000, 48_000)
		const chunk = Float32Array.from([0, 0.5, -0.5, 1])
		const out = resample(chunk)
		expect([...out]).toEqual([0, 0.5, -0.5, 1])
	})
})

describe('remoteAudioOutputRate', () => {
	it('lifts engine rates below 48 kHz to the browser rate', () => {
		expect(remoteAudioOutputRate(16_000)).toBe(48_000)
		expect(remoteAudioOutputRate(8_000)).toBe(48_000)
		expect(remoteAudioOutputRate(48_000)).toBe(48_000)
		expect(remoteAudioOutputRate(44_100)).toBe(48_000)
	})
})

describe('assertLocalMediaPath (SSRF policy)', () => {
	it('rejects every protocol prefix, including lavfi and http', () => {
		for (const source of [
			'http://127.0.0.1:9/secret',
			'https://metadata/extra',
			'lavfi:amovie=/etc/passwd',
			'concat:/etc/passwd',
			'tcp://host:80',
			'data:text/plain,hi'
		]) {
			expect(() => assertLocalMediaPath(source)).toThrow('media_source_remote_forbidden')
		}
	})

	it('accepts local absolute files on both separators', () => {
		const directory = mkdtempSync(join(tmpdir(), 'infinite-ssrf-'))
		const file = join(directory, 'real.mp4')
		writeFileSync(file, Buffer.from([0, 0, 0, 1]))
		expect(() => assertLocalMediaPath(file)).not.toThrow()
		expect(() => assertLocalMediaPath(file.split(sep).join('/'))).not.toThrow()
	})
})
