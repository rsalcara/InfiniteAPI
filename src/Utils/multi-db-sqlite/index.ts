export { MultiDbSqliteStore, type MultiDbSqliteStoreOptions } from './store'
export { useMultiDbSqliteAuthState, type UseMultiDbSqliteAuthStateOptions } from './use-multi-db-sqlite-auth-state'
export { MULTI_DB_FILES, SCHEMAS, type MultiDbFile } from './schemas'
export { JidMapBackend, REVERSE_SUFFIX, stripReverse } from './lid-mapping-backend'
export { wrapKeysWithJidMap } from './keys-with-jid-map'
export {
	createLIDMappingStoreWithSqlite,
	createMessageQuarantineRecorder,
	type QuarantineNodeRecord
} from './factories'
export { UserDeviceBackend, type StoredDeviceRow } from './user-device-backend'
export { LidChatStateBackend } from './lid-chat-state-backend'
export {
	UserDeviceCacheSqliteAdapter,
	type NodeCacheLike,
	type UserDeviceCacheAdapterOptions
} from './user-device-cache-adapter'
export {
	MsgRetryCounterSqliteAdapter,
	type CacheStoreShape,
	type MsgRetryCounterAdapterOptions
} from './msg-retry-counter-adapter'
export { MessageQuarantineBackend, type QuarantineRecord, type StoredQuarantineRow } from './quarantine-backend'
export { TrustedContactsBackend, type TrustedContactsBackendStats } from './trusted-contacts-backend'
export {
	StartChatTrustSignalsBackend,
	type StartChatTrustSignalsBackendStats,
	type StoredStartChatTrustSignalsRecord
} from './start-chat-trust-signals-backend'
export { type StoredWaContactRow, type WaContactRow, WaContactsBackend } from './wa-contacts-backend'
export { CompanionDevicesBackend, type OwnDeviceRow, type StoredCompanionDeviceRow } from './companion-devices-backend'
export {
	ContactRefreshBackend,
	type ContactRefreshPendingRow,
	type ContactRefreshPatchRow,
	type ContactRefreshReplyFacts,
	LAST_CONTACT_AUTO_HEAL_TIMESTAMP_KEY
} from './contact-refresh-backend'
export {
	MediaJobBackend,
	MEDIA_JOB_TYPE_UPLOAD,
	type MediaUploadJob,
	type StoredMediaJobRow
} from './media-job-backend'
export {
	AppStateBackend,
	PEER_MESSAGE_TYPE_APP_STATE_SYNC_KEY_SHARE,
	type CollectionVersionRow,
	type PeerMessageRow,
	type SyncdMutationRow
} from './app-state-backend'
export {
	SignalTypedBackend,
	type SignalSessionKey,
	type SignalIdentityKey,
	type SignalSenderKeyKey,
	type UnorderedStanzaRow
} from './signal-typed-backend'
export {
	HistorySyncCompanionBackend,
	type HistorySyncCompanionRow,
	type StoredHistorySyncCompanionRow
} from './history-sync-companion-backend'
export { SignalTypedSourceStore, type TypedSignalType } from './signal-typed-source'
export {
	endLocationSharesOnMessageDelete,
	LOCATION_OPEN_ENDED_EXPIRES_MS,
	LocationBackend,
	type LocationCacheRow,
	type LocationSharerRow
} from './location-backend'
export { ChatSettingsBackend, type ChatSettingsRow } from './chatsettings-backend'
export {
	StatusBackend,
	STATUS_STATE_SERVER_CONFIRMED,
	STATUS_TYPE_STANDARD,
	type ReceivedStatusInput
} from './status-backend'
export {
	StickersBackend,
	type StarredStickerInput,
	type RecentStickerInput,
	type StoredStarredStickerRow,
	type StoredRecentStickerRow
} from './stickers-backend'
export {
	ANDROID_MESSAGE_TYPE,
	ANDROID_MESSAGE_STATUS,
	ANDROID_MESSAGE_STATUS_ORDER,
	ANDROID_VIEW_ONCE_STATE,
	androidStatusFromReceiptType,
	isAndroidViewOnceMessageType,
	mapWebMessageStatusToAndroid,
	mapContentTypeToMessageType,
	mapMessageToAndroidType,
	MessageKeptDeletedError,
	MessageStoreBackend,
	shouldAdvanceAndroidMessageStatus,
	type ChatRowResolver,
	type DeletedMessageKey,
	type JidResolver,
	type MessageKeptDeletedReason,
	type MessageRow,
	type RecordMessageInput,
	type RecordRevokeInput,
	type RecordRevokeResult,
	type RevokedTarget
} from './message-store-backend'
export {
	RECEIPT_ORPHAN_REPLAY_LIMIT,
	RECEIPT_ORPHAN_TTL_SECONDS,
	ReceiptBackend,
	type ReceiptKind,
	type RecordDeviceReceiptInput,
	type RecordUserReceiptInput
} from './receipt-backend'
export {
	MessageMediaBackend,
	type RecordAudioDataInput,
	type RecordMediaInput,
	type RecordStreamingSidecarInput,
	type RecordThumbnailInput
} from './message-media-backend'
export {
	MessageAddOnBackend,
	type RecordAddOnInput,
	type RecordLocationInput,
	type RecordPollInput,
	type RecordPollOptionInput,
	type RecordPollVoteInput,
	type RecordReactionInput,
	type RecordUiElementInput,
	type RecordUiElementWithContextInput,
	type RecordVcardInput,
	type UiElementContext,
	UI_ELEMENT_TYPE
} from './message-addon-backend'
