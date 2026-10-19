import { parseWMexResult } from '../../Socket/mex'
import { decodeArgoResponse, MEX_ARGO_WIRE_TYPES } from '../../Utils/argo'

const TRADE_QUERY_ID = '24184092467936760'
const REACHOUT_QUERY_ID = '23983697327930364'

/** Zigzag LEB128 — the Argo label encoding. */
const label = (value: number): number[] => {
	let n = value >= 0 ? value * 2 : -value * 2 - 1
	const out: number[] = []
	do {
		let byte = n & 0x7f
		n = Math.floor(n / 128)
		if (n > 0) byte |= 0x80
		out.push(byte)
	} while (n > 0)

	return out
}

const argoMessage = (header: number, blocks: Buffer[], core: number[]): Buffer =>
	Buffer.from([header, ...blocks.flatMap(block => [...label(block.length), ...block]), ...label(core.length), ...core])

describe('decodeArgoResponse — captured w:mex payloads (native Android)', () => {
	it('decodes FetchReachoutTimelockQuery', () => {
		const payload = Buffer.from('0402300c000002010303', 'hex')
		expect(decodeArgoResponse(payload, MEX_ARGO_WIRE_TYPES[REACHOUT_QUERY_ID]!)).toEqual({
			data: {
				xwa2_fetch_account_reachout_timelock: {
					is_active: false,
					time_enforcement_ends: '0',
					enforcement_type: null
				}
			}
		})
	})

	it('decodes the trade error with its out-of-band error and extensions', () => {
		const payload = Buffer.from(
			'0476496e7465726e616c20536572766572204572726f726572726f725f636f646569735f726574727961626c657365766572697479435249544943414c0600c407220001022a0302000406140c180010081003',
			'hex'
		)
		expect(decodeArgoResponse(payload, MEX_ARGO_WIRE_TYPES[TRADE_QUERY_ID]!)).toEqual({
			data: { xwa2_ent_trade_canonical_nonce_for_access_tokens: null },
			errors: [
				{
					message: 'Internal Server Error',
					path: ['xwa2_ent_trade_canonical_nonce_for_access_tokens'],
					extensions: { error_code: 482, is_retryable: false, severity: 'CRITICAL' }
				}
			]
		})
	})

	it('decodes a trade success box (key, data, tag, nonce, algorithm)', () => {
		const values = ['a2V5', 'ZGF0YQ==', 'dGFn', 'bm9uY2U=', 'AES-GCM']
		const strings = Buffer.from(values.join(''), 'utf-8')
		const core = [0, 0, 0, ...values.flatMap(value => label(Buffer.byteLength(value))), ...label(-2), ...label(-2)]
		expect(decodeArgoResponse(argoMessage(0x04, [strings], core), MEX_ARGO_WIRE_TYPES[TRADE_QUERY_ID]!)).toEqual({
			data: {
				xwa2_ent_trade_canonical_nonce_for_access_tokens: {
					encrypted_access_tokens: {
						key: 'a2V5',
						data: 'ZGF0YQ==',
						tag: 'dGFn',
						nonce: 'bm9uY2U=',
						algorithm: 'AES-GCM'
					}
				}
			}
		})
	})

	it('resolves a deduplicated string back-reference', () => {
		const strings = Buffer.from('xyz', 'utf-8')
		// key="x", data="yz", tag=back-ref(0)="x", nonce=back-ref(1)="yz", algorithm=back-ref(0)="x"
		const core = [
			0,
			0,
			0,
			...label(1),
			...label(2),
			...label(-4),
			...label(-5),
			...label(-4),
			...label(-2),
			...label(-2)
		]
		const decoded = decodeArgoResponse(argoMessage(0x04, [strings], core), MEX_ARGO_WIRE_TYPES[TRADE_QUERY_ID]!)
		expect(decoded.data).toEqual({
			xwa2_ent_trade_canonical_nonce_for_access_tokens: {
				encrypted_access_tokens: { key: 'x', data: 'yz', tag: 'x', nonce: 'yz', algorithm: 'x' }
			}
		})
	})

	it('rejects bytes that do not match the wire type', () => {
		const payload = Buffer.from('0402300c00000201030300', 'hex')
		expect(() => decodeArgoResponse(payload, MEX_ARGO_WIRE_TYPES[REACHOUT_QUERY_ID]!)).toThrow()
	})
})

describe('parseWMexResult', () => {
	it('keeps parsing JSON results', () => {
		const content = Buffer.from('{"data":{"ok":true}}', 'utf-8')
		expect(parseWMexResult({ tag: 'result', attrs: {}, content }, TRADE_QUERY_ID)).toEqual({ data: { ok: true } })
	})

	it('decodes format="argo" results with the query wire type', () => {
		const content = Buffer.from('0402300c000002010303', 'hex')
		const parsed = parseWMexResult({ tag: 'result', attrs: { format: 'argo' }, content }, REACHOUT_QUERY_ID)
		expect(parsed.data.xwa2_fetch_account_reachout_timelock.time_enforcement_ends).toBe('0')
	})

	it('fails clearly for an Argo result of an unmapped query', () => {
		const content = Buffer.from('0402300c000002010303', 'hex')
		expect(() => parseWMexResult({ tag: 'result', attrs: { format: 'argo' }, content }, '1')).toThrow(
			/Argo response without a known wire type/
		)
	})
})
