import NodeCache from '@cacheable/node-cache'
import { Boom } from '@hapi/boom'
import { randomBytes } from 'crypto'
import { LRUCache } from 'lru-cache'
import { proto } from '../../WAProto/index.js'
import {
	DEFAULT_CACHE_MAX_KEYS,
	DEFAULT_CACHE_TTLS,
	HISTORY_SYNC_PAUSED_TIMEOUT_MS,
	PROCESSABLE_HISTORY_TYPES
} from '../Defaults'
import type {
	BotListInfo,
	CacheStore,
	ChatModification,
	ChatMutation,
	ChatUpdate,
	Contact,
	LTHashState,
	MessageAdmissionInfo,
	MessageUpsertType,
	PresenceData,
	SocketConfig,
	WABusinessHoursConfig,
	WABusinessProfile,
	WAMediaUpload,
	WAMessage,
	WAPatchCreate,
	WAPatchName,
	WAPresence,
	WAPrivacyCallValue,
	WAPrivacyCategory,
	WAPrivacyGroupAddValue,
	WAPrivacyList,
	WAPrivacyListValue,
	WAPrivacyMessagesValue,
	WAPrivacyOnlineValue,
	WAPrivacyValue,
	WAReadReceiptsValue
} from '../Types'
import { ALL_WA_PATCH_NAMES } from '../Types'
import type { QuickReplyAction } from '../Types/Bussines.js'
import type { LabelActionBody } from '../Types/Label'
import { SyncState } from '../Types/State'
import type {
	UsernameCheckResponse,
	UsernameGetResponse,
	UsernameMutationOptions,
	UsernameMutationResponse
} from '../Types/Username'
import { UsernameQueryIds, XWAUsernamePaths } from '../Types/Username'
import {
	buildCompanionDeviceProps,
	chatModificationToAppPatch,
	type ChatMutationMap,
	classifyCurrentClientMessageSenderSource,
	classifyMessageWithoutAuthorDevice,
	decodePatches,
	decodeSyncdSnapshot,
	encodeSignedDeviceIdentity,
	encodeSyncdPatch,
	encodeWAMessage,
	ensureLTHashStateVersion,
	extractDeviceJids,
	extractSyncdPatches,
	generateMessageIDV2,
	generateProfilePicture,
	getHistoryMsg,
	isAppStateSyncIrrecoverable,
	isMissingKeyError,
	logMessageSenderSource,
	MAX_SYNC_ATTEMPTS,
	messageSenderSourceLogFields,
	newLTHashState,
	normalizeMessageContent,
	OrphanQueue,
	parseAndInjectE2ESessions,
	processSyncAction,
	type RawSyncdMutation,
	readFlowIdFromNativeFlowMessage,
	resolveLidToPn,
	resolvePresenceUpdateIdentifiers
} from '../Utils'
import { abPropsRequestAttrs, isAbPropEnabled, readAbPropsResponse } from '../Utils/ab-props'
import {
	discoverOwnAppStateDevices,
	encodeExplicitDeviceJid,
	readTypedOwnAppStateDevices,
	selectOtherOwnDevices
} from '../Utils/app-state-sync-key-devices'
import { AppStateSyncKeyLifecycle } from '../Utils/app-state-sync-key-lifecycle'
import { buildAppStateSyncKeyPeerNode } from '../Utils/app-state-sync-key-peer'
import { type BlocklistSetItem, makeBlocklistStore } from '../Utils/blocklist-dhash'
import { mintBpAccessToken } from '../Utils/bp-access-token'
import { type ContactAutoHealScheduler, makeCompanionContactAutoHealer } from '../Utils/companion-contact-auto-healer'
import {
	createFlowGraph,
	type CreateFlowInput,
	flowFormSignature,
	isCreateFlowTokenRejection
} from '../Utils/flow-create'
import type { KnownFlow } from '../Utils/flow-message'
import {
	AdaptiveHistoryBatchController,
	DurableHistorySyncCoordinator,
	markHistorySyncCheckpointComplete
} from '../Utils/history-sync-coordinator'
import type { ILogger } from '../Utils/logger'
import { makeKeyedMutex, makeMutex } from '../Utils/make-mutex'
import { encryptHistorySyncRetryRequest } from '../Utils/messages-media'
import {
	AppStateBackend,
	ChatSettingsBackend,
	type ChatSettingsRow,
	CompanionDevicesBackend,
	ContactRefreshBackend,
	endLocationSharesOnMessageDelete,
	JidMapBackend,
	LocationBackend,
	type LocationCacheRow,
	type LocationSharerRow,
	MessageAddOnBackend,
	MessageMediaBackend,
	MessageStoreBackend,
	type MultiDbSqliteStore,
	ReceiptBackend,
	StatusBackend,
	StickersBackend,
	type StoredCompanionDeviceRow,
	type StoredRecentStickerRow,
	type StoredStarredStickerRow,
	WaContactsBackend
} from '../Utils/multi-db-sqlite'
import { reconcileTombstonesOnLearnedPairs } from '../Utils/multi-db-sqlite/message-store-backend'
import { initOptionalMirror as initOptionalMirrorBase } from '../Utils/multi-db-sqlite/optional-mirror'
import { resolveStoredContact } from '../Utils/multi-db-sqlite/wa-contacts-backend'
import { isRegistrationSeededPrimary } from '../Utils/native-android-transport'
import { backfillNctSalt as backfillNctSaltCore, type NctSaltBackfillContext } from '../Utils/nct-salt-fallback'
import {
	buildNctSaltSnapshotQuery,
	findNctSaltInSnapshot,
	isNctSaltSnapshotAuthoritativeAbsence,
	NCT_SALT_COLLECTION,
	NCT_TOKEN_AB_PROP
} from '../Utils/nct-token'
import {
	assertPrivacyValue,
	buildDefaultDisappearingModeGetNode,
	buildPrivacyListGetNode,
	buildPrivacyListSetNode,
	buildPrivacySetNode,
	diffPrivacyList,
	isPrivacyListValue,
	parseDefaultDisappearingMode,
	parsePrivacyListResponse,
	type PrivacyListEntry,
	readPrivacyListSetDhash
} from '../Utils/privacy'
import processMessage, {
	applyProcessedHistorySync,
	attachRevokeAuthorization,
	emitProcessedHistorySync,
	hydrateMessageSecretEnvelopeOutcome,
	rememberPendingEnvelopeAdmission
} from '../Utils/process-message'
import { applyFetchAgentToRequestOptions } from '../Utils/proxy-route'
import { mapParticipantFanout } from '../Utils/relay-stanza'
import {
	buildTcTokenFromJid,
	buildTcTokenNode,
	isRegularUser,
	resolveTcTokenAliases,
	resolveTcTokenBucketPolicy,
	resolveUsableTcTokenForAliases,
	resolveUsableTcTokenForJid
} from '../Utils/tc-token-utils'
import {
	type BinaryNode,
	type FullJid,
	getBinaryNodeChild,
	getBinaryNodeChildren,
	isAnyLidUser,
	isAnyPnUser,
	jidDecode,
	jidNormalizedUser,
	jidWithoutExplicitZeroDevice,
	reduceBinaryNodeToDictionary,
	S_WHATSAPP_NET
} from '../WABinary'
import { USyncQuery, USyncUser } from '../WAUSync'
import { settleInitialSyncTasks } from './initial-sync-tasks'
import {
	buildMexContactProfileVariables,
	executeWMexQuery as genericExecuteWMexQuery,
	MEX_CONTACT_PROFILE_BATCH_SIZE,
	MEX_CONTACT_PROFILE_QUERY_ID,
	type MexContactProfileQueryUser
} from './mex'
import { makeSocket } from './socket.js'

/**
 * Mirror one decoded app-state mutation into `sync.db`'s
 * `syncd_mutations` table. `index[0]` is always the action name, and for
 * MOST actions `index[1]` is the target chat jid — verified against
 * `chatModificationToAppPatch` in chat-utils.ts, which builds outgoing
 * patches with that convention (`['mute', jid]`, `['archive', jid]`,
 * `['pin_v1', jid]`). It is NOT universal, though: action-only entries like
 * `['setting_disableLinkPreviews']` have no jid at all, and label mutations
 * (`[LabelAssociationType.Chat, labelId, jid]`) put the jid at index[2], with
 * a label id at index[1] instead. `chatJid` below is only populated when
 * `index[1]` actually looks like a jid, so those cases store `null` rather
 * than a mislabeled value.
 *
 * Never allowed to affect the sync flow: `appStateBackend` is a best-effort
 * side channel (same rule as `onQuarantine`), so any throw here
 * (e.g. a busy SQLite writer) is swallowed and logged, not propagated.
 */
const recordRawMutation = (
	appStateBackend: AppStateBackend,
	collectionName: WAPatchName,
	raw: RawSyncdMutation & { version: number },
	logger?: ILogger,
	contactRefreshBackend?: ContactRefreshBackend
) => {
	try {
		const index = raw.mutation.index
		appStateBackend.insertMutation({
			mutationIndex: Buffer.from(raw.indexMac).toString('base64'),
			mutationValue: Buffer.from(proto.SyncActionData.encode(raw.mutation.syncAction).finish()),
			mutationVersion: raw.version,
			collectionName,
			areDependenciesMissing: 0,
			mutationMac: Buffer.from(raw.valueMac),
			// Real Android's device_id/epoch key the app-state-sync-key rotation
			// (crypto_info.device_id/epoch) — Baileys doesn't track that epoch
			// counter today, so these default to 0 (the schema's own default)
			// rather than fabricate a value with no confirmed source.
			deviceId: 0,
			epoch: 0,
			chatJid: typeof index[1] === 'string' && index[1].includes('@') ? index[1] : null,
			mutationName: index[0]
		})

		// Contact-refresh patch log: one row per ingested version on the
		// contact collection (any mutation name — a version's row must exist
		// even when the patch that reached it carried non-contact mutations,
		// or reconcile's version probe would stall). The live apply
		// (onMutation → processSyncAction) already ran for this mutation —
		// onRawMutation fires after it in the same decode step — so the row
		// faithfully marks the version as locally applied. added/edited
		// counts stay 0 here (no per-patch aggregation at this layer); the
		// auto-heal replay records real counts when it repairs.
		if (contactRefreshBackend && collectionName === 'critical_unblock_low') {
			contactRefreshBackend.recordPatchApplied({
				version: raw.version,
				appliedTimestampMs: Date.now()
			})
		}
	} catch (err) {
		logger?.warn?.({ err, collectionName }, 'failed to record syncd_mutation')
	}
}

export const makeChatsSocket = (config: SocketConfig) => {
	const tcTokenBucketPolicy = resolveTcTokenBucketPolicy(config.transportProfile, config.tcTokenAbProps)
	const {
		logger,
		markOnlineOnConnect,
		fireInitQueries,
		appStateMacVerification,
		shouldIgnoreJid,
		shouldSyncHistoryMessage,
		getMessage
	} = config
	const sock = makeSocket(config)
	const {
		ev,
		ws,
		authState,
		generateMessageTag,
		sendNode,
		query,
		signalRepository,
		onUnexpectedError,
		sendUnifiedSession,
		skipOfflineBuffer: socketSkippedOfflineBuffer,
		registerSocketEndHandler,
		registerSocketDrainHandler
	} = sock

	const getLIDForPN = signalRepository.lidMapping.getLIDForPN.bind(signalRepository.lidMapping)
	const getPNForLID = signalRepository.lidMapping.getPNForLID.bind(signalRepository.lidMapping)
	/**
	 * Local-only LID resolver (port of upstream PR #2614). Use on
	 * profile-picture / similar paths where we OPPORTUNISTICALLY attach
	 * metadata: a USync miss should NOT bubble out as a network round-trip
	 * because that traffic profile diverges from WA Web / whatsmeow and
	 * smells like a custom client.
	 */
	const getKnownLIDForPN = signalRepository.lidMapping.getKnownLIDForPN.bind(signalRepository.lidMapping)
	const initOptionalMirror = <T>(mirror: string, fallback: string, factory: () => T): T | undefined =>
		initOptionalMirrorBase(config.multiDbStore, logger, mirror, fallback, factory)

	let privacySettings: { [_: string]: string } | undefined

	let syncState: SyncState = SyncState.Connecting

	/** this mutex ensures that messages from the same chat are processed in order, while allowing parallel processing of messages from different chats */
	const messageMutex = makeKeyedMutex()

	/** this mutex ensures that receipts from the same chat are processed in order, while allowing parallel processing across chats */
	const receiptMutex = makeKeyedMutex()

	/** this mutex ensures that app state patches are processed in order */
	const appStatePatchMutex = makeMutex()

	/** this mutex ensures that notifications from the same chat are processed in order, while allowing parallel processing across chats */
	const notificationMutex = makeKeyedMutex()

	// Timeout for AwaitingInitialSync state
	let awaitingSyncTimeout: NodeJS.Timeout | undefined

	// In-memory history sync completion tracking (resets on reconnection)
	const historySyncStatus = {
		initialBootstrapComplete: false,
		recentSyncComplete: false,
		recentSyncPaused: false,
		fullSyncComplete: false
	}
	let historySyncPausedTimeout: NodeJS.Timeout | undefined
	const markHistorySyncCommitted = (notification: proto.Message.IHistorySyncNotification): void => {
		const syncType = notification.syncType as proto.HistorySync.HistorySyncType
		if (markHistorySyncCheckpointComplete(historySyncStatus, notification)) {
			if (syncType === proto.HistorySync.HistorySyncType.RECENT) {
				clearTimeout(historySyncPausedTimeout)
				historySyncPausedTimeout = undefined
			}

			ev.emit('messaging-history.status', { syncType, status: 'complete', explicit: true })
		}
	}

	// Collections blocked on missing app state sync keys (mirrors WA Web's "Blocked" state).
	// When a key arrives via APP_STATE_SYNC_KEY_SHARE, these are re-synced.
	const blockedCollections = new Set<WAPatchName>()

	// Mirrors app-state sync (collection_versions + syncd_mutations
	// + peer_messages) into sync.db when a multi-db-sqlite store is configured.
	// Boundary cast: `multiDbStore` is typed `unknown` on SocketConfig so
	// consumers of this module don't need a hard dependency on the SQLite
	// types (same pattern as libsignal.ts's LID-mapping wiring).

	const appStateBackend = initOptionalMirror(
		'sync.db.app_state',
		'auth_state_keys',
		() => new AppStateBackend((config.multiDbStore as MultiDbSqliteStore).handle('sync.db'))
	)

	// Contact Refresh (type-14 request/response lifecycle, patch log and
	// auto-heal window marker) — wa.db tables. Same boundary-cast rationale
	// as waContactsBackend.
	const contactRefreshBackend = initOptionalMirror(
		'wa.db.contact_refresh',
		'none (tables are multi-db only)',
		() => new ContactRefreshBackend((config.multiDbStore as MultiDbSqliteStore).handle('wa.db'))
	)

	// CompanionContactAutoHealer — hourly local-only repair of contact syncd
	// mutations (1:1 with the app's heal task). Fail-closed by default: the
	// app requires BOTH its config master switch AND an interval > 0, so the
	// engine requires `enabled: true` AND `intervalHours > 0` — no single
	// knob can turn it on by accident.
	// getStoredContact is referenced lazily from its closure (defined below),
	// and the scheduler only ticks after the connection opens.
	const contactAutoHealScheduler: ContactAutoHealScheduler | undefined =
		contactRefreshBackend && appStateBackend
			? makeCompanionContactAutoHealer({
					isCompanion: () => true,
					isEnabled: () => config.contactAutoHealConfig?.enabled ?? false,
					intervalHours: () => config.contactAutoHealConfig?.intervalHours ?? 0,
					getLastHealTimestamp: () => contactRefreshBackend.getLastContactAutoHealTimestamp(),
					setLastHealTimestamp: ms => contactRefreshBackend.setLastContactAutoHealTimestamp(ms),
					listContactMutationsForHeal: () => appStateBackend.listContactMutationsForHeal(),
					listPendingContactMutations: () => appStateBackend.listPendingContactMutations(),
					getLocalContact: jid => getStoredContact(jid),
					ev,
					logger
				})
			: undefined

	const listOwnAppStateDevices = async (): Promise<string[]> => {
		const meId = authState.creds.me?.id
		if (!meId) throw new Boom('Not authenticated', { statusCode: 401 })
		const me = jidDecode(meId)
		if (!me) throw new Boom('Invalid own device identity', { statusCode: 401 })
		const meLid = authState.creds.me?.lid
		const meLidDecoded = jidDecode(meLid)
		const cacheUsers = [...new Set([me.user, meLidDecoded?.user].filter(Boolean) as string[])]
		const appStateDeviceCacheKey = jidNormalizedUser(meId)

		const readCachedDevices = async (): Promise<FullJid[] | undefined> => {
			const cached: FullJid[] = []
			let found = false
			const exact = await readTypedOwnAppStateDevices({
				read: async () =>
					(await authState.keys.get('app-state-device-list', [appStateDeviceCacheKey]))?.[appStateDeviceCacheKey],
				ownJid: meId,
				ownLid: meLid,
				onReadError: error =>
					logger.warn({ error }, 'failed to read typed own-device cache; trying legacy device caches')
			})
			if (exact !== undefined) return exact

			if (config.userDevicesCache) {
				for (const user of cacheUsers) {
					const rows = await config.userDevicesCache.get<FullJid[]>(user)
					if (Array.isArray(rows)) {
						found = true
						cached.push(...rows)
					}
				}
			}

			const stored = await authState.keys.get('device-list', cacheUsers)
			for (const user of cacheUsers) {
				const server = user === meLidDecoded?.user ? meLidDecoded.server : me.server
				const storedDevices = stored[user]
				if (Array.isArray(storedDevices)) found = true
				for (const rawDevice of storedDevices ?? []) {
					const device = Number(rawDevice)
					if (Number.isInteger(device) && device >= 0) cached.push({ user, server, device })
				}
			}

			return found ? selectOtherOwnDevices(cached, meId, meLid) : undefined
		}

		const devices = await discoverOwnAppStateDevices({
			fetchDevices: async () => {
				const usync = new USyncQuery().withContext('message').withDeviceProtocol().withLIDProtocol()
				usync.withUser(new USyncUser().withId(jidNormalizedUser(meId)))
				const result = await sock.executeUSyncQuery(usync)
				const extracted = extractDeviceJids(result?.list ?? [], meId, meLidDecoded?.user ?? '', false)
				return selectOtherOwnDevices(extracted, meId, meLid)
			},
			readCachedDevices,
			writeCachedDevices: async fresh => {
				const durableFresh = fresh.flatMap(device =>
					device.device === undefined
						? []
						: [{ user: device.user, server: device.server, device: device.device, domainType: device.domainType }]
				)
				await authState.keys.set({
					'app-state-device-list': { [appStateDeviceCacheKey]: durableFresh }
				})
			},
			onFetchError: error =>
				logger.warn({ error }, 'own-device USync failed; trying durable device-list for app-state key recovery'),
			onCacheWriteError: error =>
				logger.warn({ error }, 'failed to persist own-device list; continuing with fresh USync result')
		})

		return devices.map(encodeExplicitDeviceJid)
	}

	const ensurePeerDeviceSession = async (targetDeviceJid: string): Promise<void> => {
		try {
			if ((await signalRepository.validateSession(targetDeviceJid)).exists) return
		} catch {
			// Fetching the authoritative encrypt bundle below is the recovery path.
		}

		const result = await query({
			tag: 'iq',
			attrs: { xmlns: 'encrypt', type: 'get', to: S_WHATSAPP_NET },
			content: [{ tag: 'key', attrs: {}, content: [{ tag: 'user', attrs: { jid: targetDeviceJid } }] }]
		})
		await parseAndInjectE2ESessions(result, signalRepository)
	}

	const sendAppStatePeerMessage = async (
		targetDeviceJid: string,
		message: proto.IMessage,
		messageId: string
	): Promise<void> => {
		await ensurePeerDeviceSession(targetDeviceJid)
		const encrypted = await signalRepository.encryptMessage({
			jid: targetDeviceJid,
			data: encodeWAMessage(message)
		})
		let deviceIdentity: Uint8Array | undefined
		if (encrypted.type === 'pkmsg') {
			const account = authState.creds.account
			if (account) deviceIdentity = encodeSignedDeviceIdentity(account, true)
		}

		// SendPeerMessageJob marks peer_messages.acked only after the transport
		// future completes. query() registers the ACK listener before writing and
		// converts a late/missing ACK into a retryable timeout.
		await query(
			buildAppStateSyncKeyPeerNode({
				targetDeviceJid,
				messageId,
				encrypted,
				deviceIdentity,
				// A registration-seeded primary never owns an ADV identity (audit
				// A17): its pkmsg travels without the device-identity node.
				primary: isRegistrationSeededPrimary(authState.creds)
			})
		)
	}

	const appStateSyncRecoveryLogger = logger.child({
		subsystem: 'app-state-sync-key-recovery',
		instanceId: sock.authCapabilities.instanceId,
		accountJid: sock.authCapabilities.accountJid,
		backend: sock.authCapabilities.backend
	})
	const appStateSyncKeyLifecycle = authState.appStateSyncKeys
		? new AppStateSyncKeyLifecycle({
				store: authState.appStateSyncKeys,
				keyStore: authState.keys,
				logger: appStateSyncRecoveryLogger,
				getOwnJid: () => jidNormalizedUser(authState.creds.me?.id),
				getOwnLid: () => authState.creds.me?.lid,
				getActiveKeyId: () => authState.creds.myAppStateKeyId,
				listOwnDevices: listOwnAppStateDevices,
				sendPeerMessage: sendAppStatePeerMessage,
				retryCollections: async collections => {
					const valid = collections.filter((name): name is WAPatchName =>
						(ALL_WA_PATCH_NAMES as readonly string[]).includes(name)
					)
					for (const name of valid) blockedCollections.delete(name)
					if (valid.length) await resyncAppState(valid, false)
				},
				generateMessageId: () => generateMessageIDV2(authState.creds.me?.id)
			})
		: undefined
	const handleAppStateSyncKeyPeerReceipt = appStateSyncKeyLifecycle
		? (senderJid: string, messageIds: string[]) =>
				appStateSyncKeyLifecycle.handlePeerDeliveryReceipt(senderJid, messageIds)
		: undefined

	const queueMissingAppStateKeyRecovery = async (name: WAPatchName, error: unknown): Promise<boolean> => {
		const keyId = (error as { data?: { keyId?: unknown } })?.data?.keyId
		if (!isMissingKeyError(error) || typeof keyId !== 'string') {
			return false
		}

		if (!appStateSyncKeyLifecycle) return false

		appStateSyncRecoveryLogger.warn({ collection: name, keyId }, 'app-state sync missing key detected')

		try {
			await appStateSyncKeyLifecycle.requestMissingKey(name, keyId)
			return true
		} catch (recoveryError) {
			appStateSyncRecoveryLogger.error(
				{ recoveryError, name, keyId },
				'failed to persist app-state missing-key recovery; retaining compatibility retry'
			)
			return false
		}
	}

	// Mirrors contact events into `wa_contacts` (wa.db) — the canonical mobile
	// central contact table. Persistent (no socket-close wipe). Populated from
	// every `contacts.upsert`/`contacts.update` and backfilled on
	// `lid-mapping.update`; read back PN-transparently. All writes best-effort:
	// a mirror failure never blocks the contact event flow (fallback = legacy
	// event-driven handling). Same boundary-cast rationale as appStateBackend.
	const waContactsBackend = initOptionalMirror(
		'wa.db.wa_contacts',
		'contacts_events',
		() => new WaContactsBackend((config.multiDbStore as MultiDbSqliteStore).handle('wa.db'))
	)

	// Mirrors THIS client's own device registration into `companion_devices.db`
	// on connection open. InfiniteAPI is a companion (not the primary that owns
	// companions), so it stores a single row: itself, with the DeviceProps it
	// declared at pairing. Best-effort; the reconnect session lives in creds.db,
	// not here. Same boundary-cast rationale as appStateBackend.
	const companionDevicesBackend = initOptionalMirror(
		'companion_devices.db.companion_devices',
		'creds_device_state',
		() => new CompanionDevicesBackend((config.multiDbStore as MultiDbSqliteStore).handle('companion_devices.db'))
	)

	// Mirrors static/live location (location_cache/location_sharer)
	// into location.db when a multi-db-sqlite store is configured. Same
	// boundary-cast rationale as appStateBackend above.

	const locationBackend = initOptionalMirror(
		'location.db.location',
		'message_proto_location',
		() => new LocationBackend((config.multiDbStore as MultiDbSqliteStore).handle('location.db'))
	)

	// Mirrors mute/pin chat settings into chatsettings.db when a
	// multi-db-sqlite store is configured. Same boundary-cast rationale as
	// appStateBackend above.

	const chatSettingsBackend = initOptionalMirror(
		'chatsettings.db.chat_settings',
		'chat_events',
		() => new ChatSettingsBackend((config.multiDbStore as MultiDbSqliteStore).handle('chatsettings.db'))
	)

	// Mirrors received status/story updates (status/status_info)
	// into status.db when a multi-db-sqlite store is configured. Same
	// boundary-cast rationale as appStateBackend above.

	const statusBackend = initOptionalMirror(
		'status.db.status',
		'status_message_events',
		() => new StatusBackend((config.multiDbStore as MultiDbSqliteStore).handle('status.db'))
	)

	// Mirrors starred/recent stickers into stickers.db from the
	// app-state `stickerAction`/`removeRecentStickerAction` (validated source).
	const stickersBackend = initOptionalMirror(
		'stickers.db.stickers',
		'app_state_sticker_actions',
		() => new StickersBackend((config.multiDbStore as MultiDbSqliteStore).handle('stickers.db'))
	)

	// Mirrors real messages (message/chat tables) + delete-for-everyone
	// (message_revoked) into msgstore.db when a multi-db-sqlite store is
	// configured. Same boundary-cast rationale as appStateBackend above.
	// Resolves a fresh JidMapBackend against the shared msgstore.db handle
	// for chat/sender jid_row_id lookups — cheap (stateless prepared-
	// statement wrapper over the same connection the LID mapping already
	// uses), same pattern as factories.ts's createMessageQuarantineRecorder.
	const messageStoreBackend = initOptionalMirror(
		'msgstore.db.message',
		'legacy_message_proto',
		() =>
			new MessageStoreBackend(
				(config.multiDbStore as MultiDbSqliteStore).handle('msgstore.db'),
				new JidMapBackend((config.multiDbStore as MultiDbSqliteStore).handle('msgstore.db'))
			)
	)
	const receiptReplayBackend = messageStoreBackend
		? initOptionalMirror(
				'msgstore.db.receipt_orphaned',
				'live_receipt_events',
				() =>
					new ReceiptBackend(
						(config.multiDbStore as MultiDbSqliteStore).handle('msgstore.db'),
						new JidMapBackend((config.multiDbStore as MultiDbSqliteStore).handle('msgstore.db')),
						messageStoreBackend
					)
			)
		: undefined
	// A message a delete-for-me or a clear/delete of its chat removes ends its
	// live-location share in location.db, as the app's live-location observer does.
	// The deletion queues that cleanup in msgstore.db; the queue left by an earlier
	// failure or process is drained here, at each socket open.
	if (messageStoreBackend && locationBackend) {
		endLocationSharesOnMessageDelete(messageStoreBackend, locationBackend, logger)
	}

	// A PN/LID pair learned after a delete tombstone removes the copy of the
	// tombstoned key stored under the other form (after the deletion observers
	// above are registered, so they hear it too).
	if (messageStoreBackend) {
		reconcileTombstonesOnLearnedPairs(messageStoreBackend, ev, logger)
	}

	// Mirrors media metadata (message_media/message_thumbnail/audio_data/
	// message_streaming_sidecar) into msgstore.db. Same boundary-cast
	// rationale as messageStoreBackend above.
	const mediaBackend = initOptionalMirror(
		'msgstore.db.message_media',
		'message_proto_media',
		() => new MessageMediaBackend((config.multiDbStore as MultiDbSqliteStore).handle('msgstore.db'))
	)

	// Mirrors reactions/polls/locations/vcards attached to a message
	// (message_add_on(+_reaction)/message_poll(+_option)/message_location/
	// message_vcard) into msgstore.db. Same boundary-cast + fresh-
	// JidMapBackend rationale as messageStoreBackend above.
	const addOnBackend = messageStoreBackend
		? initOptionalMirror(
				'msgstore.db.message_add_on',
				'legacy_message_proto',
				() =>
					new MessageAddOnBackend(
						(config.multiDbStore as MultiDbSqliteStore).handle('msgstore.db'),
						new JidMapBackend((config.multiDbStore as MultiDbSqliteStore).handle('msgstore.db')),
						messageStoreBackend
					)
			)
		: undefined
	const historyBatchController = new AdaptiveHistoryBatchController()
	const hadProcessedHistory = !!authState.creds.processedHistoryMessages?.length
	const historySyncCoordinator = authState.historySync
		? new DurableHistorySyncCoordinator({
				store: authState.historySync,
				requestOptions: config.options,
				logger,
				initialHistorySyncComplete: hadProcessedHistory,
				recentHistorySyncComplete: hadProcessedHistory,
				allowMissingHistoryCheckpoint: hadProcessedHistory,
				apply: async (job, data, signal) => {
					const notification = proto.Message.HistorySyncNotification.decode(job.notification)
					await applyProcessedHistorySync(
						data,
						{ signalRepository, keyStore: authState.keys, logger, messageStoreBackend },
						historyBatchController,
						true,
						signal
					)
					emitProcessedHistorySync(data, ev, {
						isLatest: !authState.creds.processedHistoryMessages?.length,
						chunkOrder: notification.chunkOrder,
						peerDataRequestSessionId: notification.peerDataRequestSessionId
					})
				},
				requestReupload: async (job, mediaKey) => {
					const meId = authState.creds.me?.id
					if (!meId) throw new Error('cannot request history sync reupload before authentication')
					await sendNode(encryptHistorySyncRetryRequest(job.messageId, mediaKey, meId))
				},
				onCommitted: async (job, { recovered }) => {
					const notification = proto.Message.HistorySyncNotification.decode(job.notification)
					if (notification.syncType !== proto.HistorySync.HistorySyncType.ON_DEMAND) {
						const alreadyRecorded = authState.creds.processedHistoryMessages?.some(
							entry => entry.key.id === job.messageKey.id
						)
						if (!alreadyRecorded) {
							ev.emit('creds.update', {
								processedHistoryMessages: [
									...(authState.creds.processedHistoryMessages || []),
									{ key: job.messageKey, messageTimestamp: job.messageTimestamp }
								]
							})
						}
					}

					if (!recovered) markHistorySyncCommitted(notification)
				}
			})
		: undefined
	const mirrorAppStateVersion = (name: WAPatchName, state: LTHashState, source: 'snapshot' | 'patch'): void => {
		try {
			appStateBackend?.setCollectionVersion({
				collectionName: name,
				version: state.version,
				ltHash: Buffer.from(state.hash),
				dirtyVersion: -1
			})
		} catch (err) {
			logger.warn(
				{ err, collectionName: name, version: state.version, mirror: 'sync.db.collection', source },
				'multi-db-sqlite: failed to mirror collection version; auth state remains authoritative'
			)
		}
	}

	const ownsPlaceholderResendCache = !config.placeholderResendCache
	const placeholderResendCache =
		config.placeholderResendCache ||
		(new NodeCache<number>({
			stdTTL: DEFAULT_CACHE_TTLS.MSG_RETRY, // 1 hour
			useClones: false,
			// Audit memory — this is the cache instantiation that REALLY
			// runs in the standard socket chain (chats is the base; it
			// mutates `config.placeholderResendCache` so the duplicated
			// instantiation in messages-recv.ts with the same cap never
			// fires). Without `maxKeys`, the NodeCache TTL of 1h plus
			// re-extend-on-set means it grows unbounded under a stream of
			// unique-id placeholder retries.
			maxKeys: DEFAULT_CACHE_MAX_KEYS.PLACEHOLDER_RESEND
		}) as CacheStore)

	if (!config.placeholderResendCache) {
		config.placeholderResendCache = placeholderResendCache
	}

	// Holding pen for REVOKE/event-response that arrive before their target/parent
	// message does (out-of-order delivery, common during history sync catch-up).
	// See src/Utils/orphan-queue.ts for the full rationale.
	const orphanQueue = new OrphanQueue(logger)

	/** helper function to fetch the given app state sync key */
	const getAppStateSyncKey = async (keyId: string) => {
		const { [keyId]: key } = await authState.keys.get('app-state-sync-key', [keyId])
		return key
	}

	/**
	 * App State Sync Key Cache with LRU eviction policy
	 * Prevents repeated database lookups for same keys during sync operations.
	 *
	 * MEMORY SAFETY: Limited by DEFAULT_CACHE_MAX_KEYS.SIGNAL_STORE with 1-hour TTL.
	 * Auto-purges expired entries to maintain memory bounds.
	 *
	 * TYPE SAFETY: Only successful lookups (non-null values) are cached.
	 * Null/undefined values are NOT cached to prevent blocking newly arrived keys.
	 * LRUCache.get() returns undefined for missing keys.
	 */
	const appStateSyncKeyCache = new LRUCache<string, proto.Message.IAppStateSyncKeyData>({
		max: DEFAULT_CACHE_MAX_KEYS.SIGNAL_STORE, // Use constant from Defaults (10,000)
		ttl: DEFAULT_CACHE_TTLS.MSG_RETRY * 1000, // 1 hour TTL (convert seconds to ms)
		ttlAutopurge: true, // Automatically remove expired entries
		updateAgeOnGet: true // LRU refresh on access
	})

	/**
	 * Cached version of getAppStateSyncKey
	 * Uses LRU cache to reduce database calls during snapshot/patch decoding.
	 *
	 * Performance: 5x faster sync operations by eliminating redundant key fetches.
	 * Memory: Bounded by LRU policy (max 1000 keys, 1h TTL)
	 *
	 * CRITICAL FIX: Only cache successful lookups (non-null values) to prevent
	 * stale null values from blocking newly arrived keys via APP_STATE_SYNC_KEY_SHARE.
	 */
	const getCachedAppStateSyncKey = async (keyId: string) => {
		// Use get() directly to avoid race between has() and get() (Fix: Copilot C)
		const cached = appStateSyncKeyCache.get(keyId)
		if (cached !== undefined) {
			// Cache hit - return the cached key
			return cached
		}

		// Cache miss - fetch from database
		const key = await getAppStateSyncKey(keyId)

		// CRITICAL: Only cache non-null values
		// Null/undefined means key doesn't exist YET, but may arrive via APP_STATE_SYNC_KEY_SHARE
		// If we cache null, the cache (TTL 1h) will block newly arrived keys
		if (key) {
			appStateSyncKeyCache.set(keyId, key)
		}

		return key
	}

	const fetchPrivacySettings = async (force = false) => {
		if (!privacySettings || force) {
			const { content } = await query({
				tag: 'iq',
				attrs: {
					xmlns: 'privacy',
					to: S_WHATSAPP_NET,
					type: 'get'
				},
				content: [{ tag: 'privacy', attrs: {} }]
			})
			privacySettings = reduceBinaryNodeToDictionary(content?.[0] as BinaryNode, 'category')
		}

		return privacySettings
	}

	/** helper function to run a privacy IQ query */
	const privacyQuery = async (name: string, value: string) => {
		await query({
			tag: 'iq',
			attrs: {
				xmlns: 'privacy',
				to: S_WHATSAPP_NET,
				type: 'set'
			},
			content: [
				{
					tag: 'privacy',
					attrs: {},
					content: [
						{
							tag: 'category',
							attrs: { name, value }
						}
					]
				}
			]
		})
	}

	const updateMessagesPrivacy = async (value: WAPrivacyMessagesValue) => {
		await privacyQuery('messages', value)
	}

	const updateCallPrivacy = async (value: WAPrivacyCallValue) => {
		await privacyQuery('calladd', value)
	}

	const updateLastSeenPrivacy = async (value: WAPrivacyValue) => {
		await privacyQuery('last', value)
	}

	const updateOnlinePrivacy = async (value: WAPrivacyOnlineValue) => {
		await privacyQuery('online', value)
	}

	const updateProfilePicturePrivacy = async (value: WAPrivacyValue) => {
		await privacyQuery('profile', value)
	}

	const updateStatusPrivacy = async (value: WAPrivacyValue) => {
		await privacyQuery('status', value)
	}

	const updateReadReceiptsPrivacy = async (value: WAReadReceiptsValue) => {
		await privacyQuery('readreceipts', value)
	}

	const updateGroupsAddPrivacy = async (value: WAPrivacyGroupAddValue) => {
		await privacyQuery('groupadd', value)
	}

	/**
	 * Sets one privacy category to a plain value, among the values the app
	 * offers (`Utils/privacy.ts`). A value with a contact list goes through
	 * `updatePrivacyList`: the app never sends it alone.
	 */
	const updatePrivacySetting = async (category: WAPrivacyCategory, value: string) => {
		assertPrivacyValue(category, value)
		if (isPrivacyListValue(value)) {
			throw new Boom(`"${value}" carries a contact list: use updatePrivacyList`, { statusCode: 400 })
		}

		await query(buildPrivacySetNode(category, value))
		if (privacySettings) {
			privacySettings[category] = value
		}
	}

	const assertPrivacyList = (category: WAPrivacyCategory, value: WAPrivacyListValue) => {
		assertPrivacyValue(category, value)
		if (!isPrivacyListValue(value)) {
			throw new Boom(`"${value}" has no contact list`, { statusCode: 400 })
		}
	}

	/** Contacts of "my contacts except…" / "only share with…" in one category, as the server holds them. */
	const fetchPrivacyList = async (category: WAPrivacyCategory, value: WAPrivacyListValue): Promise<WAPrivacyList> => {
		assertPrivacyList(category, value)
		return parsePrivacyListResponse(await query(buildPrivacyListGetNode(category, value)), category, value)
	}

	/**
	 * Sets a category to "my contacts except…" or "only share with…" with
	 * exactly these contacts. Like the app, it reads the server's list and
	 * sends the category with the contacts added and removed and the list's
	 * dhash; a reply without a new dhash is read again
	 * (`X/RunnableC23059AEs.java:1433-1482`, `X/A7X.java:137-147`). Contact
	 * forms come from the local mapping only (no USync).
	 */
	const updatePrivacyList = async (
		category: WAPrivacyCategory,
		value: WAPrivacyListValue,
		jids: string[]
	): Promise<WAPrivacyList> => {
		const current = await fetchPrivacyList(category, value)
		const wanted: PrivacyListEntry[] = []
		for (const jid of jids) {
			const normalized = jidNormalizedUser(jid)
			let entry: PrivacyListEntry
			if (isAnyLidUser(normalized)) {
				const pn = await getPNForLID(normalized)
				entry = { lid: normalized, ...(pn ? { pnJid: jidNormalizedUser(pn) } : {}) }
			} else if (isAnyPnUser(normalized)) {
				const lid = await getKnownLIDForPN(normalized)
				entry = { pnJid: normalized, ...(lid ? { lid: jidNormalizedUser(lid) } : {}) }
			} else {
				throw new Boom(`Invalid jid for a privacy list: ${jid}`, { statusCode: 400 })
			}

			if (!diffPrivacyList(wanted, [entry]).add.length) continue
			wanted.push(entry)
		}

		const existing: PrivacyListEntry[] = current.users.map(user => {
			const pnJid = user.pnJid || (user.jid && isAnyPnUser(user.jid) ? user.jid : undefined)
			const lid = user.jid && isAnyLidUser(user.jid) ? user.jid : undefined
			return { ...(pnJid ? { pnJid } : {}), ...(lid ? { lid } : {}) }
		})
		const result = await query(
			buildPrivacyListSetNode(category, value, diffPrivacyList(existing, wanted), current.dhash)
		)
		if (privacySettings) {
			privacySettings[category] = value
		}

		const dhash = readPrivacyListSetDhash(result)
		if (!dhash) {
			logger.info({ category }, 'privacy list SET answered without dhash, reading the list again')
			return fetchPrivacyList(category, value)
		}

		return {
			category,
			value,
			dhash,
			users: wanted.map(({ pnJid, lid }) => ({ ...(lid ? { jid: lid } : {}), ...(pnJid ? { pnJid } : {}) }))
		}
	}

	/** The account's default disappearing mode, read from the server (`X/C20090u8.java:18-23`). */
	const fetchDefaultDisappearingMode = async () => {
		const mode = parseDefaultDisappearingMode(await query(buildDefaultDisappearingModeGetNode()))
		if (mode) {
			ev.emit('creds.update', {
				accountSettings: {
					...authState.creds.accountSettings,
					defaultDisappearingMode: {
						ephemeralExpiration: mode.duration,
						ephemeralSettingTimestamp: mode.timestamp
					}
				}
			})
		}

		return mode
	}

	const updateDefaultDisappearingMode = async (duration: number) => {
		await query({
			tag: 'iq',
			attrs: {
				xmlns: 'disappearing_mode',
				to: S_WHATSAPP_NET,
				type: 'set'
			},
			content: [
				{
					tag: 'disappearing_mode',
					attrs: {
						duration: duration.toString()
					}
				}
			]
		})
	}

	const getBotListV2 = async () => {
		const resp = await query({
			tag: 'iq',
			attrs: {
				xmlns: 'bot',
				to: S_WHATSAPP_NET,
				type: 'get'
			},
			content: [
				{
					tag: 'bot',
					attrs: {
						v: '2'
					}
				}
			]
		})

		const botNode = getBinaryNodeChild(resp, 'bot')

		const botList: BotListInfo[] = []
		for (const section of getBinaryNodeChildren(botNode, 'section')) {
			if (section.attrs.type === 'all') {
				for (const bot of getBinaryNodeChildren(section, 'bot')) {
					const jid = bot.attrs.jid
					const personaId = bot.attrs['persona_id']
					if (!jid || !personaId) continue
					botList.push({
						jid,
						personaId
					})
				}
			}
		}

		return botList
	}

	const buildTcTokenUsers = (jids: string[]) =>
		mapParticipantFanout(
			jids,
			async jid => {
				const user = new USyncUser().withId(jid)
				// Known mappings only: the app attaches the token it already holds
				// and never runs a LID lookup first (`X/C20320ue.java:612-616`).
				const privacyToken = await resolveUsableTcTokenForJid({
					authState,
					jid,
					getLIDForPN: getKnownLIDForPN,
					getPNForLID,
					bucketPolicy: tcTokenBucketPolicy
				})
				if (privacyToken.buffer) user.withPrivacyToken(privacyToken.buffer, privacyToken.timestamp)
				return user
			},
			// These public queries historically accepted the complete variadic input.
			// Bound concurrency without imposing the message-fanout safety ceiling.
			{ max: jids.length }
		)

	const fetchStatus = async (...jids: string[]) => {
		const usyncQuery = new USyncQuery().withStatusProtocol()
		for (const user of await buildTcTokenUsers(jids)) usyncQuery.withUser(user)

		const result = await sock.executeUSyncQuery(usyncQuery)
		if (result) {
			return result.list
		}
	}

	const fetchDisappearingDuration = async (...jids: string[]) => {
		const usyncQuery = new USyncQuery().withDisappearingModeProtocol()
		for (const user of await buildTcTokenUsers(jids)) usyncQuery.withUser(user)

		const result = await sock.executeUSyncQuery(usyncQuery)
		if (result) {
			return result.list
		}
	}

	/** update the profile picture for yourself or a group */
	const updateProfilePicture = async (
		jid: string,
		content: WAMediaUpload,
		dimensions?: { width: number; height: number }
	) => {
		let targetJid
		if (!jid) {
			throw new Boom(
				'Illegal no-jid profile update. Please specify either your ID or the ID of the chat you wish to update'
			)
		}

		const me = authState.creds.me
		if (!me) throw new Boom('Not authenticated', { statusCode: 401 })
		if (jidNormalizedUser(jid) !== jidNormalizedUser(me.id)) {
			targetJid = jidNormalizedUser(jid) // in case it is someone other than us
		} else {
			targetJid = undefined
		}

		const { img } = await generateProfilePicture(content, dimensions)
		await query({
			tag: 'iq',
			attrs: {
				to: S_WHATSAPP_NET,
				type: 'set',
				xmlns: 'w:profile:picture',
				...(targetJid ? { target: targetJid } : {})
			},
			content: [
				{
					tag: 'picture',
					attrs: { type: 'image' },
					content: img
				}
			]
		})
	}

	/** remove the profile picture for yourself or a group */
	const removeProfilePicture = async (jid: string) => {
		let targetJid
		if (!jid) {
			throw new Boom(
				'Illegal no-jid profile update. Please specify either your ID or the ID of the chat you wish to update'
			)
		}

		const me = authState.creds.me
		if (!me) throw new Boom('Not authenticated', { statusCode: 401 })
		if (jidNormalizedUser(jid) !== jidNormalizedUser(me.id)) {
			targetJid = jidNormalizedUser(jid) // in case it is someone other than us
		} else {
			targetJid = undefined
		}

		// The app removes it with the same IQ and an empty <picture type="image"/>
		// (`X/C237913c.java:204-221`, `X/C132315ti.java:55-94`).
		await query({
			tag: 'iq',
			attrs: {
				to: S_WHATSAPP_NET,
				type: 'set',
				xmlns: 'w:profile:picture',
				...(targetJid ? { target: targetJid } : {})
			},
			content: [{ tag: 'picture', attrs: { type: 'image' } }]
		})
	}

	/** update the profile status for yourself */
	const updateProfileStatus = async (status: string) => {
		await query({
			tag: 'iq',
			attrs: {
				to: S_WHATSAPP_NET,
				type: 'set',
				xmlns: 'status'
			},
			content: [
				{
					tag: 'status',
					attrs: {},
					content: Buffer.from(status, 'utf-8')
				}
			]
		})
	}

	const updateProfileName = async (name: string) => {
		await chatModify({ pushNameSetting: name }, '')
	}

	// ─────────────────────────────────────────────────────────────────────
	// @username CRUD (WhatsApp 2026 feature)
	//
	// All four operations ride the SAME `executeWMexQuery` helper the
	// newsletter code uses — only the query_id + variable shape + xwa2_*
	// data-path differ. See `src/Types/Username.ts` for protocol notes
	// and origin of the doc IDs.
	//
	// CAVEAT: WhatsApp Web companion is GATED OUT of editing (the bundle
	// logs `Requiring unknown module "WAWebUsernameFlow"` when the user
	// opens the panel, and the UI shows "edit on your primary phone").
	// InfiniteAPI authenticates as a regular companion device so the
	// server may reject these mutations with a 400 / MexFatalExtensionError
	// until the `username_enabled_on_companion` gate flips. The query side
	// (GET / CHECK) is observed working on companion today.
	// ─────────────────────────────────────────────────────────────────────

	const executeWMexQuery = <T>(variables: Record<string, unknown>, queryId: string, dataPath: string): Promise<T> => {
		return genericExecuteWMexQuery<T>(variables, queryId, dataPath, query, generateMessageTag)
	}

	/**
	 * Explicit Android-compatible MEX profile enrichment. It is intentionally
	 * opt-in: unrelated username/newsletter MEX operations have different
	 * variable contracts and must not receive a privacy token globally.
	 */
	const fetchContactProfiles = async (jids: string[]): Promise<Record<string, unknown>[]> => {
		const users = new Map<string, MexContactProfileQueryUser>()
		for (const requestedJid of jids) {
			const normalized = jidNormalizedUser(requestedJid)
			if (!isRegularUser(normalized)) continue

			let aliases = [normalized]
			try {
				aliases = await resolveTcTokenAliases(normalized, { getLIDForPN, getPNForLID })
			} catch (error) {
				logger.debug({ error, requestedJid }, 'MEX profile LID canonicalization skipped')
			}

			const canonicalJid = aliases[0] ?? normalized

			if (users.has(canonicalJid)) continue

			const token = await resolveUsableTcTokenForAliases({
				authState,
				aliases,
				bucketPolicy: tcTokenBucketPolicy
			})
			users.set(canonicalJid, {
				jid: canonicalJid,
				...(token.buffer ? { privacyToken: { token: token.buffer, timestamp: token.timestamp } } : {})
			})
		}

		const entries = [...users.values()]
		const results: Record<string, unknown>[] = []
		for (let offset = 0; offset < entries.length; offset += MEX_CONTACT_PROFILE_BATCH_SIZE) {
			const variables = buildMexContactProfileVariables(entries.slice(offset, offset + MEX_CONTACT_PROFILE_BATCH_SIZE))
			results.push(
				await genericExecuteWMexQuery<Record<string, unknown>>(
					variables,
					MEX_CONTACT_PROFILE_QUERY_ID,
					'',
					query,
					generateMessageTag,
					{ includeQueryId: true, includeTrace: true }
				)
			)
		}

		return results
	}

	const newMexSessionId = () => randomBytes(8).toString('hex')

	/**
	 * Read the account's own `@username` and lifecycle state. Pass `pin`
	 * to additionally retrieve the stored anti-spoof PIN — the server
	 * only echoes `pin` back when the supplied value matches the stored
	 * one, so this doubles as a "verify pin" probe.
	 *
	 * Throws (via `executeWMexQuery`'s Boom) when the server response
	 * omits the `xwa2_username_get` field — observed for accounts that
	 * have never claimed a handle. Callers that want a "did the user
	 * even reserve?" probe should catch that Boom (`statusCode: 400`)
	 * and treat it as "no handle".
	 */
	const getMyUsername = async (opts: { pin?: string } = {}): Promise<UsernameGetResponse> => {
		return executeWMexQuery<UsernameGetResponse>(
			opts.pin !== undefined ? { pin: opts.pin } : {},
			UsernameQueryIds.GET,
			XWAUsernamePaths.GET
		)
	}

	/**
	 * Reserve / change the account's own `@username`.
	 *
	 * The server enforces three rules independently of this client:
	 *   - Format: lowercase ASCII letters/digits/underscore, length 3-30
	 *   - Uniqueness: returns `result: 'TAKEN'` if claimed
	 *   - Rollout gate: while `username_reservation_only_mode` is set
	 *     server-side, an existing RESERVED handle cannot be transitioned
	 *     to ACTIVE — the mutation may succeed but the state stays
	 *     RESERVED until the global toggle flips
	 *
	 * `reserved` defaults to `true` (current rollout state). Override to
	 * `false` once the public ACTIVE flow opens.
	 */
	const setMyUsername = async (
		username: string,
		opts: UsernameMutationOptions & { reserved?: boolean } = {}
	): Promise<UsernameMutationResponse> => {
		// Strip a leading `@` defensively, same convention as
		// `getUserByUsername` — the server expects the bare handle and
		// rejects `@tuoli` with INVALID. (audit release #583 review #4)
		const normalized = username.startsWith('@') ? username.slice(1) : username
		return executeWMexQuery<UsernameMutationResponse>(
			{
				username: normalized,
				reserved: opts.reserved ?? true,
				session_id: opts.sessionId ?? newMexSessionId(),
				source: opts.source ?? 'USER_INPUT'
			},
			UsernameQueryIds.SET,
			XWAUsernamePaths.SET
		)
	}

	/**
	 * Release the account's own `@username`. The server soft-deletes —
	 * the handle is held in a grace-period quarantine before being
	 * re-issuable, to prevent immediate impersonation.
	 *
	 * Mirrors the Web client's pattern: the SET mutation with EMPTY
	 * variables (no `username` field) is the documented delete signal.
	 */
	const deleteMyUsername = async (): Promise<UsernameMutationResponse> => {
		return executeWMexQuery<UsernameMutationResponse>({}, UsernameQueryIds.SET, XWAUsernamePaths.SET)
	}

	/**
	 * Pre-validate handle availability before calling `setMyUsername`.
	 * On `result: 'TAKEN'` the server populates `suggestions` with
	 * adjacent free handles the UI can offer.
	 *
	 * The `sessionId` should be REUSED across the check + the subsequent
	 * SET, so the server's telemetry can correlate them; pass the same
	 * value to both calls when wiring a "type → debounce → check → set"
	 * UI flow.
	 */
	const checkUsernameAvailability = async (
		username: string,
		opts: UsernameMutationOptions = {}
	): Promise<UsernameCheckResponse> => {
		// Strip a leading `@` (audit release #583 review #4) — same as
		// `setMyUsername`, so a "user types `@tuoli` → debounce → check
		// → set" UI doesn't have to manually trim at every hop.
		const normalized = username.startsWith('@') ? username.slice(1) : username
		return executeWMexQuery<UsernameCheckResponse>(
			{
				username: normalized,
				session_id: opts.sessionId ?? newMexSessionId(),
				source: opts.source ?? 'USER_INPUT'
			},
			UsernameQueryIds.CHECK,
			XWAUsernamePaths.CHECK
		)
	}

	/**
	 * Set or rotate the anti-spoof PIN ("chave") protecting the username.
	 * WhatsApp Web shows "Você pode editar o nome de usuário e a chave no
	 * seu celular principal" — the server appears to currently restrict
	 * this mutation to the PRIMARY device. Expect `MexFatalExtensionError`
	 * with `error_code: 403` (not_authorized) on companion devices until
	 * the gate flips.
	 */
	const setMyUsernameKey = async (pin: string): Promise<UsernameMutationResponse> => {
		return executeWMexQuery<UsernameMutationResponse>({ pin }, UsernameQueryIds.PIN_SET, XWAUsernamePaths.PIN_SET)
	}

	/**
	 * Resolve a `@username` to the underlying LID. Uses the existing
	 * `USyncUsernameProtocol` (already wired into `USyncQuery`) — the
	 * server matches on the `username` attr and returns the user node
	 * with `id` populated to the LID JID.
	 *
	 * Returns `null` when the username is not registered. The username
	 * argument is taken WITHOUT the leading `@` (e.g. `'tuoli'`, not
	 * `'@tuoli'`); the leading `@` is stripped defensively for callers
	 * that pass it.
	 */
	const getUserByUsername = async (username: string) => {
		const normalized = username.startsWith('@') ? username.slice(1) : username
		const usyncQuery = new USyncQuery().withUsernameProtocol().withUser(new USyncUser().withUsername(normalized))

		const result = await sock.executeUSyncQuery(usyncQuery)
		return result?.list?.[0] ?? null
	}

	// Local blocklist + dhash, persisted in the creds (see `Utils/blocklist-dhash.ts`).
	const blocklistStore = makeBlocklistStore({
		query,
		getStored: () => authState.creds.blocklist,
		setStored: blocklist => ev.emit('creds.update', { blocklist }),
		emitUpdate: (blocklist, type) => {
			ev.emit('blocklist.update', { blocklist, type })
		},
		emitSet: blocklist => {
			ev.emit('blocklist.set', { blocklist })
		},
		canonicalize: async jid => (await resolveLidToPn(jid, signalRepository.lidMapping, logger)) || jid,
		logger
	})

	/** Full list of blocked JIDs; asks only for changes when a dhash is stored. */
	const fetchBlocklist = () => blocklistStore.fetchBlocklist()

	/**
	 * Block or unblock as the app does (`X/C32791dC.java:700-817`): the item
	 * addresses the LID with the phone number as `pn_jid`; a block whose phone
	 * number is unknown carries `unknown_identifier`, and a phone number whose
	 * LID is not known locally is sent as a phone-number item. Mappings come
	 * from the local store only: no USync to block.
	 */
	const updateBlockStatus = async (jid: string, action: 'block' | 'unblock') => {
		const normalizedJid = jidNormalizedUser(jid)
		let itemAttrs: BlocklistSetItem

		if (isAnyLidUser(normalizedJid)) {
			itemAttrs = { action, jid: normalizedJid }
			if (action === 'block') {
				const pn = await signalRepository.lidMapping.getPNForLID(normalizedJid)
				if (pn) {
					itemAttrs.pn_jid = jidNormalizedUser(pn)
				} else {
					itemAttrs.unknown_identifier = 'true'
				}
			}
		} else if (isAnyPnUser(normalizedJid)) {
			const mapped = await getKnownLIDForPN(normalizedJid)
			if (mapped) {
				itemAttrs = { action, jid: jidNormalizedUser(mapped), ...(action === 'block' ? { pn_jid: normalizedJid } : {}) }
			} else {
				itemAttrs = { action, jid: normalizedJid }
			}
		} else {
			throw new Boom(`Invalid jid for block/unblock: ${jid}`, { statusCode: 400 })
		}

		// Every known form of the account, so a local list still holding the
		// PN form is updated too (lookup is local only, no USync).
		const aliases = [normalizedJid]
		if (action === 'unblock' && isAnyLidUser(normalizedJid)) {
			const pn = await signalRepository.lidMapping.getPNForLID(normalizedJid).catch(() => null)
			if (pn) {
				aliases.push(jidNormalizedUser(pn))
			}
		}

		await blocklistStore.updateBlockStatus(itemAttrs, aliases)
	}

	const getBusinessProfile = async (jid: string): Promise<WABusinessProfile | void> => {
		// No `to`, as the app builds it (`X/HLF.java:56-60`).
		const results = await query({
			tag: 'iq',
			attrs: {
				xmlns: 'w:biz',
				type: 'get'
			},
			content: [
				{
					tag: 'business_profile',
					attrs: { v: '244' },
					content: [
						{
							tag: 'profile',
							attrs: { jid }
						}
					]
				}
			]
		})

		const profileNode = getBinaryNodeChild(results, 'business_profile')
		const profiles = getBinaryNodeChild(profileNode, 'profile')
		if (profiles) {
			const address = getBinaryNodeChild(profiles, 'address')
			const description = getBinaryNodeChild(profiles, 'description')
			const website = getBinaryNodeChild(profiles, 'website')
			const email = getBinaryNodeChild(profiles, 'email')
			const category = getBinaryNodeChild(getBinaryNodeChild(profiles, 'categories'), 'category')
			const businessHours = getBinaryNodeChild(profiles, 'business_hours')
			const businessHoursConfig = businessHours
				? getBinaryNodeChildren(businessHours, 'business_hours_config')
				: undefined
			const websiteStr = website?.content?.toString()
			// Every website, the categories with their ids, the coordinates and the cover
			// (Lote 5): what an edit needs to send the profile back as the app does.
			const websites = getBinaryNodeChildren(profiles, 'website')
				.map(node => node.content?.toString())
				.filter((value): value is string => !!value)
			const categories = getBinaryNodeChildren(getBinaryNodeChild(profiles, 'categories'), 'category')
				.filter(node => node.attrs?.id)
				.map(node => ({ id: node.attrs.id!, name: node.content?.toString() || undefined }))
			const coordinate = (tag: string) => {
				const value = Number(getBinaryNodeChild(profiles, tag)?.content?.toString())
				return Number.isFinite(value) ? value : undefined
			}

			const cover = getBinaryNodeChild(profiles, 'cover_photo')
			return {
				wid: profiles.attrs?.jid,
				address: address?.content?.toString(),
				description: description?.content?.toString() || '',
				website: websites.length ? websites : websiteStr ? [websiteStr] : [],
				email: email?.content?.toString(),
				category: category?.content?.toString(),
				...(categories.length ? { categories } : {}),
				...(coordinate('latitude') !== undefined ? { latitude: coordinate('latitude') } : {}),
				...(coordinate('longitude') !== undefined ? { longitude: coordinate('longitude') } : {}),
				...(cover?.attrs?.id
					? { coverPhoto: { id: cover.attrs.id, ...(cover.attrs.url ? { url: cover.attrs.url } : {}) } }
					: {}),
				business_hours: {
					timezone: businessHours?.attrs?.timezone,
					business_config: businessHoursConfig?.map(({ attrs }) => attrs as unknown as WABusinessHoursConfig)
				}
			}
		}
	}

	const cleanDirtyBits = async (type: 'account_sync' | 'groups', fromTimestamp?: number | string) => {
		logger.info({ fromTimestamp }, 'clean dirty bits ' + type)
		await sendNode({
			tag: 'iq',
			attrs: {
				to: S_WHATSAPP_NET,
				type: 'set',
				xmlns: 'urn:xmpp:whatsapp:dirty',
				id: generateMessageTag()
			},
			content: [
				{
					tag: 'clean',
					attrs: {
						type,
						...(fromTimestamp ? { timestamp: fromTimestamp.toString() } : null)
					}
				}
			]
		})
	}

	const newAppStateChunkHandler = (isInitialSync: boolean) => {
		return {
			onMutation(mutation: ChatMutation) {
				const me = authState.creds.me
				if (!me) throw new Boom('Not authenticated', { statusCode: 401 })
				processSyncAction(
					mutation,
					ev,
					me,
					isInitialSync ? { accountSettings: authState.creds.accountSettings } : undefined,
					logger,
					chatSettingsBackend,
					stickersBackend,
					messageStoreBackend
				)
			}
		}
	}

	const resyncAppState = ev.createBufferedFunction(
		async (collections: readonly WAPatchName[], isInitialSync: boolean) => {
			// we use this to determine which events to fire
			// otherwise when we resync from scratch -- all notifications will fire
			const initialVersionMap: { [T in WAPatchName]?: number } = {}
			const globalMutationMap: ChatMutationMap = {}
			const forceSnapshotCollections = new Set<WAPatchName>()

			await authState.keys.transaction(async () => {
				const collectionsToHandle = new Set<string>(collections)
				// in case something goes wrong -- ensure we don't enter a loop that cannot be exited from
				const attemptsMap: { [T in WAPatchName]?: number } = {}
				// keep executing till all collections are done
				// sometimes a single patch request will not return all the patches (God knows why)
				// so we fetch till they're all done (this is determined by the "has_more_patches" flag)
				while (collectionsToHandle.size) {
					const states = {} as { [T in WAPatchName]: LTHashState }
					const nodes: BinaryNode[] = []

					for (const name of collectionsToHandle as Set<WAPatchName>) {
						const result = await authState.keys.get('app-state-sync-version', [name])
						let state = result[name]

						if (state) {
							state = ensureLTHashStateVersion(state)
							if (typeof initialVersionMap[name] === 'undefined') {
								initialVersionMap[name] = state.version
							}
						} else {
							state = newLTHashState()
						}

						states[name] = state

						const shouldForceSnapshot = forceSnapshotCollections.has(name)
						if (shouldForceSnapshot) {
							forceSnapshotCollections.delete(name)
						}

						logger.info(`resyncing ${name} from v${state.version}${shouldForceSnapshot ? ' (forcing snapshot)' : ''}`)

						// APK C28250CaN.A01 emits return_snapshot ONLY when requesting a
						// snapshot; otherwise it omits the attribute (we no longer send
						// return_snapshot="false").
						//
						// Intentional logic divergence from the app (KEEP the `||`): the app
						// gates snapshot on `return_snapshot_requested && version == 0`, i.e.
						// it forces a snapshot by first resetting its local version to 0.
						// This engine instead forces a snapshot AT THE CURRENT version to
						// recover from a missing app-state key or corrupted local state (see
						// the forceSnapshotCollections.add() recovery paths below). Switching
						// to `&&` would make those recoveries request an incremental patch and
						// fail — so `||` is deliberate, not a parity bug. (Matrix: [HIP].)
						const wantSnapshot = shouldForceSnapshot || !state.version
						nodes.push({
							tag: 'collection',
							attrs: {
								name,
								// order = 0 for 'critical_unblock_low', else 1 (right after name).
								order: name === 'critical_unblock_low' ? '0' : '1',
								version: state.version.toString(),
								...(wantSnapshot ? { return_snapshot: 'true' } : {})
							}
						})
					}

					const result = await query({
						tag: 'iq',
						attrs: {
							to: S_WHATSAPP_NET,
							xmlns: 'w:sync:app:state',
							type: 'set'
						},
						content: [
							{
								tag: 'sync',
								// APK C28250CaN.A00: the <sync> node carries data_namespace="3".
								attrs: { data_namespace: '3' },
								content: nodes
							}
						]
					})

					// extract from binary node
					const decoded = await extractSyncdPatches(result, config?.options)
					for (const key in decoded) {
						const name = key as WAPatchName
						const { patches, hasMorePatches, snapshot } = decoded[name]
						try {
							if (snapshot) {
								const { state: newState, mutationMap } = await decodeSyncdSnapshot(
									name,
									snapshot,
									getCachedAppStateSyncKey,
									initialVersionMap[name],
									appStateMacVerification.snapshot,
									appStateBackend
										? raw => recordRawMutation(appStateBackend, name, raw, logger, contactRefreshBackend)
										: undefined
								)
								states[name] = newState
								Object.assign(globalMutationMap, mutationMap)

								logger.info(`restored state of ${name} from snapshot to v${newState.version} with mutations`)

								await authState.keys.set({ 'app-state-sync-version': { [name]: newState } })
								// See AppStateBackend's class doc: `dirty_version=-1` mirrors the
								// real schema's "converged" default — this gateway only persists
								// server-confirmed state, never a pending local-first mutation.
								mirrorAppStateVersion(name, newState, 'snapshot')
							}

							// only process if there are syncd patches
							if (patches.length) {
								const { state: newState, mutationMap } = await decodePatches(
									name,
									patches,
									states[name],
									getCachedAppStateSyncKey,
									config.options,
									initialVersionMap[name],
									logger,
									appStateMacVerification.patch,
									appStateBackend
										? raw => recordRawMutation(appStateBackend, name, raw, logger, contactRefreshBackend)
										: undefined
								)

								await authState.keys.set({ 'app-state-sync-version': { [name]: newState } })
								mirrorAppStateVersion(name, newState, 'patch')

								logger.info(`synced ${name} to v${newState.version}`)
								initialVersionMap[name] = newState.version

								Object.assign(globalMutationMap, mutationMap)
							}

							if (hasMorePatches) {
								logger.info(`${name} has more patches...`)
							} else {
								// collection is done with sync
								collectionsToHandle.delete(name)
							}
						} catch (caught) {
							const error = caught as Error & { output?: { statusCode?: number }; data?: { keyId?: unknown } }
							attemptsMap[name] = (attemptsMap[name] || 0) + 1

							const logData = {
								name,
								attempt: attemptsMap[name],
								version: states[name].version,
								statusCode: error.output?.statusCode,
								errorType: error.name,
								error: error.stack
							}

							const durableRecoveryQueued = await queueMissingAppStateKeyRecovery(name, error)

							if (durableRecoveryQueued) {
								logger.warn(
									{ ...logData, keyId: error.data!.keyId },
									`${name} blocked on missing key; durable syncd-key-request queued`
								)
								blockedCollections.add(name)
								collectionsToHandle.delete(name)
							} else if (isMissingKeyError(error) && attemptsMap[name] >= MAX_SYNC_ATTEMPTS) {
								// WA Web treats missing keys as "Blocked" — park the collection
								// until the key arrives via APP_STATE_SYNC_KEY_SHARE.
								logger.warn(
									logData,
									`${name} blocked on missing key from v${states[name].version}, parking after ${attemptsMap[name]} attempts`
								)
								blockedCollections.add(name)
								collectionsToHandle.delete(name)
							} else if (isMissingKeyError(error)) {
								// Retry with a snapshot which may use a different key.
								logger.info(
									logData,
									`${name} blocked on missing key from v${states[name].version}, retrying with snapshot`
								)
								forceSnapshotCollections.add(name)
							} else if (isAppStateSyncIrrecoverable(error, attemptsMap[name])) {
								logger.warn(logData, `failed to sync ${name} from v${states[name].version}, giving up`)
								// reset persisted version to null so the next resyncAppState call
								// requests a full snapshot instead of reusing the stale version that caused the error
								await authState.keys.set({ 'app-state-sync-version': { [name]: null } })
								collectionsToHandle.delete(name)
							} else {
								logger.info(logData, `failed to sync ${name} from v${states[name].version}, forcing snapshot retry`)
								// force a full snapshot on retry to recover from
								// corrupted local state (e.g. LTHash MAC mismatch)
								forceSnapshotCollections.add(name)
							}
						}
					}
				}
			}, authState?.creds?.me?.id || 'resync-app-state')

			const { onMutation } = newAppStateChunkHandler(isInitialSync)
			const lidMapping = signalRepository.lidMapping
			for (const key in globalMutationMap) {
				const mutation = globalMutationMap[key]
				if (!mutation) continue
				// Normalize LID→PN in sync action index[1] (chat/contact ID)
				if (mutation.index[1] && isAnyLidUser(mutation.index[1])) {
					const resolved = await resolveLidToPn(mutation.index[1], lidMapping, logger)
					if (resolved) mutation.index[1] = resolved
				}

				onMutation(mutation)
			}
		}
	)

	/**
	 * Fetch the profile picture URL of a user/group.
	 *
	 * `type`:        "preview" for a low-res picture, "image" for the high-res picture.
	 * `existingId`:  the `id` of the last known picture for this JID. If supplied AND the
	 *                picture has not changed, the server responds with a `304`-style empty
	 *                result (sentinel for "use cached URL") instead of returning a fresh URL.
	 *                Saves a CDN re-fetch per refresh — matches WA Web `pictureId` and
	 *                whatsmeow `ExistingID`.
	 * `invite`:      group-invite code. Allows fetching a group's picture without joining,
	 *                used by the "preview before accepting invite" flow. Mutually exclusive
	 *                with `tctoken` (server doesn't require it for invite-code lookups).
	 * `personaId`:   Meta-AI bot persona id. Required to fetch the picture of an AI persona.
	 * `commonGid`:   a group jid both parties belong to. Required when the target's privacy
	 *                is set to "My contacts" and we are NOT in their contacts but share a
	 *                group — without it the server returns 401/403. Matches WA Web.
	 *
	 * Stanza shape (matches WA Web `WASmaxOutProfilePictureGetRequest` + whatsmeow):
	 *
	 *   <iq xmlns="w:profile:picture" type="get" target="{jid}" to="s.whatsapp.net">
	 *     <picture type="..." query="url" [id] [invite] [persona_id] [common_gid]>
	 *       [<tctoken>...</tctoken>]   ← nested CHILD (not sibling)
	 *     </picture>
	 *   </iq>
	 */
	const profilePictureUrl = async (
		jid: string,
		type: 'preview' | 'image' = 'preview',
		timeoutMs?: number,
		opts?: {
			existingId?: string
			invite?: string
			personaId?: string
			commonGid?: string
		}
	) => {
		const normalizedJid = jidNormalizedUser(jid)
		const isUserJid = isAnyPnUser(normalizedJid) || isAnyLidUser(normalizedJid)
		const me = authState.creds.me
		const isSelf =
			me && (normalizedJid === jidNormalizedUser(me.id) || (me.lid && normalizedJid === jidNormalizedUser(me.lid)))

		// Build the <picture> attrs — include only the fields the caller supplied,
		// so unset ones map to DROP_ATTR (matching WA Web's OPTIONAL serializer behavior).
		const pictureAttrs: { [k: string]: string } = { type, query: 'url' }
		if (opts?.existingId) pictureAttrs.id = opts.existingId
		if (opts?.invite) pictureAttrs.invite = opts.invite
		if (opts?.personaId) pictureAttrs.persona_id = opts.personaId
		if (opts?.commonGid) pictureAttrs.common_gid = opts.commonGid

		const pictureNode: BinaryNode = { tag: 'picture', attrs: pictureAttrs }

		// Attach tctoken (if known) as a CHILD of <picture>. Match WA Web
		// (WASmaxOutProfilePictureTCTokenMixin) and whatsmeow (pictureContent).
		// WA Web only includes tctoken for user JIDs (not groups/newsletters)
		// and never for own profile pic — including it for self causes the
		// server to never respond. Invite-code lookups also skip the token
		// (the invite IS the authorization).
		if (isUserJid && !isSelf && !opts?.invite) {
			const tctokenNode = await buildTcTokenNode({
				authState,
				jid: normalizedJid,
				// Port of upstream PR #2614: never fire USync from the profile-picture
				// path. If the LID mapping is unknown we send the IQ without the
				// tctoken and let the server tell us (vs. doing a USync round trip
				// that fingerprints us as non-WA-Web).
				getLIDForPN: getKnownLIDForPN,
				getPNForLID,
				bucketPolicy: tcTokenBucketPolicy
			})
			if (tctokenNode) {
				pictureNode.content = [tctokenNode]
			}
		}

		const result = await query(
			{
				tag: 'iq',
				attrs: {
					target: normalizedJid,
					to: S_WHATSAPP_NET,
					type: 'get',
					xmlns: 'w:profile:picture'
				},
				content: [pictureNode]
			},
			timeoutMs
		)
		const child = getBinaryNodeChild(result, 'picture')
		return child?.attrs?.url
	}

	const createCallLink = async (type: 'audio' | 'video', event?: { startTime: number }, timeoutMs?: number) => {
		const result = await query(
			{
				tag: 'call',
				attrs: {
					id: generateMessageTag(),
					to: '@call'
				},
				content: [
					{
						tag: 'link_create',
						attrs: { media: type },
						content: event ? [{ tag: 'event', attrs: { start_time: String(event.startTime) } }] : undefined
					}
				]
			},
			timeoutMs
		)
		const child = getBinaryNodeChild(result, 'link_create')
		return child?.attrs?.token
	}

	const sendPresenceUpdate = async (type: WAPresence, toJid?: string) => {
		const me = authState.creds.me
		if (!me) throw new Boom('Not authenticated', { statusCode: 401 })
		if (type === 'available' || type === 'unavailable') {
			if (!me.name) {
				logger.warn('no name present, ignoring presence update request...')
				return
			}

			ev.emit('connection.update', { isOnline: type === 'available' })

			await sendNode({
				tag: 'presence',
				attrs: {
					name: me.name.replace(/@/g, ''),
					type
				}
			})

			// Send unified_session telemetry when going online
			// This mimics official WhatsApp Web client behavior
			if (type === 'available') {
				sendUnifiedSession('presence').catch(err => {
					logger.debug({ err }, 'Failed to send unified_session on presence available')
				})
			}
		} else {
			if (!toJid) {
				logger.warn('sendPresenceUpdate: toJid is missing, skipping')
				return
			}

			const decoded = jidDecode(toJid)
			if (!decoded) {
				logger.warn({ toJid }, 'sendPresenceUpdate: failed to decode toJid, skipping')
				return
			}

			const { server } = decoded
			const isLid = server === 'lid'

			await sendNode({
				tag: 'chatstate',
				attrs: {
					from: isLid ? me.lid || me.id : me.id,
					to: toJid
				},
				content: [
					{
						tag: type === 'recording' ? 'composing' : type,
						attrs: type === 'recording' ? { media: 'audio' } : {}
					}
				]
			})
		}
	}

	/**
	 * @param toJid the jid to subscribe to
	 * @param tcToken token for subscription, use if present
	 */
	const presenceSubscribe = async (toJid: string) => {
		// Only include tctoken for user JIDs — groups/newsletters don't use tctokens
		const normalizedToJid = jidNormalizedUser(toJid)
		const isUserJid = isAnyPnUser(normalizedToJid) || isAnyLidUser(normalizedToJid)
		// As the app sends it: no `id`, and the token only from a mapping already
		// known, never a LID lookup first (`X/C10R.java:241-266`).
		const tcTokenContent = isUserJid
			? await buildTcTokenFromJid({
					authState,
					jid: normalizedToJid,
					getLIDForPN: getKnownLIDForPN,
					getPNForLID,
					bucketPolicy: tcTokenBucketPolicy
				})
			: undefined

		return sendNode({
			tag: 'presence',
			attrs: {
				to: toJid,
				type: 'subscribe'
			},
			content: tcTokenContent
		})
	}

	const handlePresenceUpdate = async ({ tag, attrs, content }: BinaryNode) => {
		let presence: PresenceData | undefined
		const rawJid = attrs.from
		const rawParticipant = attrs.participant || attrs.from
		const canonicalJid = jidWithoutExplicitZeroDevice(rawJid)
		if (!rawJid) {
			logger.warn({ attrs }, 'handlePresenceUpdate: jid (attrs.from) is missing, skipping')
			return
		}

		if (shouldIgnoreJid(canonicalJid!) && canonicalJid !== S_WHATSAPP_NET) {
			return
		}

		if (tag === 'presence') {
			presence = {
				lastKnownPresence: attrs.type === 'unavailable' ? 'unavailable' : 'available',
				lastSeen: attrs.last && attrs.last !== 'deny' ? +attrs.last : undefined,
				groupOnlineCount: attrs.count ? +attrs.count : undefined
			}
		} else if (Array.isArray(content)) {
			const [firstChild] = content
			if (!firstChild) {
				logger.warn({ jid: rawJid }, 'handlePresenceUpdate: firstChild content is empty, skipping')
				return
			}

			let type = firstChild.tag as WAPresence
			if (type === 'paused') {
				type = 'available'
			}

			if (firstChild.attrs?.media === 'audio') {
				type = 'recording'
			}

			presence = { lastKnownPresence: type }
		} else {
			logger.error({ tag, attrs, content }, 'recv invalid presence node')
		}

		if (presence) {
			if (!rawParticipant) {
				logger.warn({ jid: rawJid }, 'handlePresenceUpdate: participant is missing, skipping')
				return
			}

			// Resolve LID→PN so consumers always see phone-number JIDs
			const lidMapping = signalRepository.lidMapping
			const { id: jid, participant } = await resolvePresenceUpdateIdentifiers({
				rawJid,
				rawParticipant,
				resolveJid: jid => resolveLidToPn(jid, lidMapping, logger)
			})

			ev.emit('presence.update', { id: jid!, presences: { [participant!]: presence } })
		}
	}

	const appPatch = async (patchCreate: WAPatchCreate | WAPatchCreate[]) => {
		// Several mutations of one collection go in a single patch, as the app sends them.
		const creates = Array.isArray(patchCreate) ? patchCreate : [patchCreate]
		if (!creates.length) {
			throw new Boom('Missing app patch', { statusCode: 400 })
		}

		const name = creates[0]!.type
		const myAppStateKeyId = authState.creds.myAppStateKeyId
		if (!myAppStateKeyId) {
			throw new Boom('App state key not present!', { statusCode: 400 })
		}

		let initial: LTHashState
		let encodeResult: { patch: proto.ISyncdPatch; state: LTHashState }

		await appStatePatchMutex.mutex(async () => {
			await authState.keys.transaction(async () => {
				// Shape only — never `syncAction`: its value is the payload (the
				// account NCT salt on `nct_salt_sync`), and a log line is no place
				// for a secret. Jids in `index` are fine (logs may carry them).
				const shapes = creates.map(({ type, index, operation, apiVersion }) => ({ type, index, operation, apiVersion }))
				logger.debug({ patch: shapes.length === 1 ? shapes[0] : shapes }, 'applying app patch')

				await resyncAppState([name], false)

				const { [name]: currentSyncVersion } = await authState.keys.get('app-state-sync-version', [name])
				initial = currentSyncVersion ? ensureLTHashStateVersion(currentSyncVersion) : newLTHashState()

				encodeResult = await encodeSyncdPatch(patchCreate, myAppStateKeyId, initial, getAppStateSyncKey)
				const { patch, state } = encodeResult

				const node: BinaryNode = {
					tag: 'iq',
					attrs: {
						to: S_WHATSAPP_NET,
						type: 'set',
						xmlns: 'w:sync:app:state'
					},
					content: [
						{
							tag: 'sync',
							// APK C28250CaN.A00: the <sync> node carries data_namespace="3".
							attrs: { data_namespace: '3' },
							content: [
								{
									tag: 'collection',
									attrs: {
										name,
										// APK C28250CaN.A01: order = 0 for 'critical_unblock_low', else 1.
										// A patch push is never a snapshot, so the app omits
										// return_snapshot entirely (we no longer send "false").
										order: name === 'critical_unblock_low' ? '0' : '1',
										version: (state.version - 1).toString()
									},
									content: [
										{
											tag: 'patch',
											attrs: {},
											content: proto.SyncdPatch.encode(patch).finish()
										}
									]
								}
							]
						}
					]
				}
				await query(node)

				await authState.keys.set({ 'app-state-sync-version': { [name]: state } })
			}, authState?.creds?.me?.id || 'app-patch')

			// Only publish to sync.db after the auth-state transaction has fully
			// committed. A post-callback commit failure must never leave the mirror
			// ahead of the authoritative version. The server already accepted this
			// patch, and the helper remains best-effort/non-blocking.
			mirrorAppStateVersion(name, encodeResult!.state, 'patch')
		})

		if (config.emitOwnEvents) {
			const { onMutation } = newAppStateChunkHandler(false)
			const { mutationMap } = await decodePatches(
				name,
				[{ ...encodeResult!.patch, version: { version: encodeResult!.state.version } }],
				initial!,
				getAppStateSyncKey,
				config.options,
				undefined,
				logger
			)
			const lidMapping = signalRepository.lidMapping
			for (const key in mutationMap) {
				const mutation = mutationMap[key]!
				// Normalize LID→PN in sync action index[1] (chat/contact ID)
				if (mutation.index[1] && isAnyLidUser(mutation.index[1])) {
					const resolved = await resolveLidToPn(mutation.index[1], lidMapping, logger)
					if (resolved) mutation.index[1] = resolved
				}

				onMutation(mutation)
			}
		}
	}

	let socketEnding = false
	/**
	 * Engine-side NCT salt fallbacks, not app behavior (see
	 * `Utils/nct-salt-fallback.ts` for the decision tree). The one-shot
	 * `regular_high` snapshot read always runs — it recovers the account's
	 * real salt when an incremental `nct_salt_sync` push was missed. The mint
	 * is opt-in (`config.nctSaltFallback === 'mint'`): by default the
	 * companion never creates a salt (app parity) and sends without
	 * `<cstoken>` when none arrived. Wired here to creds, the socket and the
	 * key store.
	 */
	const nctSaltFallbackCtx = (): NctSaltBackfillContext => ({
		getSalt: () => authState.creds.nctSalt,
		isEnding: () => socketEnding,
		enabled: config.nctSaltFallback === 'mint',
		// The key share can land tens of milliseconds after the initial
		// sync ends; until it does the snapshot read is impossible and a
		// mint would mask the primary's delivery (see
		// `Utils/nct-salt-fallback.ts`).
		hasAppStateKey: () => !!authState.creds.myAppStateKeyId,
		store: salt => ev.emit('creds.update', { nctSalt: salt, nctSaltBackfilled: true, nctSaltSource: 'local' }),
		isLocalSalt: () => authState.creds.nctSaltSource === 'local',
		logger,
		isBackfilled: () => !!authState.creds.nctSaltBackfilled,
		markBackfilled: salt =>
			ev.emit(
				'creds.update',
				salt ? { nctSalt: salt, nctSaltBackfilled: true, nctSaltSource: 'primary' } : { nctSaltBackfilled: true }
			),
		// Read the salt once from a `regular_high` snapshot (the collection the
		// app files it under, `X/C1LE.java`) without persisting that snapshot or
		// emitting any of its other mutations: replaying old deleteChat/clearChat
		// would be destructive.
		readSnapshotSalt: async () => {
			if (socketEnding) return undefined
			// Always request the full snapshot. A query at the local version can
			// return collection metadata without a snapshot after regular_high has
			// already synced, which is not evidence that a salt is absent.
			const result = await query(buildNctSaltSnapshotQuery(0))
			if (socketEnding) return undefined
			if (isNctSaltSnapshotAuthoritativeAbsence(result, 0)) return undefined
			const snapshot = (await extractSyncdPatches(result, config.options))[NCT_SALT_COLLECTION]?.snapshot
			if (!snapshot) throw new Error('regular_high snapshot missing from the app-state response')
			const salt = await findNctSaltInSnapshot(snapshot, getCachedAppStateSyncKey, appStateMacVerification.snapshot)
			return socketEnding ? undefined : salt
		}
	})
	// One cached context per socket: `mintNctSalt` dedupes concurrent calls by
	// context identity, so overlapping backfills share a single in-flight mint
	// instead of publishing twice.
	let nctSaltCtx: NctSaltBackfillContext | undefined
	const getNctSaltCtx = (): NctSaltBackfillContext => {
		nctSaltCtx ??= nctSaltFallbackCtx()
		return nctSaltCtx
	}

	/**
	 * The read-then-mint chain for sessions the app left without a salt:
	 * sessions paired before the NCT salt was kept dropped its `nct_salt_sync`
	 * mutation (an incremental resync never delivers it again), and an account
	 * whose history sync is off may never see the bootstrap copy. When the
	 * snapshot read cannot place a salt — or fails on a transient drop — the
	 * fallback mints one instead of leaving the account bare.
	 */
	const backfillNctSalt = () => backfillNctSaltCore(getNctSaltCtx())

	/** fetch AB props */
	const fetchProps = async () => {
		// Upstream #2473: query AB props using `abt` xmlns with protocol 1.
		// Previously used `w` xmlns + protocol 2 which the server rejects with
		// "bad-request" on current WA versions. The hash goes out only with
		// the props it describes, and the response is kept like the app's
		// ab_props store (see ab-props.ts).
		const requestAttrs = abPropsRequestAttrs(authState.creds)
		const resultNode = await query({
			tag: 'iq',
			attrs: {
				to: S_WHATSAPP_NET,
				xmlns: 'abt',
				type: 'get'
			},
			content: [{ tag: 'props', attrs: requestAttrs }]
		})

		const propsNode = getBinaryNodeChild(resultNode, 'props')

		let props: { [_: string]: string } = {}
		if (propsNode) {
			props = reduceBinaryNodeToDictionary(propsNode, 'prop')
			const response = readAbPropsResponse(authState.creds, propsNode, { requestedHash: !!requestAttrs.hash })
			if (response.update) ev.emit('creds.update', response.update)

			logger.debug(
				{
					requestedHash: !!requestAttrs.hash,
					received: response.received,
					stored: Object.keys(response.abProps ?? {}).length,
					deltaUpdate: response.deltaUpdate,
					nctTokenKnown: response.abProps?.[NCT_TOKEN_AB_PROP] !== undefined,
					nctToken: isAbPropEnabled(response.abProps, NCT_TOKEN_AB_PROP)
				},
				'fetched props'
			)
		} else {
			logger.debug({ requestedHash: !!requestAttrs.hash }, 'fetched props: response without a props node')
		}

		return props
	}

	/**
	 * modify a chat -- mark unread, read etc.
	 * lastMessages must be sorted in reverse chronologically
	 * requires the last messages till the last message received; required for archive & unread
	 */
	const chatModify = (mod: ChatModification, jid: string) => {
		const patch = chatModificationToAppPatch(mod, jid)
		return appPatch(patch)
	}

	/**
	 * Enable/Disable link preview privacy, not related to baileys link preview generation
	 */
	const updateDisableLinkPreviewsPrivacy = (isPreviewsDisabled: boolean) => {
		return chatModify(
			{
				disableLinkPreviews: { isPreviewsDisabled }
			},
			''
		)
	}

	/**
	 * Star or Unstar a message
	 */
	const star = async (
		jid: string,
		messages: { id: string; fromMe?: boolean; participant?: string }[],
		star: boolean
	) => {
		if (!messages.length) {
			throw new Boom('Missing star message key', { statusCode: 400 })
		}

		// Every message is starred, one mutation per message in a single patch, as the
		// app sends it: the server applies them all or none.
		await appPatch(messages.map(message => chatModificationToAppPatch({ star: { messages: [message], star } }, jid)))
	}

	/**
	 * Add or Edit Contact
	 */
	const addOrEditContact = async (jid: string, contact: proto.SyncActionValue.IContactAction) => {
		const pn = await addressBookPhoneJid(jid)
		const fullName = contact.fullName?.trim()
		if (!fullName) {
			throw new Boom('A contact needs fullName', { statusCode: 400 })
		}

		// As the app writes it (`X/C190048Uv.java:29-92`): always the full name and
		// whether the phone saves it to its address book; the first name only when it
		// is not the first word of the full name; the LID when known; never `pnJid`.
		const firstName = contact.firstName?.trim()
		const lidJid = contact.lidJid || (await getKnownLIDForPN(pn)) || undefined
		return chatModify(
			{
				contact: {
					fullName,
					...(firstName && firstName !== fullName.split(/\s+/)[0] ? { firstName } : {}),
					...(lidJid ? { lidJid } : {}),
					...(contact.username ? { username: contact.username } : {}),
					saveOnPrimaryAddressbook: contact.saveOnPrimaryAddressbook ?? false
				}
			},
			pn
		)
	}

	/**
	 * Remove Contact
	 */
	const removeContact = async (jid: string) => {
		return chatModify(
			{
				contact: null
			},
			await addressBookPhoneJid(jid)
		)
	}

	/** The address book is keyed by phone number; the app drops a LID index (`X/C190028Ut.java:60-113`). */
	const addressBookPhoneJid = async (jid: string) => {
		const normalized = jidNormalizedUser(jid)
		const pn = isAnyLidUser(normalized) ? await getPNForLID(normalized) : normalized
		if (!pn || !isAnyPnUser(pn)) {
			throw new Boom(`The address book needs a phone number: ${jid}`, { statusCode: 400 })
		}

		return jidNormalizedUser(pn)
	}

	/**
	 * Adds label
	 */
	const addLabel = (jid: string, labels: LabelActionBody) => {
		return chatModify(
			{
				addLabel: {
					...labels
				}
			},
			jid
		)
	}

	/**
	 * Adds label for the chats
	 */
	const addChatLabel = (jid: string, labelId: string) => {
		return chatModify(
			{
				addChatLabel: {
					labelId
				}
			},
			jid
		)
	}

	/**
	 * Removes label for the chat
	 */
	const removeChatLabel = (jid: string, labelId: string) => {
		return chatModify(
			{
				removeChatLabel: {
					labelId
				}
			},
			jid
		)
	}

	/**
	 * Adds label for the message
	 */
	const addMessageLabel = (jid: string, messageId: string, labelId: string) => {
		return chatModify(
			{
				addMessageLabel: {
					messageId,
					labelId
				}
			},
			jid
		)
	}

	/**
	 * Removes label for the message
	 */
	const removeMessageLabel = (jid: string, messageId: string, labelId: string) => {
		return chatModify(
			{
				removeMessageLabel: {
					messageId,
					labelId
				}
			},
			jid
		)
	}

	/**
	 * Add or Edit Quick Reply
	 */
	const addOrEditQuickReply = (quickReply: QuickReplyAction) => {
		return chatModify(
			{
				quickReply
			},
			''
		)
	}

	/**
	 * Remove Quick Reply
	 */
	const removeQuickReply = (timestamp: string) => {
		return chatModify(
			{
				quickReply: { timestamp, deleted: true }
			},
			''
		)
	}

	/**
	 * queries need to be fired on connection open
	 * help ensure parity with WA Web
	 * */
	const executeInitQueries = async () => {
		await Promise.all([fetchProps(), fetchBlocklist(), fetchPrivacySettings()])
	}

	// Learn this account's own native-flow (`galaxy_message`) ids from its OWN
	// form sends — the only ownership PROOF the protocol gives us (the server
	// scopes a `flow_id` to the account that created it, and flow ids seen in
	// other contexts — e.g. forms received from other businesses — are NOT
	// owned by this account and must never be captured). Used by both the live
	// own-send path and the history-sync replay below. Best-effort: never
	// throws into the caller.
	const learnFlowFormIdsFromOwnMessages = (messages: readonly WAMessage[]) => {
		try {
			const learned: string[] = []
			for (const msg of messages) {
				if (!msg.key.fromMe) continue

				const nativeFlow = normalizeMessageContent(msg.message)?.interactiveMessage?.nativeFlowMessage
				const flowId = nativeFlow ? readFlowIdFromNativeFlowMessage(nativeFlow) : null
				if (flowId) learned.push(flowId)
			}

			if (!learned.length) return

			// history chunks arrive oldest-first; prefer the newest send's id
			const preferred = [...learned].reverse()
			const known = authState.creds.flowFormIds ?? []
			const seen = new Set<string>()
			const next: string[] = []
			for (const id of [...preferred, ...known]) {
				if (id && !seen.has(id)) {
					seen.add(id)
					next.push(id)
				}
			}

			const capped = next.slice(0, 20)
			if (capped.join(',') !== known.join(',')) {
				ev.emit('creds.update', { flowFormIds: capped })
			}
		} catch (err) {
			logger.warn({ err }, 'failed to learn native-flow ids from own messages')
		}
	}

	// ─── Zero-touch flow minting (create_flow) ──────────────────────────────
	// The account's canonical credential (pair-success box — see
	// Utils/canonical-credentials.ts) lets the engine mint an account-scoped
	// flow_id on demand: no user click in the attachment tray is ever needed.
	// Minted ids are cached in creds.flowFormIds exactly like captured ones,
	// so autoFlowForm()/getKnownFlowFormIds() pick them up transparently.
	const registerFlowFormId = (flowId: string) => {
		const known = authState.creds.flowFormIds ?? []
		const next = [flowId, ...known.filter(id => id !== flowId)].slice(0, 20)
		if (next.join(',') !== known.join(',')) {
			ev.emit('creds.update', { flowFormIds: next })
		}
	}

	// Per-socket in-flight flow mints, keyed by form signature — dedups
	// concurrent ensureFlowForm() calls so one definition mints one flow_id.
	const flowFormInFlight = new Map<string, Promise<KnownFlow>>()

	const createFlowForm = async (input: CreateFlowInput): Promise<KnownFlow> => {
		// create_flow needs the graph.facebook.com `EAAG…` token. We mint it from
		// the account's canonical `WAAV…` token (captured at pairing) via
		// BPAccessTokenAndSessionCookiesMutation on graph.whatsapp.com — the exact
		// path the official app uses (com.whatsapp.smbauth.BPAccessTokenFetcher), so
		// it is zero-touch for any paired companion. The minted EAAG is cached and
		// re-minted when create_flow rejects it. See Utils/bp-access-token.ts.
		const fetchImpl: typeof fetch = (url, init) =>
			fetch(url, applyFetchAgentToRequestOptions(init ?? {}, config.fetchAgent))
		const mintBpToken = async (): Promise<string | undefined> => {
			const canonicalToken = authState.creds.canonicalCredential?.accessToken
			if (!canonicalToken?.length) {
				logger.warn('no canonical token to mint the BP access token — create_flow uses the static transport token')
				return undefined
			}

			try {
				const bp = await mintBpAccessToken(canonicalToken, { fetchImpl })
				ev.emit('creds.update', {
					bpAccessToken: {
						accessToken: bp.accessToken,
						...(bp.sessionCookies ? { sessionCookies: bp.sessionCookies } : {})
					}
				})
				logger.info('BP access token minted — create_flow ready')
				return bp.accessToken
			} catch (err) {
				logger.warn({ err }, 'BP access token mint failed — create_flow uses the static transport token')
				return undefined
			}
		}

		const stored = authState.creds.bpAccessToken
		const storedUsable =
			!!stored?.accessToken?.length && (!stored.expiresAt || stored.expiresAt > Math.floor(Date.now() / 1000))
		let flow: KnownFlow
		if (storedUsable) {
			try {
				flow = await createFlowGraph(input, { accessToken: stored.accessToken, fetchImpl })
			} catch (err) {
				if (!isCreateFlowTokenRejection(err)) throw err
				logger.warn('stored BP access token rejected by create_flow — refreshing')
				flow = await createFlowGraph(input, { accessToken: await mintBpToken(), fetchImpl })
			}
		} else {
			flow = await createFlowGraph(input, { accessToken: await mintBpToken(), fetchImpl })
		}

		registerFlowFormId(flow.flowId)
		logger.info({ flowId: flow.flowId, name: flow.flowName }, 'flow_id minted via create_flow (zero-touch)')
		return flow
	}

	const ensureFlowForm = async (input?: Partial<CreateFlowInput>): Promise<KnownFlow> => {
		// No explicit fields: any flow the account owns satisfies the caller
		// (historical contract for `ensureFlowForm()` with no arguments).
		if (!input?.customFields?.length) {
			const [knownId] = authState.creds.flowFormIds ?? []
			if (knownId) {
				return { flowId: knownId, flowName: '', category: 'OTHER', wellVersion: 'V700' }
			}
		}

		const definition: CreateFlowInput = {
			formTitle: input?.formTitle ?? 'Dados do cliente',
			formMessage: input?.formMessage ?? 'Por favor, forneça as seguintes informações',
			customFields: input?.customFields?.length
				? input.customFields
				: [
						{ type: 'TEXT_INPUT', label: 'Nome completo' },
						{ type: 'TEXT_INPUT', label: 'Telefone' },
						{ type: 'TEXT_INPUT', label: 'E-mail' }
					],
			trigger: input?.trigger,
			country: input?.country,
			skipTemplateName: input?.skipTemplateName
		}

		// A flow_id carries its own screens server-side, so reusing an id minted
		// for another form would deliver THAT form (e.g. the default one captured
		// from the phone) instead of the requested fields. Only an id minted for
		// this exact definition is reused; anything else mints a new flow.
		const signature = flowFormSignature(definition)
		const signedId = authState.creds.flowFormIdsBySignature?.[signature]
		if (signedId) {
			return { flowId: signedId, flowName: '', category: 'OTHER', wellVersion: 'V700' }
		}

		// Concurrent sends of the same uncached form must mint ONE flow, not one
		// per call — a per-signature in-flight promise dedups creation + the cache
		// update, and is cleared on settle so a failed mint stays retryable.
		const pending = flowFormInFlight.get(signature)
		if (pending) {
			return pending
		}

		const minting = (async () => {
			const flow = await createFlowForm(definition)
			const known = Object.entries(authState.creds.flowFormIdsBySignature ?? {}).filter(([key]) => key !== signature)
			ev.emit('creds.update', {
				flowFormIdsBySignature: Object.fromEntries([[signature, flow.flowId], ...known].slice(0, 50))
			})
			return flow
		})()
		flowFormInFlight.set(signature, minting)
		try {
			return await minting
		} finally {
			flowFormInFlight.delete(signature)
		}
	}

	/**
	 * `admission` is set by the inbound handler for stanzas it will confirm; the
	 * consumer's admitMessage then runs here, after message-secret hydration, so it
	 * gets the content `messages.upsert` will carry (or the queued envelope).
	 */
	const upsertMessage = ev.createBufferedFunction(
		async (msg: WAMessage, type: MessageUpsertType, admission?: Omit<MessageAdmissionInfo, 'phase'>) => {
			// Decrypt CAG envelopes before the buffered `messages.upsert` is created.
			// Otherwise a child that arrives before its parent can expose ciphertext
			// and later emit a second event for the same message ID after replay.
			const envelopeOutcome = await hydrateMessageSecretEnvelopeOutcome(msg, {
				creds: authState.creds,
				logger,
				signalRepository,
				getMessage,
				orphanQueue
			})
			// A REVOKE carries its resolved target and the verdict processMessage will
			// reach (revokeAuthorization) before the admission hook sees it.
			if (authState.creds.me) {
				await attachRevokeAuthorization(msg, {
					meId: authState.creds.me.id,
					meLid: authState.creds.me.lid,
					messageStoreBackend,
					lidMapping: signalRepository.lidMapping,
					logger
				})
			}
			// Durable admission must snapshot the same attribution as the public upsert.

			msg.senderSource ??= msg.key.fromMe
				? classifyCurrentClientMessageSenderSource(config.transportProfile, authState.creds.me?.id)
				: classifyMessageWithoutAuthorDevice()
			if (admission && config.admitMessage && envelopeOutcome !== 'dropped') {
				const info: MessageAdmissionInfo = {
					...admission,
					phase: envelopeOutcome === 'queued' ? 'pending-envelope' : 'ready'
				}
				await config.admitMessage(msg, info)
				if (envelopeOutcome === 'queued') rememberPendingEnvelopeAdmission(msg, info)
			}

			if (envelopeOutcome === 'queued' || envelopeOutcome === 'dropped') return

			// Keep device attribution in the normal operational log. The payload is
			// redacted to identifiers and classification fields; message content is
			// never included.
			logger.info(messageSenderSourceLogFields(msg), 'message sender source classified')
			logMessageSenderSource(msg.key.id || 'unknown', msg.key.remoteJid, msg.senderSource)
			ev.emit('messages.upsert', { messages: [msg], type })

			// Learn this account's own native-flow (`galaxy_message`) ids from its
			// OWN form sends. The server scopes a `flow_id` to the account that
			// created it, so a send that carries no explicit id can reuse one the
			// account is known to own (see `Utils/flow-message.ts`). Best-effort:
			// never blocks or fails message processing.
			if (msg.key.fromMe) {
				learnFlowFormIdsFromOwnMessages([msg])
			}

			if (!!msg.pushName) {
				let jid = msg.key.fromMe ? authState.creds.me!.id : msg.key.participant || msg.key.remoteJid
				jid = jidNormalizedUser(jid!)

				if (!msg.key.fromMe) {
					ev.emit('contacts.update', [{ id: jid, notify: msg.pushName, verifiedName: msg.verifiedBizName! }])
				}

				// update our pushname too
				if (msg.key.fromMe && msg.pushName && authState.creds.me?.name !== msg.pushName) {
					ev.emit('creds.update', { me: { ...authState.creds.me!, name: msg.pushName } })
				}
			}

			const historyMsg = getHistoryMsg(msg.message!)
			const shouldProcessHistoryMsg = historyMsg
				? shouldSyncHistoryMessage(historyMsg) &&
					PROCESSABLE_HISTORY_TYPES.includes(historyMsg.syncType! as proto.HistorySync.HistorySyncType)
				: false

			if (historyMsg && shouldProcessHistoryMsg) {
				const syncType = historyMsg.syncType as proto.HistorySync.HistorySyncType

				// Reset 120s paused timeout on any RECENT chunk (like WA Web's handleChunkProgress)
				if (syncType === proto.HistorySync.HistorySyncType.RECENT && !historySyncStatus.recentSyncComplete) {
					historySyncStatus.recentSyncPaused = false
					clearTimeout(historySyncPausedTimeout)
					historySyncPausedTimeout = setTimeout(() => {
						if (!historySyncStatus.recentSyncComplete && !historySyncStatus.recentSyncPaused) {
							historySyncStatus.recentSyncPaused = true
							ev.emit('messaging-history.status', {
								syncType: proto.HistorySync.HistorySyncType.RECENT,
								status: 'paused',
								explicit: false
							})
						}

						historySyncPausedTimeout = undefined
					}, HISTORY_SYNC_PAUSED_TIMEOUT_MS)
				}
			}

			// State machine: decide on sync and flush
			if (historyMsg && syncState === SyncState.AwaitingInitialSync) {
				if (awaitingSyncTimeout) {
					clearTimeout(awaitingSyncTimeout)
					awaitingSyncTimeout = undefined
				}

				if (shouldProcessHistoryMsg) {
					syncState = SyncState.Syncing
					logger.info('Transitioned to Syncing state')
					// Let doAppStateSync handle the final flush after it's done
				} else {
					syncState = SyncState.Online
					logger.info('History sync skipped, transitioning to Online state and flushing buffer')
					ev.flush()
				}
			}

			let appStateSyncCompleted = false
			const doAppStateSync = async () => {
				if (syncState === SyncState.Syncing) {
					// All collections will be synced, so clear any blocked ones
					blockedCollections.clear()

					logger.info('Doing app state sync')
					await resyncAppState(ALL_WA_PATCH_NAMES, true)

					// Mark app-state complete, but do not flush yet. processMessage()
					// runs concurrently and can still be decoding the history payload
					// and emitting hundreds of LID mappings. Flushing here disables
					// buffering too early and turns the remaining mappings into
					// singleton DB writes while w:sync:app:state is still active.
					syncState = SyncState.Online
					appStateSyncCompleted = true
					// regular_high synced from scratch: a salt the account has is stored by now.
					logger.info({ nctSalt: !!authState.creds.nctSalt?.length }, 'initial app-state sync finished')
					// Fresh pairing whose primary delivered nothing (no bootstrap, no
					// nct_salt_sync push): run the read-then-mint chain instead of
					// sending bare first contacts. The read must come first — a bare
					// mint could supersede a real salt the snapshot still holds.
					if (!authState.creds.nctSalt?.length) {
						backfillNctSalt().catch(err =>
							logger.warn({ err }, 'NCT salt backfill failed; retrying on the next connection')
						)
					}

					const accountSyncCounter = (authState.creds.accountSyncCounter || 0) + 1
					ev.emit('creds.update', { accountSyncCounter })
				}
			}

			await settleInitialSyncTasks(
				[
					(async () => {
						if (shouldProcessHistoryMsg) {
							await doAppStateSync()
						}
					})(),
					processMessage(msg, {
						signalRepository,
						shouldProcessHistoryMsg,
						placeholderResendCache,
						ev,
						creds: authState.creds,
						keyStore: authState.keys,
						logger,
						options: config.options,
						getMessage,
						admitMessage: config.admitMessage,
						orphanQueue,
						appStateBackend,
						contactRefreshBackend,
						locationBackend,
						statusBackend,
						messageStoreBackend,
						mediaBackend,
						addOnBackend,
						historySyncCoordinator,
						onHistorySyncCommitted: markHistorySyncCommitted,
						onAppStateSyncKeyRequest: appStateSyncKeyLifecycle
							? (senderJid, request) => appStateSyncKeyLifecycle.handleKeyRequest(senderJid, request)
							: undefined,
						onAppStateSyncKeyShare: appStateSyncKeyLifecycle
							? (senderJid, share) => appStateSyncKeyLifecycle.handleKeyShare(senderJid, share)
							: undefined,
						receiptBackend: receiptReplayBackend
					})
				],
				() => appStateSyncCompleted,
				failed => {
					logger.info(
						failed
							? 'Initial app-state or history processing failed, releasing buffered events before propagating the error'
							: 'Initial app-state and history processing complete, transitioning to Online state and flushing buffer'
					)
					ev.flush()
				},
				() => {
					// onUnexpectedError logs the propagated task failure without closing
					// the socket. Once the buffer is released this connection must no
					// longer advertise itself as Syncing, otherwise every later history
					// chunk retries the complete app-state sync on the same open socket.
					if (syncState === SyncState.Syncing) {
						syncState = SyncState.Online
					}
				},
				error => {
					logger.warn(
						{ error },
						'Initial sync failure-state preparation failed; continuing with mandatory buffer release'
					)
				}
			)

			// If the app state key arrives and we are waiting to sync, trigger the sync now.
			if (msg.message?.protocolMessage?.appStateSyncKeyShare && syncState === SyncState.Syncing) {
				logger.info('App state sync key arrived, triggering app state sync')
				await doAppStateSync()
				if (appStateSyncCompleted) {
					logger.info('Initial app-state key processing complete, transitioning to Online state and flushing buffer')
					ev.flush()
				}
			}
		}
	)

	ws.on('CB:presence', (node: BinaryNode) => {
		handlePresenceUpdate(node).catch(err => onUnexpectedError(err, 'handling presence update'))
	})
	ws.on('CB:chatstate', (node: BinaryNode) => {
		handlePresenceUpdate(node).catch(err => onUnexpectedError(err, 'handling chatstate update'))
	})

	ws.on('CB:ib,,dirty', async (node: BinaryNode) => {
		const { attrs } = getBinaryNodeChild(node, 'dirty')!
		const type = attrs.type
		switch (type) {
			case 'account_sync':
				if (attrs.timestamp) {
					let { lastAccountSyncTimestamp } = authState.creds
					if (lastAccountSyncTimestamp) {
						await cleanDirtyBits('account_sync', lastAccountSyncTimestamp)
					}

					lastAccountSyncTimestamp = +attrs.timestamp
					ev.emit('creds.update', { lastAccountSyncTimestamp })
				}

				break
			case 'groups':
				// handled in groups.ts
				break
			default:
				logger.info({ node }, 'received unknown sync')
				break
		}
	})

	/**
	 * Persists THIS client's own device registration into `companion_devices.db`
	 * on connection open — the DeviceProps declared at pairing (same source as
	 * the wire payload, via buildCompanionDeviceProps) plus its device jid and
	 * ADV key index. Single row, upserted per connection. Best-effort: a mirror
	 * failure never affects the connection.
	 */
	const mirrorOwnDevice = () => {
		if (!companionDevicesBackend || !authState.creds.me?.id) {
			return
		}

		try {
			const props = buildCompanionDeviceProps(config)
			const hsc = props.historySyncConfig
			let advKeyIndex = 0
			try {
				const details = authState.creds.account?.details
				if (details) {
					advKeyIndex = proto.ADVDeviceIdentity.decode(details).keyIndex ?? 0
				}
			} catch {
				/* keyIndex stays 0 if the account identity can't be decoded */
			}

			companionDevicesBackend.upsertOwnDevice({
				deviceId: authState.creds.me.id,
				deviceOs: props.os,
				platformType: props.platformType,
				loginTime: Math.floor(Date.now() / 1000),
				advKeyIndex,
				fullSyncRequired: props.requireFullSync ?? undefined,
				fullSyncDaysLimit: hsc?.fullSyncDaysLimit ?? undefined,
				fullSyncSizeMbLimit: hsc?.fullSyncSizeMbLimit ?? undefined,
				storageQuotaMb: hsc?.storageQuotaMb ?? undefined,
				inlineInitialHistSyncPayloadEnabled: hsc?.inlineInitialPayloadInE2EeMsg ?? undefined,
				recentSyncDaysLimit: hsc?.recentSyncDaysLimit ?? undefined,
				supportCallLogHistory: hsc?.supportCallLogHistory ?? undefined,
				supportBotUserAgentChatHistory: hsc?.supportBotUserAgentChatHistory ?? undefined,
				supportCagReactionsAndPollsHistory: hsc?.supportCagReactionsAndPolls ?? undefined,
				supportRecentSyncChunkMessageTuning: hsc?.supportRecentSyncChunkMessageCountTuning ?? undefined,
				supportHostedGroupMsg: hsc?.supportHostedGroupMsg ?? undefined,
				supportFbidBotChatHistory: hsc?.supportFbidBotChatHistory ?? undefined,
				supportBizHostedMsg: hsc?.supportBizHostedMsg ?? undefined,
				supportAddOnHistorySyncMigration: hsc?.supportAddOnHistorySyncMigration ?? undefined,
				supportMessageAssociation: hsc?.supportMessageAssociation ?? undefined,
				supportGroupHistory: hsc?.supportGroupHistory ?? undefined,
				supportGuestChat: hsc?.supportGuestChat ?? undefined,
				onDemandReady: hsc?.onDemandReady ?? undefined,
				historySyncConfigProtobuf: hsc ? proto.DeviceProps.HistorySyncConfig.encode(hsc).finish() : null,
				supportManusHistory: hsc?.supportManusHistory ?? undefined,
				supportHatchHistory: hsc?.supportHatchHistory ?? undefined,
				supportedBotChannelFbids: hsc?.supportedBotChannelFbids ?? undefined
			})
		} catch (err) {
			logger.debug({ err }, 'companion_devices mirror: own-device upsert failed (ignored)')
		}
	}

	ev.on('connection.update', ({ connection, receivedPendingNotifications }) => {
		if (connection === 'open') {
			mirrorOwnDevice()
			contactAutoHealScheduler?.start()
			historySyncCoordinator?.startRecovery().catch(error => onUnexpectedError(error, 'durable history sync recovery'))
			appStateSyncKeyLifecycle
				?.startRecovery()
				.catch(error => onUnexpectedError(error, 'durable app-state sync key recovery'))

			if (fireInitQueries) {
				executeInitQueries().catch(error => onUnexpectedError(error, 'init queries'))
			}

			sendPresenceUpdate(markOnlineOnConnect ? 'available' : 'unavailable').catch(error =>
				onUnexpectedError(error, 'presence update requests')
			)
		}

		// Clean up app state sync key cache on connection close
		if (connection === 'close') {
			contactAutoHealScheduler?.stop()
			appStateSyncKeyLifecycle?.stop()
			blockedCollections.clear()
			clearTimeout(historySyncPausedTimeout)
			historySyncPausedTimeout = undefined
			appStateSyncKeyCache.clear()
			logger.debug('App state sync key cache cleared on connection close')
		}

		if (!receivedPendingNotifications || syncState !== SyncState.Connecting) {
			return
		}

		historySyncStatus.initialBootstrapComplete = false
		historySyncStatus.recentSyncComplete = false
		historySyncStatus.recentSyncPaused = false
		historySyncStatus.fullSyncComplete = false
		clearTimeout(historySyncPausedTimeout)
		historySyncPausedTimeout = undefined

		syncState = SyncState.AwaitingInitialSync
		logger.info('Connection is now AwaitingInitialSync, buffering events')
		ev.buffer()

		// On reconnections, app state was already synced in a previous session.
		// Skip the AwaitingInitialSync wait and go directly to Online so that
		// live incoming messages are not held in the buffer for up to 4 seconds.
		//
		// Two signals indicate a reconnect (either is sufficient):
		// 1. accountSyncCounter > 0  — at least one full sync completed before
		// 2. socketSkippedOfflineBuffer — socket.ts already determined this is a
		//    reconnect (e.g. stale routingInfo was cleared) and skipped the offline
		//    phase buffer. Keeping the second buffer active while the first was already
		//    skipped would cause a mismatch: events flow immediately then stall for 4s.
		const isReconnection = (authState.creds.accountSyncCounter ?? 0) > 0 || socketSkippedOfflineBuffer
		if (isReconnection) {
			logger.info(
				{ accountSyncCounter: authState.creds.accountSyncCounter, socketSkippedOfflineBuffer },
				'Reconnection detected, skipping AwaitingInitialSync wait. Transitioning to Online immediately.'
			)
			blockedCollections.clear()
			syncState = SyncState.Online
			const accountSyncCounter = (authState.creds.accountSyncCounter || 0) + 1
			ev.emit('creds.update', { accountSyncCounter })
			// Fire-and-forget: pick up patches missed during downtime (mute/archive/pin/read state).
			// Runs in background so live incoming messages are not blocked.
			resyncAppState(ALL_WA_PATCH_NAMES, true)
				.catch(err => logger.warn({ err }, 'Background app state resync failed (non-critical on reconnection)'))
				.then(backfillNctSalt)
				.catch(err => logger.warn({ err }, 'NCT salt backfill failed; retrying on the next connection'))
			setTimeout(() => ev.flush(), 0)
			return
		}

		const willSyncHistory = shouldSyncHistoryMessage(
			proto.Message.HistorySyncNotification.create({
				syncType: proto.HistorySync.HistorySyncType.RECENT
			})
		)

		if (!willSyncHistory) {
			logger.info('History sync is disabled by config, not waiting for notification. Transitioning to Online.')
			syncState = SyncState.Online
			setTimeout(() => ev.flush(), 0)
			// Without the history bootstrap the salt can only come from regular_high.
			backfillNctSalt().catch(err => logger.warn({ err }, 'NCT salt backfill failed; retrying on the next connection'))
			return
		}

		// On first connection wait briefly for the history-sync notification so
		// app-state/history establishes its baseline before live events are
		// released. Four seconds matches the documented event-buffer ordering
		// contract; the previous accidental 2s value routinely released live
		// events before the first history chunk arrived.
		const initialHistorySyncWaitMs = 4_000
		// perf(inbound-latency): reduced from 20s → 8s → 4s. On first connection we wait for
		// the history-sync notification so that doAppStateSync runs before live messages are
		// emitted.  If the notification does not arrive within 4s we stop waiting, go Online,
		// and flush so that any live message arriving after connection is never held more than 4s.
		// History that arrives late is still processed via processMessage regardless of state.
		// This 4s timeout fires before the event-buffer's own adaptive safety timer
		// (BAILEYS_BUFFER_TIMEOUT_MS defaults to 5s), ensuring the buffer cannot stall
		// beyond 4s on a first connect regardless of event rate.
		logger.info('First connection, awaiting history sync notification with a 4s timeout.')

		if (awaitingSyncTimeout) {
			clearTimeout(awaitingSyncTimeout)
		}

		awaitingSyncTimeout = setTimeout(() => {
			if (syncState === SyncState.AwaitingInitialSync) {
				logger.warn(
					{ timeoutMs: initialHistorySyncWaitMs },
					'Timeout in AwaitingInitialSync, forcing state to Online and flushing buffer'
				)
				syncState = SyncState.Online
				ev.flush()

				// Increment so subsequent reconnections skip the wait entirely.
				// Late-arriving history is still processed via processMessage
				// regardless of the state machine phase.
				const accountSyncCounter = (authState.creds.accountSyncCounter || 0) + 1
				ev.emit('creds.update', { accountSyncCounter })
				// The bootstrap carrying the salt has not arrived yet; until it does,
				// cold sends on this connection would go out without a cstoken.
				backfillNctSalt().catch(err =>
					logger.warn({ err }, 'NCT salt backfill failed; retrying on the next connection')
				)
			}
		}, initialHistorySyncWaitMs)
	})

	// When an app state sync key arrives (myAppStateKeyId is set) and there are
	// collections blocked on a missing key, trigger a re-sync for just those collections.
	// This mirrors WA Web's Blocked → retry-on-key-arrival behavior.
	ev.on('creds.update', ({ myAppStateKeyId }) => {
		// The NCT fallback chain waits on this key — before it arrives the
		// snapshot cannot be decoded and the mint cannot publish. A fresh
		// pairing reaches this point with both delivery windows of the primary
		// already exhausted (bootstrap processed, snapshot read), so a bare
		// account here is exactly the primary-did-not-deliver case the mint is
		// for. Not run during a full sync: doAppStateSync's own end-of-sync
		// trigger covers it with fresher state.
		if (myAppStateKeyId && syncState !== SyncState.Syncing && !authState.creds.nctSalt?.length) {
			backfillNctSalt().catch(err => logger.warn({ err }, 'NCT salt backfill failed; retrying on the next connection'))
		}

		// The durable lifecycle correlates exact key sets and retries only the
		// collections whose missing-key dependencies are now resolved. Running
		// the legacy listener as well would retry every blocked collection and
		// duplicate the lifecycle's resync.
		if (appStateSyncKeyLifecycle) return
		if (!myAppStateKeyId || blockedCollections.size === 0) {
			return
		}

		// If we're in the middle of a full sync, doAppStateSync handles all collections
		if (syncState === SyncState.Syncing) {
			blockedCollections.clear()
			return
		}

		const collections = [...blockedCollections] as WAPatchName[]
		blockedCollections.clear()

		logger.info({ collections }, 'app state sync key arrived, re-syncing blocked collections')
		resyncAppState(collections, false).catch(error => onUnexpectedError(error, 'blocked collections resync'))
	})

	/**
	 * Best-effort mirror of a contact event into `wa_contacts` as the LID+PN
	 * pair, matching how the mobile client stores two rows per contact. The side
	 * carried by the event is written directly; the other side is resolved via
	 * the LID↔PN mapping (or backfilled later by the `lid-mapping.update`
	 * listener below when the mapping first becomes known). Wrapped so a mirror
	 * failure never disrupts the contact event delivered to the consumer.
	 */
	const mirrorContactToWaDb = async (c: Partial<Contact>) => {
		if (!waContactsBackend || !c.id) return
		try {
			const id = jidNormalizedUser(c.id)
			// Only mirror real user contacts. Group / @newsletter / @bot jids also
			// arrive on contacts.update (e.g. group picture notifications) — without
			// this guard the else-branch below would treat them as PN and store them
			// with is_whatsapp_user=1, and getStoredContact(groupJid) would then
			// serve a bogus contact instead of falling back.
			if (!isAnyPnUser(id) && !isAnyLidUser(id)) {
				return
			}

			let pn: string | undefined
			let lid: string | undefined
			if (isAnyLidUser(id)) {
				lid = id
				pn = c.phoneNumber
					? jidNormalizedUser(c.phoneNumber)
					: (await signalRepository.lidMapping.getPNForLID(id)) || undefined
			} else {
				pn = id
				// Local lookup only (audit R8): contact events are driven by received
				// stanzas (push names, picture notifications). On a local miss only the
				// PN row is written; the LID row follows from the `lid-mapping.update`
				// backfill or the next contact event once the mapping is known.
				lid = c.lid ? jidNormalizedUser(c.lid) : (await signalRepository.lidMapping.getKnownLIDForPN(id)) || undefined
			}

			// `name: null`: the contact left the address book, so its saved name goes.
			const fields = {
				waName: c.notify,
				displayName: c.name ?? undefined,
				...(c.name === null ? { displayNameRemoved: true } : {}),
				status: c.status,
				username: c.username
			}
			if (pn) {
				waContactsBackend.upsertRow({ jid: pn, ...fields })
			}

			if (lid) {
				waContactsBackend.upsertRow({ jid: lid, ...fields })
			}
		} catch (err) {
			logger.debug({ err, id: c.id }, 'wa_contacts mirror: upsert failed (ignored)')
		}
	}

	const contactMirrorChains = new Map<string, Promise<void>>()
	const enqueueContactMirror = (contact: Partial<Contact>): void => {
		if (!contact.id) return
		const key = jidNormalizedUser(contact.id)
		const previous = contactMirrorChains.get(key) ?? Promise.resolve()
		const next = previous
			.catch(() => undefined)
			.then(() => mirrorContactToWaDb(contact))
			.finally(() => {
				if (contactMirrorChains.get(key) === next) contactMirrorChains.delete(key)
			})
		contactMirrorChains.set(key, next)
	}

	/**
	 * Copies whichever wa_contacts row exists onto its pair, so the store holds
	 * both the LID and PN rows like the mobile client once the mapping is known.
	 * Best-effort; a named helper keeps the `lid-mapping.update` loop shallow.
	 */
	const backfillWaContactPair = (pnUser: string, lidUser: string) => {
		if (!waContactsBackend) {
			return
		}

		try {
			waContactsBackend.copyFieldsTo(pnUser, lidUser)
			waContactsBackend.copyFieldsTo(lidUser, pnUser)
		} catch (err) {
			logger.debug({ err, lid: lidUser, pn: pnUser }, 'wa_contacts mirror: backfill failed (ignored)')
		}
	}

	if (waContactsBackend) {
		ev.on('contacts.upsert', contacts => {
			for (const c of contacts) {
				enqueueContactMirror(c)
			}
		})
		ev.on('contacts.update', updates => {
			for (const c of updates) {
				enqueueContactMirror(c)
			}
		})
		// Contacts learned during history sync arrive here (not via
		// contacts.upsert), so a session whose contacts come only from history
		// sync would otherwise leave wa_contacts empty until a live event.
		ev.on('messaging-history.set', ({ contacts }) => {
			for (const c of contacts) {
				enqueueContactMirror(c)
			}
		})
	}

	// History sync replays the account's own past form sends. Learning their
	// flow ids here makes the engine zero-touch for accounts that ALREADY sent
	// a form before pairing: the id is captured from the replayed own-send
	// (fromMe) instead of waiting for the first live send after pairing.
	ev.on('messaging-history.set', ({ messages }) => {
		learnFlowFormIdsFromOwnMessages(messages ?? [])
	})

	ev.on('lid-mapping.update', async mappings => {
		try {
			const result = await signalRepository.lidMapping.storeLIDPNMappings(mappings)
			logger.debug(
				{ count: mappings.length, stored: result.stored, skipped: result.skipped, errors: result.errors },
				'stored LID-PN mappings from update event'
			)
			if (result.stored > 0) {
				logger.info(
					{ count: mappings.length, stored: result.stored },
					'fallback LID mappings are now available from update event'
				)
			}

			// Automatic chat merge: notify consumers about LID→PN mapping
			// This allows ZPRO and other consumers to merge/rename chats accordingly
			// Collect all merge notifications to emit in a single batch
			const mergeNotifications: ChatUpdate[] = []
			const mergedAt = Date.now()

			for (const mapping of mappings) {
				const lidUser = jidNormalizedUser(mapping.lid)
				const pnUser = jidNormalizedUser(mapping.pn)

				if (lidUser && pnUser && lidUser !== pnUser) {
					logger.debug({ lid: lidUser, pn: pnUser }, 'collected chat update for LID→PN merge notification')

					mergeNotifications.push({
						id: pnUser,
						merged: true,
						previousId: lidUser,
						mergedAt
					})

					// Backfill the wa_contacts pair now that the mapping is known (an
					// earlier contact event may have written only one side). Helper
					// keeps this out of a 5th nesting level.
					backfillWaContactPair(pnUser, lidUser)
				}
			}

			// Emit single batch of merge notifications for better performance
			if (mergeNotifications.length > 0) {
				logger.debug({ count: mergeNotifications.length }, 'emitting batch of chat merge notifications')
				ev.emit('chats.update', mergeNotifications)
			}

			// Log warning if some mappings failed to store
			if (result.errors > 0) {
				logger.warn(
					{ errors: result.errors, total: mappings.length, notified: mergeNotifications.length },
					'some LID-PN mappings failed to store, but merge notifications were sent'
				)
			}
		} catch (error) {
			logger.warn({ count: mappings.length, error }, 'Failed to store LID-PN mappings')
		}
	})

	if (historySyncCoordinator) {
		registerSocketDrainHandler(() => historySyncCoordinator.stop())
	}

	registerSocketEndHandler(() => {
		socketEnding = true
		if (awaitingSyncTimeout) {
			clearTimeout(awaitingSyncTimeout)
			awaitingSyncTimeout = undefined
		}

		if (historySyncPausedTimeout) {
			clearTimeout(historySyncPausedTimeout)
			historySyncPausedTimeout = undefined
		}

		// Close + flush our own placeholderResendCache so its NodeCache check-period timer stops
		// and the entries don't pin the old socket via closure. NEVER touch a consumer-provided
		// cache — they reuse it across reconnects intentionally (CTWA recovery continuity).
		if (ownsPlaceholderResendCache) {
			void placeholderResendCache.close?.()
			void placeholderResendCache.flushAll?.()
			// Reset the back-assignment so a reconnect using the same config object doesn't pick
			// our just-closed cache up as "consumer-provided" (ownership flip-flop) — that would
			// leave the new socket using a timer-stopped cache where entries accumulate forever
			// without TTL eviction.
			if (config.placeholderResendCache === placeholderResendCache) {
				config.placeholderResendCache = undefined
			}
		}

		orphanQueue.clear()
	})

	/**
	 * PN-transparent contact read from the `wa_contacts` mirror. Given any jid
	 * (LID or PN), it prefers the mapped PN row and falls back to the original
	 * LID row when that PN row is absent. The returned id is the known PN, or the
	 * original LID when no mapping exists. Returns `null` on miss, missing store,
	 * or error so the caller falls back to legacy event-driven handling.
	 */
	const getStoredContact = async (jid: string): Promise<Contact | null> => {
		if (!waContactsBackend || !jid) {
			return null
		}

		try {
			// PN-transparent read with LID-row fallback (#630) — see
			// resolveStoredContact.
			return await resolveStoredContact(
				jid,
				j => waContactsBackend.getByJid(j),
				async lid => (await signalRepository.lidMapping.getPNForLID(lid)) || undefined
			)
		} catch (err) {
			// Logged (not silent) so a schema/migration issue is diagnosable; the
			// caller still falls back to the legacy path on the null return.
			logger.debug({ err, jid }, 'wa_contacts getStoredContact failed (fallback to legacy)')
			return null
		}
	}

	/**
	 * Reads this client's own device registration from `companion_devices.db`.
	 * Returns the stored row or `null` on miss / no store / error — the caller
	 * falls back to the live `buildCompanionDeviceProps(config)` source.
	 */
	const getOwnDeviceRegistration = (): StoredCompanionDeviceRow | null => {
		if (!companionDevicesBackend || !authState.creds.me?.id) {
			return null
		}

		try {
			return companionDevicesBackend.getByDeviceId(authState.creds.me.id)
		} catch {
			return null
		}
	}

	/**
	 * Reads a chat's synced per-chat settings (mute end + pin) from
	 * `chatsettings.db`. Returns the stored row or `null` on miss / no store /
	 * error — the caller falls back to the legacy `chats.update` event state.
	 * Keyed by the chat jid. Only mute/pin are stored (the only per-chat
	 * settings WhatsApp syncs across devices — wallpaper/tone/etc. are
	 * device-local by protocol design; see ChatSettingsBackend).
	 */
	const getChatSettings = (jid: string): ChatSettingsRow | null => {
		if (!chatSettingsBackend || !jid) {
			return null
		}

		try {
			return chatSettingsBackend.getSettings(jidNormalizedUser(jid))
		} catch (err) {
			logger.debug({ err, jid }, 'chatsettings getChatSettings failed (fallback to legacy)')
			return null
		}
	}

	// Reads the location.db live-location mirror. Best-effort:
	// returns null/[] on miss or error so the consumer falls back to the live
	// `messages.upsert` stream (each liveLocationMessage arrives as a message).
	// `expires` follows the Android millisecond contract. Received duration is
	// decoded from `<enc duration>`; zero-duration shares use the open-ended
	// sentinel until a final-location update closes them.
	const getLiveLocation = (jid: string): LocationCacheRow | null => {
		if (!locationBackend || !jid) {
			return null
		}

		try {
			return locationBackend.getLocationCache(jidNormalizedUser(jid))
		} catch (err) {
			logger.debug({ err, jid }, 'location getLiveLocation failed (fallback to legacy)')
			return null
		}
	}

	const getActiveLiveLocations = (): LocationSharerRow[] => {
		if (!locationBackend) {
			return []
		}

		try {
			return locationBackend.listActiveLocationSharers(Date.now())
		} catch (err) {
			logger.debug({ err }, 'location getActiveLiveLocations failed (fallback to legacy)')
			return []
		}
	}

	// Reads the status.db mirror. Best-effort: `[]` on miss
	// or error → the consumer falls back to the live `messages.upsert` stream
	// (each received status@broadcast arrives as a message).
	const getStatusFeed = (jid: string): ReturnType<StatusBackend['listActiveStatusesForSender']> => {
		if (!statusBackend || !jid) {
			return []
		}

		try {
			// Active-only: the 24h window is enforced on READ too, so a status
			// that expired between throttled prunes is never surfaced (audit #637).
			return statusBackend.listActiveStatusesForSender(jidNormalizedUser(jid))
		} catch (err) {
			logger.debug({ err, jid }, 'status getStatusFeed failed (fallback to legacy)')
			return []
		}
	}

	// Who has viewed a given status (by its uuid = the status message id).
	// NOTE: only resolves viewers for statuses recorded locally (received, or own
	// posts that flowed through processMessage while connected). For a status not
	// in the mirror, returns [] — consume viewer info live via
	// `message-receipt.update` instead. (We deliberately don't store null-FK
	// receipts; see StatusBackend.recordSeenReceipt.)
	const getStatusViewers = (statusUuid: string): ReturnType<StatusBackend['listSeenReceiptsForStatus']> => {
		if (!statusBackend || !statusUuid) {
			return []
		}

		try {
			return statusBackend.listSeenReceiptsForStatus(statusUuid)
		} catch (err) {
			logger.debug({ err, statusUuid }, 'status getStatusViewers failed (fallback to legacy)')
			return []
		}
	}

	// Reads the user's favourited stickers (from app-state, kept
	// in sync via `stickerAction`). Best-effort: `[]` on miss/error.
	const getStarredStickers = (): StoredStarredStickerRow[] => {
		if (!stickersBackend) {
			return []
		}

		try {
			return stickersBackend.listStarred()
		} catch (err) {
			logger.debug({ err }, 'stickers getStarredStickers failed (fallback to legacy)')
			return []
		}
	}

	const getRecentStickers = (): StoredRecentStickerRow[] => {
		if (!stickersBackend) {
			return []
		}

		try {
			return stickersBackend.listRecent()
		} catch (err) {
			logger.debug({ err }, 'stickers getRecentStickers failed (fallback to legacy)')
			return []
		}
	}

	return {
		...sock,
		handleAppStateSyncKeyPeerReceipt,
		createCallLink,
		getBotListV2,
		getStoredContact,
		getOwnDeviceRegistration,
		getChatSettings,
		getLiveLocation,
		getActiveLiveLocations,
		getStatusFeed,
		getStatusViewers,
		getStarredStickers,
		getRecentStickers,
		contactRefreshBackend,
		orphanQueue,
		messageMutex,
		receiptMutex,
		appStatePatchMutex,
		notificationMutex,
		fetchPrivacySettings,
		/**
		 * Native-flow (`galaxy_message`) form ids this account is known to own,
		 * most-recent-first — minted via create_flow (zero-touch) or learned
		 * from its own form sends (live + history-sync replay of sends made
		 * BEFORE pairing). Empty only if minting has never run and the account
		 * never sent a form. Use the first entry as the default `flow_id` when
		 * a flow-form send carries none.
		 */
		getKnownFlowFormIds: () => authState.creds.flowFormIds ?? [],
		/**
		 * Mints a new account-scoped `flow_id` via the official `create_flow`
		 * GraphQL mutation (zero-touch: authenticated by the canonical
		 * credential captured at pairing — no user action required) and caches
		 * it in `flowFormIds`. Feed the result to `templateFlowForm()` or
		 * `flowParamsFromKnownFlow()`.
		 */
		createFlowForm,
		/**
		 * Zero-touch default: returns a cached known flow when one exists,
		 * otherwise mints one via `createFlowForm` (default "Dados do cliente"
		 * form; pass `input` to customize title/message/fields).
		 */
		ensureFlowForm,
		upsertMessage,
		appPatch,
		sendPresenceUpdate,
		presenceSubscribe,
		profilePictureUrl,
		fetchBlocklist,
		fetchStatus,
		fetchDisappearingDuration,
		updateProfilePicture,
		removeProfilePicture,
		updateProfileStatus,
		updateProfileName,
		fetchContactProfiles,
		getMyUsername,
		setMyUsername,
		deleteMyUsername,
		checkUsernameAvailability,
		setMyUsernameKey,
		getUserByUsername,
		updateBlockStatus,
		updateDisableLinkPreviewsPrivacy,
		updateCallPrivacy,
		updateMessagesPrivacy,
		updateLastSeenPrivacy,
		updateOnlinePrivacy,
		updateProfilePicturePrivacy,
		updateStatusPrivacy,
		updateReadReceiptsPrivacy,
		updateGroupsAddPrivacy,
		updateDefaultDisappearingMode,
		updatePrivacySetting,
		fetchPrivacyList,
		updatePrivacyList,
		fetchDefaultDisappearingMode,
		getBusinessProfile,
		resyncAppState,
		chatModify,
		cleanDirtyBits,
		addOrEditContact,
		removeContact,
		addLabel,
		addChatLabel,
		removeChatLabel,
		addMessageLabel,
		removeMessageLabel,
		star,
		addOrEditQuickReply,
		removeQuickReply
	}
}
