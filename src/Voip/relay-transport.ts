/**
 * Relay transport.
 *
 * Tunnels UDP traffic to WhatsApp's edge relay servers via WebRTC data
 * channels (using `@roamhq/wrtc`). Mirrors the browser client's behavior:
 * pre-negotiated SCTP, custom DTLS fingerprint, ICE restart on idle.
 *
 */
import { createHash } from 'node:crypto'
import { appendFileSync } from 'node:fs'

const RELAY_PROTO_UDP = 0
const FAUX_WEB_CLIENT_RELAY_PORT = 3478
const TRUE_WEB_CLIENT_RELAY_PORT = 3480
const CONNECTION_TIMEOUT_MS = 20_000
const ICE_RESTART_IDLE_THRESHOLD_MS = 10_000
const ICE_RTT_POLL_MS = 1_000
const MAX_BUFFER_SIZE = 256 * 1024

const RELAY_PACKET_LOG_PATH = process.env.CALL_DUMP_RELAY_PACKETS_PATH ?? ''
const DISABLE_IPV6 = process.env.CALL_DISABLE_IPV6 !== '0'
const RELAY_PORT_MODE = process.env.CALL_RELAY_PORT_MODE === 'web' ? 'web' : 'original'
const USE_ORIGINAL_RELAY_PORTS = RELAY_PORT_MODE === 'original'

const RELAY_DTLS_FINGERPRINT =
	'F9:CA:0C:98:A3:CC:71:D6:42:CE:5A:E2:53:D2:15:20:D3:1B:BA:D8:57:A4:F0:AF:BE:0B:FB:F3:6B:0C:A0:68'

type RelayAddress = {
	protocol: number
	ipv4?: string
	ipv6?: string
	port?: number
	port_v6?: number
}

type RelayDescriptor = {
	relay_id: number
	relay_name: string
	token_id: number
	auth_token_id?: number
	addresses: RelayAddress[]
}

export type RelayListUpdatePayload = {
	relay_key: string
	relay_tokens: string[]
	auth_tokens?: string[]
	enable_edgeray_dtls_active_mode?: boolean
	relays: RelayDescriptor[]
}

type RelayConnectionInfo = {
	id: string
	relayId: number
	ip: string
	port: number
	originalPort: number
	isIPv6: boolean
	token: string
	authToken?: string
	key: string
	name: string
	enableEdgerayDtlsActiveMode: boolean
}

type RelayConnectionState = 'none' | 'connecting' | 'open' | 'closed' | 'failed'

/**
 * Structural view of the `@roamhq/wrtc` objects this transport drives. The
 * optional peer dependency ships without types here (see
 * `voip-optional-peers.d.ts`), so only the members used below are declared.
 */
type RelaySessionDescription = { type: 'offer' | 'answer'; sdp?: string }

type RelayStatsEntry =
	| {
			type?: unknown
			id?: unknown
			selectedCandidatePairId?: unknown
			selected?: unknown
			nominated?: unknown
			currentRoundTripTime?: unknown
			totalRoundTripTime?: unknown
			responsesReceived?: unknown
	  }
	| null
	| undefined

/** `getStats()` result: a Map-like `RTCStatsReport`, an array or a plain object. */
type RelayStatsReport =
	| { values: () => Iterable<RelayStatsEntry> }
	| RelayStatsEntry[]
	| Record<string, RelayStatsEntry>

type RelayDataChannel = {
	readyState: string
	binaryType: string
	onopen: (() => void) | null
	onclose: (() => void) | null
	onerror: (() => void) | null
	onmessage: ((event: { data: unknown }) => void) | null
	send(data: ArrayBuffer): void
	close?(): void
}

type RelayPeerConnectionConfig = {
	iceServers?: Array<{ urls: string | string[] }>
}

type RelayPeerConnection = {
	iceConnectionState: string
	onicecandidate: ((event: { candidate?: { candidate?: string } | null }) => void) | null
	oniceconnectionstatechange: (() => void) | null
	createDataChannel(label: string, options: Record<string, unknown>): RelayDataChannel
	createOffer(options?: { iceRestart?: boolean }): Promise<RelaySessionDescription>
	setLocalDescription(description: RelaySessionDescription): Promise<void>
	setRemoteDescription(description: RelaySessionDescription): Promise<void>
	getStats(): Promise<RelayStatsReport | null | undefined>
	close?(): void
}

type WrtcModule = { RTCPeerConnection?: new (configuration?: RelayPeerConnectionConfig) => RelayPeerConnection }

type RelayConnectionRuntime = {
	info: RelayConnectionInfo
	state: RelayConnectionState
	peerConnection: RelayPeerConnection | null
	dataChannel: RelayDataChannel | null
	iceCandidate: string | null
	packetBuffer: ArrayBuffer[]
	bufferedBytes: number
	connectPromise: Promise<void> | null
	connectionTimeout: NodeJS.Timeout | null
	iceStatsInterval: NodeJS.Timeout | null
	lastIceRttMs: number | null
	hasReceivedFirstPacket: boolean
	hasNonStunPacketSent: boolean
	sentMedia: boolean
	lastRxPacketTime: number
	isReconnecting: boolean
	stats: RelayTransportStats
}

type RelayPacketKind = 'stun_alloc' | 'stun_bind' | 'stun_unknown' | 'non_stun'

export type RelayTransportStats = {
	sentPackets: number
	receivedPackets: number
	sentBytes: number
	receivedBytes: number
	nonStunSentPackets: number
	nonStunSentBytes: number
	nonStunReceivedPackets: number
	nonStunReceivedBytes: number
	droppedPackets: number
	openConnections: number
}

export type RelayTransportConfig = {
	onTransportMessage: (data: Uint8Array, ip: string, port: number) => void
	onIceRtt?: (rttMs: number, ip: string, port: number) => void
	/** Called when a relay connection setup or send fails. Without it,
	 *  transport errors are swallowed silently — pass a logger here for
	 *  diagnostics. Default: `process.stderr.write(...)`. */
	onError?: (err: Error) => void
}

const getConnectionIdentifier = (ip: string, port: number): string =>
	ip.includes(':') ? `[${ip}]:${port}` : `${ip}:${port}`

const createEmptyStats = (): RelayTransportStats => ({
	sentPackets: 0,
	receivedPackets: 0,
	sentBytes: 0,
	receivedBytes: 0,
	nonStunSentPackets: 0,
	nonStunSentBytes: 0,
	nonStunReceivedPackets: 0,
	nonStunReceivedBytes: 0,
	droppedPackets: 0,
	openConnections: 0
})

const getRelayLookupId = (ip: string, port: number): string =>
	getConnectionIdentifier(ip, port === TRUE_WEB_CLIENT_RELAY_PORT ? TRUE_WEB_CLIENT_RELAY_PORT : port)

const getRtcConnectPort = (info: RelayConnectionInfo): number =>
	info.ip === '157.240.24.133' ? FAUX_WEB_CLIENT_RELAY_PORT : info.port

const getVoipStackPort = (info: RelayConnectionInfo): number => {
	if (USE_ORIGINAL_RELAY_PORTS) return info.originalPort || info.port
	const sourcePort = info.originalPort || info.port
	return sourcePort === TRUE_WEB_CLIENT_RELAY_PORT ? TRUE_WEB_CLIENT_RELAY_PORT : FAUX_WEB_CLIENT_RELAY_PORT
}

const bufferPacket = (
	connection: RelayConnectionRuntime,
	packet: ArrayBuffer,
	totals: RelayTransportStats
): boolean => {
	if (packet.byteLength > MAX_BUFFER_SIZE) {
		connection.stats.droppedPackets += 1
		totals.droppedPackets += 1
		return false
	}

	while (connection.packetBuffer.length > 0 && connection.bufferedBytes + packet.byteLength > MAX_BUFFER_SIZE) {
		const dropped = connection.packetBuffer.shift()
		if (dropped) {
			connection.bufferedBytes -= dropped.byteLength
			connection.stats.droppedPackets += 1
			totals.droppedPackets += 1
		}
	}

	connection.packetBuffer.push(packet)
	connection.bufferedBytes += packet.byteLength
	return true
}

const shiftPacket = (connection: RelayConnectionRuntime): ArrayBuffer | null => {
	const packet = connection.packetBuffer.shift() ?? null
	if (packet) connection.bufferedBytes -= packet.byteLength
	return packet
}

/**
 * Relays have returned ICE credentials below the RFC 5245 minimum in the
 * wild; wrtc rejects the whole answer (`ufrag must be between 4 and 256`), so
 * every value is padded deterministically from the relay token itself. The
 * value still stays unique per relay (same source material, same result).
 */
const iceCredential = (value: string, minimum: number): string => {
	// Relay credentials are opaque base64 material. Do not normalize or strip
	// `=`/`+`/`/`: changing even one byte makes the relay drop STUN silently.
	const cleaned = String(value ?? '').replace(/[\r\n]/g, '') || 'infiniteapi'
	let result = cleaned
	while (result.length < minimum) result += cleaned
	return result.slice(0, 256)
}

const replaceIceCredentials = (sdp: string, ufrag: string, pwd: string): string => {
	const safeUfrag = iceCredential(ufrag, 8)
	const safePwd = iceCredential(pwd, 24)
	return sdp
		.replace(/a=ice-ufrag:[^\r\n]+/g, `a=ice-ufrag:${safeUfrag}`)
		.replace(/a=ice-pwd:[^\r\n]+/g, `a=ice-pwd:${safePwd}`)
}

const replaceDtlsFingerprint = (sdp: string, algorithm: string, fingerprint: string): string =>
	sdp.replace(/a=fingerprint:[^\r\n]+/g, `a=fingerprint:${algorithm} ${fingerprint}`)

const removeIceCandidates = (sdp: string): string =>
	sdp.replace(/a=candidate:[^\r\n]+\r?\n/g, '').replace(/a=end-of-candidates\r?\n?/g, '')

const appendRelayCandidate = (sdp: string, ip: string, port: number): string => {
	const candidate = `a=candidate:2 1 udp 2122262783 ${ip} ${port} typ host generation 0 network-cost 5`
	return `${removeIceCandidates(sdp)}${candidate}\r\na=end-of-candidates\r\n`
}

const buildRemoteRelayAnswer = (offerSdp: string, info: RelayConnectionInfo): string => {
	if (process.env.CALL_TRACE === '1') {
		process.stderr.write(
			`[relay-trace] creds token=${info.token.length} auth=${info.authToken?.length ?? -1} key=${info.key.length} port=${info.port}/${info.originalPort} dtlsActive=${info.enableEdgerayDtlsActiveMode}\n`
		)
	}

	const setupLine = info.enableEdgerayDtlsActiveMode ? 'a=setup:active' : 'a=setup:passive'
	let answerSdp = offerSdp.replace(/a=setup:actpass/g, setupLine)
	answerSdp = replaceIceCredentials(answerSdp, info.authToken || info.token, info.key)
	// In passive mode the relay is the DTLS client and verifies OUR certificate,
	// so the offer fingerprint must stay untouched. Only when the relay itself
	// is passive (edgeray active mode) does the answer carry a remote
	// fingerprint, and that is the known relay certificate.
	if (info.enableEdgerayDtlsActiveMode) answerSdp = replaceDtlsFingerprint(answerSdp, 'sha-256', RELAY_DTLS_FINGERPRINT)
	answerSdp = answerSdp.replace(/a=ice-options:[^\r\n]+\r\n/g, '')
	answerSdp = answerSdp.replace(/a=max-message-size:[^\r\n]+/g, 'a=max-message-size:1200')
	return appendRelayCandidate(answerSdp, info.ip, info.port)
}

const toArrayBuffer = (data: Uint8Array | Buffer): ArrayBuffer => {
	const copy = new Uint8Array(data.byteLength)
	copy.set(data)
	return copy.buffer
}

const toUint8Array = (data: unknown): Uint8Array | null => {
	if (data instanceof Uint8Array) return new Uint8Array(data)
	if (Buffer.isBuffer(data)) return new Uint8Array(data)
	if (data instanceof ArrayBuffer) return new Uint8Array(data)
	if (data && typeof data === 'object' && 'byteLength' in data && 'buffer' in data) {
		const view = data as ArrayBufferView
		return new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
	}

	return null
}

const classifyRelayPacket = (packet: ArrayBuffer | Uint8Array): RelayPacketKind => {
	if (packet.byteLength < 2) return 'non_stun'
	const bytes = new Uint8Array(packet)
	const first = bytes[0]!
	const second = bytes[1]!
	if ((first & 0xc0) !== 0) return 'non_stun'
	const stunType = ((first & 0x3f) << 8) | second
	if (stunType === 0x0001) return 'stun_bind'
	if (stunType === 0x0003) return 'stun_alloc'
	return 'stun_unknown'
}

const appendRelayPacketLog = (
	direction: 'send' | 'recv',
	connection: RelayConnectionRuntime,
	packet: Uint8Array | ArrayBuffer
): void => {
	if (!RELAY_PACKET_LOG_PATH) return
	const buffer =
		packet instanceof ArrayBuffer
			? Buffer.from(new Uint8Array(packet))
			: Buffer.from(packet.buffer, packet.byteOffset, packet.byteLength)
	appendFileSync(
		RELAY_PACKET_LOG_PATH,
		JSON.stringify({
			ts: new Date().toISOString(),
			direction,
			id: connection.info.id,
			relayId: connection.info.relayId,
			relayName: connection.info.name,
			ip: connection.info.ip,
			rtcPort: connection.info.port,
			voipPort: getVoipStackPort(connection.info),
			size: buffer.byteLength,
			class: classifyRelayPacket(toUint8Array(buffer) ?? new Uint8Array()),
			digest: createHash('sha256').update(buffer).digest('hex')
		}) + '\n',
		{ mode: 0o600, flag: 'a' }
	)
}

export class RelayRtcTransport {
	readonly #relayInfoById = new Map<string, RelayConnectionInfo>()
	readonly #connections = new Map<string, RelayConnectionRuntime>()
	readonly #totals = createEmptyStats()
	#wrtcPromise: Promise<WrtcModule> | null = null

	constructor(private readonly config: RelayTransportConfig) {}

	/** Surface a transport error via the consumer's callback if provided,
	 *  otherwise log to stderr. Used by `.catch` handlers in place of the
	 *  earlier empty-block swallows. */
	#reportError = (err: unknown, context: string): void => {
		const error = err instanceof Error ? err : new Error(typeof err === 'string' ? err : String(err))
		if (this.config.onError) {
			try {
				this.config.onError(error)
			} catch {}
		} else {
			process.stderr.write(`[RelayRtcTransport] ${context}: ${error.message}\n`)
		}
	}

	updateRelayList = (update: RelayListUpdatePayload): void => {
		const nextInfoById = new Map<string, RelayConnectionInfo>()

		for (const relay of update.relays ?? []) {
			if (relay.token_id == null || relay.token_id < 0 || relay.token_id >= (update.relay_tokens ?? []).length) {
				continue
			}

			const authToken =
				update.auth_tokens && relay.auth_token_id != null && relay.auth_token_id >= 0
					? update.auth_tokens[relay.auth_token_id]
					: undefined

			for (const address of relay.addresses ?? []) {
				if (address.protocol !== RELAY_PROTO_UDP) continue

				if (address.ipv4 && address.port != null) {
					const clientPort = USE_ORIGINAL_RELAY_PORTS ? address.port : TRUE_WEB_CLIENT_RELAY_PORT
					const id = getConnectionIdentifier(address.ipv4, clientPort)
					nextInfoById.set(id, {
						id,
						relayId: relay.relay_id,
						ip: address.ipv4,
						port: clientPort,
						originalPort: address.port,
						isIPv6: false,
						token: update.relay_tokens[relay.token_id]!,
						authToken,
						key: update.relay_key,
						name: relay.relay_name,
						enableEdgerayDtlsActiveMode: update.enable_edgeray_dtls_active_mode === true
					})
				}

				if (!DISABLE_IPV6 && address.ipv6 && address.port_v6 != null) {
					const clientPort = USE_ORIGINAL_RELAY_PORTS ? address.port_v6 : TRUE_WEB_CLIENT_RELAY_PORT
					const id = getConnectionIdentifier(address.ipv6, clientPort)
					nextInfoById.set(id, {
						id,
						relayId: relay.relay_id,
						ip: address.ipv6,
						port: clientPort,
						originalPort: address.port_v6,
						isIPv6: true,
						token: update.relay_tokens[relay.token_id]!,
						authToken,
						key: update.relay_key,
						name: relay.relay_name,
						enableEdgerayDtlsActiveMode: update.enable_edgeray_dtls_active_mode === true
					})
				}
			}
		}

		for (const id of this.#relayInfoById.keys()) {
			if (!nextInfoById.has(id)) this.#closeConnection(id)
		}

		this.#relayInfoById.clear()
		for (const [id, info] of nextInfoById) {
			this.#relayInfoById.set(id, info)
			this.#ensureConnection(info).catch(err => this.#reportError(err, `ensureConnection ${id}`))
		}
	}

	send = (packet: Uint8Array | Buffer, ip: string, port: number): number => {
		const requestedId = getConnectionIdentifier(ip, port)
		const preferredPort = USE_ORIGINAL_RELAY_PORTS ? port : TRUE_WEB_CLIENT_RELAY_PORT
		const candidateIds = [
			requestedId,
			getConnectionIdentifier(ip, preferredPort),
			getRelayLookupId(ip, TRUE_WEB_CLIENT_RELAY_PORT),
			getRelayLookupId(ip, FAUX_WEB_CLIENT_RELAY_PORT)
		]

		let info: RelayConnectionInfo | undefined
		for (const candidateId of candidateIds) {
			info = this.#relayInfoById.get(candidateId)
			if (info) break
		}

		if (!info) {
			if (DISABLE_IPV6 && ip.includes(':')) return 0
			const earlyConnection = this.#getOrCreateEarlyConnection(ip, port)
			bufferPacket(earlyConnection, toArrayBuffer(packet), this.#totals)
			return packet.byteLength
		}

		const connection = this.#getOrCreateConnection(info)
		const arrayBuffer = toArrayBuffer(packet)

		if (
			classifyRelayPacket(arrayBuffer) === 'stun_alloc' &&
			connection.state === 'open' &&
			connection.sentMedia &&
			Date.now() - connection.lastRxPacketTime > ICE_RESTART_IDLE_THRESHOLD_MS
		) {
			connection.packetBuffer = []
			connection.bufferedBytes = 0
			bufferPacket(connection, arrayBuffer, this.#totals)
			void this.#restartIce(connection)
			return packet.byteLength
		}

		if (connection.state === 'open' && connection.dataChannel?.readyState === 'open') {
			if (!this.#sendBufferedPacket(connection, arrayBuffer)) {
				connection.stats.droppedPackets += 1
				this.#totals.droppedPackets += 1
			}

			return packet.byteLength
		}

		bufferPacket(connection, arrayBuffer, this.#totals)
		this.#ensureConnection(info).catch(err => this.#reportError(err, `ensureConnection ${info.id}`))
		return packet.byteLength
	}

	getStats = (): RelayTransportStats => {
		let openConnections = 0
		for (const connection of this.#connections.values()) {
			if (connection.state === 'open') openConnections += 1
		}

		return { ...this.#totals, openConnections }
	}

	closeAll = async (): Promise<void> => {
		for (const id of [...this.#connections.keys()]) this.#closeConnection(id)
	}

	// ─── private ──────────────────────────────────────────────────────────────

	#getOrCreateConnection = (info: RelayConnectionInfo): RelayConnectionRuntime => {
		const existing = this.#connections.get(info.id)
		if (existing) {
			existing.info = info
			return existing
		}

		const created: RelayConnectionRuntime = {
			info,
			state: 'none',
			peerConnection: null,
			dataChannel: null,
			iceCandidate: null,
			packetBuffer: [],
			bufferedBytes: 0,
			connectPromise: null,
			connectionTimeout: null,
			iceStatsInterval: null,
			lastIceRttMs: null,
			hasReceivedFirstPacket: false,
			hasNonStunPacketSent: false,
			sentMedia: false,
			lastRxPacketTime: 0,
			isReconnecting: false,
			stats: createEmptyStats()
		}
		this.#connections.set(info.id, created)
		return created
	}

	#getOrCreateEarlyConnection = (ip: string, port: number): RelayConnectionRuntime => {
		const id = getConnectionIdentifier(ip, port)
		const existing = this.#connections.get(id)
		if (existing) return existing
		const placeholderInfo: RelayConnectionInfo = {
			id,
			relayId: 0,
			ip,
			port,
			originalPort: port,
			isIPv6: ip.includes(':'),
			token: '',
			key: '',
			name: 'early-packet',
			enableEdgerayDtlsActiveMode: false
		}
		const created: RelayConnectionRuntime = {
			info: placeholderInfo,
			state: 'none',
			peerConnection: null,
			dataChannel: null,
			iceCandidate: null,
			packetBuffer: [],
			bufferedBytes: 0,
			connectPromise: null,
			connectionTimeout: null,
			iceStatsInterval: null,
			lastIceRttMs: null,
			hasReceivedFirstPacket: false,
			hasNonStunPacketSent: false,
			sentMedia: false,
			lastRxPacketTime: 0,
			isReconnecting: false,
			stats: createEmptyStats()
		}
		this.#connections.set(id, created)
		return created
	}

	#ensureConnection = async (info: RelayConnectionInfo): Promise<void> => {
		const connection = this.#getOrCreateConnection(info)
		if (connection.state === 'open') return
		// 'connecting' WITHOUT a live connectPromise means a previous attempt
		// is in a half-initialised state (typical after a stalled ICE
		// restart). Don't trust it — falling through and kicking off a fresh
		// connect cycle resolves the deadlock.
		if (connection.state === 'connecting' && connection.connectPromise) {
			return connection.connectPromise
		}

		const promise = this.#connect(connection)
		connection.connectPromise = promise
		try {
			await promise
		} finally {
			connection.connectPromise = null
		}
	}

	#connect = async (connection: RelayConnectionRuntime): Promise<void> => {
		const wrtcModule = await this.#loadWrtc()
		const { RTCPeerConnection } = wrtcModule
		if (typeof RTCPeerConnection !== 'function') {
			throw new Error('RTCPeerConnection unavailable from @roamhq/wrtc')
		}

		this.#closePeerObjects(connection)
		connection.state = 'connecting'

		// STUN is required when the engine runs inside a container/NAT: without it
		// the wrtc only advertises host candidates with the private container IP,
		// which the panel browser cannot reach (silent no-audio calls). The srflx
		// candidate carries the public address through the NAT mapping.
		const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] })
		const dc = pc.createDataChannel('pre-negotiated', {
			negotiated: true,
			id: 0,
			ordered: false,
			maxRetransmits: 0,
			priority: 'high'
		})
		connection.peerConnection = pc
		connection.dataChannel = dc
		dc.binaryType = 'arraybuffer'

		dc.onopen = (): void => {
			connection.state = 'open'
			connection.isReconnecting = false
			if (process.env.CALL_TRACE === '1') process.stderr.write(`[relay-trace] open ${connection.info.id}\n`)
			if (connection.connectionTimeout) {
				clearTimeout(connection.connectionTimeout)
				connection.connectionTimeout = null
			}

			this.#flushBufferedPackets(connection)
			this.#startIceRttPolling(connection)
		}

		dc.onclose = (): void => {
			if (process.env.CALL_TRACE === '1')
				process.stderr.write(`[relay-trace] close ${connection.info.id} state=${connection.state}\n`)
			if (connection.state !== 'failed') connection.state = 'closed'
		}

		dc.onerror = (): void => {
			if (process.env.CALL_TRACE === '1') process.stderr.write(`[relay-trace] dcerror ${connection.info.id}\n`)
			connection.state = 'failed'
		}

		dc.onmessage = (event: { data: unknown }): void => {
			this.#handleIncomingPacket(connection, event.data)
		}

		pc.onicecandidate = (event: { candidate?: { candidate?: string } | null }): void => {
			if (event.candidate?.candidate && !connection.iceCandidate) {
				connection.iceCandidate = event.candidate.candidate
			}
		}

		pc.oniceconnectionstatechange = (): void => {
			if (process.env.CALL_TRACE === '1')
				process.stderr.write(`[relay-trace] ice=${pc.iceConnectionState} ${connection.info.id}\n`)
			if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'closed') {
				connection.state = 'failed'
			}
		}

		connection.connectionTimeout = setTimeout(() => {
			if (connection.state === 'connecting') {
				connection.state = 'failed'
				this.#closePeerObjects(connection)
			}
		}, CONNECTION_TIMEOUT_MS)

		const offer = await pc.createOffer()
		await pc.setLocalDescription(offer)
		const remoteSdp = buildRemoteRelayAnswer(offer.sdp ?? '', {
			...connection.info,
			port: getRtcConnectPort(connection.info)
		})
		await pc.setRemoteDescription({ type: 'answer', sdp: remoteSdp })
		if (process.env.CALL_TRACE === '1') this.#traceIceStats(pc, connection.info.id)
	}

	#traceIceStats = (pc: RelayPeerConnection, id: string): void => {
		let rounds = 0
		const timer = setInterval(() => {
			rounds += 1
			void (async () => {
				try {
					const stats = (await pc.getStats()) as unknown as
						| { values?: () => Iterable<Record<string, unknown>> }
						| Record<string, Record<string, unknown>>
					const entries = typeof stats?.values === 'function' ? [...stats.values()] : Object.values(stats ?? {})
					const pairs = entries
						.filter(e => String(e.type) === 'candidate-pair')
						.map(
							e =>
								`${String(e.state)}/req=${String(e.requestsSent ?? '-')}/resp=${String(e.responsesReceived ?? '-')}/by=${String(e.bytesSent ?? '-')}`
						)
					const locals = entries
						.filter(e => String(e.type) === 'local-candidate')
						.map(e => `${String(e.candidateType)}:${String(e.address)}:${String(e.port)}`)
					process.stderr.write(
						`[relay-trace] stats ${id} cs=${pc.iceConnectionState} pairs=${pairs.join(',') || '-'} local=${locals.join(',') || '-'}\n`
					)
				} catch {}
			})()

			if (rounds >= 6) clearInterval(timer)
		}, 2500)
		timer.unref?.()
	}

	#restartIce = async (connection: RelayConnectionRuntime): Promise<void> => {
		if (connection.isReconnecting || !connection.hasNonStunPacketSent) return

		const { RTCPeerConnection } = await this.#loadWrtc()
		if (typeof RTCPeerConnection !== 'function') return

		connection.isReconnecting = true
		try {
			this.#closePeerObjects(connection)
			connection.state = 'connecting'

			const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] })
			const dc = pc.createDataChannel('pre-negotiated', {
				negotiated: true,
				id: 0,
				ordered: false,
				maxRetransmits: 0,
				priority: 'high'
			})
			connection.peerConnection = pc
			connection.dataChannel = dc
			dc.binaryType = 'arraybuffer'

			dc.onopen = (): void => {
				connection.state = 'open'
				connection.isReconnecting = false
				this.#flushBufferedPackets(connection)
				this.#startIceRttPolling(connection)
			}

			dc.onclose = (): void => {
				if (connection.state !== 'failed') connection.state = 'closed'
			}

			dc.onerror = (): void => {
				connection.state = 'failed'
			}

			dc.onmessage = (event: { data: unknown }): void => {
				this.#handleIncomingPacket(connection, event.data)
			}

			pc.onicecandidate = (event: { candidate?: { candidate?: string } | null }): void => {
				if (event.candidate?.candidate && !connection.iceCandidate) {
					connection.iceCandidate = event.candidate.candidate
				}
			}

			const offer = await pc.createOffer({ iceRestart: false })
			let localSdp = offer.sdp ?? ''
			if (connection.iceCandidate) {
				localSdp = `${removeIceCandidates(localSdp)}a=${connection.iceCandidate}\r\na=end-of-candidates\r\n`
			}

			await pc.setLocalDescription({ type: 'offer', sdp: localSdp })
			const remoteSdp = buildRemoteRelayAnswer(localSdp, {
				...connection.info,
				port: getRtcConnectPort(connection.info)
			})
			await pc.setRemoteDescription({ type: 'answer', sdp: remoteSdp })
		} catch {
			connection.state = 'failed'
		} finally {
			connection.isReconnecting = false
		}
	}

	#handleIncomingPacket = (connection: RelayConnectionRuntime, raw: unknown): void => {
		const packet = toUint8Array(raw)
		if (!packet) return
		connection.stats.receivedPackets += 1
		connection.stats.receivedBytes += packet.byteLength
		const incomingKind = classifyRelayPacket(
			packet.buffer.slice(packet.byteOffset, packet.byteOffset + packet.byteLength) as ArrayBuffer
		)
		if (incomingKind === 'non_stun') {
			connection.stats.nonStunReceivedPackets += 1
			connection.stats.nonStunReceivedBytes += packet.byteLength
		}

		connection.hasReceivedFirstPacket = true
		connection.lastRxPacketTime = Date.now()
		this.#totals.receivedPackets += 1
		this.#totals.receivedBytes += packet.byteLength
		if (incomingKind === 'non_stun') {
			this.#totals.nonStunReceivedPackets += 1
			this.#totals.nonStunReceivedBytes += packet.byteLength
		}

		appendRelayPacketLog('recv', connection, packet)
		this.config.onTransportMessage(packet, connection.info.ip, getVoipStackPort(connection.info))
	}

	#flushBufferedPackets = (connection: RelayConnectionRuntime): void => {
		while (
			connection.state === 'open' &&
			connection.dataChannel?.readyState === 'open' &&
			connection.packetBuffer.length > 0
		) {
			const packet = shiftPacket(connection)
			if (!packet) break
			if (!this.#sendBufferedPacket(connection, packet)) {
				connection.stats.droppedPackets += 1
				this.#totals.droppedPackets += 1
				break
			}
		}
	}

	#sendBufferedPacket = (connection: RelayConnectionRuntime, packet: ArrayBuffer): boolean => {
		try {
			connection.dataChannel?.send(packet)
			const kind = classifyRelayPacket(packet)
			if (kind === 'non_stun') {
				connection.hasNonStunPacketSent = true
				connection.sentMedia = true
				connection.stats.nonStunSentPackets += 1
				connection.stats.nonStunSentBytes += packet.byteLength
				this.#totals.nonStunSentPackets += 1
				this.#totals.nonStunSentBytes += packet.byteLength
			}

			connection.stats.sentPackets += 1
			connection.stats.sentBytes += packet.byteLength
			this.#totals.sentPackets += 1
			this.#totals.sentBytes += packet.byteLength
			appendRelayPacketLog('send', connection, packet)
			return true
		} catch {
			return false
		}
	}

	#startIceRttPolling = (connection: RelayConnectionRuntime): void => {
		this.#stopIceRttPolling(connection)
		const pc = connection.peerConnection
		if (!pc || typeof pc.getStats !== 'function' || !this.config.onIceRtt) return

		const poll = async (): Promise<void> => {
			const rttMs = await this.#readCurrentRoundTripTimeMs(pc)
			if (rttMs == null || connection.lastIceRttMs === rttMs) return
			connection.lastIceRttMs = rttMs
			this.config.onIceRtt?.(rttMs, connection.info.ip, connection.info.port)
		}

		void poll()
		connection.iceStatsInterval = setInterval(() => {
			void poll()
		}, ICE_RTT_POLL_MS)
		connection.iceStatsInterval.unref?.()
	}

	#stopIceRttPolling = (connection: RelayConnectionRuntime): void => {
		if (connection.iceStatsInterval) {
			clearInterval(connection.iceStatsInterval)
			connection.iceStatsInterval = null
		}

		connection.lastIceRttMs = null
	}

	#readCurrentRoundTripTimeMs = async (pc: RelayPeerConnection): Promise<number | null> => {
		try {
			const stats = await pc.getStats()
			const reports =
				stats && typeof stats.values === 'function'
					? Array.from(stats.values())
					: Array.isArray(stats)
						? stats
						: Object.values(stats ?? {})
			if (!reports.length) return null

			let selectedCandidatePairId = ''
			for (const report of reports) {
				if (report?.type === 'transport' && typeof report.selectedCandidatePairId === 'string') {
					selectedCandidatePairId = report.selectedCandidatePairId
					break
				}
			}

			const candidatePairs = reports.filter(r => r?.type === 'candidate-pair')
			const selectedPair =
				(selectedCandidatePairId && candidatePairs.find(r => r?.id === selectedCandidatePairId)) ||
				candidatePairs.find(r => r?.selected || r?.nominated) ||
				candidatePairs[0]

			const rttSeconds =
				typeof selectedPair?.currentRoundTripTime === 'number'
					? selectedPair.currentRoundTripTime
					: typeof selectedPair?.totalRoundTripTime === 'number' &&
						  typeof selectedPair?.responsesReceived === 'number' &&
						  selectedPair.responsesReceived > 0
						? selectedPair.totalRoundTripTime / selectedPair.responsesReceived
						: null
			if (rttSeconds == null || !Number.isFinite(rttSeconds) || rttSeconds <= 0) return null
			return Math.max(1, Math.round(rttSeconds * 1000))
		} catch {
			return null
		}
	}

	#closeConnection = (id: string): void => {
		const connection = this.#connections.get(id)
		if (!connection) return
		if (connection.connectionTimeout) {
			clearTimeout(connection.connectionTimeout)
			connection.connectionTimeout = null
		}

		this.#closePeerObjects(connection)
		connection.state = 'closed'
		connection.packetBuffer = []
		connection.bufferedBytes = 0
		this.#connections.delete(id)
	}

	#closePeerObjects = (connection: RelayConnectionRuntime): void => {
		this.#stopIceRttPolling(connection)
		try {
			connection.dataChannel?.close?.()
		} catch {}

		try {
			connection.peerConnection?.close?.()
		} catch {}

		connection.dataChannel = null
		connection.peerConnection = null
	}

	#loadWrtc = (): Promise<WrtcModule> => {
		this.#wrtcPromise ??= import('@roamhq/wrtc').then(module => (module.default ?? module) as WrtcModule)
		return this.#wrtcPromise
	}
}
