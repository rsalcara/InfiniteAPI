import { spawn } from 'node:child_process'

function ffmpegBuffer(body: Buffer, args: string[], maxBytes: number): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const process = spawn(
			'ffmpeg',
			[
				'-nostdin',
				'-hide_banner',
				'-loglevel',
				'error',
				'-protocol_whitelist',
				'file,pipe',
				'-i',
				'pipe:0',
				...args,
				'pipe:1'
			],
			{
				stdio: ['pipe', 'pipe', 'pipe']
			}
		)
		const chunks: Buffer[] = []
		let size = 0
		let stderr = ''
		process.stdout.on('data', chunk => {
			size += chunk.length
			if (size > maxBytes) {
				process.kill()
				reject(new Error('normalized_media_too_large'))
				return
			}

			chunks.push(chunk)
		})
		process.stderr.on('data', chunk => {
			if (stderr.length < 4096) stderr += String(chunk)
		})
		process.on('error', error => reject(error))
		process.on('close', code => {
			if (code === 0) return resolve(Buffer.concat(chunks))
			const failure = new Error(`media_normalize_failed: ${stderr.trim().slice(0, 200) || `exit ${code}`}`)
			reject(failure)
		})
		process.stdin.on('error', () => {}) // child may exit before consuming the body
		process.stdin.end(body)
	})
}

/**
 * Canonical normalization for WhatsApp-call playback media. Any container the
 * browser can produce becomes H.264 main/YUV420P + AAC in a fragmented MP4
 * with even dimensions and constant 30 fps — the input the playback decoder
 * path expects. Consumers call this on upload and store the result; the
 * playback path never re-normalizes.
 */
export async function normalizePlaybackVideo(body: Buffer, maxBytes = 67_108_864): Promise<Buffer> {
	return ffmpegBuffer(
		body,
		[
			'-map',
			'0:v:0',
			'-map',
			'0:a:0?',
			'-vf',
			'scale=1280:1280:force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2',
			'-r',
			'30',
			'-fps_mode',
			'cfr',
			'-threads',
			'2',
			'-c:v',
			'libx264',
			'-profile:v',
			'main',
			'-level:v',
			'4.1',
			'-preset',
			'veryfast',
			'-pix_fmt',
			'yuv420p',
			'-c:a',
			'aac',
			'-ar',
			'48000',
			'-ac',
			'2',
			'-b:a',
			'128k',
			// Fragmented MP4 streams over the pipe (faststart needs seeking).
			'-movflags',
			'frag_keyframe+empty_moov',
			'-f',
			'mp4'
		],
		maxBytes
	)
}
