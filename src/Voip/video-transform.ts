/**
 * Pixel geometry for WhatsApp video calls. These transforms encode the
 * validated contract with the official client: a portrait canvas fed as a
 * landscape buffer rotated 90° counter-clockwise and announced with Rotate90,
 * and remote phone frames that arrive in raw sensor orientation without
 * rotation metadata.
 */

/** Rotate a planar I420 frame 90° clockwise (cw) or counter-clockwise. */
export function rotateI420(
	frame: { data: Uint8Array | Uint8ClampedArray; width: number; height: number },
	cw: boolean
): { data: Uint8Array; width: number; height: number } {
	const w = frame.width
	const h = frame.height
	const outW = h
	const outH = w
	const out = new Uint8Array((outW * outH * 3) / 2)
	const yIn = frame.data.subarray(0, w * h)
	const yOut = out.subarray(0, outW * outH)
	for (let y = 0; y < outH; y++) {
		for (let x = 0; x < outW; x++) {
			// cw: dest(x, y) = src(col = y, row = h - 1 - x)
			// ccw: dest(x, y) = src(col = w - 1 - y, row = x)
			const sx = cw ? y : w - 1 - y
			const sy = cw ? h - 1 - x : x
			yOut[y * outW + x] = yIn[sy * w + sx] ?? 16
		}
	}

	const inUvW = Math.floor(w / 2)
	const outUvW = Math.floor(outW / 2)
	const outUvH = Math.floor(outH / 2)
	const uIn = frame.data.subarray(w * h, w * h + inUvW * Math.floor(h / 2))
	const vIn = frame.data.subarray(w * h + inUvW * Math.floor(h / 2))
	const uOut = out.subarray(outW * outH, outW * outH + outUvW * outUvH)
	const vOut = out.subarray(outW * outH + outUvW * outUvH)
	const inUvH = Math.floor(h / 2)
	for (let y = 0; y < outUvH; y++) {
		for (let x = 0; x < outUvW; x++) {
			const sx = cw ? y : Math.floor(w / 2) - 1 - y
			const sy = cw ? inUvH - 1 - x : x
			const input = sy * inUvW + sx
			const output = y * outUvW + x
			uOut[output] = uIn[input] ?? 128
			vOut[output] = vIn[input] ?? 128
		}
	}

	return { data: out, width: outW, height: outH }
}

/**
 * Official pipeline: crop the camera to a portrait 9:16 region, then rotate
 * the pixels 90° counter-clockwise. The receiver applies Rotate90 (90°
 * clockwise) and shows the call upright full-screen, like a phone camera.
 */
export function portraitLandscapeI420(frame: { data: Uint8Array | Uint8ClampedArray; width: number; height: number }): {
	data: Uint8Array
	width: number
	height: number
} {
	const sourceWidth = frame.width
	const sourceHeight = frame.height
	// Step 1: center-crop a 9:16 region from the landscape camera feed.
	const cropWidth = Math.min(sourceWidth, Math.floor((sourceHeight * 9) / 16) & ~1)
	const cropHeight = Math.min(sourceHeight, Math.floor((cropWidth * 16) / 9) & ~1)
	const left = Math.max(0, Math.floor((sourceWidth - cropWidth) / 2) & ~1)
	const top = Math.max(0, Math.floor((sourceHeight - cropHeight) / 2) & ~1)
	// Step 2: rotate the cropped region 90° counter-clockwise.
	// dest(x, y) = src(left + (cropWidth - 1 - y), top + x)
	const outWidth = cropHeight
	const outHeight = cropWidth
	const out = new Uint8Array((outWidth * outHeight * 3) / 2)
	const pixels = frame.data
	const yIn = pixels.subarray(0, sourceWidth * sourceHeight)
	const uIn = pixels.subarray(
		sourceWidth * sourceHeight,
		sourceWidth * sourceHeight + (sourceWidth / 2) * (sourceHeight / 2)
	)
	const vIn = pixels.subarray(sourceWidth * sourceHeight + (sourceWidth / 2) * (sourceHeight / 2))
	const yOut = out.subarray(0, outWidth * outHeight)
	const uOut = out.subarray(outWidth * outHeight, outWidth * outHeight + (outWidth / 2) * (outHeight / 2))
	const vOut = out.subarray(outWidth * outHeight + (outWidth / 2) * (outHeight / 2))
	for (let y = 0; y < outHeight; y++) {
		for (let x = 0; x < outWidth; x++) {
			const sx = left + (cropWidth - 1 - y)
			const sy = top + x
			yOut[y * outWidth + x] = yIn[sy * sourceWidth + sx] ?? 16
		}
	}

	const inUvWidth = Math.floor(sourceWidth / 2)
	const outUvWidth = Math.floor(outWidth / 2)
	const outUvHeight = Math.floor(outHeight / 2)
	for (let y = 0; y < outUvHeight; y++) {
		for (let x = 0; x < outUvWidth; x++) {
			// Chroma rotates with the same CCW mapping at half resolution.
			const sx = Math.floor(left / 2) + (Math.floor(cropWidth / 2) - 1 - y)
			const sy = Math.floor(top / 2) + x
			const input = sy * inUvWidth + sx
			const output = y * outUvWidth + x
			uOut[output] = uIn[input] ?? 128
			vOut[output] = vIn[input] ?? 128
		}
	}

	return { data: out, width: outWidth, height: outHeight }
}
