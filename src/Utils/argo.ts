/**
 * Argo — Meta's compact binary GraphQL response encoding.
 *
 * On the native Android transport the server answers `w:mex` with
 * `<result format="argo">` instead of JSON. Argo is NOT self-describing: the
 * bytes can only be read against the operation's wire type, which the official
 * client ships in `whatsapp-android-mex_argo_wire_types.argo` and looks up by
 * operation name (Android 2.26.36.72: X/C35691i0, X/NRJ, X/O1I, X/O5D,
 * X/C52865O9z, X/C52176Nr9). The few wire types the engine needs are transcribed
 * in {@link MEX_ARGO_WIRE_TYPES} instead of shipping that asset.
 *
 * Layout: one header byte (flags), then — unless `inlineEverything` — a
 * sequence of `[zigzag-varint length][bytes]` blocks whose LAST entry is the
 * core. Blocks bind to keys ("String", "Int", …) in order of first use; Boolean
 * values are always read inline from the core. Every label is zigzag LEB128.
 */

const HEADER_INLINE_EVERYTHING = 0x01
const HEADER_SELF_DESCRIBING = 0x02
const HEADER_OUT_OF_BAND_FIELD_ERRORS = 0x04
const HEADER_SELF_DESCRIBING_ERRORS = 0x08
const HEADER_NULL_TERMINATED_STRINGS = 0x10
const HEADER_NO_DEDUPLICATION = 0x20
const HEADER_HAS_USER_FLAGS = 0x40

const LABEL_NULL = -1
const LABEL_ABSENT = -2
const LABEL_ERROR = -3
const LABEL_BACKREF_OFFSET = -4

type ArgoScalar = 'String' | 'Boolean' | 'Varint' | 'Float64' | 'Bytes'

export type ArgoWireType =
	| { t: ArgoScalar }
	| { t: 'Block'; of: ArgoScalar; key: string; dedupe: boolean }
	| { t: 'Nullable'; of: ArgoWireType }
	| { t: 'Array'; of: ArgoWireType }
	| { t: 'Record'; fields: Array<{ name: string; type: ArgoWireType; omittable?: boolean }> }
	| { t: 'Desc' }
	| { t: 'Error' }
	| { t: 'Extensions' }

class ArgoReader {
	pos = 0
	constructor(readonly buf: Uint8Array) {}

	eof() {
		return this.pos >= this.buf.length
	}

	byte() {
		if (this.pos >= this.buf.length) throw new Error('argo: not enough data')
		return this.buf[this.pos++]!
	}

	label(): number {
		let value = 0n
		let shift = 0n
		for (;;) {
			const byte = this.byte()
			value |= BigInt(byte & 0x7f) << shift
			if (!(byte & 0x80)) break
			shift += 7n
			if (shift > 63n) throw new Error('argo: varint too long')
		}

		return Number((value >> 1n) ^ -(value & 1n))
	}

	peekLabel() {
		const pos = this.pos
		const value = this.label()
		this.pos = pos
		return value
	}

	take(length: number) {
		if (length < 0 || this.pos + length > this.buf.length) throw new Error('argo: not enough data')
		const out = this.buf.subarray(this.pos, this.pos + length)
		this.pos += length
		return out
	}
}

type BlockState = { reader?: ArgoReader; dedupe: boolean; seen: Array<string | Buffer> }

class ArgoMessage {
	readonly header: number
	readonly core: ArgoReader
	private readonly pending: Uint8Array[] = []
	private readonly blocks = new Map<string, BlockState>()

	constructor(buf: Uint8Array) {
		const reader = new ArgoReader(buf)
		this.header = reader.byte()
		if (this.header & 0x80) throw new Error('argo: invalid header')
		if (this.header & HEADER_HAS_USER_FLAGS) {
			while (reader.byte() & 1) {
				// user flag bytes continue while the low bit is set
			}
		}

		if (this.header & HEADER_INLINE_EVERYTHING) {
			this.core = new ArgoReader(reader.take(buf.length - reader.pos))
			return
		}

		const chunks: Uint8Array[] = []
		while (!reader.eof()) {
			const length = reader.label()
			chunks.push(reader.take(length))
		}

		const core = chunks.pop()
		if (!core) throw new Error('argo: missing core')
		this.pending = chunks
		this.core = new ArgoReader(core)
	}

	get remaining() {
		return this.core.buf.length - this.core.pos + this.pending.length
	}

	private block(key: string, dedupe: boolean): BlockState {
		let state = this.blocks.get(key)
		if (!state) {
			const inline = !!(this.header & HEADER_INLINE_EVERYTHING)
			const bytes = inline ? undefined : this.pending.shift()
			if (!inline && !bytes) throw new Error(`argo: missing block ${key}`)
			state = {
				reader: bytes ? new ArgoReader(bytes) : undefined,
				dedupe: dedupe && !(this.header & HEADER_NO_DEDUPLICATION),
				seen: []
			}
			this.blocks.set(key, state)
		}

		return state
	}

	scalar(key: string, type: ArgoScalar, dedupe: boolean): string | number | boolean | Buffer {
		if (type === 'Boolean') {
			const value = this.core.label()
			if (value !== 0 && value !== 1) throw new Error(`argo: invalid boolean ${value}`)
			return value === 1
		}

		const state = this.block(key, dedupe)
		const source = state.reader ?? this.core
		if (type === 'Varint') return source.label()
		if (type === 'Float64') return Buffer.from(source.take(8)).readDoubleLE(0)

		const length = this.core.label()
		if (state.dedupe && length <= LABEL_BACKREF_OFFSET) {
			const previous = state.seen[LABEL_BACKREF_OFFSET - length]
			if (previous === undefined) throw new Error('argo: invalid back-reference')
			return previous
		}

		if (length < 0) throw new Error(`argo: invalid length ${length}`)
		const bytes = Buffer.from(source.take(length))
		if (type === 'String' && this.header & HEADER_NULL_TERMINATED_STRINGS && source.byte() !== 0) {
			throw new Error('argo: missing string terminator')
		}

		const value = type === 'String' ? bytes.toString('utf8') : bytes
		if (state.dedupe) state.seen.push(value)
		return value
	}

	string() {
		return this.scalar('String', 'String', true) as string
	}

	int() {
		return this.scalar('Int', 'Varint', false) as number
	}
}

const isLabeled = (type: ArgoWireType) => {
	if (type.t === 'Array' || type.t === 'Nullable') return true
	const scalar = type.t === 'Block' ? type.of : type.t
	return scalar === 'String' || scalar === 'Bytes' || scalar === 'Boolean'
}

const readDesc = (message: ArgoMessage): unknown => {
	const marker = message.core.label()
	switch (marker) {
		case -1:
			return null
		case 0:
			return false
		case 1:
			return true
		case 2: {
			const out: Record<string, unknown> = {}
			for (let count = message.core.label(); count > 0; count--) {
				const key = message.string()
				out[key] = readDesc(message)
			}

			return out
		}

		case 3: {
			const out: unknown[] = []
			for (let count = message.core.label(); count > 0; count--) out.push(readDesc(message))
			return out
		}

		case 4:
			return message.string()
		case 5:
			return (message.scalar('Bytes', 'Bytes', true) as Buffer).toString('base64')
		case 6:
			return message.int()
		case 7:
			return message.scalar('Float', 'Float64', false)
		default:
			throw new Error(`argo: invalid self-describing marker ${marker}`)
	}
}

/** Turns numeric error-path indexes into field names by walking the data wire type. */
const resolvePath = (root: ArgoWireType, indexes: number[]): Array<string | number> => {
	const out: Array<string | number> = []
	let type: ArgoWireType = root
	for (let i = 0; i < indexes.length; ) {
		if (type.t === 'Nullable') {
			type = type.of
		} else if (type.t === 'Array') {
			out.push(indexes[i++]!)
			type = type.of
		} else if (type.t === 'Record') {
			const field = type.fields[indexes[i++]!]
			out.push(field?.name ?? indexes[i - 1]!)
			if (!field) return [...out, ...indexes.slice(i)]
			type = field.type
		} else {
			return [...out, ...indexes.slice(i)]
		}
	}

	return out
}

const readError = (message: ArgoMessage, dataType: ArgoWireType) => {
	if (message.header & (HEADER_SELF_DESCRIBING | HEADER_SELF_DESCRIBING_ERRORS)) return readDesc(message)

	const core = message.core
	const error: Record<string, unknown> = { message: message.string() }
	if (core.peekLabel() === LABEL_ABSENT) {
		core.label()
	} else {
		const locations: Array<{ line: number; column: number }> = []
		for (let count = core.label(); count > 0; count--) locations.push({ line: message.int(), column: message.int() })
		error.locations = locations
	}

	if (core.peekLabel() === LABEL_ABSENT) {
		core.label()
	} else {
		const indexes: number[] = []
		for (let count = core.label(); count > 0; count--) indexes.push(message.int())
		error.path = resolvePath(dataType, indexes)
	}

	const extensions = core.label()
	if (extensions === 0) error.extensions = readDesc(message)
	else if (extensions !== LABEL_ABSENT) throw new Error(`argo: invalid extensions label ${extensions}`)
	return error
}

const readValue = (message: ArgoMessage, type: ArgoWireType, dataType: ArgoWireType): unknown => {
	const core = message.core
	switch (type.t) {
		case 'String':
			return message.string()
		case 'Varint':
			return message.int()
		case 'Boolean':
		case 'Float64':
			return message.scalar(type.t === 'Boolean' ? 'Boolean' : 'Float', type.t, false)
		case 'Bytes':
			return (message.scalar('Bytes', 'Bytes', true) as Buffer).toString('base64')
		case 'Block': {
			const value = message.scalar(type.key, type.of, type.dedupe)
			return Buffer.isBuffer(value) ? value.toString('base64') : value
		}

		case 'Desc':
		case 'Extensions':
			return readDesc(message)
		case 'Error':
			return readError(message, dataType)
		case 'Nullable': {
			let label: number
			if (isLabeled(type.of)) {
				label = core.peekLabel()
				if (label === LABEL_NULL || label === LABEL_ERROR) core.label()
			} else {
				label = core.label()
				if (label !== LABEL_NULL && label !== 0 && label !== LABEL_ERROR) {
					throw new Error(`argo: invalid nullable label ${label}`)
				}
			}

			if (label === LABEL_NULL) return null
			if (label === LABEL_ERROR) {
				// out-of-band field errors live in the top-level `errors` array
				if (!(message.header & HEADER_OUT_OF_BAND_FIELD_ERRORS)) {
					for (let count = core.label(); count > 0; count--) readError(message, dataType)
				}

				return null
			}

			return readValue(message, type.of, dataType)
		}

		case 'Array': {
			const count = core.label()
			if (count < 0) throw new Error(`argo: invalid array length ${count}`)
			const out: unknown[] = []
			for (let i = 0; i < count; i++) out.push(readValue(message, type.of, dataType))
			return out
		}

		case 'Record': {
			const out: Record<string, unknown> = {}
			for (const field of type.fields) {
				if (field.omittable && isLabeled(field.type)) {
					if (core.peekLabel() === LABEL_ABSENT) {
						core.label()
						continue
					}
				} else if (field.omittable) {
					const label = core.label()
					if (label === LABEL_ABSENT) continue
					if (label !== 0) throw new Error(`argo: invalid omittable label ${label}`)
				}

				out[field.name] = readValue(message, field.type, dataType)
			}

			return out
		}
	}
}

/**
 * Decodes an Argo `w:mex` response into the JSON shape
 * `{ data, errors?, extensions? }`. Throws when the bytes do not match the wire
 * type exactly (leftover core bytes or unused blocks).
 */
export const decodeArgoResponse = (buf: Uint8Array, wireType: ArgoWireType): Record<string, unknown> => {
	const message = new ArgoMessage(buf)
	const dataField = wireType.t === 'Record' ? wireType.fields.find(field => field.name === 'data') : undefined
	const value = readValue(message, wireType, dataField?.type ?? wireType)
	if (message.remaining !== 0) throw new Error('argo: payload does not match the wire type')
	return value as Record<string, unknown>
}

const argoString = (): ArgoWireType => ({ t: 'Block', of: 'String', key: 'String', dedupe: true })
const argoInt = (): ArgoWireType => ({ t: 'Block', of: 'Varint', key: 'Int', dedupe: false })

/** `encrypted_fbid_and_access_token` / `encrypted_access_tokens` box shape. */
const argoTokenBox = (): ArgoWireType => ({
	t: 'Record',
	fields: ['key', 'data', 'tag', 'nonce', 'algorithm'].map(name => ({ name, type: argoString() }))
})

/** Every operation shares this top level: `{ data?, errors?, extensions? }`. */
const argoOperation = (data: ArgoWireType): ArgoWireType => ({
	t: 'Record',
	fields: [
		{ name: 'data', type: { t: 'Nullable', of: data } },
		{ name: 'errors', type: { t: 'Array', of: { t: 'Error' } }, omittable: true },
		{ name: 'extensions', type: { t: 'Extensions' }, omittable: true }
	]
})

/**
 * Wire types transcribed from `whatsapp-android-mex_argo_wire_types.argo`
 * (Android 2.26.36.72), keyed by the `query_id` the engine sends.
 */
export const MEX_ARGO_WIRE_TYPES: Record<string, ArgoWireType> = {
	// WWWTradeNonceForAccessTokens
	'24184092467936760': argoOperation({
		t: 'Record',
		fields: [
			{
				name: 'xwa2_ent_trade_canonical_nonce_for_access_tokens',
				type: {
					t: 'Nullable',
					of: {
						t: 'Record',
						fields: [
							{
								name: 'encrypted_access_tokens',
								type: {
									t: 'Nullable',
									of: {
										t: 'Record',
										fields: ['key', 'data', 'tag', 'nonce', 'algorithm'].map(name => ({ name, type: argoString() }))
									}
								}
							}
						]
					}
				}
			}
		]
	}),
	// FetchReachoutTimelockQuery
	'23983697327930364': argoOperation({
		t: 'Record',
		fields: [
			{
				name: 'xwa2_fetch_account_reachout_timelock',
				type: {
					t: 'Record',
					fields: [
						{ name: 'is_active', type: { t: 'Boolean' } },
						{ name: 'time_enforcement_ends', type: { t: 'Nullable', of: argoString() } },
						{
							name: 'enforcement_type',
							type: { t: 'Nullable', of: { t: 'Block', of: 'String', key: 'XWA2ReachoutTimelockType', dedupe: true } }
						}
					]
				}
			}
		]
	}),
	// WWWGetCertificates
	'25094190163544446': argoOperation({
		t: 'Record',
		fields: [
			{
				name: 'xwa2_ent_get_certificates',
				type: {
					t: 'Record',
					fields: ['encryption_pem', 'signature_pem', 'password_pem'].map(name => ({
						name,
						type: {
							t: 'Nullable',
							of: {
								t: 'Record',
								fields: [
									{ name: 'pem', type: { t: 'Nullable', of: argoString() } },
									{ name: 'ttl', type: { t: 'Nullable', of: argoInt() } },
									{ name: 'key_id', type: { t: 'Nullable', of: argoInt() } }
								]
							}
						}
					}))
				}
			}
		]
	}),
	// WWWCreateUser (box nullable)
	'8548056818544135': argoOperation({
		t: 'Record',
		fields: [
			{
				name: 'xwa2_ent_create_ent',
				type: {
					t: 'Record',
					fields: [{ name: 'encrypted_fbid_and_access_token', type: { t: 'Nullable', of: argoTokenBox() } }]
				}
			}
		]
	}),
	// WWWCreateAccessToken (box non-null)
	'7956082757804344': argoOperation({
		t: 'Record',
		fields: [
			{
				name: 'xwa2_ent_generate_access_tokens',
				type: { t: 'Record', fields: [{ name: 'encrypted_fbid_and_access_token', type: argoTokenBox() }] }
			}
		]
	}),
	// WWWDeleteUser
	'7989555047767245': argoOperation({
		t: 'Record',
		fields: [
			{
				name: 'xwa2_ent_delete_ent',
				type: { t: 'Record', fields: [{ name: 'success', type: { t: 'Boolean' } }] }
			}
		]
	})
}
