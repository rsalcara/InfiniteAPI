// ./prelude MUST be the first import: it installs the libsignal log filter
// as a module side-effect. In native ESM all static imports are evaluated
// before the module body runs, so a call in the body would fire too late
// (libsignal already loaded). The prelude has no Socket dependency, so the
// ESM loader evaluates it — and its filter — before the Socket/index graph.
import './prelude'
import makeWASocket, { makeWASocketAutoVersion } from './Socket/index'
import { suppressLibsignalLogs } from './Utils/suppress-libsignal-logs'

export * from '../WAProto/index.js'
export * from './Utils/index'
export * from './Types/index'
export * from './Defaults/index'
export * from './WABinary/index'
export * from './WAM/index'
export * from './WAUSync/index'

export type WASocket = ReturnType<typeof makeWASocket>
export { makeWASocket, makeWASocketAutoVersion, suppressLibsignalLogs }

// Alias de compatibilidade para zpro.io
// isJidUser é um alias para isPersonJid (mantém retrocompatibilidade)
export { isPersonJid as isJidUser } from './Utils/history'

// VoIP — individual calls via WhatsApp Web's WASM stack.
// `@roamhq/wrtc` is required by the relay transport; file playback also
// requires `ffmpeg` on PATH. Messaging-only consumers can omit both.
export { VoipClient, ActiveCall, CallState } from './Voip/index'
export { ManagedVoipClient } from './Voip/managed-client'
export { normalizePlaybackVideo } from './Voip/media-normalize'
// audit EXP-01: every public surface type of the VoIP module reachable from
// the root entry. Earlier we only exposed a handful, forcing consumers to
// reach into `lib/Voip/types` for `IncomingCallHandle`, `VideoConfig`, etc.
// — fragile once the package gains an `"exports"` map.
export type {
	AcceptOptions,
	ActiveCallHandle,
	AudioConfig,
	AudioInputFrame,
	CallEvents,
	CallOptions,
	IncomingCallHandle,
	LiveAudioSource,
	LiveVideoSource,
	MediaCapabilities,
	PlaybackOptions,
	RelayListUpdate,
	VideoConfig,
	VideoFrame,
	VideoFrameFormat,
	VideoInputFrame,
	VoipClientEvents,
	VoipConnectionUpdate,
	VoipIncomingCallEvent,
	VoipSdkConfig,
	VoipSocketLike
} from './Voip/types'

export default makeWASocket
