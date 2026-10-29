import { Boom } from '@hapi/boom'
import { proto } from '../../WAProto/index.js'
import type { BinaryNode } from '../WABinary'

export const LIVE_LOCATION_DURATIONS = [900, 3600, 28800] as const

export interface LiveLocationSendOptions {
	degreesLatitude: number
	degreesLongitude: number
	/** Share window in seconds. WhatsApp currently offers 15 minutes, 1 hour, or 8 hours. */
	durationSecs?: number
	/** Android UI label: "Add comment". Stored in LiveLocationMessage.caption. */
	comment?: string
	/** @deprecated Use `comment`; retained for API compatibility. */
	caption?: string
	accuracyInMeters?: number
	speedInMps?: number
	degreesClockwiseFromMagneticNorth?: number
	sequenceNumber?: number
	jpegThumbnail?: Uint8Array
}

export const LIVE_LOCATION_LINKED_DEVICE_UNSUPPORTED = 'LIVE_LOCATION_LINKED_DEVICE_UNSUPPORTED'

/**
 * The official Android client allows a share to start only when its own
 * registration device id is zero (the primary phone). QR/pair-code sessions
 * have a positive device id even when they advertise an Android transport:
 * from a linked Android device the server accepts the share and does not
 * deliver it (tested on 2026-10-29), so it is refused before the relay.
 */
export const assertCanStartLiveLocation = (deviceId: number | undefined): void => {
	if (deviceId !== undefined && deviceId > 0) {
		throw new Boom('Live location cannot be started by a linked device; use the primary phone', {
			statusCode: 501,
			data: {
				code: LIVE_LOCATION_LINKED_DEVICE_UNSUPPORTED,
				deviceId,
				requiredDeviceId: 0
			}
		})
	}
}

const assertFiniteRange = (value: number, field: string, minimum: number, maximum: number) => {
	if (!Number.isFinite(value) || value < minimum || value > maximum) {
		throw new Boom(`${field} must be a finite number between ${minimum} and ${maximum}`, {
			statusCode: 400,
			data: { field, value, minimum, maximum }
		})
	}
}

const assertOptionalNonNegative = (value: number | undefined, field: string) => {
	if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
		throw new Boom(`${field} must be a finite non-negative number`, {
			statusCode: 400,
			data: { field, value }
		})
	}
}

/** Validates caller-controlled values before encoding or persisting a live-location share. */
export const validateLiveLocationSendOptions = (location: LiveLocationSendOptions): number => {
	assertFiniteRange(location.degreesLatitude, 'degreesLatitude', -90, 90)
	assertFiniteRange(location.degreesLongitude, 'degreesLongitude', -180, 180)
	assertOptionalNonNegative(location.accuracyInMeters, 'accuracyInMeters')
	assertOptionalNonNegative(location.speedInMps, 'speedInMps')

	if (location.degreesClockwiseFromMagneticNorth !== undefined) {
		assertFiniteRange(location.degreesClockwiseFromMagneticNorth, 'degreesClockwiseFromMagneticNorth', 0, 360)
	}

	if (
		location.sequenceNumber !== undefined &&
		(!Number.isSafeInteger(location.sequenceNumber) || location.sequenceNumber < 0)
	) {
		throw new Boom('sequenceNumber must be a non-negative safe integer', {
			statusCode: 400,
			data: { field: 'sequenceNumber', value: location.sequenceNumber }
		})
	}

	const durationSecs = location.durationSecs ?? LIVE_LOCATION_DURATIONS[0]
	if (!LIVE_LOCATION_DURATIONS.includes(durationSecs as (typeof LIVE_LOCATION_DURATIONS)[number])) {
		throw new Boom('Live-location duration must be 900, 3600, or 28800 seconds', {
			statusCode: 400,
			data: { durationSecs, allowed: LIVE_LOCATION_DURATIONS }
		})
	}

	return durationSecs
}

/** A position of the account's live location, as the app's `X/BgD`. */
export interface LiveLocationPosition {
	degreesLatitude: number
	degreesLongitude: number
	accuracyInMeters?: number
	speedInMps?: number
	degreesClockwiseFromMagneticNorth?: number
	/** When the position was taken, in ms; now when left out. */
	timestampMs?: number
}

/**
 * The app reports for 12 s when a share starts, before anyone asks
 * (`LocationSharingService.A02`), and then for each `<start duration>` the server sends.
 */
export const LIVE_LOCATION_START_REPORTING_MS = 12_000
/** While reporting, the last position is sent again at this interval. */
export const LIVE_LOCATION_REPORT_INTERVAL_MS = 5_000

/** Checks a position update before it replaces the account's live location. */
export const validateLiveLocationPosition = (position: LiveLocationPosition): void => {
	assertFiniteRange(position.degreesLatitude, 'degreesLatitude', -90, 90)
	assertFiniteRange(position.degreesLongitude, 'degreesLongitude', -180, 180)
	assertOptionalNonNegative(position.accuracyInMeters, 'accuracyInMeters')
	assertOptionalNonNegative(position.speedInMps, 'speedInMps')
	if (position.degreesClockwiseFromMagneticNorth !== undefined) {
		assertFiniteRange(position.degreesClockwiseFromMagneticNorth, 'degreesClockwiseFromMagneticNorth', 0, 360)
	}

	assertOptionalNonNegative(position.timestampMs, 'timestampMs')
}

/**
 * The plaintext of a location update (`X/NJG.A00`): latitude and longitude, the
 * accuracy, speed and bearing when known, and the seconds since the share
 * started only in the final position.
 */
export const encodeLiveLocationUpdate = (position: LiveLocationPosition, timeOffset?: number): Uint8Array =>
	proto.Message.encode({
		liveLocationMessage: {
			degreesLatitude: position.degreesLatitude,
			degreesLongitude: position.degreesLongitude,
			...(position.accuracyInMeters !== undefined ? { accuracyInMeters: Math.round(position.accuracyInMeters) } : {}),
			...(position.speedInMps !== undefined ? { speedInMps: position.speedInMps } : {}),
			...(position.degreesClockwiseFromMagneticNorth !== undefined
				? { degreesClockwiseFromMagneticNorth: Math.round(position.degreesClockwiseFromMagneticNorth) }
				: {}),
			...(timeOffset !== undefined ? { timeOffset } : {})
		}
	}).finish()

/** `<enc v="2" type="frskmsg">` of a payload under the location fast-ratchet key (`X/EOC.A03`). */
const liveLocationEnc = (ciphertext: Uint8Array): BinaryNode => ({
	tag: 'enc',
	attrs: { v: '2', type: 'frskmsg' },
	content: ciphertext
})

/** A position for whoever is watching (`X/CKS` case 4): `<ib><location elapsed>`, elapsed in seconds. */
export const liveLocationUpdateNode = (ciphertext: Uint8Array, elapsedSeconds: number): BinaryNode => ({
	tag: 'ib',
	attrs: {},
	content: [
		{
			tag: 'location',
			attrs: elapsedSeconds > 0 ? { elapsed: String(elapsedSeconds) } : {},
			content: [liveLocationEnc(ciphertext)]
		}
	]
})

/** The last position of a share, to its chat (`X/C15Z.A01`, SendFinalLiveLocationNotificationJob). */
export const liveLocationFinalNode = (
	id: string,
	chatJid: string,
	messageId: string,
	ciphertext: Uint8Array
): BinaryNode => ({
	tag: 'notification',
	attrs: { id, to: chatJid, type: 'location' },
	content: [{ tag: 'location', attrs: { final: messageId }, content: [liveLocationEnc(ciphertext)] }]
})

/** The end of sharing in a chat (SendDisableLiveLocationJob), with the next sequence number. */
export const liveLocationDisableNode = (id: string, chatJid: string, sequenceNumber: number): BinaryNode => ({
	tag: 'notification',
	attrs: { id, type: 'location', to: chatJid },
	content: [{ tag: 'disable', attrs: { id: String(sequenceNumber) } }]
})

/** The answer to the server's `<start>`, `<stop>` or `<enable>` (`X/C15Z.A02`); 0 is a result. */
export const liveLocationIqReply = (to: string, id: string, code: number): BinaryNode =>
	code === 0
		? { tag: 'iq', attrs: { to, id, type: 'result' } }
		: { tag: 'iq', attrs: { to, id, type: 'error' }, content: [{ tag: 'error', attrs: { code: String(code) } }] }
