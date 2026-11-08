import { jest } from '@jest/globals'
import { type BaileysSocket, SignalingBridge } from '../../Voip/signaling/bridge'
import { encodeBinaryNode } from '../../WABinary/encode'

const turn = () => new Promise<void>(resolve => setImmediate(resolve))

const makeBridge = async () => {
	const token = { token: Buffer.from([1, 2, 3]), timestamp: String(Math.floor(Date.now() / 1000)) }
	const order: string[] = []
	const errors = jest.fn<(error: Error, callId: string) => void>()
	const sink = {
		handleSignalingAck: jest.fn(),
		handleSignalingOffer: jest.fn(),
		handleSignalingMessage: jest.fn(),
		handleSignalingReceipt: jest.fn()
	}
	const sock = {
		authState: {
			creds: { me: { id: '5511000000000@s.whatsapp.net', lid: '111111@lid' } },
			keys: {
				get: jest.fn(async (_type: string, ids: string[]) => Object.fromEntries(ids.map(id => [id, token]))),
				set: jest.fn(async () => undefined)
			}
		},
		signalRepository: {
			lidMapping: {},
			jidToSignalProtocolAddress: (jid: string) => jid,
			validateSession: jest.fn(async () => ({ exists: true })),
			decryptMessage: jest.fn(async () => {
				throw new Error('invalid_call_key')
			})
		},
		generateMessageTag: () => 'stanza-1',
		sendNode: jest.fn(async () => {
			order.push('send')
		}),
		waitForMessage: jest.fn(async () => {
			order.push('listen')
			return { tag: 'ack', attrs: { class: 'call', id: 'stanza-1' } }
		})
	}
	const bridge = new SignalingBridge({ sock: sock as unknown as BaileysSocket, onError: errors })
	await bridge.init()
	bridge.attachEngine(sink as unknown as Parameters<typeof bridge.attachEngine>[0])
	return { bridge, sink, sock, order, errors }
}

describe('SignalingBridge lifecycle', () => {
	it('delivers every call child in order instead of discarding later children', async () => {
		const { bridge, sink, errors } = await makeBridge()
		bridge.processIncomingCall(
			{
				tag: 'call',
				attrs: { from: '222222@lid' },
				content: [
					{ tag: 'accept', attrs: { 'call-id': 'call-1' } },
					{ tag: 'transport', attrs: { 'call-id': 'call-1' } }
				]
			},
			sink as unknown as Parameters<typeof bridge.processIncomingCall>[1],
			'call-1'
		)
		await turn()
		expect(sink.handleSignalingMessage).toHaveBeenCalledTimes(2)
		expect(errors).not.toHaveBeenCalled()
		bridge.dispose()
	})

	it('subscribes to the ACK before sending and forwards it to the engine', async () => {
		const { bridge, sink, order } = await makeBridge()
		bridge.sendSignaling('222222@lid', 'call-1', encodeBinaryNode({ tag: 'transport', attrs: { 'call-id': 'call-1' } }))
		await turn()
		expect(order).toEqual(['listen', 'send'])
		expect(sink.handleSignalingAck).toHaveBeenCalledTimes(1)
		bridge.dispose()
	})

	it('surfaces an ACK timeout with its call identity', async () => {
		const { bridge, sock, errors } = await makeBridge()
		sock.waitForMessage = jest.fn(async () => undefined) as unknown as typeof sock.waitForMessage
		bridge.sendSignaling('222222@lid', 'call-1', encodeBinaryNode({ tag: 'transport', attrs: { 'call-id': 'call-1' } }))
		await turn()
		expect(errors).toHaveBeenCalledWith(expect.objectContaining({ message: 'call_signaling_ack_timeout' }), 'call-1')
		bridge.dispose()
	})

	it('reports decryption failure and still processes a subsequent call child', async () => {
		const { bridge, sink, errors } = await makeBridge()
		bridge.processIncomingCall(
			{
				tag: 'call',
				attrs: { from: '222222@lid' },
				content: [
					{
						tag: 'offer',
						attrs: { 'call-id': 'call-1' },
						content: [{ tag: 'enc', attrs: { type: 'msg' }, content: Buffer.from([1]) }]
					},
					{ tag: 'terminate', attrs: { 'call-id': 'call-1' } }
				]
			},
			sink as unknown as Parameters<typeof bridge.processIncomingCall>[1],
			'call-1'
		)
		await turn()
		expect(errors).toHaveBeenCalledWith(expect.objectContaining({ message: 'invalid_call_key' }), 'call-1')
		expect(sink.handleSignalingOffer).not.toHaveBeenCalled()
		expect(sink.handleSignalingMessage).toHaveBeenCalledTimes(1)
		bridge.dispose()
	})

	it('does not deliver queued signaling after disposal', async () => {
		const { bridge, sink, sock, errors } = await makeBridge()
		bridge.sendSignaling('222222@lid', 'call-1', encodeBinaryNode({ tag: 'transport', attrs: { 'call-id': 'call-1' } }))
		bridge.processIncomingCall(
			{
				tag: 'call',
				attrs: { from: '222222@lid' },
				content: [{ tag: 'accept', attrs: { 'call-id': 'call-1' } }]
			},
			sink as unknown as Parameters<typeof bridge.processIncomingCall>[1],
			'call-1'
		)
		bridge.dispose()
		await turn()
		expect(sock.sendNode).not.toHaveBeenCalled()
		expect(sink.handleSignalingMessage).not.toHaveBeenCalled()
		expect(errors).not.toHaveBeenCalled()
	})
})
