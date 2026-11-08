/**
 * Remote audio leaves the WASM engine at its native rate (16 kHz mono for
 * WhatsApp), while every browser WebRTC sink expects 48 kHz. Consumers should
 * not have to know that: the SDK resamples the remote stream itself, keeping
 * fractional position across chunks so no sample is lost at chunk borders.
 */
export type PcmResampler = (chunk: Float32Array) => Float32Array

export function makePcmResampler(fromRate: number, toRate: number): PcmResampler {
	if (fromRate === toRate) return chunk => chunk
	let buffer = new Float32Array(0)
	let position = 0
	const step = fromRate / toRate
	return chunk => {
		const combined = new Float32Array(buffer.length + chunk.length)
		combined.set(buffer)
		combined.set(chunk, buffer.length)
		buffer = combined
		const out: number[] = []
		while (position + 1 < buffer.length) {
			const index = Math.floor(position)
			const frac = position - index
			const current = buffer[index] ?? 0
			const next = buffer[index + 1] ?? current
			out.push(current + (next - current) * frac)
			position += step
		}

		const keepFrom = Math.floor(position)
		const carried = buffer.subarray(keepFrom)
		buffer = new Float32Array(carried.length)
		buffer.set(carried)
		position -= keepFrom
		return Float32Array.from(out)
	}
}

/** Output rate for remote audio. CALL_AUDIO_OUTPUT_RATE=0 keeps the engine's native rate. */
export function remoteAudioOutputRate(engineRate: number): number {
	const raw = (process.env.CALL_AUDIO_OUTPUT_RATE ?? '').trim()
	if (raw === '0') return engineRate
	const configured = Number(raw)
	if (Number.isFinite(configured) && configured >= 8000 && configured <= 96_000) return configured
	return engineRate < 48_000 ? 48_000 : engineRate
}
