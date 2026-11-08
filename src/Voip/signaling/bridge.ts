/**
 * Signaling bridge.
 *
 * Glues the WASM VoIP stack to Baileys: encrypts outbound `offer` / `enc_rekey`
 * stanzas, decrypts inbound ones, manages TC tokens, multi-device JID routing,
 * and signal-session refresh.
 *
 */

import type { AuthenticationCreds, SignalKeyStore } from '../../Types/Auth'
import type { SignalRepositoryWithLIDStore } from '../../Types/Signal'
import type { BinaryNode } from '../../WABinary/types'
import type { WasmEngine } from '../wasm-engine/index.js'

export type BaileysSocket = {
	authState: { creds: Pick<AuthenticationCreds, 'me' | 'account'>; keys: SignalKeyStore }
	signalRepository: SignalRepositoryWithLIDStore
	generateMessageTag: () => string
	query: (node: BinaryNode) => Promise<BinaryNode>
	sendNode: (node: BinaryNode) => Promise<void>
	waitForMessage: (tag: string, timeoutMs: number) => Promise<BinaryNode | undefined>
	getUSyncDevices: (jids: string[], ignoreZeroDevices: boolean, forceQuery: boolean) => Promise<{ jid: string }[]>
	presenceSubscribe: (jid: string) => Promise<void>
	/** Contact cache: a previously known LID survives reconnects. */
	store?: { contacts?: Record<string, { lid?: string } | undefined> }
	/** Not used by the bridge itself; part of the socket contract it is handed. */
	ws: unknown
	/** Not used by the bridge itself; part of the socket contract it is handed. */
	ev: unknown
	/** TcToken issuance IQ (`getPrivacyTokens` is the legacy alias). */
	issuePrivacyTokens?: (jids: string[]) => Promise<unknown>
	getPrivacyTokens?: (jids: string[]) => Promise<unknown>
	tcTokenBucketPolicy?: import('../../Utils/tc-token-utils').TcTokenBucketPolicy
}

/** The slice of the WASM engine the bridge feeds inbound signaling into. */
type VoipSignalingSink = Pick<
	WasmEngine,
	'handleSignalingAck' | 'handleSignalingOffer' | 'handleSignalingMessage' | 'handleSignalingReceipt'
>

export type SignalingBridgeConfig = {
	sock: BaileysSocket
	onError?: (error: Error, callId: string) => void
}

const S_WHATSAPP_NET = '@s.whatsapp.net'
const TC_TOKEN_REQUEST_TIMEOUT_MS = 3500
const SESSION_CACHE_TTL_MS = 5 * 60_000
const ACK_TIMEOUT_MS = 15_000

// Direct imports from our own InfiniteAPI codebase — the third-party
// version lazy-loaded `@whiskeysockets/baileys` as a peer dep. Inside the fork
// we ship as part of the same package, so static imports are cleaner and avoid
// the runtime `import()` ceremony.
import { proto } from '../../../WAProto/index.js'
import { encodeWAMessage, unpadRandomMax16 } from '../../Utils/generics'
import { parseAndInjectE2ESessions } from '../../Utils/signal'
import { isTcTokenExpired, resolveTcTokenAliases } from '../../Utils/tc-token-utils'
import { encodeSignedDeviceIdentity } from '../../Utils/validate-connection'
import { decodeBinaryNode } from '../../WABinary/decode'
import { encodeBinaryNode } from '../../WABinary/encode'
import { getAllBinaryNodeChildren, getBinaryNodeChild } from '../../WABinary/generic-utils'
import { jidDecode, jidEncode, jidNormalizedUser } from '../../WABinary/jid-utils'

// All the Baileys helpers `SignalingBridge` reaches into. The original
// third-party lib did a runtime `import("@whiskeysockets/baileys")`; we ship
// inside the fork so they're static imports above. Surfacing the bag here
// because the internal methods read them off `this.#baileys` after `init()`.
const loadBaileys = async () => ({
	jidDecode,
	jidEncode,
	jidNormalizedUser,
	decodeBinaryNode,
	encodeBinaryNode,
	getBinaryNodeChild,
	getAllBinaryNodeChildren,
	encodeWAMessage,
	unpadRandomMax16,
	parseAndInjectE2ESessions,
	encodeSignedDeviceIdentity,
	proto
})

type BaileysHelpers = Awaited<ReturnType<typeof loadBaileys>>

const getNodeChildren = (node: BinaryNode): BinaryNode[] => (Array.isArray(node.content) ? node.content : [])

const setNodeChildren = (node: BinaryNode, children: BinaryNode[]): void => {
	node.content = children.length ? children : undefined
}

const replaceNodeChild = (node: BinaryNode, tag: string, nextChild: BinaryNode): void => {
	const children = getNodeChildren(node)
	const index = children.findIndex(c => c.tag === tag)
	if (index >= 0) children[index] = nextChild
	else children.push(nextChild)
	setNodeChildren(node, children)
}

const removeNodeChildrenByTag = (node: BinaryNode, tag: string): void => {
	setNodeChildren(
		node,
		getNodeChildren(node).filter(c => c.tag !== tag)
	)
}

const parseCountAttr = (value: unknown, fallback = 0): number => {
	const parsed = Number(value)
	return Number.isFinite(parsed) ? parsed : fallback
}

export class SignalingBridge {
	readonly #sock: BaileysSocket
	#baileys: BaileysHelpers | null = null
	#voip: VoipSignalingSink | null = null

	readonly #observedTcTokens = new Map<string, { token: Uint8Array; timestamp: string }>()
	readonly #pendingTcTokenWaiters = new Map<string, ((token: Uint8Array | undefined) => void)[]>()
	readonly #ensuredSignalSessions = new Map<string, number>()
	readonly #remoteDevicePeerByCallId = new Map<string, string>()
	readonly #remoteObfuscatedPeerByCallId = new Map<string, string>()
	readonly #remoteXmppRoutePeerByCallId = new Map<string, string>()
	readonly #incomingCallPeerById = new Map<string, string>()
	#originalKeysSet?: SignalKeyStore['set']
	#wrappedKeysSet?: SignalKeyStore['set']
	#disposed = false

	#outgoingSignalingQueue = Promise.resolve<void>(undefined)
	#incomingSignalingQueue = Promise.resolve<void>(undefined)

	constructor(private readonly config: SignalingBridgeConfig) {
		this.#sock = config.sock
	}

	#reportError = (error: unknown, callId: string): void => {
		if (this.#disposed) return
		const normalized = error instanceof Error ? error : new Error('Call signaling failed')
		try {
			if (this.config.onError) this.config.onError(normalized, callId)
			else process.stderr.write('[SignalingBridge] Call signaling failed\n')
		} catch {}
	}

	/** Hand the WASM engine in so we can dispatch ack callbacks back to it. */
	attachEngine = (voip: VoipSignalingSink): void => {
		this.#voip = voip
	}

	init = async (): Promise<void> => {
		this.#baileys = await loadBaileys()

		// Hook auth-state writes so we observe TC tokens as they land.
		this.#originalKeysSet = this.#sock.authState.keys.set
		this.#wrappedKeysSet = async data => {
			const result = await this.#originalKeysSet!.call(this.#sock.authState.keys, data)
			for (const [jid, entry] of Object.entries(data?.tctoken ?? {})) {
				if (entry?.token instanceof Uint8Array && entry.token.length > 0) {
					this.#rememberTcToken(jid, entry.token, entry.timestamp)
				}
			}

			return result
		}

		this.#sock.authState.keys.set = this.#wrappedKeysSet
	}

	sendSignaling = (peerJid: string, callId: string, xmlPayload: Uint8Array): void => {
		this.#outgoingSignalingQueue = this.#outgoingSignalingQueue
			.then(() => {
				if (!this.#disposed) return this.#doSendSignaling(peerJid, callId, xmlPayload)
			})
			.catch(error => this.#reportError(error, callId))
	}

	processIncomingCall = (node: BinaryNode, voip: VoipSignalingSink, activeCallId: string): void => {
		this.#incomingSignalingQueue = this.#incomingSignalingQueue
			.then(async () => {
				for (const child of getNodeChildren(node)) {
					if (this.#disposed) break
					const callId = String(child.attrs['call-id'] ?? child.attrs.call_id ?? activeCallId)
					try {
						await this.#doProcessIncomingCall({ ...node, content: [child] }, voip, activeCallId)
					} catch (error) {
						this.#reportError(error, callId)
					}
				}
			})
			.catch(error => this.#reportError(error, activeCallId))
	}

	processIncomingReceipt = (node: BinaryNode, voip: VoipSignalingSink, activeCallId: string): void => {
		this.#incomingSignalingQueue = this.#incomingSignalingQueue
			.then(() => {
				if (!this.#disposed) return this.#doProcessIncomingReceipt(node, voip, activeCallId)
			})
			.catch(error => this.#reportError(error, activeCallId))
	}

	requestTcToken = async (jid: string): Promise<Uint8Array | undefined> => {
		const aliases = await this.#resolveTcTokenAliases(jid)
		const cached = await this.#getTcToken(aliases[0]!)
		if (cached?.length) return cached
		const issue = this.#sock.issuePrivacyTokens ?? this.#sock.getPrivacyTokens
		if (!issue || this.#disposed) return undefined

		const tokenNotification = Promise.race(
			aliases.map(alias => this.#waitForTcToken(alias, TC_TOKEN_REQUEST_TIMEOUT_MS))
		)
		void Promise.resolve(issue([aliases[0]!])).catch(() => undefined)

		return tokenNotification
	}

	ensureTcToken = async (...jids: string[]): Promise<Uint8Array | undefined> => {
		const uniqueJids = [...new Set(jids.map(j => this.#toBareJid(String(j ?? '').trim())).filter(Boolean))]
		for (const jid of uniqueJids) {
			const cached = await this.#getTcToken(jid)
			if (cached?.length) return cached
		}

		for (const jid of uniqueJids) {
			const fetched = await this.requestTcToken(jid)
			if (fetched?.length) return fetched
		}

		return undefined
	}

	discoverPeerDevices = async (peerLidJid: string): Promise<string[]> => {
		const devices = await this.#sock.getUSyncDevices([peerLidJid], true, false)
		return this.#normalizeStartCallPeerList(devices.map(d => d.jid).filter(Boolean))
	}

	ensureSessionsForPeers = async (jids: string[]): Promise<void> => {
		const targets = this.#expandSignalSessionTargets(jids)
		if (targets.length) await this.#ensureSignalSessions(targets, true)
	}

	resolveLid = async (pnJid: string): Promise<string | null | undefined> => {
		const store = this.#sock.signalRepository.lidMapping
		const known = await store?.getLIDForPN(pnJid)
		if (known) return known
		// A fresh session may not have the PN→LID mapping in the key store yet;
		// the contact cache persists it across reconnects.
		const cached = this.#sock.store?.contacts?.[pnJid]?.lid
		if (!cached) return null
		try {
			await store?.storeLIDPNMappings([{ pn: pnJid, lid: cached }])
		} catch {}

		return cached
	}

	issueTcToken = async (jid: string): Promise<boolean> => {
		const issue = this.#sock.issuePrivacyTokens ?? this.#sock.getPrivacyTokens
		if (!issue || this.#disposed) return false
		try {
			const aliases = await this.#resolveTcTokenAliases(jid)
			await issue([aliases[0]!])
			return true
		} catch {
			return false
		}
	}

	dispose = (): void => {
		if (this.#disposed) return
		this.#disposed = true
		if (this.#sock.authState.keys.set === this.#wrappedKeysSet && this.#originalKeysSet) {
			this.#sock.authState.keys.set = this.#originalKeysSet
		}

		for (const waiters of this.#pendingTcTokenWaiters.values()) for (const waiter of waiters) waiter(undefined)
		this.#pendingTcTokenWaiters.clear()
		this.#observedTcTokens.clear()
		this.#ensuredSignalSessions.clear()
		this.#remoteDevicePeerByCallId.clear()
		this.#remoteObfuscatedPeerByCallId.clear()
		this.#remoteXmppRoutePeerByCallId.clear()
		this.#incomingCallPeerById.clear()
	}

	getRemoteDeviceJid = (callId: string): string | undefined => this.#remoteDevicePeerByCallId.get(callId)

	// ─── private — outbound signaling ─────────────────────────────────────────

	#doSendSignaling = async (peerJid: string, callId: string, xmlPayload: Uint8Array): Promise<void> => {
		const { decodeBinaryNode, getBinaryNodeChild } = this.#baileys!

		const rawPayload = Buffer.from(xmlPayload)
		let voipNode: BinaryNode
		try {
			voipNode = await decodeBinaryNode(Buffer.concat([Buffer.from([0]), rawPayload]))
		} catch {
			voipNode = await decodeBinaryNode(rawPayload)
		}

		const signalingTag = String(voipNode.tag)
		const effectivePeerJid = this.#resolveOutboundPeerJid(callId, peerJid)

		if (signalingTag === 'offer' && !voipNode.attrs['call-creator']) {
			const selfLid = this.#sock.authState.creds.me?.lid
			if (selfLid) voipNode.attrs['call-creator'] = selfLid
		}

		// Multi-destination encryption (offer/enc_rekey with <destination>).
		const destination = getBinaryNodeChild(voipNode, 'destination')
		if (destination) {
			const destinations = getNodeChildren(destination)
			const destinationJids = destinations.map(n => String(n.attrs.jid ?? '').trim()).filter(Boolean)
			const sessionTargets = this.#expandSignalSessionTargets(destinationJids)
			if (sessionTargets.length) await this.#ensureSignalSessions(sessionTargets, signalingTag === 'offer')

			const rootEnc = getBinaryNodeChild(voipNode, 'enc')
			const encCount = parseCountAttr(rootEnc?.attrs.count)
			let includeDeviceIdentity = false

			let encryptionFailed = false
			for (const destNode of destinations) {
				const targetJid = String(destNode.attrs.jid ?? '').trim()
				const destEnc = getBinaryNodeChild(destNode, 'enc')
				if (!targetJid || !destEnc || !(destEnc.content instanceof Uint8Array)) continue
				try {
					const encrypted = await this.#encryptCallKey(targetJid, destEnc.content, encCount)
					includeDeviceIdentity = includeDeviceIdentity || encrypted.shouldIncludeDeviceIdentity
					setNodeChildren(destNode, [encrypted.encNode])
				} catch {
					for (const d of destinations) removeNodeChildrenByTag(d, 'enc')
					encryptionFailed = true
					break
				}
			}

			// If ANY destination failed to encrypt, we already stripped the
			// `enc` children from every destination — pushing the stanza now
			// would deliver a key-less offer that the peer can't decrypt,
			// failing the call setup silently. Bail instead so the upstream
			// caller can surface the failure.
			if (encryptionFailed) throw new Error('call_key_encryption_failed')

			if (includeDeviceIdentity) this.#appendDeviceIdentity(voipNode)

			await this.#sendCallStanza(this.#toBareJid(peerJid), voipNode, signalingTag, effectivePeerJid, peerJid)
			return
		}

		// Single-target encryption.
		if (signalingTag === 'offer' || signalingTag === 'enc_rekey') {
			const enc = getBinaryNodeChild(voipNode, 'enc')
			if (enc && enc.content instanceof Uint8Array) {
				const targetJid = this.#toCallDeviceJid(effectivePeerJid)
				const encrypted = await this.#encryptCallKey(targetJid, enc.content, parseCountAttr(enc.attrs.count))
				replaceNodeChild(voipNode, 'enc', encrypted.encNode)
				if (encrypted.shouldIncludeDeviceIdentity) this.#appendDeviceIdentity(voipNode)

				await this.#sendCallStanza(targetJid, voipNode, signalingTag, effectivePeerJid, peerJid)
				return
			}
		}

		// Non-encrypted signaling (accept, transport, terminate, etc.).
		const routeTo =
			signalingTag !== 'offer' && signalingTag !== 'enc_rekey'
				? this.#toBareJid(effectivePeerJid)
				: this.#toCallDeviceJid(effectivePeerJid)
		await this.#sendCallStanza(routeTo, voipNode, signalingTag, effectivePeerJid, peerJid)
	}

	/**
	 * Send a call stanza and feed the resulting server ack back to the WASM —
	 * without this, the WASM stalls and never receives the relay-list update.
	 */
	#sendCallStanza = async (
		routeTo: string,
		voipNode: BinaryNode,
		signalingTag: string,
		effectivePeerJid: string,
		callbackPeerJid: string
	): Promise<void> => {
		if (this.#disposed) return
		const stanzaId = this.#sock.generateMessageTag()
		const callId = String(voipNode.attrs['call-id'] ?? voipNode.attrs.call_id ?? '')
		// Subscribe before sending: a fast ACK must not be lost between the two.
		const pendingAck = this.#sock.waitForMessage(stanzaId, ACK_TIMEOUT_MS)
		void pendingAck.catch(() => {})
		await this.#sock.sendNode({
			tag: 'call',
			attrs: { to: routeTo, id: stanzaId },
			content: [voipNode]
		})

		void (async () => {
			try {
				const ackNode = await pendingAck
				if (this.#disposed || !this.#voip) return
				if (!ackNode) throw new Error('call_signaling_ack_timeout')
				const { encodeBinaryNode } = this.#baileys!
				const ackPayload = Buffer.from(encodeBinaryNode(ackNode)).toString('base64')
				const tcToken = await this.ensureTcToken(effectivePeerJid, callbackPeerJid)
				if (this.#disposed || !this.#voip) return
				this.#voip.handleSignalingAck({
					payload: ackPayload,
					ackError: ackNode.attrs?.error ?? '0',
					msgType: ackNode.attrs?.type ?? signalingTag,
					peerJid: effectivePeerJid,
					extraData: tcToken
				})
			} catch (error) {
				this.#reportError(error, callId)
			}
		})()
	}

	// ─── private — inbound signaling ──────────────────────────────────────────

	#doProcessIncomingCall = async (node: BinaryNode, voip: VoipSignalingSink, activeCallId: string): Promise<void> => {
		const { getAllBinaryNodeChildren, getBinaryNodeChild, encodeBinaryNode } = this.#baileys!

		const voipChild = getAllBinaryNodeChildren(node)[0]
		if (!voipChild) return

		const incomingCallId = String(voipChild.attrs['call-id'] ?? voipChild.attrs.call_id ?? '')
		const callIdForRouting = incomingCallId || activeCallId
		if (activeCallId && incomingCallId && incomingCallId !== activeCallId) return

		const senderDeviceJid =
			String(voipChild.attrs.participant ?? '') ||
			String(node.attrs.participant ?? '') ||
			String(node.attrs.from ?? '') ||
			String(voipChild.attrs['call-creator'] ?? '')
		const callbackPeerJid = String(node.attrs.from ?? '') || senderDeviceJid
		const platform = voipChild.attrs.platform ?? node.attrs.platform ?? ''
		const appVersion = voipChild.attrs.version ?? node.attrs.version ?? ''
		const epochId = voipChild.attrs.e ?? node.attrs.e ?? '0'
		const timestamp = voipChild.attrs.t ?? node.attrs.t ?? '0'
		const offline = !!(voipChild.attrs.offline ?? node.attrs.offline)

		let usableNode = voipChild
		if (getBinaryNodeChild(voipChild, 'enc')) {
			usableNode = await this.#maybeDecryptEnc(voipChild, senderDeviceJid)
		}

		const b64 = Buffer.from(encodeBinaryNode(usableNode)).toString('base64')

		const storedPeerJid = callIdForRouting ? this.#incomingCallPeerById.get(callIdForRouting) : undefined
		let mappedRemoteDeviceJid = callIdForRouting ? this.#remoteDevicePeerByCallId.get(callIdForRouting) : undefined

		if (callIdForRouting && (callbackPeerJid || senderDeviceJid)) {
			this.#remoteXmppRoutePeerByCallId.set(callIdForRouting, callbackPeerJid || senderDeviceJid)
			const hinted = this.#pickConcreteRouteHint(senderDeviceJid, callbackPeerJid)
			if (hinted && hinted !== mappedRemoteDeviceJid) {
				mappedRemoteDeviceJid = hinted
				this.#remoteDevicePeerByCallId.set(callIdForRouting, hinted)
			}
		}

		const routedPeerJid =
			usableNode.tag === 'offer'
				? this.#preferDeviceRouteJid(senderDeviceJid, callbackPeerJid, storedPeerJid)
				: this.#preferOrderedRouteJid(mappedRemoteDeviceJid, storedPeerJid, senderDeviceJid, callbackPeerJid)

		if (callIdForRouting && routedPeerJid) {
			this.#incomingCallPeerById.set(callIdForRouting, routedPeerJid)
		}

		const tcToken = await this.ensureTcToken(routedPeerJid, callbackPeerJid)
		if (this.#disposed) return

		switch (usableNode.tag) {
			case 'offer':
				voip.handleSignalingOffer({
					payload: b64,
					peerPlatform: Number(platform || 0),
					peerAppVersion: appVersion,
					epochId,
					timestamp,
					isOffline: offline,
					isOfferNotContact: false,
					peerJid: routedPeerJid,
					tcToken
				})
				break
			case 'ack':
				voip.handleSignalingAck({
					payload: b64,
					ackError: usableNode.attrs.error ?? '0',
					msgType: usableNode.attrs.type ?? '',
					peerJid: routedPeerJid,
					extraData: tcToken
				})
				break
			default:
				voip.handleSignalingMessage({
					payload: b64,
					peerPlatform: platform,
					peerAppVersion: appVersion,
					epochId,
					timestamp,
					isOffline: offline,
					peerJid: routedPeerJid,
					tcToken
				})
				if (callIdForRouting && (usableNode.tag === 'terminate' || usableNode.tag === 'reject')) {
					this.#incomingCallPeerById.delete(callIdForRouting)
					this.#remoteDevicePeerByCallId.delete(callIdForRouting)
					this.#remoteObfuscatedPeerByCallId.delete(callIdForRouting)
					this.#remoteXmppRoutePeerByCallId.delete(callIdForRouting)
				}

				break
		}
	}

	#doProcessIncomingReceipt = async (
		node: BinaryNode,
		voip: VoipSignalingSink,
		activeCallId: string
	): Promise<void> => {
		const { getAllBinaryNodeChildren, encodeBinaryNode } = this.#baileys!
		const receiptChild = getAllBinaryNodeChildren(node)[0]
		if (!receiptChild) return

		const incomingCallId = String(receiptChild.attrs['call-id'] ?? receiptChild.attrs.call_id ?? '')
		const callIdForRouting = incomingCallId || activeCallId
		if (activeCallId && incomingCallId && incomingCallId !== activeCallId) return

		const callbackPeerJid = String(node.attrs.from ?? receiptChild.attrs['call-creator'] ?? '')
		const storedPeerJid = callIdForRouting ? this.#incomingCallPeerById.get(callIdForRouting) : undefined
		const routedPeerJid = this.#preferOrderedRouteJid(storedPeerJid, callbackPeerJid)
		if (callIdForRouting && routedPeerJid) this.#incomingCallPeerById.set(callIdForRouting, routedPeerJid)

		const tcToken = await this.ensureTcToken(routedPeerJid, callbackPeerJid)
		if (this.#disposed) return
		voip.handleSignalingReceipt({
			payload: Buffer.from(encodeBinaryNode(node)).toString('base64'),
			peerJid: routedPeerJid,
			tcToken
		})
	}

	#maybeDecryptEnc = async (voipNode: BinaryNode, peerJid: string): Promise<BinaryNode> => {
		const { getBinaryNodeChild, unpadRandomMax16, proto } = this.#baileys!
		const enc = getBinaryNodeChild(voipNode, 'enc')
		if (!enc || !(enc.content instanceof Uint8Array)) return voipNode
		const type = enc.attrs.type
		if (type !== 'pkmsg' && type !== 'msg') return voipNode

		const candidates = [...new Set([peerJid, this.#toCallDeviceJid(peerJid)])].filter(Boolean)
		let lastErr: unknown
		for (const jid of candidates) {
			try {
				const decrypted = await this.#sock.signalRepository.decryptMessage({
					jid,
					type,
					ciphertext: enc.content
				})
				const parsed = proto.Message.decode(unpadRandomMax16(decrypted))
				const callKey = parsed.call?.callKey
				if (!callKey || callKey.length === 0) {
					throw new Error('decrypted signaling has no call.callKey')
				}

				enc.content = callKey
				return voipNode
			} catch (err) {
				lastErr = err
			}
		}

		throw lastErr
	}

	#encryptCallKey = async (
		targetJid: string,
		rawCallKey: Uint8Array,
		count: number
	): Promise<{ encNode: BinaryNode; shouldIncludeDeviceIdentity: boolean }> => {
		const { encodeWAMessage } = this.#baileys!
		const primaryDeviceJid = this.#toPrimaryDeviceJid(targetJid)
		const sessionTargets =
			primaryDeviceJid && primaryDeviceJid !== targetJid ? [primaryDeviceJid, targetJid] : [targetJid]
		await this.#ensureSignalSessions(sessionTargets, false)

		const { type, ciphertext } = await this.#sock.signalRepository.encryptMessage({
			jid: targetJid,
			data: encodeWAMessage({ call: { callKey: Buffer.from(rawCallKey) } })
		})

		return {
			encNode: {
				tag: 'enc',
				attrs: { v: '2', type, count: String(count) },
				content: Buffer.from(ciphertext)
			},
			shouldIncludeDeviceIdentity: type === 'pkmsg'
		}
	}

	#ensureSignalSessions = async (jids: string[], refresh: boolean): Promise<void> => {
		const { parseAndInjectE2ESessions } = this.#baileys!
		const missing: string[] = []

		for (const jid of [...new Set(jids.filter(Boolean))]) {
			const signalId = this.#sock.signalRepository.jidToSignalProtocolAddress(jid)
			const cachedAt = this.#ensuredSignalSessions.get(signalId)
			if (!refresh && cachedAt && Date.now() - cachedAt < SESSION_CACHE_TTL_MS) continue
			if (!refresh) {
				const validation = await this.#sock.signalRepository.validateSession(jid)
				if (validation.exists) {
					this.#ensuredSignalSessions.set(signalId, Date.now())
					continue
				}
			}

			missing.push(jid)
		}

		if (!missing.length) return

		const sessionNode = await this.#sock.query({
			tag: 'iq',
			attrs: { xmlns: 'encrypt', type: 'get', to: S_WHATSAPP_NET },
			content: [
				{
					tag: 'key',
					attrs: {},
					content: missing.map(jid => ({ tag: 'user', attrs: { jid } }))
				}
			]
		})
		await parseAndInjectE2ESessions(sessionNode, this.#sock.signalRepository)
		for (const jid of missing) {
			this.#ensuredSignalSessions.set(this.#sock.signalRepository.jidToSignalProtocolAddress(jid), Date.now())
		}
	}

	#appendDeviceIdentity = (voipNode: BinaryNode): void => {
		const { getBinaryNodeChild, encodeSignedDeviceIdentity } = this.#baileys!
		if (getBinaryNodeChild(voipNode, 'device-identity')) return
		const account = this.#sock.authState.creds.account
		if (!account) return
		const children = getNodeChildren(voipNode)
		children.push({
			tag: 'device-identity',
			attrs: {},
			content: encodeSignedDeviceIdentity(account, true)
		})
		setNodeChildren(voipNode, children)
	}

	// ─── private — JID utilities ──────────────────────────────────────────────

	#toBareJid = (jid: string): string => {
		const { jidDecode, jidEncode } = this.#baileys!
		const decoded = jidDecode(jid)
		if (!decoded?.user) return jid
		// `decoded.server` already captures the parsed domain — using it
		// avoids the previous `endsWith('@lid')` check that misclassified
		// hosted-LID accounts (`*.@hosted.lid`, device 99) as PNs and
		// silently rewrote them to `@s.whatsapp.net`.
		const server = decoded.server === 'lid' || decoded.server === 'hosted.lid' ? decoded.server : 's.whatsapp.net'
		return jidEncode(decoded.user, server)
	}

	#toCallDeviceJid = (jid: string): string => {
		const { jidDecode, jidEncode } = this.#baileys!
		const decoded = jidDecode(jid)
		if (!decoded?.user) return jid
		// `decoded.server` already captures the parsed domain — using it
		// avoids the previous `endsWith('@lid')` check that misclassified
		// hosted-LID accounts (`*.@hosted.lid`, device 99) as PNs and
		// silently rewrote them to `@s.whatsapp.net`.
		const server = decoded.server === 'lid' || decoded.server === 'hosted.lid' ? decoded.server : 's.whatsapp.net'
		if (decoded.device == null) return jidEncode(decoded.user, server)
		return `${decoded.user}:${decoded.device}@${server}`
	}

	#toPrimaryDeviceJid = (jid: string): string | undefined => {
		const { jidDecode, jidEncode } = this.#baileys!
		const decoded = jidDecode(jid)
		if (!decoded?.user) return undefined
		const device = decoded.device
		if (device == null || device === 0) return undefined
		// `decoded.server` already captures the parsed domain — using it
		// avoids the previous `endsWith('@lid')` check that misclassified
		// hosted-LID accounts (`*.@hosted.lid`, device 99) as PNs and
		// silently rewrote them to `@s.whatsapp.net`.
		const server = decoded.server === 'lid' || decoded.server === 'hosted.lid' ? decoded.server : 's.whatsapp.net'
		return jidEncode(decoded.user, server)
	}

	#hasConcreteDevice = (jid: string): boolean => {
		const decoded = this.#baileys!.jidDecode(jid)
		return !!decoded?.user && decoded.device != null
	}

	#preferDeviceRouteJid = (...candidates: Array<string | undefined>): string => {
		for (const c of candidates) {
			const jid = String(c ?? '').trim()
			if (jid && this.#hasConcreteDevice(jid)) return jid
		}

		for (const c of candidates) {
			const jid = String(c ?? '').trim()
			if (jid) return this.#toCallDeviceJid(jid)
		}

		return ''
	}

	#preferOrderedRouteJid = (...candidates: Array<string | undefined>): string => {
		for (const c of candidates) {
			const jid = String(c ?? '').trim()
			if (jid) return this.#toCallDeviceJid(jid)
		}

		return ''
	}

	#pickConcreteRouteHint = (...candidates: Array<string | undefined>): string => {
		for (const c of candidates) {
			const jid = String(c ?? '').trim()
			if (jid && this.#hasConcreteDevice(jid)) return jid
		}

		return ''
	}

	#resolveOutboundPeerJid = (callId: string, wasmPeerJid: string): string => {
		const peerJid = String(wasmPeerJid ?? '').trim()
		if (!peerJid || !callId) return peerJid
		return this.#remoteDevicePeerByCallId.get(callId) ?? peerJid
	}

	#expandSignalSessionTargets = (jids: string[]): string[] => [
		...new Set(
			jids.flatMap(jid => {
				const primary = this.#toPrimaryDeviceJid(jid)
				return primary && primary !== jid ? [primary, jid] : [jid]
			})
		)
	]

	#normalizeStartCallPeerList = (jids: string[]): string[] => {
		const { jidDecode, jidEncode } = this.#baileys!
		const result = new Set<string>()
		for (const jid of jids) {
			const decoded = jidDecode(jid)
			if (!decoded?.user) {
				result.add(jid)
				continue
			}

			// `decoded.server` already captures the parsed domain — using it
			// avoids the previous `endsWith('@lid')` check that misclassified
			// hosted-LID accounts (`*.@hosted.lid`, device 99) as PNs and
			// silently rewrote them to `@s.whatsapp.net`.
			const server = decoded.server === 'lid' || decoded.server === 'hosted.lid' ? decoded.server : 's.whatsapp.net'
			result.add(jidEncode(decoded.user, server))
			if (decoded.device != null) {
				result.add(`${decoded.user}:${decoded.device}@${server}`)
			}
		}

		return [...result].slice(0, 5)
	}

	// ─── private — TC token ───────────────────────────────────────────────────

	#rememberTcToken = (jid: string, token: Uint8Array, timestamp = ''): void => {
		const bareJid = this.#toBareJid(jid)
		if (!token.length || isTcTokenExpired(timestamp, this.#sock.tcTokenBucketPolicy)) return
		this.#observedTcTokens.set(bareJid, { token: Buffer.from(token), timestamp })
		const waiters = this.#pendingTcTokenWaiters.get(bareJid)
		if (waiters?.length) {
			this.#pendingTcTokenWaiters.delete(bareJid)
			for (const w of waiters) w(Buffer.from(token))
		}
	}

	#waitForTcToken = (jid: string, timeoutMs: number): Promise<Uint8Array | undefined> => {
		const bareJid = this.#toBareJid(jid)

		return new Promise(resolve => {
			let settled = false
			const waiter = (token: Uint8Array | undefined) => {
				if (settled) return
				settled = true
				clearTimeout(timer)
				const waiters = this.#pendingTcTokenWaiters.get(bareJid)?.filter(candidate => candidate !== waiter)
				if (waiters?.length) this.#pendingTcTokenWaiters.set(bareJid, waiters)
				else this.#pendingTcTokenWaiters.delete(bareJid)
				resolve(token)
			}

			const waiters = this.#pendingTcTokenWaiters.get(bareJid) ?? []
			waiters.push(waiter)
			this.#pendingTcTokenWaiters.set(bareJid, waiters)
			const timer = setTimeout(() => waiter(undefined), timeoutMs)

			// Close the gap between the caller's initial cache read and waiter
			// registration without issuing a second IQ.
			void this.#getTcToken(bareJid).then(token => {
				if (token?.length) waiter(token)
			})
		})
	}

	#getTcToken = async (jid: string): Promise<Uint8Array | undefined> => {
		const aliases = await this.#resolveTcTokenAliases(jid)
		for (const alias of aliases) {
			const observed = this.#observedTcTokens.get(alias)
			if (observed?.token.length && !isTcTokenExpired(observed.timestamp, this.#sock.tcTokenBucketPolicy)) {
				return Buffer.from(observed.token)
			}
		}

		try {
			const data = await this.#sock.authState.keys.get('tctoken', aliases)
			for (const alias of aliases) {
				const entry = data[alias]
				if (entry?.token?.length && !isTcTokenExpired(entry.timestamp, this.#sock.tcTokenBucketPolicy)) {
					this.#rememberTcToken(alias, entry.token, entry.timestamp)
					return entry.token
				}
			}
		} catch {}

		return undefined
	}

	#resolveTcTokenAliases = async (jid: string): Promise<string[]> => {
		const mapping = this.#sock.signalRepository?.lidMapping
		return resolveTcTokenAliases(jid, {
			getLIDForPN: async pn => (await mapping?.getLIDForPN?.(pn)) ?? null,
			getPNForLID: async lid => (await mapping?.getPNForLID?.(lid)) ?? null
		})
	}
}
