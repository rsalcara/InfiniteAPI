import $protobuf from 'protobufjs/minimal.js'
import type { SignalDataTypeMap } from '../Types'
import { aesDecryptWithIV, aesEncrypWithIV, hmacSign } from '../Utils/crypto'
import { unpadRandomMax16, writeRandomPadMax16 } from '../Utils/generics'
import { generateSenderKey, generateSenderKeyId, generateSenderSigningKey } from './Group/keyhelper'
import { SenderKeyMessage } from './Group/sender-key-message'
import { SenderMessageKey } from './Group/sender-message-key'

const FAST_RATCHET_VERSION = Buffer.from([0x33])
const FAST_RATCHET_CHAIN_COUNT = 8

export type FastRatchetSenderKeyState = SignalDataTypeMap['fast-ratchet-sender-key']

const writeBytes = ($writer: $protobuf.Writer, field: number, value: Uint8Array): void => {
	$writer.uint32((field << 3) | 2).bytes(value)
}

export const createFastRatchetSenderKeyState = (): FastRatchetSenderKeyState => {
	const signingKey = generateSenderSigningKey()
	return {
		senderKeyId: generateSenderKeyId(),
		iteration: 0,
		chainKeys: [generateSenderKey(), ...new Array(FAST_RATCHET_CHAIN_COUNT - 1).fill(null).map(() => Buffer.alloc(0))],
		signingPublic: signingKey.public,
		signingPrivate: signingKey.private
	}
}

/**
 * A4M/C88Z wire format used by Android's SendLiveLocationKeyJob:
 * 0x33 || protobuf(id=1, iteration=2, repeated chainKeys=3, signingKey=4).
 */
export const encodeFastRatchetSenderKeyDistribution = (state: FastRatchetSenderKeyState): Buffer => {
	const writer = $protobuf.Writer.create()
	writer.uint32(8).uint32(state.senderKeyId)
	writer.uint32(16).uint32(state.iteration)
	for (const chainKey of state.chainKeys) writeBytes(writer, 3, chainKey)
	writeBytes(writer, 4, state.signingPublic)
	return Buffer.concat([FAST_RATCHET_VERSION, Buffer.from(writer.finish())])
}

/** One step of a chain: HMAC-SHA256 keyed by the chain, over one label byte (`X/SfY.A01`). */
const stepChain = (chainKey: Uint8Array, label: number): Buffer => hmacSign(Buffer.from([label & 0xff]), chainKey)

/**
 * The iteration split into one digit per chain, the slowest chain first; every
 * chain but the last counts from one (`X/RrZ.A00`).
 */
export const fastRatchetDigits = (iteration: number, chainCount = FAST_RATCHET_CHAIN_COUNT): number[] => {
	const bits = 32 / chainCount
	const mask = (1 << bits) - 1
	const digits = new Array<number>(chainCount)
	for (let index = 0; index < chainCount; index++) {
		digits[chainCount - index - 1] = (iteration >>> (bits * index)) & mask
	}

	for (let index = 0; index < chainCount - 1; index++) digits[index]!++
	return digits
}

/**
 * The chains at the state's iteration (`X/SfY.A03`): a fresh state holds only the
 * seed and derives every chain from it; any other state already holds them.
 */
const chainsAt = (chainKeys: Uint8Array[], iteration: number): Buffer[] => {
	const count = chainKeys.length
	if (iteration === 0 && count > 1 && chainKeys[1]!.length === 0) {
		const chains = new Array<Buffer>(count)
		for (let index = 0; index < count - 1; index++) {
			const base = index === 0 ? chainKeys[0]! : chains[index]!
			chains[index + 1] = stepChain(base, index + 3)
			chains[index] = stepChain(base, index + 2)
		}

		return chains
	}

	return chainKeys.map(chainKey => Buffer.from(chainKey))
}

/**
 * Moves the ratchet `count` iterations forward (`X/SfY.A02`): each chain steps
 * until its digit is reached, and the chain after it restarts from it whenever
 * it steps into the last value before the new digit.
 */
export const advanceFastRatchet = (
	state: Pick<FastRatchetSenderKeyState, 'chainKeys' | 'iteration'>,
	count = 1
): Pick<FastRatchetSenderKeyState, 'chainKeys' | 'iteration'> => {
	if (!Number.isSafeInteger(count) || count <= 0) throw new Error(`count must be a positive number: ${count}`)
	const iteration = state.iteration + count
	const reached = fastRatchetDigits(state.iteration, state.chainKeys.length)
	const target = fastRatchetDigits(iteration, state.chainKeys.length)
	const chains = chainsAt(state.chainKeys, state.iteration)
	for (let index = 0; index < chains.length; index++) {
		while (target[index]! > reached[index]!) {
			if (index < chains.length - 1 && target[index]! - 1 === reached[index]) {
				chains[index + 1] = stepChain(chains[index]!, index + 3)
				reached[index + 1] = 0
			}

			chains[index] = stepChain(chains[index]!, index + 2)
			reached[index]!++
		}
	}

	return { chainKeys: chains, iteration }
}

/** The message key of the state's iteration: the last chain stepped with label 1 (`X/C14440kG.A0T`). */
export const fastRatchetMessageKey = (state: Pick<FastRatchetSenderKeyState, 'chainKeys' | 'iteration'>) => {
	const chains = chainsAt(state.chainKeys, state.iteration)
	return new SenderMessageKey(state.iteration, stepChain(chains[chains.length - 1]!, 1))
}

/**
 * Encrypts one live-location payload as Android's `C14440kG.A0T`: random padding
 * of 1 to 16 bytes, AES-256-CBC with the iteration's key, a v3 SenderKeyMessage
 * signed by the sender key, and the state one iteration ahead. The caller stores
 * the returned state before sending, as the app stores it before returning.
 */
export const encryptFastRatchet = (
	state: FastRatchetSenderKeyState,
	plaintext: Uint8Array
): { ciphertext: Buffer; state: FastRatchetSenderKeyState } => {
	const messageKey = fastRatchetMessageKey(state)
	const encrypted = aesEncrypWithIV(writeRandomPadMax16(plaintext), messageKey.getCipherKey(), messageKey.getIv())
	const message = new SenderKeyMessage(state.senderKeyId, state.iteration, encrypted, state.signingPrivate)
	return {
		ciphertext: Buffer.from(message.serialize()),
		state: { ...state, ...advanceFastRatchet(state) }
	}
}

/**
 * Decrypts a payload of a state known at or before the message's iteration; the
 * receiving side of `encryptFastRatchet`, used to check a sent payload.
 */
export const decryptFastRatchet = (
	state: Pick<FastRatchetSenderKeyState, 'chainKeys' | 'iteration' | 'signingPublic'>,
	ciphertext: Uint8Array
): Buffer => {
	const message = new SenderKeyMessage(null, null, null, null, ciphertext)
	message.verifySignature(state.signingPublic)
	const skipped = message.getIteration() - state.iteration
	if (skipped < 0) throw new Error(`message iteration ${message.getIteration()} is before the state`)
	const at = skipped === 0 ? state : advanceFastRatchet(state, skipped)
	const messageKey = fastRatchetMessageKey(at)
	return Buffer.from(
		unpadRandomMax16(aesDecryptWithIV(message.getCipherText(), messageKey.getCipherKey(), messageKey.getIv()))
	)
}
