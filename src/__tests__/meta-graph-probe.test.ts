import {
	fetchAppIdentity,
	fetchMapsConfig,
	isAllowedTarget,
	isForbiddenHost,
	probeAuthenticityUpload,
	tokenPrefix
} from '../Utils/meta-graph-probe'

type MockResponse = { status: number; url: string; text: () => Promise<string> }

const mockFetch = (impl: (url: URL) => Partial<MockResponse>) => {
	const fn = jest.fn(async (input: URL | string) => {
		const url = input instanceof URL ? input : new URL(String(input))
		const partial = impl(url)
		return {
			status: partial.status ?? 200,
			url: partial.url ?? url.toString(),
			text: partial.text ?? (async () => '{}')
		} as unknown as Response
	})
	global.fetch = fn as unknown as typeof fetch
	return fn
}

afterEach(() => {
	jest.restoreAllMocks()
	delete (global as { fetch?: unknown }).fetch
})

describe('isForbiddenHost', () => {
	test.each([
		'127.0.0.1',
		'10.1.2.3',
		'172.16.0.9',
		'172.31.255.255',
		'192.168.0.1',
		'169.254.1.1',
		'100.64.0.1',
		'localhost',
		'x.localhost',
		'printer.local',
		'::1',
		'fc00::1',
		'fd12:3456::1',
		'fe80::1',
		'[::1]'
	])('%s é proibido', (host) => {
		expect(isForbiddenHost(host)).toBe(true)
	})

	test.each(['8.8.8.8', 'graph.facebook.com', '172.15.0.1', '172.32.0.1', '100.63.0.1', '100.128.0.1'])(
		'%s é permitido',
		(host) => {
			expect(isForbiddenHost(host)).toBe(false)
		}
	)
})

describe('isAllowedTarget', () => {
	test('aceita https na allowlist', () => {
		expect(isAllowedTarget(new URL('https://graph.facebook.com/v21.0/x'))).toBe(true)
	})
	test('recusa http mesmo na allowlist', () => {
		expect(isAllowedTarget(new URL('http://graph.facebook.com/x'))).toBe(false)
	})
	test('recusa host fora da allowlist', () => {
		expect(isAllowedTarget(new URL('https://evil.example.com/x'))).toBe(false)
	})
})

describe('tokenPrefix', () => {
	test('mostra só o app_id', () => {
		const prefix = tokenPrefix('123456|segredo')
		expect(prefix).toBe('123456|…')
		expect(prefix).not.toContain('segredo')
	})
	test('vazio vira marcador', () => {
		expect(tokenPrefix(undefined)).toBe('<vazio>')
	})
})

describe('fetchMapsConfig', () => {
	test('sem token devolve token_missing e não chama rede', async () => {
		const fn = mockFetch(() => ({}))
		await expect(fetchMapsConfig({ token: '' })).resolves.toEqual({ ok: false, reason: 'token_missing' })
		expect(fn).not.toHaveBeenCalled()
	})

	test('200 devolve a base de tiles', async () => {
		const fn = mockFetch(() => ({
			status: 200,
			text: async () =>
				JSON.stringify({ data: [{ base_url: 'https://static.whatsapp.net/map_tile.php?v=2070' }] })
		}))
		const result = await fetchMapsConfig({ token: '1|s' })
		expect(result.ok).toBe(true)
		expect(fn).toHaveBeenCalledTimes(1)
		const called = fn.mock.calls[0]![0] as URL
		expect(called.hostname).toBe('graph.facebook.com')
		expect(called.pathname).toBe('/v21.0/maps_configs')
		expect(called.searchParams.get('access_token')).toBe('1|s')
	})

	test('erro do Graph vira graph_<code> sem vazar segredo', async () => {
		mockFetch(() => ({ status: 400, text: async () => JSON.stringify({ error: { code: 190 } }) }))
		const result = await fetchMapsConfig({ token: '1063127757113399|segredo' })
		expect(result).toEqual({ ok: false, reason: 'graph_190', detail: '1063127757113399|…' })
	})

	test('redirect para fora da allowlist é recusado', async () => {
		mockFetch((url) => ({ url: 'https://evil.example.com/x', text: async () => '{}' }))
		const result = await fetchMapsConfig({ token: '1|s' })
		expect(result.ok).toBe(false)
		expect(result.ok === false && result.reason).toBe('network')
	})
})

describe('probeAuthenticityUpload', () => {
	test('400 com id_or_cuid significa rota viva', async () => {
		mockFetch(() => ({
			status: 400,
			text: async () => JSON.stringify({ error: { code: 100, message: 'The parameter id_or_cuid is required.' } })
		}))
		await expect(probeAuthenticityUpload({ token: '1|s' })).resolves.toEqual({
			ok: true,
			data: { routeAlive: true, code: 100 }
		})
	})

	test('190 é reportado como está', async () => {
		mockFetch(() => ({ status: 400, text: async () => JSON.stringify({ error: { code: 190 } }) }))
		await expect(probeAuthenticityUpload({ token: '1|s' })).resolves.toEqual({ ok: false, reason: 'graph_190' })
	})
})

describe('fetchAppIdentity', () => {
	test('recusa app_id inválido sem rede', async () => {
		const fn = mockFetch(() => ({}))
		await expect(fetchAppIdentity('abc')).resolves.toEqual({ ok: false, reason: 'bad_app_id' })
		expect(fn).not.toHaveBeenCalled()
	})

	test('200 com id igual devolve identidade', async () => {
		mockFetch(() => ({
			status: 200,
			text: async () => JSON.stringify({ id: '123456789', name: 'App', category: 'Utilities' })
		}))
		await expect(fetchAppIdentity('123456789', { token: '1|s' })).resolves.toEqual({
			ok: true,
			data: { id: '123456789', name: 'App', category: 'Utilities' }
		})
	})

	test('id divergente do pedido não passa como sucesso', async () => {
		mockFetch(() => ({ status: 200, text: async () => JSON.stringify({ id: '999' }) }))
		const result = await fetchAppIdentity('123456789', { token: '1|s' })
		expect(result.ok).toBe(false)
	})
})
