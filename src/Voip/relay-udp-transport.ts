/**
 * Relay transport — native UDP.
 *
 * The WhatsApp clients do not exchange call media through a WebRTC
 * DataChannel: they send STUN/TURN control and (S)RTP straight to the relay
 * over UDP. The Web bundle only tunnels those datagrams through
 * libwebrtc because a browser has no raw socket.
 *
 * In Node we have raw sockets, so this transport forwards the WASM's
 * packets to the relay address verbatim. Everything media-specific (SRTP,
 * RTP, Opus) stays inside the WASM; this layer only moves bytes and keeps
 * counters for diagnostics.
 */
import { createHash } from 'node:crypto'
import { createSocket, type RemoteInfo, type Socket } from 'node:dgram'
import { appendFileSync, statSync } from 'node:fs'
import { isIP } from 'node:net'

const RELAY_PROTO_UDP = 0
const FAUX_WEB_CLIENT_RELAY_PORT = 3478
const MAX_PACKET_SIZE = 256 * 1024

const RELAY_PACKET_LOG_PATH = process.env.CALL_DUMP_RELAY_PACKETS_PATH ?? ''
const RELAY_PORT_MODE = process.env.CALL_RELAY_PORT_MODE === 'web' ? 'web' : 'original'
const USE_ORIGINAL_RELAY_PORTS = RELAY_PORT_MODE === 'original'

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
}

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
	onError?: (err: Error) => void
}

type RelayPacketKind = 'stun_alloc' | 'stun_bind' | 'stun_unknown' | 'non_stun'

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

const getVoipStackPort = (info: RelayConnectionInfo): number =>
	USE_ORIGINAL_RELAY_PORTS ? info.originalPort || info.port : info.port

const classifyRelayPacket = (packet: Uint8Array): RelayPacketKind => {
	if (packet.byteLength < 2) return 'non_stun'
	const first = packet[0]!
	const second = packet[1]!
	if ((first & 0xc0) !== 0) return 'non_stun'
	const stunType = ((first & 0x3f) << 8) | second
	if (stunType === 0x0001) return 'stun_bind'
	if (stunType === 0x0003) return 'stun_alloc'
	return 'stun_unknown'
}

const RELAY_DUMP_MAX_BYTES = 8 * 1024 * 1024

// Opt-in diagnostics. Payload content (SRTP/DTLS/STUN) is never written: the
// record carries the packet class, sizes and a digest so timing/volume can be
// studied without leaking call material. File is 0600 and size-capped.
const appendRelayPacketLog = (direction: 'send' | 'recv', info: RelayConnectionInfo, packet: Uint8Array): void => {
	if (!RELAY_PACKET_LOG_PATH) return
	try {
		const dumped = statSync(RELAY_PACKET_LOG_PATH, { throwIfNoEntry: false })
		if ((dumped?.size ?? 0) > RELAY_DUMP_MAX_BYTES) return
	} catch {}

	appendFileSync(
		RELAY_PACKET_LOG_PATH,
		JSON.stringify({
			ts: new Date().toISOString(),
			direction,
			id: info.id,
			relayId: info.relayId,
			relayName: info.name,
			ip: info.ip,
			family: isIP(info.ip) === 6 ? 6 : 4,
			rtcPort: info.port,
			voipPort: getVoipStackPort(info),
			size: packet.byteLength,
			kind: classifyRelayPacket(packet),
			sha256: createHash('sha256').update(packet).digest('hex').slice(0, 32)
		}) + '\n',
		{ mode: 0o600 }
	)
}

export class RelayRtcTransport {
	readonly #relayInfoById = new Map<string, RelayConnectionInfo>()
	readonly #totals = createEmptyStats()
	#socket: Socket | null = null
	#socketPromise: Promise<Socket> | null = null
	#socket6: Socket | null = null
	#socket6Promise: Promise<Socket> | null = null
	#generation = 0
	#closed = false

	constructor(private readonly config: RelayTransportConfig) {}

	#reportError = (err: unknown, context: string): void => {
		const error = err instanceof Error ? err : new Error(typeof err === 'string' ? err : String(err))
		if (this.config.onError) {
			try {
				this.config.onError(error)
			} catch {}
		} else {
			process.stderr.write(`[RelayUdpTransport] ${context}: ${error.message}\n`)
		}
	}

	/** Binds (once per family) and installs the shared packet handler. A bind that
	 * completes after closeAll() closes its socket instead of resurrecting the
	 * transport: the generation invalidates everything issued before the close. */
	#ensureSocket = async (family: 4 | 6 = 4): Promise<Socket> => {
		if (this.#closed) throw new Error('relay_transport_closed')
		const existing = family === 6 ? this.#socket6 : this.#socket
		if (existing) return existing
		const pending = () => (family === 6 ? this.#socket6Promise : this.#socketPromise)
		const setPending = (value: Promise<Socket> | null) => {
			if (family === 6) this.#socket6Promise = value
			else this.#socketPromise = value
		}

		if (pending()) return pending()!
		const generation = this.#generation
		const promise = new Promise<Socket>((resolve, reject) => {
			const socket = createSocket({ type: family === 6 ? 'udp6' : 'udp4' })
			socket.on('error', error => this.#reportError(error, 'socket'))
			socket.on('message', (data: Buffer, rinfo: RemoteInfo) => {
				if (this.#closed) return
				const info =
					this.#relayInfoById.get(getConnectionIdentifier(rinfo.address, rinfo.port)) ??
					this.#relayInfoById.get(getConnectionIdentifier(rinfo.address, FAUX_WEB_CLIENT_RELAY_PORT))
				if (!info) return
				const kind = classifyRelayPacket(data)
				this.#totals.receivedPackets += 1
				this.#totals.receivedBytes += data.byteLength
				if (kind === 'non_stun') {
					this.#totals.nonStunReceivedPackets += 1
					this.#totals.nonStunReceivedBytes += data.byteLength
				}

				appendRelayPacketLog('recv', info, data)
				// An engine error must not become an uncaughtException: the socket
				// keeps the call's transport alive.
				try {
					this.config.onTransportMessage(new Uint8Array(data), info.ip, getVoipStackPort(info))
				} catch (error) {
					this.#reportError(error, 'dispatch')
				}
			})
			socket.bind(0, () => {
				// A bind completing after closeAll() must not resurrect the transport.
				if (this.#closed || generation !== this.#generation) {
					try {
						socket.close()
					} catch {}

					reject(new Error('relay_transport_closed'))
					return
				}

				if (family === 6) this.#socket6 = socket
				else this.#socket = socket
				resolve(socket)
			})
			socket.once('error', reject)
		})
		setPending(promise)
		return promise
	}

	updateRelayList = (update: RelayListUpdatePayload): void => {
		if (this.#closed) return
		const next = new Map<string, RelayConnectionInfo>()
		for (const relay of update.relays ?? []) {
			if (relay.token_id == null || relay.token_id < 0 || relay.token_id >= (update.relay_tokens ?? []).length) continue
			const authToken =
				update.auth_tokens && relay.auth_token_id != null && relay.auth_token_id >= 0
					? update.auth_tokens[relay.auth_token_id]
					: undefined
			for (const address of relay.addresses ?? []) {
				if (address.protocol !== RELAY_PROTO_UDP) continue
				const token = update.relay_tokens[relay.token_id]!
				const base = { relayId: relay.relay_id, token, authToken, key: update.relay_key, name: relay.relay_name }
				if (address.ipv4 && address.port != null) {
					const port = USE_ORIGINAL_RELAY_PORTS ? address.port : FAUX_WEB_CLIENT_RELAY_PORT
					const id = getConnectionIdentifier(address.ipv4, port)
					next.set(id, { id, ...base, ip: address.ipv4, port, originalPort: address.port, isIPv6: false })
				}

				// IPv6-only relays used to be silently dropped; register them and bind
				// the matching family socket on demand.
				if (address.ipv6 && address.port_v6 != null && isIP(address.ipv6) === 6) {
					const port = USE_ORIGINAL_RELAY_PORTS ? address.port_v6 : FAUX_WEB_CLIENT_RELAY_PORT
					const id = getConnectionIdentifier(address.ipv6, port)
					next.set(id, { id, ...base, ip: address.ipv6, port, originalPort: address.port_v6, isIPv6: true })
				}
			}
		}

		this.#relayInfoById.clear()
		for (const [id, info] of next) this.#relayInfoById.set(id, info)
		void this.#ensureSocket(4).catch(error => this.#reportError(error, 'bind v4'))
		if ([...next.values()].some(info => info.isIPv6))
			void this.#ensureSocket(6).catch(error => this.#reportError(error, 'bind v6'))
	}

	send = (packet: Uint8Array | Buffer, ip: string, port: number): number => {
		if (this.#closed) return 0
		const payload = packet instanceof Uint8Array ? packet : new Uint8Array(packet)
		if (payload.byteLength > MAX_PACKET_SIZE) return 0
		const candidates = [
			getConnectionIdentifier(ip, port),
			getConnectionIdentifier(ip, USE_ORIGINAL_RELAY_PORTS ? port : FAUX_WEB_CLIENT_RELAY_PORT),
			getConnectionIdentifier(ip, FAUX_WEB_CLIENT_RELAY_PORT)
		]
		let info: RelayConnectionInfo | undefined
		for (const id of candidates) {
			info = this.#relayInfoById.get(id)
			if (info) break
		}

		if (!info) {
			this.#totals.droppedPackets += 1
			return 0
		}

		const targetPort = info.originalPort || FAUX_WEB_CLIENT_RELAY_PORT
		void this.#ensureSocket(info.isIPv6 ? 6 : 4)
			.then(socket => {
				if (this.#closed) return
				socket.send(payload, targetPort, info.ip, error => {
					if (error) {
						this.#totals.droppedPackets += 1
						this.#reportError(error, `send ${info.id}`)
					}
				})
			})
			.catch(error => this.#reportError(error, `send ${info.id}`))

		const kind = classifyRelayPacket(payload)
		this.#totals.sentPackets += 1
		this.#totals.sentBytes += payload.byteLength
		if (kind === 'non_stun') {
			this.#totals.nonStunSentPackets += 1
			this.#totals.nonStunSentBytes += payload.byteLength
		}

		appendRelayPacketLog('send', info, payload)
		return payload.byteLength
	}

	getStats = (): RelayTransportStats => ({
		...this.#totals,
		openConnections: this.#socket ? 1 : 0
	})

	/** Terminal: after closeAll() the transport cannot send, rebind or accept
	 * traffic again — a pending bind is closed instead of resurrecting it. */
	closeAll = async (): Promise<void> => {
		this.#closed = true
		this.#generation += 1
		const sockets = [this.#socket, this.#socket6].filter((value): value is Socket => Boolean(value))
		this.#socket = null
		this.#socket6 = null
		this.#socketPromise = null
		this.#socket6Promise = null
		await Promise.all(sockets.map(socket => new Promise<void>(resolve => socket.close(() => resolve()))))
	}
}
