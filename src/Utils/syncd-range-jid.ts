/**
 * NonADJid value semantics used only at the SyncdMessageRange boundary.
 * Messenger 2.26.36.72 @ 921a6e9: C02860Cz (dispatch), C0D0 (factory),
 * C0D4 (NonADJid cast), C0D5 (UserJid cast), C0D6 / C07890Yf / C26941Gz / C9PN (users),
 * C1RJ / C60362kH / C37570GhC (groups), Jid / DeviceJid (equality).
 * Retains wire strings in emitted keys; identity is for set equality only.
 */
export type SyncdRangeJid = {
	identity: string
	isUser: boolean
	isGroup: boolean
}

const value = (type: number, user: string, server: string, isUser = false, isGroup = false): SyncdRangeJid => ({
	identity: JSON.stringify([type, user, server]),
	isUser,
	isGroup
})
const javaInt = (input: string): number | undefined => {
	if (!/^[+-]?\d+$/.test(input)) return undefined
	const parsed = Number(input)
	return Number.isInteger(parsed) && parsed >= -2_147_483_648 && parsed <= 2_147_483_647 ? parsed : undefined
}

const phone = (user: string) =>
	/^\d{5,20}$/.test(user) && !user.startsWith('0') && (!user.startsWith('10') || user.startsWith('1008'))
const numeric = (user: string, max: number) => /^[1-9]\d*$/.test(user) && user.length <= max
const userServers = new Set(['s.whatsapp.net', 'hosted', 'lid', 'hosted.lid', 'bot', 'interop'])

const userJid = (user: string, server: string): SyncdRangeJid | undefined => {
	switch (server) {
		case 's.whatsapp.net':
		case 'hosted':
			if (user === 'Server') return value(8, user, 's.whatsapp.net', true)
			if (user === '0') return value(7, user, 's.whatsapp.net', true)
			return phone(user) ? value(0, user, 's.whatsapp.net', true) : undefined
		case 'lid':
		case 'hosted.lid':
			return numeric(user, 15) ? value(18, user, 'lid', true) : undefined
		case 'bot':
			return numeric(user, 20) ? value(26, user, server, true) : undefined
		case 'interop': {
			const dash = user.lastIndexOf('-')
			const integrator = user.slice(0, dash),
				account = user.slice(dash + 1)
			return dash > 0 &&
				integrator.length <= 3 &&
				!integrator.startsWith('0') &&
				javaInt(integrator) !== undefined &&
				numeric(account, 15)
				? value(22, user, server, true)
				: undefined
		}

		default:
			return undefined
	}
}

export const parseSyncdRangeJid = (jid: string | null | undefined): SyncdRangeJid | undefined => {
	if (!jid) return undefined
	const at = jid.lastIndexOf('@')
	if (at < 0) {
		// C0D0.A00 and C02860Cz.A00: these are JID objects, not missing domains.
		switch (jid) {
			case 'status_me':
				return value(11, '0', jid, true)
			case 'lid_me':
				return value(11, '0', jid, true)
			default:
				return undefined
		}
	}

	if (at === 0) return undefined
	const user = jid.slice(0, at),
		server = jid.slice(at + 1)
	// Preserves the existing explicit guard until embedded-@ factory semantics are traced.
	if (user.includes('@')) return undefined
	if (userServers.has(server)) {
		if (server === 's.whatsapp.net' && user === 'gdpr') return value(9, user, server)
		// C29349Ctm calls C2AZ.A0l -> C0D4.A02, which casts to NonADJid.
		// DeviceJid is not a NonADJid, even when its generic JID parse succeeds.
		if (/[:.]/.test(user)) return undefined
		return userJid(user, server)
	}

	switch (server) {
		case 'g.us': {
			const dash = user.indexOf('-')
			const legacy = dash > 0 && phone(user.slice(0, dash)) && /^[1-9]\d{9}$/.test(user.slice(dash + 1))
			return numeric(user, 20) || legacy ? value(1, user, server, false, true) : undefined
		}

		case 'temp':
			return user.includes('-') ? value(2, user, server, false, true) : undefined
		case 'interop.g.us':
			return numeric(user, 20) ? value(28, user, server) : undefined
		case 'newsletter': {
			// C0D0.A03 uses Java String.trim for validation but stores the original user.
			const trimmed = user.replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, '')
			return trimmed && !trimmed.startsWith('0') ? value(21, user, server) : undefined
		}

		case 'broadcast':
			if (user === 'status') return value(5, user, server)
			if (user === 'location') return value(6, user, server)
			return numeric(user, 20) ? value(3, user, server) : undefined
		default:
			return undefined
	}
}
