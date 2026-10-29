import { proto } from '../../../WAProto/index.js'
import {
	encodeLiveLocationUpdate,
	liveLocationDisableNode,
	liveLocationFinalNode,
	liveLocationIqReply,
	liveLocationUpdateNode,
	validateLiveLocationPosition
} from '../../Utils/live-location'

describe('live-location update payload and stanzas', () => {
	it('encodes an update with rounded accuracy and bearing, and the offset only when given', () => {
		const update = proto.Message.decode(
			encodeLiveLocationUpdate({
				degreesLatitude: -23.5,
				degreesLongitude: -46.6,
				accuracyInMeters: 4.6,
				speedInMps: 1.5,
				degreesClockwiseFromMagneticNorth: 90.4
			})
		).liveLocationMessage!
		expect(update).toMatchObject({
			degreesLatitude: -23.5,
			degreesLongitude: -46.6,
			accuracyInMeters: 5,
			degreesClockwiseFromMagneticNorth: 90
		})
		expect(update.speedInMps).toBeCloseTo(1.5)
		expect(update.timeOffset ?? 0).toBe(0)
		const final = proto.Message.decode(encodeLiveLocationUpdate({ degreesLatitude: 0, degreesLongitude: 0 }, 120))
		expect(final.liveLocationMessage!.timeOffset).toBe(120)
	})

	it('rejects a position outside the map', () => {
		expect(() => validateLiveLocationPosition({ degreesLatitude: 91, degreesLongitude: 0 })).toThrow('degreesLatitude')
		expect(() => validateLiveLocationPosition({ degreesLatitude: 0, degreesLongitude: 0, timestampMs: -1 })).toThrow(
			'timestampMs'
		)
	})

	it('builds the update, final, disable and iq reply nodes', () => {
		const ciphertext = Buffer.from([0x33, 1, 2])
		const enc = { tag: 'enc', attrs: { v: '2', type: 'frskmsg' }, content: ciphertext }
		expect(liveLocationUpdateNode(ciphertext, 7)).toEqual({
			tag: 'ib',
			attrs: {},
			content: [{ tag: 'location', attrs: { elapsed: '7' }, content: [enc] }]
		})
		expect(liveLocationUpdateNode(ciphertext, 0).content).toEqual([{ tag: 'location', attrs: {}, content: [enc] }])
		expect(liveLocationFinalNode('n1', '5511@s.whatsapp.net', 'MSG', ciphertext)).toEqual({
			tag: 'notification',
			attrs: { id: 'n1', to: '5511@s.whatsapp.net', type: 'location' },
			content: [{ tag: 'location', attrs: { final: 'MSG' }, content: [enc] }]
		})
		expect(liveLocationDisableNode('n2', '5511@s.whatsapp.net', 4)).toEqual({
			tag: 'notification',
			attrs: { id: 'n2', type: 'location', to: '5511@s.whatsapp.net' },
			content: [{ tag: 'disable', attrs: { id: '4' } }]
		})
		expect(liveLocationIqReply('s.whatsapp.net', 'q1', 0)).toEqual({
			tag: 'iq',
			attrs: { to: 's.whatsapp.net', id: 'q1', type: 'result' }
		})
		expect(liveLocationIqReply('s.whatsapp.net', 'q2', 404)).toEqual({
			tag: 'iq',
			attrs: { to: 's.whatsapp.net', id: 'q2', type: 'error' },
			content: [{ tag: 'error', attrs: { code: '404' } }]
		})
	})
})
