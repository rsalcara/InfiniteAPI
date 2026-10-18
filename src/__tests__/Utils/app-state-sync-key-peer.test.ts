import { Boom } from '@hapi/boom'
import { buildAppStateSyncKeyPeerNode } from '../../Utils/app-state-sync-key-peer'

describe('buildAppStateSyncKeyPeerNode — official SendPeerMessageJob wire contract', () => {
	const targetDeviceJid = '5511999999999:2@s.whatsapp.net'

	it('builds a direct peer stanza without conversation fanout or TcToken', () => {
		const node = buildAppStateSyncKeyPeerNode({
			targetDeviceJid,
			messageId: 'peer-request-39',
			encrypted: { type: 'msg', ciphertext: Buffer.from([1, 2, 3]) }
		})

		expect(node).toEqual({
			tag: 'message',
			attrs: {
				id: 'peer-request-39',
				to: targetDeviceJid,
				type: 'protocol',
				category: 'peer',
				push_priority: 'high'
			},
			content: [
				{
					tag: 'enc',
					attrs: { v: '2', type: 'msg' },
					content: Buffer.from([1, 2, 3])
				}
			]
		})
		const tags = (node.content as Array<{ tag: string }>).map(child => child.tag)
		expect(tags).not.toContain('participants')
		expect(tags).not.toContain('tctoken')
		expect(tags).not.toContain('device-identity')
	})

	it('includes signed device identity for pkmsg and only for pkmsg', () => {
		const node = buildAppStateSyncKeyPeerNode({
			targetDeviceJid,
			messageId: 'peer-share-38',
			encrypted: { type: 'pkmsg', ciphertext: Buffer.from([4, 5]) },
			deviceIdentity: Buffer.from([9, 9])
		})
		const content = node.content as Array<{ tag: string; content?: Uint8Array }>

		expect(content.map(child => child.tag)).toEqual(['enc', 'device-identity'])
		expect(content[1]?.content).toEqual(Buffer.from([9, 9]))
	})

	it('keeps primary device 0 explicit on the peer wire', () => {
		const primary = '5511999999999:0@s.whatsapp.net'
		const node = buildAppStateSyncKeyPeerNode({
			targetDeviceJid: primary,
			messageId: 'peer-primary',
			encrypted: { type: 'msg', ciphertext: Buffer.from([1]) }
		})
		expect(node.attrs.to).toBe(primary)
	})

	it('fails closed for a pkmsg without signed device identity (companion)', () => {
		expect(() =>
			buildAppStateSyncKeyPeerNode({
				targetDeviceJid,
				messageId: 'peer-share-38',
				encrypted: { type: 'pkmsg', ciphertext: Buffer.from([4, 5]) }
			})
		).toThrow(Boom)
	})

	it('sends a primary pkmsg without the device-identity node', () => {
		// Primary registration never owns an ADV signed device identity and the
		// APK omits the node for it (SendPeerMessageJob companion gate), so the
		// stanza must go out without `device-identity` instead of failing.
		const node = buildAppStateSyncKeyPeerNode({
			targetDeviceJid,
			messageId: 'peer-share-38',
			encrypted: { type: 'pkmsg', ciphertext: Buffer.from([4, 5]) },
			primary: true
		})
		const content = node.content as Array<{ tag: string }>

		expect(content.map(child => child.tag)).toEqual(['enc'])
	})

	it.each(['5511999999999@s.whatsapp.net', 'invalid', '120363000000000000@g.us'])(
		'rejects a non-device target: %s',
		to => {
			expect(() =>
				buildAppStateSyncKeyPeerNode({
					targetDeviceJid: to,
					messageId: 'bad-target',
					encrypted: { type: 'msg', ciphertext: Buffer.alloc(1) }
				})
			).toThrow('requires an explicit target device')
		}
	)
})

describe('buildAppStateSyncKeyPeerNode — FIX 5 pre-content / push_priority knobs', () => {
	const primaryJid = '5511999999999:0@s.whatsapp.net'
	const encrypted = { type: 'msg', ciphertext: Buffer.from([7, 7, 7]) }

	it('defaults stay byte-identical for app-state callers (push_priority high, no pre-content)', () => {
		const node = buildAppStateSyncKeyPeerNode({
			targetDeviceJid: primaryJid,
			messageId: 'app-state-38',
			encrypted
		})
		expect(node.attrs.push_priority).toBe('high')
		expect((node.content as Array<{ tag: string }>).map(c => c.tag)).toEqual(['enc'])
	})

	it('honours a push_priority override (PDO type 14 → high_force)', () => {
		const node = buildAppStateSyncKeyPeerNode({
			targetDeviceJid: primaryJid,
			messageId: 'pdo-14',
			encrypted,
			pushPriority: 'high_force'
		})
		expect(node.attrs.push_priority).toBe('high_force')
	})

	it('prepends <meta appdata=default/> before <enc/> — captured nonce-fetch wire <meta/><enc/>', () => {
		const node = buildAppStateSyncKeyPeerNode({
			targetDeviceJid: primaryJid,
			messageId: 'pdo-9',
			encrypted,
			pushPriority: 'high',
			preContentNodes: [{ tag: 'meta', attrs: { appdata: 'default' } }]
		})
		const content = node.content as Array<{ tag: string; attrs?: Record<string, string> }>
		expect(content.map(c => c.tag)).toEqual(['meta', 'enc'])
		expect(content[0]?.attrs).toEqual({ appdata: 'default' })
		// The full PDO nonce-fetch envelope: minimal SendPeerMessageJob node,
		// never the 1:1 relayMessage machinery (no participants/tctoken/peer_recipient_*).
		expect(node.attrs).toEqual({
			id: 'pdo-9',
			to: primaryJid,
			type: 'protocol',
			category: 'peer',
			push_priority: 'high'
		})
		expect(content.map(c => c.tag)).not.toContain('participants')
		expect(content.map(c => c.tag)).not.toContain('tctoken')
	})

	it('keeps pre-content before <enc/> even when a device-identity is appended', () => {
		const node = buildAppStateSyncKeyPeerNode({
			targetDeviceJid: '5511999999999:2@s.whatsapp.net',
			messageId: 'pdo-pkmsg',
			encrypted: { type: 'pkmsg', ciphertext: Buffer.from([4, 5]) },
			deviceIdentity: Buffer.from([9, 9]),
			preContentNodes: [{ tag: 'meta', attrs: { appdata: 'default' } }]
		})
		expect((node.content as Array<{ tag: string }>).map(c => c.tag)).toEqual(['meta', 'enc', 'device-identity'])
	})
})
