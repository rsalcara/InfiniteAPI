import { Boom } from '@hapi/boom'
import type { BinaryNode } from '../WABinary'
import { jidDecode } from '../WABinary'

type BuildAppStateSyncKeyPeerNodeOptions = {
	targetDeviceJid: string
	messageId: string
	encrypted: { type: string; ciphertext: Uint8Array }
	deviceIdentity?: Uint8Array
	/**
	 * Registration-seeded primary: it never owns an ADV signed device identity,
	 * so its pkmsg travels without the node and without the companion
	 * requirement (audit A16/A17b). Companion/QR keeps the historical contract.
	 */
	primary?: boolean
	/**
	 * Wire `push_priority`. App-state key jobs (types 38/39) ride "high";
	 * SendPeerMessageJob maps PDO request type 9 (nonce fetch) to "high" and
	 * the remaining PDO types to "high_force". Defaults to the app-state value.
	 */
	pushPriority?: string
	/**
	 * Extra nodes inserted BEFORE the `<enc>` node — e.g. the `<meta
	 * appdata='default'/>` the peer-data nonce fetch requires. The captured
	 * SendPeerMessageJob wire is `<meta/><enc/>`, so these prepend, not append.
	 * App-state callers pass nothing and get the historical `<enc/>` shape.
	 */
	preContentNodes?: BinaryNode[]
}

/** Builds the direct SendPeerMessageJob-compatible stanza used by syncd key types 38/39. */
export const buildAppStateSyncKeyPeerNode = ({
	targetDeviceJid,
	messageId,
	encrypted,
	deviceIdentity,
	primary = false,
	pushPriority = 'high',
	preContentNodes = []
}: BuildAppStateSyncKeyPeerNodeOptions): BinaryNode => {
	const target = jidDecode(targetDeviceJid)
	// jidDecode intentionally collapses `:0` to device=undefined. Peer jobs,
	// however, must retain an explicit destination device, including the
	// primary phone. Validate the wire spelling instead of decoder truthiness.
	const explicitDevice = /:(0|[1-9]\d*)@/.exec(targetDeviceJid)?.[1]
	if (!target?.user || explicitDevice === undefined) {
		throw new Boom('App-state peer message requires an explicit target device', { statusCode: 400 })
	}

	// Historical companion contract (audit A16): a pkmsg without the signed
	// device identity cannot be sent — only a primary is exempt.
	if (!primary && encrypted.type === 'pkmsg' && !deviceIdentity) {
		throw new Boom('Missing signed device identity for app-state peer message', { statusCode: 500 })
	}

	// Pre-content nodes first (captured SendPeerMessageJob wire is `<meta/><enc/>`).
	const content: BinaryNode[] = [...preContentNodes]
	content.push({
		tag: 'enc',
		attrs: { v: '2', type: encrypted.type },
		content: encrypted.ciphertext
	})
	// The device-identity node is companion-only (APK gates it on owning an ADV
	// identity). A primary pkmsg travels without the node instead of failing.
	if (encrypted.type === 'pkmsg' && deviceIdentity && !primary) {
		content.push({ tag: 'device-identity', attrs: {}, content: deviceIdentity })
	}

	return {
		tag: 'message',
		attrs: {
			id: messageId,
			to: targetDeviceJid,
			// SendPeerMessageJob writes `type="text"` (or "pay" on a payment
			// retry) — never "protocol", which the server rejects as 479
			// smax-invalid before the stanza reaches the primary.
			type: 'text',
			category: 'peer',
			push_priority: pushPriority
		},
		content
	}
}
