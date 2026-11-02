import {
	NATIVE_ANDROID_CODE_METHOD_UNAVAILABLE,
	nativeAndroidCodeMethodDeadlines
} from '../../Utils/native-android-registration-method-gate'
import { composeNativeAndroidClientMetrics } from '../../Utils/native-android-registration-protocol'
import type { NativeAndroidRequestCodeResponse } from '../../Utils/native-android-registration-response'

const response = (patch: Partial<NativeAndroidRequestCodeResponse>): NativeAndroidRequestCodeResponse =>
	({
		retryAfter: null,
		smsWait: null,
		voiceWait: null,
		flashWait: null,
		waOldWait: null,
		emailOtpWait: null,
		sendSmsWait: null,
		silentAuthWait: null,
		...patch
	}) as NativeAndroidRequestCodeResponse

describe('nativeAndroidCodeMethodDeadlines (1:1 com C26469BnR.A05/A02)', () => {
	const now = 1_700_000_000_000

	it('grava cada método pelo próprio campo', () => {
		const deadlines = nativeAndroidCodeMethodDeadlines(
			response({
				smsWait: '90',
				voiceWait: '60',
				flashWait: '45',
				waOldWait: '30',
				emailOtpWait: '20',
				sendSmsWait: '10',
				silentAuthWait: '5'
			}),
			now
		)
		expect(deadlines).toEqual({
			sms: now + 90_000,
			voice: now + 60_000,
			flash: now + 45_000,
			wa_old: now + 30_000,
			email_otp: now + 20_000,
			send_sms: now + 10_000,
			silent_auth: now + 5_000
		})
	})

	it('o prazo próprio vence o retry_after, mesmo menor', () => {
		const deadlines = nativeAndroidCodeMethodDeadlines(response({ smsWait: '30', retryAfter: '3600' }), now)
		expect(deadlines.sms).toBe(now + 30_000)
	})

	it('prazo próprio 0 libera o método, mesmo com retry_after', () => {
		const deadlines = nativeAndroidCodeMethodDeadlines(response({ smsWait: '0', retryAfter: '3600' }), now)
		expect(deadlines.sms).toBe(now)
	})

	it('retry_after é a reserva de todo método sem prazo próprio', () => {
		const deadlines = nativeAndroidCodeMethodDeadlines(response({ smsWait: '30', retryAfter: '60' }), now)
		expect(deadlines.voice).toBe(now + 60_000)
		expect(deadlines.email_otp).toBe(now + 60_000)
	})

	it('sem prazo próprio e sem retry_after o método fica de fora, sem mexer no prazo guardado', () => {
		expect(nativeAndroidCodeMethodDeadlines(response({ voiceWait: '30' }), now)).toEqual({ voice: now + 30_000 })
		expect(nativeAndroidCodeMethodDeadlines(response({}), now)).toEqual({})
	})

	it('prazo negativo marca o método como indisponível, mesmo com retry_after', () => {
		const deadlines = nativeAndroidCodeMethodDeadlines(response({ smsWait: '-1', retryAfter: '60' }), now)
		expect(deadlines.sms).toBe(NATIVE_ANDROID_CODE_METHOD_UNAVAILABLE)
		expect(deadlines.voice).toBe(now + 60_000)
	})

	it('valor não numérico não vira prazo: o app só lê número', () => {
		expect(nativeAndroidCodeMethodDeadlines(response({ smsWait: '5m' }), now).sms).toBe(now)
		expect(nativeAndroidCodeMethodDeadlines(response({ smsWait: 'abc' }), now).sms).toBe(now)
	})
})

describe('composeNativeAndroidClientMetrics', () => {
	it('preserva a base e sobrescreve só o que o chamador conhece', () => {
		const base = '{"attempts":1,"app_campaign_download_source":"google-play|unknown"}'
		expect(composeNativeAndroidClientMetrics(base, 4, true)).toBe(
			'{"attempts":4,"app_campaign_download_source":"google-play|unknown","is_sim_absent":true}'
		)
		expect(composeNativeAndroidClientMetrics(base, undefined, false)).toBe(
			'{"attempts":1,"app_campaign_download_source":"google-play|unknown","is_sim_absent":false}'
		)
	})

	it('sem argumentos devolve a base intacta', () => {
		const base = '{"attempts":2}'
		expect(composeNativeAndroidClientMetrics(base, undefined, undefined)).toBe(base)
		expect(composeNativeAndroidClientMetrics(undefined, undefined, undefined)).toBeUndefined()
	})

	it('base inválida não perde os valores novos', () => {
		expect(composeNativeAndroidClientMetrics('not-json', 3, true)).toBe('{"attempts":3,"is_sim_absent":true}')
	})
})
