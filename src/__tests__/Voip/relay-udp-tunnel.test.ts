import { afterEach, describe, expect, it } from '@jest/globals'
import { createSocket, type Socket } from 'node:dgram'
import { RelayRtcTransport } from '../../Voip/relay-udp-transport'

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

async function echoServer(): Promise<{ socket: Socket; port: number }> {
	const socket = createSocket({ type: 'udp4' })
	await new Promise<void>(resolve => socket.bind(0, '127.0.0.1', resolve))
	socket.on('message', (data, rinfo) => socket.send(data, rinfo.port, rinfo.address))
	return { socket, port: socket.address().port }
}

describe('relay udp transport tunnel', () => {
	const transports: RelayRtcTransport[] = []
	const sockets: Socket[] = []

	afterEach(async () => {
		await Promise.all(transports.splice(0).map(transport => transport.closeAll()))
		await Promise.all(sockets.splice(0).map(socket => new Promise<void>(resolve => socket.close(() => resolve()))))
	})

	it('sends an IPv6 relay over its IPv4 sibling and returns the IPv6 identity', async () => {
		const { socket: echo, port } = await echoServer()
		sockets.push(echo)
		const received: Array<{ ip: string; port: number }> = []
		const errors: Error[] = []
		const transport = new RelayRtcTransport({
			onTransportMessage: (_data, ip, incomingPort) => received.push({ ip, port: incomingPort }),
			onError: error => errors.push(error)
		})
		transports.push(transport)

		transport.updateRelayList({
			relay_key: 'key',
			relay_tokens: ['token'],
			relays: [
				{
					relay_id: 1,
					relay_name: 'dual-stack',
					token_id: 0,
					addresses: [{ protocol: 0, ipv4: '127.0.0.1', port, ipv6: '2001:db8::1', port_v6: port }]
				}
			]
		})

		await wait(50)
		expect(transport.send(new Uint8Array([1, 2, 3]), '2001:db8::1', port)).toBe(3)

		await wait(300)
		expect(received.length).toBeGreaterThan(0)
		// The engine believes it talks to the IPv6 identity, so the reply must
		// arrive under that identity even though the bytes came over IPv4.
		expect(received[0]!.ip).toBe('2001:db8::1')
		expect(errors).toHaveLength(0)
		// Stats only count after the socket confirms the datagram.
		expect(transport.getStats().sentPackets).toBeGreaterThan(0)
	})

	it('keeps the IPv4 identity when the engine itself targets IPv4', async () => {
		const { socket: echo, port } = await echoServer()
		sockets.push(echo)
		const received: Array<{ ip: string; port: number }> = []
		const transport = new RelayRtcTransport({
			onTransportMessage: (_data, ip, incomingPort) => received.push({ ip, port: incomingPort }),
			onError: () => undefined
		})
		transports.push(transport)

		transport.updateRelayList({
			relay_key: 'key',
			relay_tokens: ['token'],
			relays: [
				{
					relay_id: 1,
					relay_name: 'dual-stack',
					token_id: 0,
					addresses: [{ protocol: 0, ipv4: '127.0.0.1', port, ipv6: '2001:db8::1', port_v6: port }]
				}
			]
		})

		await wait(50)
		transport.send(new Uint8Array([4, 5, 6]), '127.0.0.1', port)

		await wait(300)
		expect(received.length).toBeGreaterThan(0)
		expect(received[0]!.ip).toBe('127.0.0.1')
	})

	it('reattributes replies when the engine switches from tunnelled v6 to direct IPv4', async () => {
		const { socket: echo, port } = await echoServer()
		sockets.push(echo)
		const received: Array<{ ip: string; port: number }> = []
		const transport = new RelayRtcTransport({
			onTransportMessage: (_data, ip, incomingPort) => received.push({ ip, port: incomingPort }),
			onError: () => undefined
		})
		transports.push(transport)

		transport.updateRelayList({
			relay_key: 'key',
			relay_tokens: ['token'],
			relays: [
				{
					relay_id: 1,
					relay_name: 'dual-stack',
					token_id: 0,
					addresses: [{ protocol: 0, ipv4: '127.0.0.1', port, ipv6: '2001:db8::1', port_v6: port }]
				}
			]
		})

		await wait(50)
		transport.send(new Uint8Array([1]), '2001:db8::1', port)
		await wait(300)
		const afterTunnel = received.at(-1)!.ip
		expect(afterTunnel).toBe('2001:db8::1')

		// A direct IPv4 send must win the endpoint back: the next reply belongs
		// to the IPv4 identity, not to the tunnelled one.
		transport.send(new Uint8Array([2]), '127.0.0.1', port)
		await wait(300)
		const afterDirect = received.at(-1)!.ip
		expect(afterDirect).toBe('127.0.0.1')
	})

	it('does not report a missing-route family as a call error', async () => {
		const errors: Error[] = []
		const transport = new RelayRtcTransport({
			onTransportMessage: () => undefined,
			onError: error => errors.push(error)
		})
		transports.push(transport)

		transport.updateRelayList({
			relay_key: 'key',
			relay_tokens: ['token'],
			relays: [
				{
					relay_id: 2,
					relay_name: 'v6-only',
					token_id: 0,
					addresses: [{ protocol: 0, ipv6: '2001:db8::2', port_v6: 3478 }]
				}
			]
		})

		await wait(50)
		transport.send(new Uint8Array([7]), '2001:db8::2', 3478)
		await wait(300)
		expect(errors).toHaveLength(0)
	})
})
