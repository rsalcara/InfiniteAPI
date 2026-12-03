/**
 * Sondagem read-only das bordas app-scoped do Graph que o app oficial usa.
 *
 * Serve para **verificação de build**, não para o caminho de registro: o fio
 * do registro (v.whatsapp.net/v2/*) é coberto pelo motor e não passa por aqui.
 * As credenciais são de terceiro (app access tokens extraídos do APK), por isso
 * vêm só de ambiente — nada de literal no fonte:
 *
 *   WHATSAPP_MAPS_TOKEN   app token dedicado do `maps_configs`
 *   WHATSAPP_OAUTH_TOKEN  app token do header OAuth de api.whatsapp.net e do
 *                         `authenticity_uploads` (app restrito: ler o nó dele
 *                         dá #10; use para os endpoints, não para identidade)
 *
 * Regras da casa:
 * - só `https`, host em allowlist e **fora** de loopback/privado/link-local;
 * - redirect revalidado no host final (um 302 não escapa da allowlist);
 * - timeout curto, sem retry, e **nunca** lança para o chamador;
 * - token nunca vai inteiro para log — só o prefixo do app_id.
 *
 * Rotação: os tokens mudam com atualização do APK. Em 190/100/3/15 o chamador
 * trata como `degraded` e cai para o valor embutido do build em teste.
 */

const ALLOWED_HOSTS = new Set(['graph.facebook.com', 'rupload.facebook.com'])
const DEFAULT_TIMEOUT_MS = 8_000

export type ProbeResult<T> = { ok: true; data: T } | { ok: false; reason: string; detail?: string }

export type MapsConfig = { baseUrl: string; raw: unknown }

type FetchJson = { status: number; body: unknown }

/** Só o prefixo do app_id; a metade secreta nunca sai em log. */
export const tokenPrefix = (token: string | undefined): string =>
	token ? `${token.split('|')[0]}|…` : '<vazio>'

/** Loopback, RFC1918, CGNAT, link-local, ULA e nomes locais. */
export const isForbiddenHost = (hostname: string): boolean => {
	const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
	if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true
	const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
	if (ipv4) {
		const [a, b] = [Number(ipv4[1]), Number(ipv4[2])]
		if (a === 127 || a === 10 || a === 0) return true
		if (a === 172 && b >= 16 && b <= 31) return true
		if (a === 192 && b === 168) return true
		if (a === 169 && b === 254) return true
		if (a === 100 && b >= 64 && b <= 127) return true
		return false
	}
	if (host === '::1') return true
	if (/^f[cd][0-9a-f]{2}:/.test(host)) return true
	if (/^fe[89ab][0-9a-f]:/.test(host)) return true
	return false
}

/** true quando o destino pode ser chamado: https + allowlist + fora de privado. */
export function isAllowedTarget(url: URL): boolean {
	return url.protocol === 'https:' && ALLOWED_HOSTS.has(url.hostname) && !isForbiddenHost(url.hostname)
}

/**
 * Ponto único de rede: o `URL` nasce e é validado aqui, com o `fetch` logo em
 * seguida — allowlist, protocolo e rejeição de privado ficam no mesmo lugar.
 */
async function fetchJson(
	path: string,
	host: string,
	params: Record<string, string>,
	timeoutMs: number,
	init?: RequestInit
): Promise<FetchJson> {
	const url = new URL(path, `https://${host}`)
	for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
	if (!isAllowedTarget(url)) throw new Error(`destino nao permitido: ${url.hostname}`)

	const controller = new AbortController()
	const timer = setTimeout(() => controller.abort(), timeoutMs)
	try {
		const response = await fetch(url, { redirect: 'follow', ...init, signal: controller.signal })
		// O redirect pode trocar o host: revalida o destino FINAL antes de ler.
		const finalUrl = new URL(response.url || url.toString())
		if (!isAllowedTarget(finalUrl)) throw new Error(`redirect para destino nao permitido: ${finalUrl.hostname}`)
		const text = await response.text()
		let body: unknown = text
		try {
			body = JSON.parse(text)
		} catch {
			// corpo não-JSON fica como texto — o chamador decide
		}
		return { status: response.status, body }
	} finally {
		clearTimeout(timer)
	}
}

const errorCode = (body: unknown): number | undefined => {
	const code = (body as { error?: { code?: number } } | null)?.error?.code
	return typeof code === 'number' ? code : undefined
}

/**
 * `maps_configs` do app: confere a base de tiles que o build espera.
 * Retorna a `base_url` (com o `v=` que o drift entre builds precisa comparar).
 */
export async function fetchMapsConfig(
	options: { token?: string; timeoutMs?: number } = {}
): Promise<ProbeResult<MapsConfig>> {
	const token = options.token ?? process.env.WHATSAPP_MAPS_TOKEN
	if (!token) return { ok: false, reason: 'token_missing' }
	try {
		const { status, body } = await fetchJson(
			'/v21.0/maps_configs',
			'graph.facebook.com',
			{ access_token: token },
			options.timeoutMs ?? DEFAULT_TIMEOUT_MS
		)
		const entry = (body as { data?: Array<{ base_url?: string }> } | null)?.data?.[0]
		if (status === 200 && entry?.base_url) return { ok: true, data: { baseUrl: entry.base_url, raw: body } }
		const code = errorCode(body)
		return { ok: false, reason: code ? `graph_${code}` : `http_${status}`, detail: tokenPrefix(token) }
	} catch (error) {
		return { ok: false, reason: 'network', detail: (error as Error).message }
	}
}

/**
 * Rota de upload de autenticidade: um POST sem corpo deve responder #100
 * `id_or_cuid`, que é a assinatura de "rota viva e autenticada". Qualquer outra
 * resposta (190 token, 404 rota, 10 permissão) é reportada como está.
 */
export async function probeAuthenticityUpload(
	options: { token?: string; timeoutMs?: number } = {}
): Promise<ProbeResult<{ routeAlive: boolean; code?: number }>> {
	const token = options.token ?? process.env.WHATSAPP_OAUTH_TOKEN
	if (!token) return { ok: false, reason: 'token_missing' }
	try {
		const { status, body } = await fetchJson(
			'/v21.0/authenticity_uploads',
			'graph.facebook.com',
			{ access_token: token },
			options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
			{ method: 'POST' }
		)
		const code = errorCode(body)
		const routeAlive = code === 100 && /id_or_cuid/.test(JSON.stringify(body))
		if (routeAlive) return { ok: true, data: { routeAlive, code } }
		return { ok: false, reason: code ? `graph_${code}` : `http_${status}` }
	} catch (error) {
		return { ok: false, reason: 'network', detail: (error as Error).message }
	}
}

/** Identidade de um app (id/name/category). App restrito responde `graph_10`. */
export async function fetchAppIdentity(
	appId: string,
	options: { token?: string; timeoutMs?: number } = {}
): Promise<ProbeResult<{ id: string; name?: string; category?: string }>> {
	// app_id inválido é defeito de chamada: responde antes de depender de env.
	if (!/^\d{6,20}$/.test(appId)) return { ok: false, reason: 'bad_app_id' }
	const token = options.token ?? process.env.WHATSAPP_OAUTH_TOKEN ?? process.env.WHATSAPP_MAPS_TOKEN
	if (!token) return { ok: false, reason: 'token_missing' }
	try {
		const { status, body } = await fetchJson(
			`/v21.0/${appId}`,
			'graph.facebook.com',
			{ fields: 'id,name,category', access_token: token },
			options.timeoutMs ?? DEFAULT_TIMEOUT_MS
		)
		const data = body as { id?: string; name?: string; category?: string } | null
		if (status === 200 && data?.id === appId) {
			return { ok: true, data: { id: data.id, name: data.name, category: data.category } }
		}
		const code = errorCode(body)
		return { ok: false, reason: code ? `graph_${code}` : `http_${status}` }
	} catch (error) {
		return { ok: false, reason: 'network', detail: (error as Error).message }
	}
}
