import $protobuf from 'protobufjs/minimal.js'
import {
	advanceFastRatchet,
	createFastRatchetSenderKeyState,
	decryptFastRatchet,
	encodeFastRatchetSenderKeyDistribution,
	encryptFastRatchet,
	fastRatchetDigits,
	fastRatchetMessageKey
} from '../../Signal/fast-ratchet'

const decodeFields = (value: Uint8Array) => {
	const reader = $protobuf.Reader.create(value)
	const fields: Array<{ field: number; wire: number; value: number | Uint8Array }> = []
	while (reader.pos < reader.len) {
		const tag = reader.uint32()
		const field = tag >>> 3
		const wire = tag & 7
		fields.push({ field, wire, value: wire === 2 ? reader.bytes() : reader.uint32() })
	}

	return fields
}

describe('Android fast-ratchet live-location wire format', () => {
	it('encodes the A4M distribution as 0x33 + id/iteration/8 chains/signing key', () => {
		const state = createFastRatchetSenderKeyState()
		const encoded = encodeFastRatchetSenderKeyDistribution(state)
		expect(encoded[0]).toBe(0x33)

		const fields = decodeFields(encoded.subarray(1))
		expect(fields.filter(field => field.field === 1).map(field => field.value)).toEqual([state.senderKeyId])
		expect(fields.filter(field => field.field === 2).map(field => field.value)).toEqual([0])
		const chains = fields.filter(field => field.field === 3).map(field => field.value as Uint8Array)
		expect(chains).toHaveLength(8)
		expect(chains[0]).toHaveLength(32)
		expect(chains.slice(1).every(chain => chain.length === 0)).toBe(true)
		expect(fields.find(field => field.field === 4)?.value).toHaveLength(33)
	})
})

describe('Android fast-ratchet cipher (X/SfY, X/RrZ, X/C14440kG.A0T)', () => {
	const seed = Buffer.from(Array.from({ length: 32 }, (_, index) => index))
	const fresh = (): Parameters<typeof advanceFastRatchet>[0] => ({
		chainKeys: [seed, ...new Array<Buffer>(7).fill(Buffer.alloc(0))],
		iteration: 0
	})
	// Message seeds written from the app's Java by a separate implementation.
	const known: Array<[number, string]> = [
		[0, '67fd4bedd22cdcb92152e414ca70b45cd41e934bacf3b77ed75d2ccc4961bbd2'],
		[1, '32885b58c9a47711eb7945b46a4a24dbcaae916ec3996ae2ad58d55c21beb50a'],
		[2, 'd1ff25697c366fc8b392e19b610de507830a6d42c894d3c1b8b59caedcf40ce1'],
		[15, '848c922a81da4349ec730b001d098b1e0aa2f17362e749defdf08752405334ec'],
		[16, '7670f68bda25c1ee4d648fabde2b3fe5b06ba654aa3d872423a7000e8584188f'],
		[17, '332080244309ef4b2fe5a7170a6ba6362aa1499312e82dbb46534e77d0211f2f'],
		[255, '9517ffc250a5534d53f9e6485527e5f8465d8ee5257c658dcfd36aefa3e7fafb'],
		[256, '44dde4f25db98e03b0b4f3b835cfcc2f889fca240085dc3541e79faacc861cf4'],
		[257, '4cfb94805ccedb09d03d61ea0cf91915fc7c24083883f6967f9c7688d73d4d5a'],
		[4095, '3cf4412cb41d40da2cdf11f8e2909b9c5f65e590f3fe37f23ec2345885d4c0ac'],
		[4096, '95a04cadf9936dbcd7ce3e0c109c64441be6e675e03e33c7a3f99cce84c37493'],
		[70000, '15495f45bf926a7c7be6c7ab656b14d6158531516911e53dae3bbd71b97dc7ea']
	]

	it('splits the iteration into one digit per chain, every chain but the last from one', () => {
		expect(fastRatchetDigits(0)).toEqual([1, 1, 1, 1, 1, 1, 1, 0])
		expect(fastRatchetDigits(0x12345678)).toEqual([2, 3, 4, 5, 6, 7, 8, 8])
	})

	it('derives the known message seed at each iteration, stepping one by one', () => {
		let state = fresh()
		const seeds = new Map<number, string>()
		const last = known[known.length - 1]![0]
		while (state.iteration <= last) {
			seeds.set(state.iteration, Buffer.from(fastRatchetMessageKey(state).getSeed()).toString('hex'))
			state = advanceFastRatchet(state)
		}

		for (const [iteration, hex] of known) expect([iteration, seeds.get(iteration)]).toEqual([iteration, hex])
	})

	it('reaches the same seed jumping as the receiver does', () => {
		for (const [iteration, hex] of known.slice(1)) {
			const jumped = advanceFastRatchet(fresh(), iteration)
			expect([iteration, Buffer.from(fastRatchetMessageKey(jumped).getSeed()).toString('hex')]).toEqual([
				iteration,
				hex
			])
		}
	})

	it('signs a v3 sender-key message that the distributed key decrypts, and moves the state on', () => {
		const state = createFastRatchetSenderKeyState()
		const receiver = { ...state }
		const first = encryptFastRatchet(state, Buffer.from('posição 1'))
		const second = encryptFastRatchet(first.state, Buffer.from('posição 2'))
		expect(first.ciphertext[0]).toBe(0x33)
		expect(first.state.iteration).toBe(1)
		expect(second.state.iteration).toBe(2)
		expect(decryptFastRatchet(receiver, second.ciphertext).toString()).toBe('posição 2')
		expect(decryptFastRatchet(receiver, first.ciphertext).toString()).toBe('posição 1')
		const tampered = Buffer.from(first.ciphertext)
		tampered[tampered.length - 1]! ^= 1
		expect(() => decryptFastRatchet(receiver, tampered)).toThrow('Invalid signature')
	})
})
