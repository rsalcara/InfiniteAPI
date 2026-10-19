import {
	BP_ACCESS_TOKEN_ENDPOINT,
	BP_ACCESS_TOKEN_QUERY_ID,
	BP_APPLICATION_ID,
	buildBpAccessTokenBody,
	isBpCanonicalTokenRejection,
	mintBpAccessToken
} from '../../Utils/bp-access-token'

/** A fake fetch capturing the request and returning a canned response. */
const fakeFetch = (status: number, bodyText: string) => {
	const calls: Array<{ url: string; init: RequestInit | undefined }> = []
	const impl = (async (url: unknown, init?: RequestInit) => {
		calls.push({ url: String(url), init })
		return { ok: status >= 200 && status < 300, status, text: async () => bodyText } as Response
	}) as unknown as typeof fetch
	return { impl, calls }
}

const okResponse = (token = 'EAAGtest-bp-token', cookies = 'c_user=61…; xs=…') =>
	JSON.stringify({
		data: { xwa_bp_access_token_and_session_cookies: { status: 'OK', access_token: token, session_cookies: cookies } }
	})

describe('buildBpAccessTokenBody', () => {
	it('sends application_id + canonical token and a bare numeric doc_id', () => {
		const body = buildBpAccessTokenBody('WAAVcanonical')
		const parsed = JSON.parse(body) as Record<string, unknown>
		expect((parsed.variables as { application_id: number }).application_id).toBe(BP_APPLICATION_ID)
		expect(parsed.access_token).toBe('WAAVcanonical')
		// doc_id must be a bare JSON number, not a string
		expect(body).toContain(`"doc_id":${BP_ACCESS_TOKEN_QUERY_ID}`)
		expect(body).not.toContain(`"doc_id":"${BP_ACCESS_TOKEN_QUERY_ID}"`)
		expect(parsed.doc_id).toBe(Number(BP_ACCESS_TOKEN_QUERY_ID))
	})
})

describe('mintBpAccessToken', () => {
	it('mints the EAAG + session cookies from a canonical WAAV, posting to graph.whatsapp.com', async () => {
		const { impl, calls } = fakeFetch(200, okResponse('EAAGminted', 'c_user=777; xs=abc'))
		const bp = await mintBpAccessToken('WAAVcanonical', { fetchImpl: impl })

		expect(bp.accessToken).toBe('EAAGminted')
		expect(bp.sessionCookies).toBe('c_user=777; xs=abc')
		expect(calls).toHaveLength(1)
		expect(calls[0]!.url).toBe(BP_ACCESS_TOKEN_ENDPOINT)
		expect(calls[0]!.url).toContain('graph.whatsapp.com')
		const sentBody = JSON.parse(String(calls[0]!.init!.body)) as { access_token: string }
		expect(sentBody.access_token).toBe('WAAVcanonical')
	})

	it('omits sessionCookies when the server returns none', async () => {
		const { impl } = fakeFetch(
			200,
			JSON.stringify({ data: { xwa_bp_access_token_and_session_cookies: { status: 'OK', access_token: 'EAAGx' } } })
		)
		const bp = await mintBpAccessToken('WAAVx', { fetchImpl: impl })
		expect(bp.accessToken).toBe('EAAGx')
		expect(bp).not.toHaveProperty('sessionCookies')
	})

	it('throws on a non-OK status (e.g. recovery_required)', async () => {
		const { impl } = fakeFetch(
			200,
			JSON.stringify({ data: { xwa_bp_access_token_and_session_cookies: { status: 'recovery_required' } } })
		)
		await expect(mintBpAccessToken('WAAVx', { fetchImpl: impl })).rejects.toThrow(/recovery_required/)
	})

	it('throws (surfacing GraphQL errors) when the canonical token is rejected (190)', async () => {
		const errBody = JSON.stringify({
			error: { message: 'Invalid OAuth access token - Cannot parse access token', type: 'OAuthException', code: 190 }
		})
		const { impl } = fakeFetch(200, JSON.stringify({ errors: [JSON.parse(errBody).error] }))
		const err = await mintBpAccessToken('WAAVstale', { fetchImpl: impl }).catch((e: unknown) => e)
		expect(err).toBeInstanceOf(Error)
		expect(isBpCanonicalTokenRejection(err)).toBe(true)
	})

	it('throws on a non-JSON response', async () => {
		const { impl } = fakeFetch(500, '<html>500</html>')
		await expect(mintBpAccessToken('WAAVx', { fetchImpl: impl })).rejects.toThrow(/non-JSON/)
	})

	it('rejects an empty canonical token without hitting the network', async () => {
		const { impl, calls } = fakeFetch(200, okResponse())
		await expect(mintBpAccessToken('', { fetchImpl: impl })).rejects.toThrow(/missing canonical token/)
		expect(calls).toHaveLength(0)
	})
})
