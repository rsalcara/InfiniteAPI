/**
 * Lote 3 parity wiring in the chats socket. The functions are closures over the
 * socket, so these guards read the source of each one, as the other wiring
 * tests do.
 *
 * - Presence subscribe has no `id` (`X/C10R.java:241-266`).
 * - Presence, contact about / disappearing USync and block use only LID
 *   mappings already known: the app never runs a LID lookup first.
 * - Removing the profile picture sends `<picture type="image"/>`
 *   (`X/C132315ti.java:55-94`).
 * - The business profile IQ has no `to` (`X/HLF.java:56-60`).
 * - Blocklist notifications report only effective changes.
 */
import { readFileSync } from 'fs'
import { join } from 'path'

const chats = readFileSync(join(process.cwd(), 'src/Socket/chats.ts'), 'utf8')
const recv = readFileSync(join(process.cwd(), 'src/Socket/messages-recv.ts'), 'utf8')

/** Body of `const <name> = ...` up to the next declaration at the same indent. */
const body = (source: string, name: string) => {
	const start = source.indexOf(`\tconst ${name} = `)
	expect(start).toBeGreaterThan(-1)
	const end = source.indexOf('\n\tconst ', start + 1)
	return source.slice(start, end === -1 ? undefined : end)
}

describe('Lote 3 parity wiring (chats socket)', () => {
	it('subscribes to presence without an id and with known mappings only', () => {
		const presence = body(chats, 'presenceSubscribe')
		expect(presence).not.toContain('generateMessageTag')
		expect(presence).toContain('getLIDForPN: getKnownLIDForPN')
	})

	it('builds the USync users of fetchStatus/fetchDisappearingDuration with known mappings only', () => {
		const users = body(chats, 'buildTcTokenUsers')
		expect(users).toContain('getLIDForPN: getKnownLIDForPN')
		expect(users).not.toMatch(/\n\t+getLIDForPN,/)
	})

	it('blocks without a LID lookup', () => {
		const block = body(chats, 'updateBlockStatus')
		expect(block).not.toContain('lidMapping.getLIDForPN(')
		expect(block).toContain('getKnownLIDForPN(normalizedJid)')
		expect(block).toContain("unknown_identifier = 'true'")
	})

	it('removes the profile picture with an empty <picture type="image"/>', () => {
		expect(body(chats, 'removeProfilePicture')).toContain("content: [{ tag: 'picture', attrs: { type: 'image' } }]")
	})

	it('asks for the business profile without a `to`', () => {
		const business = body(chats, 'getBusinessProfile')
		expect(business).toContain("xmlns: 'w:biz'")
		expect(business).not.toContain("to: 's.whatsapp.net'")
	})

	it('reports blocklist notifications from the effective changes', () => {
		expect(recv).toContain('const { needsFullFetch, changes } = blocklistNotificationStore.applyNotification(child!)')
		expect(recv).not.toContain("const type = attrs.action === 'block' ? 'add' : 'remove'")
	})

	it('exposes the privacy and disappearing functions', () => {
		for (const name of [
			'updatePrivacySetting',
			'fetchPrivacyList',
			'updatePrivacyList',
			'fetchDefaultDisappearingMode'
		]) {
			expect(chats).toMatch(new RegExp(`\\n\\t\\t${name},\\n`))
		}
	})
})
