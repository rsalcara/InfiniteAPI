import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'

export type ProbedMedia = {
	/** Seconds; > 0 and <= 3600. */
	duration: number
	audio: boolean
	video: { width: number; height: number; rotation: number } | null
}

type ProbedStream = {
	codec_type?: string
	disposition?: { attached_pic?: number }
	width?: number
	height?: number
	side_data_list?: Array<{ rotation?: number; displaymatrix?: string }>
}

/**
 * Media sources are local files only. Anything with a protocol prefix (http:,
 * lavfi:, concat:, data:, tcp:, ...) is rejected before it reaches FFmpeg —
 * both are SSRF vectors when the consumer lets external input into
 * `playback.source` or a string `audioSource`. Windows drive paths survive
 * the check.
 */
export function assertLocalMediaPath(source: string): void {
	const value = source.trim()
	if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^[a-z]:[\\/]/i.test(value)) {
		throw new Error('media_source_remote_forbidden')
	}

	const stat = statSync(resolvePath(value), { throwIfNoEntry: false })
	if (!stat?.isFile()) throw new Error('media_source_unreadable')
}

/**
 * Probe a local media file with ffprobe (ships with FFmpeg, already a runtime
 * dependency for playback). Consumers do not need to duplicate this: the SDK
 * probes playback sources itself before dialing.
 */
export function probeMediaFile(file: string): Promise<ProbedMedia> {
	return new Promise((resolve, reject) => {
		assertLocalMediaPath(file)
		const proc = spawn(
			'ffprobe',
			[
				'-v',
				'error',
				'-protocol_whitelist',
				'file,pipe',
				'-show_entries',
				'format=duration:stream=codec_type,codec_name,profile,pix_fmt,width,height,avg_frame_rate,side_data_list:stream_side_data=rotation,displaymatrix',
				'-of',
				'json',
				file
			],
			{ timeout: 10_000 }
		)
		let out = ''
		proc.stdout.on('data', chunk => {
			if (out.length < 131072) out += String(chunk)
		})
		proc.on('error', () => reject(new Error('media_probe_unavailable')))
		proc.on('close', code => {
			if (code !== 0) return reject(new Error('media_invalid'))
			try {
				const parsed = JSON.parse(out) as { format?: { duration?: string }; streams?: ProbedStream[] }
				const duration = Number(parsed.format?.duration)
				// MP3/M4A cover art shows up as a video stream: ignore attached pictures so
				// an audio file is not mistaken for a video call.
				const stream = parsed.streams?.find(item => item.codec_type === 'video' && !item.disposition?.attached_pic)
				const audio = !!parsed.streams?.some(item => item.codec_type === 'audio')
				if (!(duration > 0) || duration > 3600) throw new Error('media_duration_invalid')
				if (
					stream &&
					!(
						Number.isInteger(stream.width) &&
						Number.isInteger(stream.height) &&
						stream.width! > 0 &&
						stream.height! > 0 &&
						stream.width! <= 3840 &&
						stream.height! <= 3840
					)
				)
					throw new Error('media_dimensions_invalid')
				const rotation = Number(stream?.side_data_list?.find(item => Number.isFinite(item.rotation))?.rotation ?? 0)
				resolve({
					duration,
					audio,
					video: stream
						? { width: stream.width!, height: stream.height!, rotation: ((rotation % 360) + 360) % 360 }
						: null
				})
			} catch (error) {
				reject(error instanceof Error ? error : new Error('media_invalid'))
			}
		})
	})
}

/**
 * Playback canvas derived from the source shape. Preserve the phone portrait
 * canvas: the official app uses Normal for portrait capture. Portrait sources
 * are rotated 90° counter-clockwise by the feeder and declared Rotate90 so the
 * receiver shows them upright; landscape sources keep Normal with the pixels
 * already upright. The buffer stays close to the encoder target the peer
 * negotiates (~480x268, same as the validated live path).
 */
export function derivePlaybackVideo(video: { width: number; height: number; rotation: number }): {
	width: 480
	height: 272
	fps: 15
	orientation: 0 | 90
} {
	const portrait = video.rotation === 90 || video.rotation === 270 || video.height > video.width
	return { width: 480, height: 272, fps: 15, orientation: portrait ? 90 : 0 }
}
