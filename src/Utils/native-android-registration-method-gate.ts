import type { NativeAndroidRegistrationCodeMethod } from './native-android-registration-protocol.js'
import type { NativeAndroidRequestCodeResponse } from './native-android-registration-response.js'

/**
 * Prazos de reenvio do `/v2/code` por método, 1:1 com o `WaitTimeDataRepository`
 * do W4B 2.26.40.73 (`X/C26469BnR`, chamado por `RequestCodeUseCase`):
 *
 * - cada método usa o próprio `*_wait` e, na falta dele, `retry_after` (`A05`);
 * - sem nenhum dos dois, o prazo guardado do método não muda (`A05`);
 * - o valor é lido com `Long.parseLong`, em segundos, e o que não é número vale
 *   0 (`A02` + `AbstractC26752Bsi.A02`);
 * - negativo marca o método como indisponível; os demais viram instante absoluto,
 *   numa chave por método (`A02` + `A04`).
 *
 * É puro: o chamador guarda os prazos junto do registro e o motor não dorme.
 */

/** Prazo do método indisponível (`pref_*_wait_time` = -1 no app). */
export const NATIVE_ANDROID_CODE_METHOD_UNAVAILABLE = -1

/** Epoch ms de cada método, ou `NATIVE_ANDROID_CODE_METHOD_UNAVAILABLE`. */
export type NativeAndroidCodeMethodDeadlines = Partial<Record<NativeAndroidRegistrationCodeMethod, number>>

const WAIT_FIELDS = {
	sms: 'smsWait',
	voice: 'voiceWait',
	wa_old: 'waOldWait',
	email_otp: 'emailOtpWait',
	send_sms: 'sendSmsWait',
	flash: 'flashWait',
	silent_auth: 'silentAuthWait'
} as const satisfies Record<NativeAndroidRegistrationCodeMethod, keyof NativeAndroidRequestCodeResponse>

type WaitField = (typeof WAIT_FIELDS)[NativeAndroidRegistrationCodeMethod]

const waitSeconds = (value: string): number => (/^[+-]?\d+$/.test(value) ? Number(value) : 0)

export const nativeAndroidCodeMethodDeadlines = (
	response: Pick<NativeAndroidRequestCodeResponse, WaitField | 'retryAfter'>,
	now: number = Date.now()
): NativeAndroidCodeMethodDeadlines => {
	const deadlines: NativeAndroidCodeMethodDeadlines = {}
	for (const method of Object.keys(WAIT_FIELDS) as NativeAndroidRegistrationCodeMethod[]) {
		const wait = response[WAIT_FIELDS[method]] ?? response.retryAfter
		if (wait === null || wait === undefined) continue
		const seconds = waitSeconds(wait)
		deadlines[method] = seconds < 0 ? NATIVE_ANDROID_CODE_METHOD_UNAVAILABLE : now + seconds * 1000
	}

	return deadlines
}
