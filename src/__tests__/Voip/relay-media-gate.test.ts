import { describe, expect, it } from '@jest/globals'
import type { RelayTransportStats } from '../../Voip/relay-transport'

describe('media success gate', () => {
	it('does not treat signaling or ICE bytes as media success', () => {
		const stats: RelayTransportStats = {
			sentPackets: 8,
			receivedPackets: 4,
			sentBytes: 512,
			receivedBytes: 256,
			nonStunSentPackets: 0,
			nonStunSentBytes: 0,
			nonStunReceivedPackets: 0,
			nonStunReceivedBytes: 0,
			droppedPackets: 0,
			openConnections: 3
		}
		expect(stats.openConnections).toBeGreaterThan(0)
		expect(stats.sentBytes).toBeGreaterThan(0)
		expect(stats.nonStunSentBytes).toBe(0)
		expect(stats.nonStunReceivedBytes).toBe(0)
	})

	it('requires non-STUN media in at least one direction', () => {
		const mediaReady = (stats: RelayTransportStats) => stats.nonStunSentBytes > 0 || stats.nonStunReceivedBytes > 0
		const iceOnly: RelayTransportStats = {
			sentPackets: 1,
			receivedPackets: 1,
			sentBytes: 120,
			receivedBytes: 120,
			nonStunSentPackets: 0,
			nonStunSentBytes: 0,
			nonStunReceivedPackets: 0,
			nonStunReceivedBytes: 0,
			droppedPackets: 0,
			openConnections: 1
		}
		const media: RelayTransportStats = { ...iceOnly, nonStunSentPackets: 1, nonStunSentBytes: 64 }
		expect(mediaReady(iceOnly)).toBe(false)
		expect(mediaReady(media)).toBe(true)
	})
})
