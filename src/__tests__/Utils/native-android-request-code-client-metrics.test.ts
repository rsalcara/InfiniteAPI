import { createNativeAndroidRegistrationFlow } from '../../Utils/native-android-registration-flow'
import { createNativeAndroidRegistrationSignalKeys } from '../../Utils/native-android-registration-keys'
import { nativeAndroidCodeMethodDeadlines } from '../../Utils/native-android-registration-method-gate'

const BASE_METRICS = '{"attempts":1,"app_campaign_download_source":"google-play|unknown"}'

const COMMON = {
	appVariant: 'business' as const,
	language: 'pt',
	country: 'BR',
	countryCallingCode: '55',
	nationalNumber: '11999999999',
	fingerprintDeviceId: 'fixed-fdid',
	expirationId: '7d444840-9dc0-11d1-b245-5ffdce74fad2',
	identityId: Uint8Array.from([0x01]),
	backupToken: Uint8Array.from([0x61, 0x62, 0x63])
}

const DEVICE = {
	profileId: 'fixture-profile',
	manufacturer: 'Xiaomi',
	device: 'fixture-device',
	osVersion: '14',
	osBuildNumber: 'AP1A.240505.005',
	phoneId: 'f85c1f5ff4823fcb',
	deviceExpId: '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d',
	mcc: '724',
	mnc: '05',
	localeLanguageIso6391: 'pt',
	localeCountryIso31661Alpha2: 'BR'
}

const keys = createNativeAndroidRegistrationSignalKeys()

/**
 * Lê o corpo que chega ao `fetch`: o provider devolve o corpo em claro, então o
 * teste enxerga os bytes do fio sem precisar abrir o envelope `ENC=`.
 */
const makeFlow = (reply = '{"status":"sent","sms_wait":"45","length":6}') => {
	const bodies: string[] = []
	const flow = createNativeAndroidRegistrationFlow({
		skipOnboarding: true,
		skipFunnel: true,
		common: COMMON,
		keys,
		gpiaMaterial: 'fixture-gpia',
		nativeIdentity: { device: DEVICE },
		environment: { client_metrics: BASE_METRICS, sim_mcc: '724' },
		attestationProvider: async (context: { body: string }) => ({
			authorization: 'Native attestation',
			body: context.body
		}),
		http: {
			baseUrl: 'https://registration.lab.invalid',
			fetch: (async (_url: RequestInfo | URL, init?: RequestInit) => {
				bodies.push(String(init?.body))
				return new Response(reply, { status: 200 })
			}) as unknown as typeof fetch
		}
	} as never)
	return { flow, bodies }
}

const wireMetrics = (body: string | undefined): string | null => {
	const match = /(?:^|&)client_metrics=([^&]*)/.exec(body ?? '')
	return match ? decodeURIComponent(match[1]!) : null
}

describe('/v2/code client_metrics no fio', () => {
	it('leva a tentativa corrente sem perder a base', async () => {
		const { flow, bodies } = makeFlow()
		await flow.requestCode({ method: 'sms', token: 'fixture-token', attempts: 3 })
		expect(JSON.parse(wireMetrics(bodies[0])!)).toEqual({
			attempts: 3,
			app_campaign_download_source: 'google-play|unknown'
		})
	})

	it('sem tentativa mantém a base intacta', async () => {
		const { flow, bodies } = makeFlow()
		await flow.requestCode({ method: 'email_otp', token: 'fixture-token' })
		expect(wireMetrics(bodies[0])).toBe(BASE_METRICS)
		expect(bodies[0]).toContain('&method=email_otp')
	})

	it('a tentativa muda só o valor de client_metrics, na mesma posição', async () => {
		const first = makeFlow()
		const second = makeFlow()
		await first.flow.requestCode({ method: 'sms', token: 'fixture-token' })
		await second.flow.requestCode({ method: 'sms', token: 'fixture-token', attempts: 5 })
		// O envelope WASafe (_gs/_gp/_gg/_gi) e o _ga carregam aleatoriedade por
		// requisição (KEM efêmero), então diferem entre dois flows mesmo sem mudar
		// a tentativa; mascaramos junto com client_metrics para isolar que SÓ o
		// valor de client_metrics muda — e o resto do corpo fica na mesma posição.
		const mask = (body: string | undefined) => body?.replace(/(client_metrics|_gs|_gp|_gg|_gi|_ga)=[^&]*/g, '$1=X')
		expect(mask(second.bodies[0])).toBe(mask(first.bodies[0]))
		expect(JSON.parse(wireMetrics(second.bodies[0])!).attempts).toBe(5)
	})

	// VerifyPhoneNumber.A5Y (W4B 2.26.40.73) é o único escritor do campo: só o
	// pedido de voz, com `getSimState() == 1`, em `true` ou `false`.
	it('pedido de voz leva is_sim_absent dentro de client_metrics, nos dois valores', async () => {
		const absent = makeFlow()
		await absent.flow.requestCode({ method: 'voice', token: 'fixture-token', attempts: 2, isSimAbsent: true })
		expect(JSON.parse(wireMetrics(absent.bodies[0])!)).toEqual({
			attempts: 2,
			app_campaign_download_source: 'google-play|unknown',
			is_sim_absent: true
		})
		expect(absent.bodies[0]).not.toMatch(/(?:^|&)is_sim_absent=/)

		const present = makeFlow()
		await present.flow.requestCode({ method: 'voice', token: 'fixture-token', attempts: 2, isSimAbsent: false })
		expect(JSON.parse(wireMetrics(present.bodies[0])!).is_sim_absent).toBe(false)
	})

	it.each(['sms', 'wa_old', 'email_otp'] as const)('pedido por %s nunca leva is_sim_absent', async method => {
		const { flow, bodies } = makeFlow()
		await flow.requestCode({ method, token: 'fixture-token', attempts: 2, isSimAbsent: true })
		expect(JSON.parse(wireMetrics(bodies[0])!)).toEqual({
			attempts: 2,
			app_campaign_download_source: 'google-play|unknown'
		})
	})

	it('os prazos da resposta real viram prazos por método', async () => {
		const { flow } = makeFlow('{"status":"sent","sms_wait":"45","voice_wait":"60","length":6}')
		const now = Date.now()
		const result = await flow.requestCode({ method: 'sms', token: 'fixture-token' })
		const deadlines = nativeAndroidCodeMethodDeadlines(result.response, now)
		expect(deadlines.sms).toBe(now + 45_000)
		expect(deadlines.voice).toBe(now + 60_000)
		expect(deadlines.flash).toBeUndefined()
	})
})
