import {
	constants as cryptoConstants,
	createCipheriv,
	createHash,
	createHmac,
	createPublicKey,
	generateKeyPairSync,
	type KeyObject,
	publicEncrypt,
	randomBytes
} from 'crypto'
import { proto } from '../../../WAProto/index.js'
import {
	buildMexTradeVariables,
	buildPeerNonceFetchRequest,
	buildRestExchangeBody,
	CANONICAL_ENT_NONCE_INFO,
	decryptHybridTokenBox,
	decryptPairSuccessCredentials,
	deliverPeerNonce,
	deriveCanonicalNonceKey,
	exchangeNonceForAccessTokenRest,
	generateEphemeralRsaKeyPair,
	isGraphParseableToken,
	parseCanonicalTokenPayload,
	parseEncryptionMetadataNode,
	parseHybridTokenBox,
	parsePeerNonceFetchResult,
	PEER_NONCE_PUSH_PRIORITY,
	registerCanonicalCredentialTransport,
	requestNonceViaPeerData,
	resetPeerNonceState,
	resolveCanonicalCredential,
	REST_TOKEN_EXCHANGE_URL,
	setPeerNonceLateHandler,
	TRADE_NONCE_DATA_PATH,
	TRADE_NONCE_QUERY_ID,
	tradeNonceForAccessToken,
	waitForPeerNonce
} from '../../Utils/canonical-credentials'
import type { BinaryNode } from '../../WABinary'

// Independent RFC 5869 reference — NOT Node's hkdfSync — so the known-answer
// check would fail if deriveCanonicalNonceKey ever drifts from the wire.
const hmacSha256 = (key: Buffer, data: Buffer) => createHmac('sha256', key).update(data).digest()
const hkdfReference = (ikm: Buffer, salt: Buffer, info: Buffer, length: number) => {
	const prk = hmacSha256(salt, ikm)
	const blocks: Buffer[] = []
	let prev = Buffer.alloc(0)
	let counter = 1
	while (Buffer.concat(blocks).length < length) {
		prev = hmacSha256(prk, Buffer.concat([prev, info, Buffer.from([counter])]))
		blocks.push(prev)
		counter++
	}

	return Buffer.concat(blocks).subarray(0, length)
}

const childNode = (tag: string, content: Buffer): BinaryNode => ({ tag, attrs: {}, content })

/**
 * The observed pair-success box handle shape: base64url of 107 high-entropy bytes. Fixed, not
 * random: isGraphParseableToken accepts ~0.3% of random 107-byte handles (54 or more printable
 * bytes by chance; binomial tail 0.33%), so a fresh draw failed these tests on unlucky runs.
 */
const SESSION_HANDLE = Buffer.concat([
	createHash('sha512').update('pair-success session handle a').digest(),
	createHash('sha512').update('pair-success session handle b').digest()
])
	.subarray(0, 107)
	.toString('base64url')

const encryptAesGcmBox = (plaintext: string, key: Buffer, nonce: Buffer) => {
	const cipher = createCipheriv('aes-256-gcm', key, nonce)
	const data = Buffer.concat([cipher.update(Buffer.from(plaintext, 'utf-8')), cipher.final()])
	return { data, authTag: cipher.getAuthTag() }
}

const encryptHybridBox = (plaintext: string, publicKey: KeyObject) => {
	const aesKey = randomBytes(32)
	const nonce = randomBytes(12)
	const cipher = createCipheriv('aes-256-gcm', aesKey, nonce)
	const data = Buffer.concat([cipher.update(Buffer.from(plaintext, 'utf-8')), cipher.final()])
	return {
		key: publicEncrypt(
			{ key: publicKey, padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' },
			aesKey
		).toString('base64'),
		data: data.toString('base64'),
		tag: cipher.getAuthTag().toString('base64'),
		nonce: nonce.toString('base64')
	}
}

describe('deriveCanonicalNonceKey — HKDF(advSecretKey, noiseKeyPub, "Canonical Ent…")', () => {
	it('matches an independent RFC 5869 implementation', () => {
		const advSecretKey = randomBytes(32)
		const noiseKeyPub = randomBytes(32)
		const derived = deriveCanonicalNonceKey(advSecretKey.toString('base64'), noiseKeyPub)
		const reference = hkdfReference(advSecretKey, noiseKeyPub, Buffer.from(CANONICAL_ENT_NONCE_INFO, 'utf-8'), 32)
		expect(derived).toEqual(reference)
		expect(derived).toHaveLength(32)
	})

	it('is deterministic and sensitive to both inputs', () => {
		const advSecretKey = randomBytes(32).toString('base64')
		const noiseKeyPub = randomBytes(32)
		expect(deriveCanonicalNonceKey(advSecretKey, noiseKeyPub)).toEqual(
			deriveCanonicalNonceKey(advSecretKey, noiseKeyPub)
		)
		expect(deriveCanonicalNonceKey(advSecretKey, noiseKeyPub)).not.toEqual(
			deriveCanonicalNonceKey(advSecretKey, randomBytes(32))
		)
	})
})

describe('pair-success encryption-metadata box', () => {
	const advSecretKey = randomBytes(32).toString('base64')
	const noiseKeyPub = randomBytes(32)

	it('parses raw-byte children and rejects incomplete boxes', () => {
		const node: BinaryNode = {
			tag: 'encryption-metadata',
			attrs: { version: '1', algorithm: 'rsa2048' },
			content: [
				childNode('encrypted_key', randomBytes(32)),
				childNode('nonce', randomBytes(12)),
				childNode('encrypted_data', randomBytes(48)),
				childNode('auth_tag', randomBytes(16))
			]
		}
		const box = parseEncryptionMetadataNode(node)
		expect(box).not.toBeNull()
		expect(box!.nonce).toHaveLength(12)
		expect(box!.authTag).toHaveLength(16)

		const incomplete: BinaryNode = {
			tag: 'encryption-metadata',
			attrs: {},
			content: [childNode('nonce', randomBytes(12))]
		}
		expect(parseEncryptionMetadataNode(incomplete)).toBeNull()
	})

	it('decrypts the credential JSON (round-trip through HKDF + AES-256-GCM)', () => {
		const key = deriveCanonicalNonceKey(advSecretKey, noiseKeyPub)
		const nonce = randomBytes(12)
		const plaintext = JSON.stringify({
			nonce: 'ent-nonce-abc',
			access_token: 'EAATokenXYZ',
			fbid: 1234567890123456,
			device_id: 7
		})
		const { data, authTag } = encryptAesGcmBox(plaintext, key, nonce)

		const credential = decryptPairSuccessCredentials(
			{ encryptedKey: randomBytes(32), nonce, encryptedData: data, authTag },
			advSecretKey,
			noiseKeyPub
		)
		expect(credential.accessToken).toBe('EAATokenXYZ')
		expect(credential.nonce).toBe('ent-nonce-abc')
		expect(credential.fbid).toBe('1234567890123456')
		expect(credential.deviceId).toBe(7)
	})

	it('fails closed on a tampered tag', () => {
		const key = deriveCanonicalNonceKey(advSecretKey, noiseKeyPub)
		const nonce = randomBytes(12)
		const { data, authTag } = encryptAesGcmBox('{"access_token":"x"}', key, nonce)
		authTag[0] = (authTag[0] ?? 0) ^ 0xff
		expect(() =>
			decryptPairSuccessCredentials(
				{ encryptedKey: randomBytes(32), nonce, encryptedData: data, authTag },
				advSecretKey,
				noiseKeyPub
			)
		).toThrow()
	})
})

describe('parseCanonicalTokenPayload — flat and trade-nested shapes', () => {
	it('parses the flat pair-success / REST shape with exact fbid digits', () => {
		const credential = parseCanonicalTokenPayload(
			'{"access_token":"tok","fbid":90071992547409931,"device_id":3,"nonce":"n1"}'
		)
		expect(credential.accessToken).toBe('tok')
		expect(credential.nonce).toBe('n1')
		expect(credential.deviceId).toBe(3)
		// 17 digits — must not go through a JS float
		expect(credential.fbid).toBe('90071992547409931')
	})

	it('unwraps the MEX trade {"data": "<json>"} envelope', () => {
		const inner = JSON.stringify({ access_token: 'trade-tok', fbid: 555 })
		const credential = parseCanonicalTokenPayload(JSON.stringify({ data: inner }))
		expect(credential.accessToken).toBe('trade-tok')
		expect(credential.fbid).toBe('555')
	})

	it('returns an empty credential for an empty object', () => {
		expect(parseCanonicalTokenPayload('{}')).toEqual({})
	})
})

describe('hybrid RSA box (trade + REST responses)', () => {
	it('round-trips RSA-OAEP-SHA1 → AES-GCM', () => {
		const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
		const box = encryptHybridBox('{"access_token":"abc","fbid":42}', publicKey)
		const plaintext = decryptHybridTokenBox(parseHybridTokenBox(box), privateKey)
		expect(JSON.parse(plaintext)).toEqual({ access_token: 'abc', fbid: 42 })
	})
})

describe('trade + REST request builders', () => {
	it('nests everything under the GraphQL `input` key and omits nonce in server_cache mode', () => {
		const { publicKeyPem } = generateEphemeralRsaKeyPair()
		const withNonce = buildMexTradeVariables({ nonce: 'n', publicKeyPem, requestId: 'req', registrationTraceId: 'tr' })
		// AbstractC202548t5.A0v → A0B(callInput, "input"): the wire is
		// {"variables": {"input": {...}}}, never flat fields.
		expect(Object.keys(withNonce)).toEqual(['input'])
		const callInput = withNonce.input as Record<string, unknown>
		expect(callInput.nonce).toBe('n')
		expect(callInput.request_id).toBe('req')
		expect(callInput.registration_trace_id).toBe('tr')
		expect(Buffer.from(callInput.client_pub_key as string, 'base64').toString('utf-8')).toBe(publicKeyPem)

		const withoutNonce = buildMexTradeVariables({ publicKeyPem, requestId: 'req' })
		const cacheInput = withoutNonce.input as Record<string, unknown>
		expect('nonce' in cacheInput).toBe(false)
		expect(Object.keys(cacheInput).sort()).toEqual(['client_pub_key', 'registration_trace_id', 'request_id'])
	})

	it('builds the public key PEM in the official single-line Pmt.A01 form', () => {
		const { publicKeyPem } = generateEphemeralRsaKeyPair()
		// Pmt.A01: header + Base64.encodeToString(getEncoded(), 2) [NO_WRAP] + footer.
		expect(publicKeyPem.startsWith('-----BEGIN PUBLIC KEY-----\n')).toBe(true)
		expect(publicKeyPem.endsWith('\n-----END PUBLIC KEY-----\n')).toBe(true)
		const body = publicKeyPem.slice('-----BEGIN PUBLIC KEY-----\n'.length, -'\n-----END PUBLIC KEY-----\n'.length)
		// Single line — Node's multi-line PEM body trips the MEX resolver's strict
		// base64 decode of client_pub_key (GraphQL "Bad Request").
		expect(body).not.toContain('\n')
		expect(body).toMatch(/^[A-Za-z0-9+/]+={0,2}$/)
	})

	it('always sends registration_trace_id (the official job sends it unconditionally)', () => {
		const { publicKeyPem } = generateEphemeralRsaKeyPair()
		const vars = buildMexTradeVariables({ publicKeyPem, requestId: 'req' })
		const callInput = vars.input as Record<string, unknown>
		expect(typeof callInput.registration_trace_id).toBe('string')
		expect((callInput.registration_trace_id as string).length).toBeGreaterThan(0)

		const explicit = buildMexTradeVariables({ publicKeyPem, requestId: 'req', registrationTraceId: 'stable-trace' })
		expect((explicit.input as Record<string, unknown>).registration_trace_id).toBe('stable-trace')
	})

	it('builds the form-urlencoded REST body', () => {
		const body = buildRestExchangeBody({ nonce: 'n==', userId: 123, deviceId: 7, publicKeyPem: 'PEM DATA' })
		expect(body).toBe('nonce=n%3D%3D&user_id=123&device_id=7&client_pub_key=PEM%20DATA')
		expect(() => new URLSearchParams(body)).not.toThrow()
	})
})

describe('network exchanges (injected transports)', () => {
	it('exchangeNonceForAccessTokenRest posts the form and decrypts the box', async () => {
		const fetchImpl = (async (url: unknown, init?: RequestInit) => {
			expect(url).toBe(REST_TOKEN_EXCHANGE_URL)
			expect(init?.method).toBe('POST')
			const params = new URLSearchParams(init?.body as string)
			expect(params.get('nonce')).toBe('ent-nonce')
			expect(params.get('user_id')).toBe('777')
			expect(params.get('device_id')).toBe('2')
			const publicKeyPem = params.get('client_pub_key')!
			expect(publicKeyPem.startsWith('-----BEGIN PUBLIC KEY-----')).toBe(true)

			const publicKey = createPublicKey(publicKeyPem)
			return {
				ok: true,
				status: 200,
				json: async () => ({
					status: 'success',
					encrypted_payload: encryptHybridBox('{"access_token":"rest-tok","fbid":777}', publicKey)
				})
			}
		}) as unknown as typeof fetch

		const credential = await exchangeNonceForAccessTokenRest({
			nonce: 'ent-nonce',
			userId: '777',
			deviceId: 2,
			fetchImpl
		})
		expect(credential.accessToken).toBe('rest-tok')
		expect(credential.fbid).toBe('777')
	})

	it('tradeNonceForAccessToken runs the MEX trade and decrypts the box', async () => {
		const executeMexQuery = async (variables: Record<string, unknown>, queryId: string, dataPath: string) => {
			expect(queryId).toBe(TRADE_NONCE_QUERY_ID)
			expect(dataPath).toBe(TRADE_NONCE_DATA_PATH)
			const publicKey = createPublicKey(
				Buffer.from((variables.input as Record<string, unknown>).client_pub_key as string, 'base64').toString('utf-8')
			)
			return {
				encrypted_access_tokens: encryptHybridBox(
					'{"data":"{\\"access_token\\":\\"mex-tok\\",\\"fbid\\":9}"}',
					publicKey
				)
			}
		}

		const credential = await tradeNonceForAccessToken({
			nonce: 'n',
			registrationTraceId: 'trace',
			executeMexQuery: executeMexQuery as never
		})
		expect(credential.accessToken).toBe('mex-tok')
		expect(credential.fbid).toBe('9')
	})
})

describe('isGraphParseableToken — what create_flow can actually send', () => {
	it('accepts pipe-delimited app tokens and EAA user/page tokens', () => {
		expect(isGraphParseableToken('WA|1015890928915437|3201f239340c1c8ec6262a6dad04200e')).toBe(true)
		expect(isGraphParseableToken('EAAG1234567890ZAXxxxxxxxxxxxxxxxxxxxx')).toBe(true)
		expect(isGraphParseableToken('EAABshort')).toBe(true)
	})

	it('accepts short/opaque identifiers (pass-through)', () => {
		expect(isGraphParseableToken('pair-tok')).toBe(true)
		expect(isGraphParseableToken('EAATokenXYZ')).toBe(true)
	})

	it('rejects empty and the raw binary session handle (107-byte blob)', () => {
		expect(isGraphParseableToken(undefined)).toBe(false)
		expect(isGraphParseableToken('')).toBe(false)
		// the observed pair-success box handle: base64url of 107 high-entropy bytes
		const sessionHandle = SESSION_HANDLE
		expect(sessionHandle.length).toBeGreaterThan(120)
		expect(isGraphParseableToken(sessionHandle)).toBe(false)
	})
})

describe('resolveCanonicalCredential — zero-touch ladder', () => {
	const quietTransport = {
		executeMexQuery: async () => {
			throw new Error('network must not be used')
		}
	}

	it('short-circuits when the pair-success box already carried the token', async () => {
		const result = await resolveCanonicalCredential({ accessToken: 'pair-tok', fbid: '1' }, quietTransport as never)
		expect(result.source).toBe('pair-success')
		expect(result.credential.accessToken).toBe('pair-tok')
	})

	it('does NOT short-circuit on a raw binary session handle — runs the exchange', async () => {
		// The observed pair-success box handle (107-byte blob) is not a Graph
		// token. It must fall through to the nonce→token exchange so create_flow
		// receives a real `EAA…` token instead of the handle Graph rejects.
		const sessionHandle = SESSION_HANDLE
		const executeMexQuery = async (variables: Record<string, unknown>) => {
			const publicKey = createPublicKey(
				Buffer.from((variables.input as Record<string, unknown>).client_pub_key as string, 'base64').toString('utf-8')
			)
			return { encrypted_access_tokens: encryptHybridBox('{"access_token":"EAAGrealusertoken","fbid":1}', publicKey) }
		}

		const fetchImpl = (async () => {
			throw new Error('rest down')
		}) as unknown as typeof fetch
		const result = await resolveCanonicalCredential(
			{ accessToken: sessionHandle, nonce: 'box-nonce', fbid: '1' },
			{ executeMexQuery: executeMexQuery as never, fetchImpl }
		)
		expect(result.source).toBe('mex-trade')
		expect(result.credential.accessToken).toBe('EAAGrealusertoken')
	})

	it('uses REST first when only a nonce is present', async () => {
		const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
			const publicKeyPem = new URLSearchParams(init?.body as string).get('client_pub_key')!
			return {
				ok: true,
				status: 200,
				json: async () => ({
					status: 'success',
					encrypted_payload: encryptHybridBox('{"access_token":"rest-tok","fbid":1}', createPublicKey(publicKeyPem))
				})
			}
		}) as unknown as typeof fetch

		const result = await resolveCanonicalCredential(
			{ nonce: 'n', fbid: '1', deviceId: 5 },
			{ executeMexQuery: quietTransport.executeMexQuery as never, fetchImpl }
		)
		expect(result.source).toBe('rest')
		expect(result.credential.accessToken).toBe('rest-tok')
		expect(result.credential.registrationTraceId?.length).toBeGreaterThan(0)
	})

	it('falls back to the MEX trade when REST fails, then to server_cache', async () => {
		let tradeCalls = 0
		const executeMexQuery = async (variables: Record<string, unknown>) => {
			tradeCalls++
			if ('nonce' in (variables.input as Record<string, unknown>)) {
				throw new Error('482 invalid nonce')
			}

			const publicKey = createPublicKey(
				Buffer.from((variables.input as Record<string, unknown>).client_pub_key as string, 'base64').toString('utf-8')
			)
			return {
				encrypted_access_tokens: encryptHybridBox('{"access_token":"cache-tok","fbid":1}', publicKey)
			}
		}

		const fetchImpl = (async () => {
			throw new Error('rest down')
		}) as unknown as typeof fetch

		const result = await resolveCanonicalCredential(
			{ nonce: 'stale', fbid: '1' },
			{ executeMexQuery: executeMexQuery as never, fetchImpl }
		)
		expect(tradeCalls).toBe(2)
		expect(result.source).toBe('server-cache')
		expect(result.credential.accessToken).toBe('cache-tok')
	})

	it('never throws: reports unresolved and keeps the input credential', async () => {
		const failing = {
			executeMexQuery: async () => {
				throw new Error('484 no cached nonce')
			}
		}
		const result = await resolveCanonicalCredential({}, failing as never)
		expect(result.source).toBe('unresolved')
		expect(result.credential.accessToken).toBeUndefined()
		expect(result.error).toContain('484')
	})
})

describe('peer-data nonce fetch — XMPP fallback wire format', () => {
	it('builds the type-9 request with the given registrationTraceId', () => {
		const request = buildPeerNonceFetchRequest('trace-123')
		expect(request.peerDataOperationRequestType).toBe(
			proto.Message.PeerDataOperationRequestType.COMPANION_CANONICAL_USER_NONCE_FETCH
		)
		expect(request.peerDataOperationRequestType).toBe(9)
		expect(request.companionCanonicalUserNonceFetchRequest?.registrationTraceId).toBe('trace-123')
	})

	it('generates a registrationTraceId when none is given', () => {
		const a = buildPeerNonceFetchRequest()
		const b = buildPeerNonceFetchRequest('')
		const traceA = a.companionCanonicalUserNonceFetchRequest?.registrationTraceId
		const traceB = b.companionCanonicalUserNonceFetchRequest?.registrationTraceId
		expect(traceA?.length).toBeGreaterThan(0)
		expect(traceB?.length).toBeGreaterThan(0)
		expect(traceA).not.toBe(traceB)
	})

	it('parses a valid companionCanonicalUserNonceFetchRequestResponse', () => {
		const result = {
			companionCanonicalUserNonceFetchRequestResponse: {
				nonce: 'fresh-nonce',
				waFbid: '5511999999999',
				forceRefresh: true
			}
		}
		expect(parsePeerNonceFetchResult(result, 9)).toEqual({
			nonce: 'fresh-nonce',
			fbid: '5511999999999',
			forceRefresh: true
		})
	})

	it('rejects non-type-9 responses, wrong result kinds and empty nonce/fbid', () => {
		const valid = { companionCanonicalUserNonceFetchRequestResponse: { nonce: 'n', waFbid: '1' } }
		expect(parsePeerNonceFetchResult(valid, 9)).toEqual({ nonce: 'n', fbid: '1', forceRefresh: false })
		expect(parsePeerNonceFetchResult(valid, 5)).toBeNull()
		expect(parsePeerNonceFetchResult(valid, null)).toEqual({ nonce: 'n', fbid: '1', forceRefresh: false })
		expect(
			parsePeerNonceFetchResult({ companionCanonicalUserNonceFetchRequestResponse: { nonce: '', waFbid: '1' } }, 9)
		).toBeNull()
		expect(
			parsePeerNonceFetchResult({ companionCanonicalUserNonceFetchRequestResponse: { nonce: 'n', waFbid: '' } }, 9)
		).toBeNull()
		expect(parsePeerNonceFetchResult({ placeholderMessageResendResponse: {} }, 9)).toBeNull()
		expect(parsePeerNonceFetchResult(null, 9)).toBeNull()
	})
})

describe('peer-data nonce waiter registry', () => {
	beforeEach(() => resetPeerNonceState())
	afterEach(() => resetPeerNonceState())

	it('resolves the waiter when the response arrives', async () => {
		const waiting = waitForPeerNonce(5_000)
		expect(deliverPeerNonce({ nonce: 'n1', fbid: 'f1' })).toBe(true)
		expect(await waiting).toEqual({ nonce: 'n1', fbid: 'f1' })
	})

	it('resolves null on timeout and leaves no waiter behind', async () => {
		expect(await waitForPeerNonce(25)).toBeNull()
		expect(deliverPeerNonce({ nonce: 'late', fbid: 'f' })).toBe(false)
	})

	it('a concurrent request supersedes the previous waiter', async () => {
		const first = waitForPeerNonce(5_000)
		const second = waitForPeerNonce(5_000)
		expect(await first).toBeNull()
		deliverPeerNonce({ nonce: 'n2', fbid: 'f2' })
		expect(await second).toEqual({ nonce: 'n2', fbid: 'f2' })
	})

	it('routes late responses to the late handler', () => {
		const seen: unknown[] = []
		setPeerNonceLateHandler(payload => seen.push(payload))
		expect(deliverPeerNonce({ nonce: 'late', fbid: 'f', forceRefresh: true })).toBe(false)
		expect(seen).toEqual([{ nonce: 'late', fbid: 'f', forceRefresh: true }])
	})

	it('a throwing late handler never breaks delivery', () => {
		setPeerNonceLateHandler(() => {
			throw new Error('boom')
		})
		expect(() => deliverPeerNonce({ nonce: 'x', fbid: 'y' })).not.toThrow()
	})
})

describe('requestNonceViaPeerData — relay + wait', () => {
	beforeEach(() => resetPeerNonceState())
	afterEach(() => resetPeerNonceState())

	it('relays the type-9 request with push_priority "high" and returns the payload', async () => {
		const sent: Array<{ type: number | null; trace?: string | null; push?: string }> = []
		const sendPdo = (message: proto.Message.IPeerDataOperationRequestMessage, opts?: { pushPriority?: string }) => {
			sent.push({
				type: message.peerDataOperationRequestType ?? null,
				trace: message.companionCanonicalUserNonceFetchRequest?.registrationTraceId ?? null,
				push: opts?.pushPriority
			})
			// the primary answers while the send is in flight
			deliverPeerNonce({ nonce: 'fresh', fbid: '42' })
			return Promise.resolve('peer_data_operation_request-1')
		}

		const payload = await requestNonceViaPeerData({ sendPdo, registrationTraceId: 'trace-9' })
		expect(payload).toEqual({ nonce: 'fresh', fbid: '42' })
		expect(sent).toEqual([{ type: 9, trace: 'trace-9', push: PEER_NONCE_PUSH_PRIORITY }])
		expect(PEER_NONCE_PUSH_PRIORITY).toBe('high')
	})

	it('returns null immediately when the send fails (no timeout hang)', async () => {
		const started = Date.now()
		const payload = await requestNonceViaPeerData({
			sendPdo: () => Promise.reject(new Error('not connected')),
			timeoutMs: 30_000
		})
		expect(payload).toBeNull()
		expect(Date.now() - started).toBeLessThan(1_000)
	})

	it('returns null on timeout when the primary never answers', async () => {
		const payload = await requestNonceViaPeerData({ sendPdo: () => Promise.resolve('id'), timeoutMs: 25 })
		expect(payload).toBeNull()
	})
})

describe('resolveCanonicalCredential — peer-nonce fallback (482/484 XMPP flow)', () => {
	beforeEach(() => resetPeerNonceState())
	afterEach(() => resetPeerNonceState())

	const peerFallbackTransport = () => {
		let tradeCalls = 0
		const executeMexQuery = async (variables: Record<string, unknown>) => {
			tradeCalls++
			if (!('nonce' in (variables.input as Record<string, unknown>))) {
				throw new Error('484 no cached nonce')
			}

			const publicKey = createPublicKey(
				Buffer.from((variables.input as Record<string, unknown>).client_pub_key as string, 'base64').toString('utf-8')
			)
			return { encrypted_access_tokens: encryptHybridBox('{"access_token":"peer-tok"}', publicKey) }
		}

		const sendPeerDataOperationMessage = () => {
			deliverPeerNonce({ nonce: 'xmpp-nonce', fbid: '5511999999999' })
			return Promise.resolve('peer_data_operation_request-7')
		}

		return { executeMexQuery, sendPeerDataOperationMessage, calls: () => tradeCalls }
	}

	it('asks the primary over peer-data when server_cache fails, then trades the nonce', async () => {
		const transport = peerFallbackTransport()
		const result = await resolveCanonicalCredential(
			{},
			{
				executeMexQuery: transport.executeMexQuery as never,
				sendPeerDataOperationMessage: transport.sendPeerDataOperationMessage as never
			}
		)
		expect(result.source).toBe('peer-nonce')
		expect(result.credential.accessToken).toBe('peer-tok')
		// the token payload carried no fbid — it falls back to the primary's waFbid
		expect(result.credential.fbid).toBe('5511999999999')
		// server_cache attempt (fails) + peer-nonce trade (succeeds)
		expect(transport.calls()).toBe(2)
	})

	it('skips the peer request entirely when the server_cache trade already works', async () => {
		let sends = 0
		const result = await resolveCanonicalCredential(
			{},
			{
				executeMexQuery: (async (variables: Record<string, unknown>) => {
					const publicKey = createPublicKey(
						Buffer.from((variables.input as Record<string, unknown>).client_pub_key as string, 'base64').toString(
							'utf-8'
						)
					)
					return {
						encrypted_access_tokens: encryptHybridBox('{"access_token":"cache-tok","fbid":1}', publicKey)
					}
				}) as never,
				sendPeerDataOperationMessage: (() => {
					sends++
					return Promise.resolve('id')
				}) as never
			}
		)
		expect(result.source).toBe('server-cache')
		expect(sends).toBe(0)
	})

	it('uses the registered transport when the call passes none (lazy create_flow retry)', async () => {
		const transport = peerFallbackTransport()
		registerCanonicalCredentialTransport({
			executeMexQuery: transport.executeMexQuery as never,
			sendPeerDataOperationMessage: transport.sendPeerDataOperationMessage as never
		})
		const result = await resolveCanonicalCredential({})
		expect(result.source).toBe('peer-nonce')
		expect(result.credential.accessToken).toBe('peer-tok')
	})

	it('never throws when the peer send fails — reports unresolved', async () => {
		const started = Date.now()
		const result = await resolveCanonicalCredential(
			{},
			{
				executeMexQuery: (async () => {
					throw new Error('484 no cached nonce')
				}) as never,
				sendPeerDataOperationMessage: (() => Promise.reject(new Error('primary offline'))) as never
			}
		)
		expect(result.source).toBe('unresolved')
		expect(result.credential.accessToken).toBeUndefined()
		// the real last error is preserved, not the timeout placeholder
		expect(result.error).toContain('484')
		expect(Date.now() - started).toBeLessThan(1_000)
	})

	it('does not hang on a silent primary — times out and stays unresolved', async () => {
		const result = await resolveCanonicalCredential(
			{},
			{
				executeMexQuery: (async () => {
					throw new Error('482 invalid nonce')
				}) as never,
				sendPeerDataOperationMessage: (() => Promise.resolve('id')) as never,
				peerNonceTimeoutMs: 25
			}
		)
		expect(result.source).toBe('unresolved')
		expect(result.credential.accessToken).toBeUndefined()
	})
})
