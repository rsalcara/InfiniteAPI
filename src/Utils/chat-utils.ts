/* eslint-disable eqeqeq */
import { Boom } from '@hapi/boom'
import { proto } from '../../WAProto/index.js'
import type {
	BaileysEventEmitter,
	Chat,
	ChatModification,
	ChatMutation,
	ChatUpdate,
	Contact,
	InitialAppStateSyncOptions,
	LastMessageList,
	LTHashState,
	SyncdMessageRange,
	SyncdMessageRangeDelete,
	WAPatchCreate,
	WAPatchName
} from '../Types'
import type { LabelActionBody } from '../Types/Label'
import {
	type ChatLabelAssociation,
	LabelAssociationType,
	type MessageLabelAssociation
} from '../Types/LabelAssociation'
import {
	type BinaryNode,
	getBinaryNodeChild,
	getBinaryNodeChildren,
	isJidBroadcast,
	isJidGroup,
	isJidStatusBroadcast,
	isPnUser,
	jidNormalizedUser
} from '../WABinary'
import { aesDecrypt, aesEncrypt, hmacSign } from './crypto'
import { toNumber } from './generics'
import type { ILogger } from './logger'
import { LT_HASH_ANTI_TAMPERING } from './lt-hash'
import { downloadContentFromMessage } from './messages-media'
import { emitSyncActionResults, processContactAction } from './sync-action-utils'
import { parseSyncdRangeJid } from './syncd-range-jid'
import { expandAppStateKeys } from './wasm-bridge'

type FetchAppStateSyncKey = (keyId: string) => Promise<proto.Message.IAppStateSyncKeyData | null | undefined>

export type ChatMutationMap = { [index: string]: ChatMutation }

/**
 * Raw wire-level fields for a single decoded app-state mutation, in addition
 * to the already-decoded `ChatMutation` — this is what a `sync.db`-style
 * persistence layer needs, since the real mobile schema stores
 * the record's index/value MACs verbatim rather than the friendly decoded
 * value. `index[0]` is always the action name, and for most actions
 * `index[1]` is the target chat jid — verified against
 * `chatModificationToAppPatch` below, which builds outgoing patches with
 * that convention (e.g. `['mute', jid]`, `['archive', jid]`,
 * `['pin_v1', jid]`). Not universal: label mutations put the jid at
 * index[2] instead, see the consumer in Socket/chats.ts for how that's
 * handled.
 */
export type RawSyncdMutation = {
	indexMac: Uint8Array
	valueMac: Uint8Array
	operation: proto.SyncdMutation.SyncdOperation
	mutation: ChatMutation
}

const mutationKeys = (keydata: Uint8Array) => {
	return expandAppStateKeys(keydata)
}

const generateMac = (
	operation: proto.SyncdMutation.SyncdOperation,
	data: Uint8Array,
	keyId: Uint8Array | string,
	key: Uint8Array
) => {
	const getKeyData = () => {
		let r: number
		switch (operation) {
			case proto.SyncdMutation.SyncdOperation.SET:
				r = 0x01
				break
			case proto.SyncdMutation.SyncdOperation.REMOVE:
				r = 0x02
				break
		}

		const buff = Buffer.from([r])
		return Buffer.concat([buff, Buffer.from(keyId as string, 'base64')])
	}

	const keyData = getKeyData()

	const last = Buffer.alloc(8) // 8 bytes
	last.set([keyData.length], last.length - 1)

	const total = Buffer.concat([keyData, data, last])
	const hmac = hmacSign(total, key, 'sha512')

	return hmac.slice(0, 32)
}

const to64BitNetworkOrder = (e: number) => {
	const buff = Buffer.alloc(8)
	buff.writeUint32BE(e, 4)
	return buff
}

type Mac = { indexMac: Uint8Array; valueMac: Uint8Array; operation: proto.SyncdMutation.SyncdOperation }

export const makeLtHashGenerator = ({ indexValueMap, hash }: Pick<LTHashState, 'hash' | 'indexValueMap'>) => {
	indexValueMap = { ...indexValueMap }
	const addBuffs: Uint8Array[] = []
	const subBuffs: Uint8Array[] = []

	return {
		mix: ({ indexMac, valueMac, operation }: Mac) => {
			const indexMacBase64 = Buffer.from(indexMac).toString('base64')
			const prevOp = indexValueMap[indexMacBase64]
			if (operation === proto.SyncdMutation.SyncdOperation.REMOVE) {
				if (!prevOp) {
					// WA Web does not throw here — it logs a warning and skips the subtract.
					// The missing REMOVE will cause an LTHash mismatch, which is handled
					// by the MAC validation layer (snapshot recovery or retry).
					return
				}

				// remove from index value mac, since this mutation is erased
				delete indexValueMap[indexMacBase64]
			} else {
				addBuffs.push(new Uint8Array(valueMac))
				// add this index into the history map
				indexValueMap[indexMacBase64] = { valueMac }
			}

			if (prevOp) {
				subBuffs.push(new Uint8Array(prevOp.valueMac))
			}
		},
		finish: () => {
			const result = LT_HASH_ANTI_TAMPERING().subtractThenAdd(new Uint8Array(hash), addBuffs, subBuffs)

			return {
				hash: Buffer.from(result),
				indexValueMap
			}
		}
	}
}

const generateSnapshotMac = (lthash: Uint8Array, version: number, name: WAPatchName, key: Uint8Array) => {
	const total = Buffer.concat([lthash, to64BitNetworkOrder(version), Buffer.from(name, 'utf-8')])
	return hmacSign(total, key, 'sha256')
}

const generatePatchMac = (
	snapshotMac: Uint8Array,
	valueMacs: Uint8Array[],
	version: number,
	type: WAPatchName,
	key: Uint8Array
) => {
	const total = Buffer.concat([snapshotMac, ...valueMacs, to64BitNetworkOrder(version), Buffer.from(type, 'utf-8')])
	return hmacSign(total, key)
}

export const newLTHashState = (): LTHashState => ({ version: 0, hash: Buffer.alloc(128), indexValueMap: {} })

export const ensureLTHashStateVersion = (state: LTHashState): LTHashState => {
	if (typeof state.version !== 'number' || isNaN(state.version)) {
		state.version = 0
	}

	return state
}

export const MAX_SYNC_ATTEMPTS = 2

/**
 * Check if an error is a missing app state sync key.
 * WA Web treats these as "Blocked" (waits for key arrival), not fatal.
 * In Baileys we retry with a snapshot which may use a different key.
 */
export const isMissingKeyError = (error: unknown): boolean => {
	return (error as { data?: { isMissingKey?: unknown } } | null | undefined)?.data?.isMissingKey === true
}

/**
 * Determines if an app state sync error is unrecoverable.
 * TypeError indicates a WASM crash; otherwise we give up after MAX_SYNC_ATTEMPTS.
 * Missing keys are NOT checked here — they are handled separately as "Blocked".
 */
export const isAppStateSyncIrrecoverable = (error: unknown, attempts: number): boolean => {
	return attempts >= MAX_SYNC_ATTEMPTS || (error as { name?: unknown } | null | undefined)?.name === 'TypeError'
}

/**
 * Encodes one or more mutations of a collection as a single patch. The app puts
 * a mutation per message in one patch (starring several messages), so the
 * server applies them all or none.
 */
export const encodeSyncdPatch = async (
	patchCreate: WAPatchCreate | WAPatchCreate[],
	myAppStateKeyId: string,
	state: LTHashState,
	getAppStateSyncKey: FetchAppStateSyncKey
) => {
	const creates = Array.isArray(patchCreate) ? patchCreate : [patchCreate]
	const type = creates[0]?.type
	if (!type || creates.some(create => create.type !== type)) {
		throw new Boom('A patch carries mutations of a single collection', { statusCode: 400 })
	}

	const key = !!myAppStateKeyId ? await getAppStateSyncKey(myAppStateKeyId) : undefined
	if (!key) {
		throw new Boom(`myAppStateKey ("${myAppStateKeyId}") not present`, {
			data: { isMissingKey: true, keyId: myAppStateKeyId }
		})
	}

	const encKeyId = Buffer.from(myAppStateKeyId, 'base64')

	state = { ...state, indexValueMap: { ...state.indexValueMap } }

	const keyData = key.keyData
	if (!keyData) {
		throw new Boom('Missing keyData for encoding', { statusCode: 500 })
	}

	const keyValue = mutationKeys(keyData)

	// update LT hash
	const generator = makeLtHashGenerator(state)
	const encodedMutations = creates.map(({ index, syncAction, apiVersion, operation }) => {
		const indexBuffer = Buffer.from(JSON.stringify(index))
		const dataProto = proto.SyncActionData.fromObject({
			index: indexBuffer,
			value: syncAction,
			padding: new Uint8Array(0),
			version: apiVersion
		})
		const encoded = proto.SyncActionData.encode(dataProto).finish()

		const encValue = aesEncrypt(encoded, keyValue.valueEncryptionKey)
		const valueMac = generateMac(operation, encValue, encKeyId, keyValue.valueMacKey)
		const indexMac = hmacSign(indexBuffer, keyValue.indexKey)

		generator.mix({ indexMac, valueMac, operation })

		const mutation: proto.ISyncdMutation = {
			operation: operation,
			record: {
				index: {
					blob: indexMac
				},
				value: {
					blob: Buffer.concat([encValue, valueMac])
				},
				keyId: { id: encKeyId }
			}
		}
		return { indexMac, valueMac, mutation }
	})
	Object.assign(state, generator.finish())

	state.version += 1

	const snapshotMac = generateSnapshotMac(state.hash, state.version, type, keyValue.snapshotMacKey)

	const patch: proto.ISyncdPatch = {
		patchMac: generatePatchMac(
			snapshotMac,
			encodedMutations.map(({ valueMac }) => valueMac),
			state.version,
			type,
			keyValue.patchMacKey
		),
		snapshotMac: snapshotMac,
		keyId: { id: encKeyId },
		mutations: encodedMutations.map(({ mutation }) => mutation)
	}

	for (const { indexMac, valueMac } of encodedMutations) {
		const base64Index = indexMac.toString('base64')
		state.indexValueMap[base64Index] = { valueMac }
	}

	return { patch, state }
}

export const decodeSyncdMutations = async (
	msgMutations: (proto.ISyncdMutation | proto.ISyncdRecord)[],
	initialState: LTHashState,
	getAppStateSyncKey: FetchAppStateSyncKey,
	onMutation: (mutation: ChatMutation) => void,
	validateMacs: boolean,
	onRawMutation?: (raw: RawSyncdMutation) => void
) => {
	const ltGenerator = makeLtHashGenerator(initialState)
	// indexKey used to HMAC sign record.index.blob
	// valueEncryptionKey used to AES-256-CBC encrypt record.value.blob[0:-32]
	// the remaining record.value.blob[0:-32] is the mac, it the HMAC sign of key.keyId + decoded proto data + length of bytes in keyId
	for (const msgMutation of msgMutations) {
		// if it's a syncdmutation, get the operation property
		// otherwise, if it's only a record -- it'll be a SET mutation
		const operation = 'operation' in msgMutation ? msgMutation.operation : proto.SyncdMutation.SyncdOperation.SET

		if (operation == null) {
			throw new Boom('Missing operation in mutation', { statusCode: 500 })
		}

		const record =
			'record' in msgMutation && !!msgMutation.record ? msgMutation.record : (msgMutation as proto.ISyncdRecord)

		const keyIdBuf = record.keyId?.id
		if (!keyIdBuf) {
			throw new Boom('Missing keyId in record', { statusCode: 500 })
		}

		const recordBlob = record.value?.blob
		if (!recordBlob) {
			throw new Boom('Missing record blob', { statusCode: 500 })
		}

		const indexBlob = record.index?.blob
		if (!indexBlob) {
			throw new Boom('Missing index blob in record', { statusCode: 500 })
		}

		// Let getKey() errors propagate normally. The two expected throws are:
		//   1. `isMissingKey: true` — orchestrator parks the collection (Blocked)
		//      and retries when APP_STATE_SYNC_KEY_SHARE arrives.
		//   2. Anything else (auth-store I/O, malformed keyData) — must NOT be
		//      silently swallowed as record corruption; the orchestrator's
		//      MAX_SYNC_ATTEMPTS + reset-to-null path handles persistent failures.
		const key = await getKey(keyIdBuf)

		const content = Buffer.from(recordBlob)
		const encContent = content.slice(0, -32)
		const ogValueMac = content.slice(-32)
		if (validateMacs) {
			const contentHmac = generateMac(operation, encContent, keyIdBuf, key.valueMacKey)
			if (Buffer.compare(contentHmac, ogValueMac) !== 0) {
				// HMAC verification failed — skip this record instead of aborting
				continue
			}
		}

		let result: Buffer
		try {
			result = aesDecrypt(encContent, key.valueEncryptionKey)
		} catch (err) {
			// AES decrypt failed. Skipping is only safe when validateMacs is on:
			// the outer LTHash MAC verify (decodeSyncdSnapshot / decodePatches)
			// will then catch the aggregate divergence and trigger orchestrator
			// recovery. With validateMacs=false (InfiniteAPI default), no outer
			// verify runs — silently skipping would persist a divergent state
			// that cannot be recovered, so rethrow.
			if (!validateMacs) throw err
			continue
		}

		const syncAction = proto.SyncActionData.decode(result)

		const syncActionIndex = syncAction.index
		if (!syncActionIndex) {
			throw new Boom('Missing index in sync action data', { statusCode: 500 })
		}

		if (validateMacs) {
			const hmac = hmacSign(syncActionIndex, key.indexKey)
			if (Buffer.compare(hmac, indexBlob) !== 0) {
				throw new Boom('HMAC index verification failed')
			}
		}

		const indexStr = Buffer.from(syncActionIndex).toString()
		const mutation: ChatMutation = { syncAction, index: JSON.parse(indexStr), operation }
		onMutation(mutation)
		onRawMutation?.({ indexMac: indexBlob, valueMac: ogValueMac, operation, mutation })

		ltGenerator.mix({
			indexMac: indexBlob,
			valueMac: ogValueMac,
			operation: operation
		})
	}

	return ltGenerator.finish()

	async function getKey(keyId: Uint8Array) {
		const base64Key = Buffer.from(keyId).toString('base64')
		const keyEnc = await getAppStateSyncKey(base64Key)
		if (!keyEnc) {
			throw new Boom(`failed to find key "${base64Key}" to decode mutation`, {
				data: { isMissingKey: true, keyId: base64Key, msgMutations }
			})
		}

		const keyData = keyEnc.keyData
		if (!keyData) {
			throw new Boom('Missing keyData in app state sync key', { statusCode: 500 })
		}

		return mutationKeys(keyData)
	}
}

export const decodeSyncdPatch = async (
	msg: proto.ISyncdPatch,
	name: WAPatchName,
	initialState: LTHashState,
	getAppStateSyncKey: FetchAppStateSyncKey,
	onMutation: (mutation: ChatMutation) => void,
	validateMacs: boolean,
	onRawMutation?: (raw: RawSyncdMutation) => void
) => {
	if (validateMacs) {
		const msgKeyId = msg.keyId?.id
		if (!msgKeyId) {
			throw new Boom('Missing keyId in patch message', { statusCode: 500 })
		}

		const base64Key = Buffer.from(msgKeyId).toString('base64')
		const mainKeyObj = await getAppStateSyncKey(base64Key)
		if (!mainKeyObj) {
			throw new Boom(`failed to find key "${base64Key}" to decode patch`, {
				data: { isMissingKey: true, keyId: base64Key, msg }
			})
		}

		const mainKeyData = mainKeyObj.keyData
		if (!mainKeyData) {
			throw new Boom('Missing keyData in main key object', { statusCode: 500 })
		}

		const mainKey = mutationKeys(mainKeyData)

		const msgMutations = msg.mutations
		if (!msgMutations) {
			throw new Boom('Missing mutations in patch message', { statusCode: 500 })
		}

		const mutationmacs = msgMutations.map(mutation => {
			const mutBlob = mutation.record?.value?.blob
			if (!mutBlob) {
				throw new Boom('Missing blob in mutation record', { statusCode: 500 })
			}

			return mutBlob.slice(-32)
		})

		const msgSnapshotMac = msg.snapshotMac
		if (!msgSnapshotMac) {
			throw new Boom('Missing snapshotMac in patch message', { statusCode: 500 })
		}

		const msgVersion = msg.version?.version

		if (msgVersion == null) {
			throw new Boom('Missing version in patch message', { statusCode: 500 })
		}

		const msgPatchMac = msg.patchMac
		if (!msgPatchMac) {
			throw new Boom('Missing patchMac in patch message', { statusCode: 500 })
		}

		const patchMac = generatePatchMac(msgSnapshotMac, mutationmacs, toNumber(msgVersion), name, mainKey.patchMacKey)
		if (Buffer.compare(patchMac, msgPatchMac) !== 0) {
			throw new Boom('Invalid patch mac')
		}
	}

	const patchMutations = msg.mutations
	if (!patchMutations) {
		throw new Boom('Missing mutations in patch message', { statusCode: 500 })
	}

	const result = await decodeSyncdMutations(
		patchMutations,
		initialState,
		getAppStateSyncKey,
		onMutation,
		validateMacs,
		onRawMutation
	)
	return result
}

export const extractSyncdPatches = async (result: BinaryNode, options: RequestInit) => {
	const syncNode = getBinaryNodeChild(result, 'sync')
	const collectionNodes = getBinaryNodeChildren(syncNode, 'collection')

	const final = {} as {
		[T in WAPatchName]: { patches: proto.ISyncdPatch[]; hasMorePatches: boolean; snapshot?: proto.ISyncdSnapshot }
	}
	await Promise.all(
		collectionNodes.map(async collectionNode => {
			const patchesNode = getBinaryNodeChild(collectionNode, 'patches')

			const patches = getBinaryNodeChildren(patchesNode || collectionNode, 'patch')
			const snapshotNode = getBinaryNodeChild(collectionNode, 'snapshot')

			const syncds: proto.ISyncdPatch[] = []
			const name = collectionNode.attrs.name as WAPatchName

			const hasMorePatches = collectionNode.attrs.has_more_patches === 'true'

			let snapshot: proto.ISyncdSnapshot | undefined = undefined
			if (snapshotNode && !!snapshotNode.content) {
				if (!Buffer.isBuffer(snapshotNode)) {
					snapshotNode.content = Buffer.from(Object.values(snapshotNode.content))
				}

				const blobRef = proto.ExternalBlobReference.decode(snapshotNode.content as Buffer)
				const data = await downloadExternalBlob(blobRef, options)
				snapshot = proto.SyncdSnapshot.decode(data)
			}

			for (let { content } of patches) {
				if (content) {
					if (!Buffer.isBuffer(content)) {
						content = Buffer.from(Object.values(content))
					}

					const syncd = proto.SyncdPatch.decode(content)
					if (!syncd.version) {
						syncd.version = { version: +(collectionNode.attrs.version ?? 0) + 1 }
					}

					syncds.push(syncd)
				}
			}

			final[name] = { patches: syncds, hasMorePatches, snapshot }
		})
	)

	return final
}

/**
 * Download an app-state external blob (sync attachment).
 *
 * PR #493 review P2-002 — note on `opts.host`:
 * The proto `IExternalBlobReference` carries the WhatsApp-CDN-signed `url`
 * field directly from the server (with `?ccb=&oh=&oe=&_nc_sid=` query
 * params). `downloadContentFromMessage` prefers that signed URL verbatim
 * (post-P1-001 fix), so the per-socket `mediaHost` has NO effect on this
 * code path. Intentionally not threading `opts.host` here — it would be
 * dead code: the URL branch is always selected for app-state blobs.
 */
export const downloadExternalBlob = async (blob: proto.IExternalBlobReference, options: RequestInit) => {
	const stream = await downloadContentFromMessage(blob, 'md-app-state', { options })
	const bufferArray: Buffer[] = []
	for await (const chunk of stream) {
		bufferArray.push(chunk)
	}

	return Buffer.concat(bufferArray)
}

export const downloadExternalPatch = async (blob: proto.IExternalBlobReference, options: RequestInit) => {
	const buffer = await downloadExternalBlob(blob, options)
	const syncData = proto.SyncdMutations.decode(buffer)
	return syncData
}

export const decodeSyncdSnapshot = async (
	name: WAPatchName,
	snapshot: proto.ISyncdSnapshot,
	getAppStateSyncKey: FetchAppStateSyncKey,
	minimumVersionNumber: number | undefined,
	validateMacs = true,
	onRawMutation?: (raw: RawSyncdMutation & { version: number }) => void
) => {
	const newState = newLTHashState()

	const snapshotVersion = snapshot.version?.version

	if (snapshotVersion == null) {
		throw new Boom('Missing version in snapshot', { statusCode: 500 })
	}

	newState.version = toNumber(snapshotVersion)

	const mutationMap: ChatMutationMap = {}
	const pendingRawMutations: Array<RawSyncdMutation & { version: number }> = []
	const areMutationsRequired = typeof minimumVersionNumber === 'undefined' || newState.version > minimumVersionNumber

	const snapshotRecords = snapshot.records
	if (!snapshotRecords) {
		throw new Boom('Missing records in snapshot', { statusCode: 500 })
	}

	const { hash, indexValueMap } = await decodeSyncdMutations(
		snapshotRecords,
		newState,
		getAppStateSyncKey,
		areMutationsRequired
			? mutation => {
					const index = mutation.syncAction.index?.toString()
					mutationMap[index!] = mutation
				}
			: () => {},
		validateMacs,
		// Persisted regardless of `areMutationsRequired` — that flag only gates
		// the in-memory diff used for THIS sync's immediate event emission, not
		// whether a sync.db mirror should see the mutation at all.
		onRawMutation ? raw => pendingRawMutations.push({ ...raw, version: newState.version }) : undefined
	)
	newState.hash = hash
	newState.indexValueMap = indexValueMap

	if (validateMacs) {
		const snapKeyId = snapshot.keyId?.id
		if (!snapKeyId) {
			throw new Boom('Missing keyId in snapshot', { statusCode: 500 })
		}

		const base64Key = Buffer.from(snapKeyId).toString('base64')
		const keyEnc = await getAppStateSyncKey(base64Key)
		if (!keyEnc) {
			throw new Boom(`failed to find key "${base64Key}" to decode mutation`, {
				data: { isMissingKey: true, keyId: base64Key }
			})
		}

		const snapKeyData = keyEnc.keyData
		if (!snapKeyData) {
			throw new Boom('Missing keyData in snapshot key', { statusCode: 500 })
		}

		const result = mutationKeys(snapKeyData)
		const computedSnapshotMac = generateSnapshotMac(newState.hash, newState.version, name, result.snapshotMacKey)

		const snapshotMac = snapshot.mac
		if (!snapshotMac) {
			throw new Boom('Missing mac in snapshot', { statusCode: 500 })
		}

		if (Buffer.compare(snapshotMac, computedSnapshotMac) !== 0) {
			// Throw so the resyncAppState orchestrator catches this, treats it as
			// `isAppStateSyncIrrecoverable` (after MAX_SYNC_ATTEMPTS), and either
			// forces a fresh snapshot retry or resets the persisted version to
			// null. Returning partial state with a diverged hash would silently
			// persist an unverifiable high-water mark and break subsequent patches.
			throw new Boom(`failed to verify LTHash at ${newState.version} of ${name} from snapshot`)
		}
	}

	// A mutation-level MAC is not enough to trust the snapshot as a whole.
	// Publish raw rows only after the aggregate LTHash MAC has succeeded, so a
	// rejected snapshot can never leave durable sync.db rows behind.
	if (onRawMutation) {
		for (const raw of pendingRawMutations) onRawMutation(raw)
	}

	return {
		state: newState,
		mutationMap
	}
}

export const decodePatches = async (
	name: WAPatchName,
	syncds: proto.ISyncdPatch[],
	initial: LTHashState,
	getAppStateSyncKey: FetchAppStateSyncKey,
	options: RequestInit,
	minimumVersionNumber?: number,
	logger?: ILogger,
	validateMacs = true,
	onRawMutation?: (raw: RawSyncdMutation & { version: number }) => void
) => {
	const newState: LTHashState = {
		...initial,
		indexValueMap: { ...initial.indexValueMap }
	}

	const mutationMap: ChatMutationMap = {}

	for (const syncd of syncds) {
		const { version, keyId, snapshotMac } = syncd
		if (syncd.externalMutations) {
			logger?.trace({ name, version }, 'downloading external patch')
			const ref = await downloadExternalPatch(syncd.externalMutations, options)
			logger?.debug({ name, version, mutations: ref.mutations.length }, 'downloaded external patch')
			syncd.mutations?.push(...ref.mutations)
		}

		const ver = version?.version
		if (ver == null) {
			throw new Boom('Missing version in patch', { statusCode: 500 })
		}

		const patchVersion = toNumber(ver)
		const pendingRawMutations: Array<RawSyncdMutation & { version: number }> = []

		newState.version = patchVersion
		const shouldMutate = typeof minimumVersionNumber === 'undefined' || patchVersion > minimumVersionNumber

		// Let decodeSyncdPatch errors propagate. The outer resyncAppState
		// orchestrator (Socket/chats.ts) catches them and routes to:
		//   - isMissingKeyError → forceSnapshot retry (or Blocked after MAX attempts)
		//   - isAppStateSyncIrrecoverable → reset version to null + give up
		//   - else → forceSnapshot retry
		// Soft-failing here would advance newState.version and persist a state
		// the orchestrator never gets to retry from.
		const decodeResult = await decodeSyncdPatch(
			syncd,
			name,
			newState,
			getAppStateSyncKey,
			shouldMutate
				? mutation => {
						const index = mutation.syncAction.index?.toString()
						mutationMap[index!] = mutation
					}
				: () => {},
			validateMacs,
			onRawMutation ? raw => pendingRawMutations.push({ ...raw, version: patchVersion }) : undefined
		)

		newState.hash = decodeResult.hash
		newState.indexValueMap = decodeResult.indexValueMap

		if (validateMacs) {
			const patchKeyId = keyId?.id
			if (!patchKeyId) {
				throw new Boom('Missing keyId in patch', { statusCode: 500 })
			}

			const base64Key = Buffer.from(patchKeyId).toString('base64')
			const keyEnc = await getAppStateSyncKey(base64Key)
			if (!keyEnc) {
				throw new Boom(`failed to find key "${base64Key}" to decode mutation`, {
					data: { isMissingKey: true, keyId: base64Key }
				})
			}

			const patchKeyData = keyEnc.keyData
			if (!patchKeyData) {
				throw new Boom('Missing keyData in patch key', { statusCode: 500 })
			}

			const result = mutationKeys(patchKeyData)
			const computedSnapshotMac = generateSnapshotMac(newState.hash, newState.version, name, result.snapshotMacKey)

			if (!snapshotMac) {
				throw new Boom('Missing snapshotMac in patch', { statusCode: 500 })
			}

			if (Buffer.compare(snapshotMac, computedSnapshotMac) !== 0) {
				// Same rationale as the snapshot MAC verify above — throw so the
				// orchestrator triggers forceSnapshot retry instead of persisting
				// a known-divergent hash.
				throw new Boom(`failed to verify LTHash at ${newState.version} of ${name}`)
			}
		}

		// Do not persist a partially authenticated patch. Flush only after its
		// aggregate snapshot MAC is accepted (or immediately when validation is
		// explicitly disabled by the caller).
		if (onRawMutation) {
			for (const raw of pendingRawMutations) onRawMutation(raw)
		}

		// clear memory used up by the mutations
		syncd.mutations = []
	}

	return { state: newState, mutationMap }
}

/**
 * The sender a message mutation names in its index (star, delete for me): the
 * participant of a group, broadcast or status message from someone else, or
 * "0" (`X/C16860oH.java:421-437`).
 */
const appStateMessageParticipant = (jid: string, key: { fromMe?: boolean | null; participant?: string | null }) =>
	!key.fromMe && key.participant && (isJidGroup(jid) || isJidBroadcast(jid) || isJidStatusBroadcast(jid))
		? key.participant
		: '0'

/**
 * A label edit carries the label's whole state, as the app writes it
 * (`X/FH7.java:54-102`): the phone stores what it gets, so a missing name or
 * color would be saved empty. A deleted label goes with `deleted` and
 * `isActive: false` (`X/FH8.java:5-6`).
 */
const labelEditActionOf = (label: LabelActionBody): proto.SyncActionValue.ILabelEditAction => {
	if (!/^\d+$/.test(String(label.id)) || Number(label.id) <= 0) {
		throw new Boom(`Label id must be a positive number: ${label.id}`, { statusCode: 400 })
	}

	const deleted = !!label.deleted
	if (!deleted && !label.name?.trim()) {
		throw new Boom('A label edit carries its whole state: name is required', { statusCode: 400 })
	}

	const color = deleted ? 0 : (label.color ?? 0)
	if (!Number.isInteger(color) || color < 0 || color > 19) {
		throw new Boom(`Label color must be 0 to 19: ${label.color}`, { statusCode: 400 })
	}

	return {
		name: label.name?.trim() ?? '',
		color,
		...(label.predefinedId ? { predefinedId: label.predefinedId } : {}),
		orderIndex: label.orderIndex ?? Number(label.id),
		deleted,
		type: label.predefinedId
			? proto.SyncActionValue.LabelEditAction.ListType.PREDEFINED
			: proto.SyncActionValue.LabelEditAction.ListType.CUSTOM,
		isActive: deleted ? false : (label.isActive ?? true),
		isImmutable: false,
		muteEndTimeMs: 0
	}
}

export const chatModificationToAppPatch = (mod: ChatModification, jid: string) => {
	const OP = proto.SyncdMutation.SyncdOperation
	const getMessageRange = (lastMessages: LastMessageList) => {
		let messageRange: proto.SyncActionValue.ISyncActionMessageRange
		if (Array.isArray(lastMessages)) {
			const lastMsg = lastMessages[lastMessages.length - 1]
			messageRange = {
				lastMessageTimestamp: lastMsg?.messageTimestamp,
				messages: lastMessages?.length
					? lastMessages.map(m => {
							if (!m.key?.id || !m.key?.remoteJid) {
								throw new Boom('Incomplete key', { statusCode: 400, data: m })
							}

							if (isJidGroup(m.key.remoteJid) && !m.key.fromMe && !m.key.participant) {
								throw new Boom('Expected not from me message to have participant', { statusCode: 400, data: m })
							}

							if (!m.messageTimestamp || !toNumber(m.messageTimestamp)) {
								throw new Boom('Missing timestamp in last message list', { statusCode: 400, data: m })
							}

							if (m.key.participant) {
								m.key.participant = jidNormalizedUser(m.key.participant)
							}

							return m
						})
					: undefined
			}
		} else {
			messageRange = lastMessages
		}

		return messageRange
	}

	let patch: WAPatchCreate
	if ('mute' in mod) {
		patch = {
			syncAction: {
				muteAction: {
					muted: !!mod.mute,
					muteEndTimestamp: mod.mute || undefined
				}
			},
			index: ['mute', jid],
			type: 'regular_high',
			apiVersion: 2,
			operation: OP.SET
		}
	} else if ('archive' in mod) {
		patch = {
			syncAction: {
				archiveChatAction: {
					archived: !!mod.archive,
					messageRange: getMessageRange(mod.lastMessages)
				}
			},
			index: ['archive', jid],
			type: 'regular_low',
			apiVersion: 3,
			operation: OP.SET
		}
	} else if ('markRead' in mod) {
		patch = {
			syncAction: {
				markChatAsReadAction: {
					read: mod.markRead,
					messageRange: getMessageRange(mod.lastMessages)
				}
			},
			index: ['markChatAsRead', jid],
			type: 'regular_low',
			apiVersion: 3,
			operation: OP.SET
		}
	} else if ('deleteForMe' in mod) {
		const { timestamp, key, deleteMedia } = mod.deleteForMe
		patch = {
			syncAction: {
				deleteMessageForMeAction: {
					deleteMedia,
					messageTimestamp: timestamp
				}
			},
			index: ['deleteMessageForMe', jid, key.id!, key.fromMe ? '1' : '0', appStateMessageParticipant(jid, key)],
			type: 'regular_high',
			apiVersion: 3,
			operation: OP.SET
		}
	} else if ('clear' in mod) {
		patch = {
			syncAction: {
				clearChatAction: {
					messageRange: getMessageRange(mod.lastMessages)
				}
			},
			index: ['clearChat', jid, '1' /*the option here is 0 when keep starred messages is enabled*/, '0'],
			type: 'regular_high',
			apiVersion: 6,
			operation: OP.SET
		}
	} else if ('pin' in mod) {
		patch = {
			syncAction: {
				pinAction: {
					pinned: !!mod.pin
				}
			},
			index: ['pin_v1', jid],
			type: 'regular_low',
			apiVersion: 5,
			operation: OP.SET
		}
	} else if ('contact' in mod) {
		// A removal carries only the timestamp, as the app sends it (`X/C190048Uv.java:29-92`).
		patch = {
			syncAction: mod.contact ? { contactAction: mod.contact } : {},
			index: ['contact', jid],
			type: 'critical_unblock_low',
			apiVersion: 2,
			operation: mod.contact ? OP.SET : OP.REMOVE
		}
	} else if ('disableLinkPreviews' in mod) {
		patch = {
			syncAction: {
				privacySettingDisableLinkPreviewsAction: mod.disableLinkPreviews || {}
			},
			index: ['setting_disableLinkPreviews'],
			type: 'regular',
			apiVersion: 8,
			operation: OP.SET
		}
	} else if ('star' in mod) {
		const key = mod.star.messages[0]
		if (!key) {
			throw new Boom('Missing star message key', { statusCode: 400 })
		}

		// The app's star: `regular_high`, the sender in the index for group, broadcast
		// and status messages (`X/C28481ChA.java`, `X/AbstractC32335ELq.java:12-21`).
		patch = {
			syncAction: {
				starAction: {
					starred: !!mod.star.star
				}
			},
			index: ['star', jid, key.id, key.fromMe ? '1' : '0', appStateMessageParticipant(jid, key)],
			type: 'regular_high',
			apiVersion: 2,
			operation: OP.SET
		}
	} else if ('delete' in mod) {
		patch = {
			syncAction: {
				deleteChatAction: {
					messageRange: getMessageRange(mod.lastMessages)
				}
			},
			index: ['deleteChat', jid, '1'],
			type: 'regular_high',
			apiVersion: 6,
			operation: OP.SET
		}
	} else if ('pushNameSetting' in mod) {
		patch = {
			syncAction: {
				pushNameSetting: {
					name: mod.pushNameSetting
				}
			},
			index: ['setting_pushName'],
			type: 'critical_block',
			apiVersion: 1,
			operation: OP.SET
		}
	} else if ('quickReply' in mod) {
		const reply = mod.quickReply
		// The reply's integer id: the phone ignores one that is not a 32-bit integer
		// (`X/AbstractC34734FIc`).
		const id = reply.id || reply.timestamp || String(Math.floor(Date.now() / 1000))
		if (!/^\d+$/.test(id) || Number(id) < 1 || Number(id) > 2147483647) {
			throw new Boom(`Quick reply id must be a positive 32-bit integer: ${id}`, { statusCode: 400 })
		}

		// As the app builds it (`X/G6X.A03`): deleted and count always; message, shortcut,
		// keywords and label ids only when there are any. A removal carries deleted and
		// count only (`X/C39134HFm.ADF`).
		patch = {
			syncAction: {
				quickReplyAction: reply.deleted
					? { deleted: true, count: 0 }
					: {
							deleted: false,
							count: reply.count ?? 0,
							...(reply.message !== undefined && reply.message !== null ? { message: reply.message } : {}),
							...(reply.shortcut !== undefined && reply.shortcut !== null ? { shortcut: reply.shortcut } : {}),
							...(reply.keywords?.length ? { keywords: reply.keywords } : {}),
							...(reply.associatedLabelIds?.length ? { associatedLabelIds: reply.associatedLabelIds } : {})
						}
			},
			index: ['quick_reply', id],
			type: 'regular',
			apiVersion: 2,
			operation: OP.SET
		}
	} else if ('addLabel' in mod) {
		patch = {
			syncAction: {
				labelEditAction: labelEditActionOf(mod.addLabel)
			},
			index: ['label_edit', mod.addLabel.id],
			type: 'regular',
			apiVersion: 3,
			operation: OP.SET
		}
	} else if ('addChatLabel' in mod) {
		patch = {
			syncAction: {
				labelAssociationAction: {
					labeled: true
				}
			},
			index: [LabelAssociationType.Chat, mod.addChatLabel.labelId, jid],
			type: 'regular',
			apiVersion: 3,
			operation: OP.SET
		}
	} else if ('removeChatLabel' in mod) {
		patch = {
			syncAction: {
				labelAssociationAction: {
					labeled: false
				}
			},
			index: [LabelAssociationType.Chat, mod.removeChatLabel.labelId, jid],
			type: 'regular',
			apiVersion: 3,
			operation: OP.SET
		}
	} else if ('addMessageLabel' in mod) {
		patch = {
			syncAction: {
				labelAssociationAction: {
					labeled: true
				}
			},
			index: [LabelAssociationType.Message, mod.addMessageLabel.labelId, jid, mod.addMessageLabel.messageId, '0', '0'],
			type: 'regular',
			apiVersion: 3,
			operation: OP.SET
		}
	} else if ('removeMessageLabel' in mod) {
		patch = {
			syncAction: {
				labelAssociationAction: {
					labeled: false
				}
			},
			index: [
				LabelAssociationType.Message,
				mod.removeMessageLabel.labelId,
				jid,
				mod.removeMessageLabel.messageId,
				'0',
				'0'
			],
			type: 'regular',
			apiVersion: 3,
			operation: OP.SET
		}
	} else {
		throw new Boom('not supported')
	}

	patch.syncAction.timestamp = Date.now()

	return patch
}

/** Why the app's SyncdMessageRange parser would refuse a range (the EHZ code it throws). */
export type SyncdMessageRangeRejection =
	| 'missing-range' // EHZ(1)
	| 'system-not-after-last' // EHZ(2)
	| 'too-many-messages' // EHZ(5)
	| 'message-without-key' // EHZ(6)
	| 'key-without-remote-jid' // EHZ(7)
	| 'key-without-from-me' // EHZ(8)
	| 'key-without-id' // EHZ(9)
	| 'key-invalid-remote-jid' // EHZ(10)
	| 'group-key-without-participant' // EHZ(11)
	| 'invalid-chat-jid' // the mutation index jid itself does not parse

/** The app keeps at most this many timestamped keys in one range (F0D.java:126-129). */
const SYNCD_MESSAGE_RANGE_MAX_KEYS = 1000

/** Parse at the destructive-event boundary, including concrete constructor validation. */
export const isSyncdRangeChatJid = (jid: string | null | undefined): jid is string => !!parseSyncdRangeJid(jid)

/**
 * Validates a SyncActionMessageRange the way W4B 2.26.27.83 parses it
 * (SyncdMessageRange, `F0D.A02`, F0D.java:67-130; Messenger 2.26.36.72
 * X/C29349Ctm.java:67-129), without converting units:
 * - no range → rejected (:68-70);
 * - both watermarks set and lastSystem <= last → rejected (:75-77);
 * - every key needs remoteJid, fromMe and id, a parseable jid, and a user-jid
 *   participant when it is someone else's group message (:81-118); an invalid
 *   participant elsewhere becomes null, as UserJid.Companion.A02 returns null;
 * - keys go into two sets, with and without timestamp, whose equality ignores the
 *   timestamp (M36 X/C28708Chu.java:16-27): a repeated key keeps its first entry;
 * - more than 1000 distinct keys with a timestamp → rejected (:126-129).
 */
export const parseSyncdMessageRange = (
	range: proto.SyncActionValue.ISyncActionMessageRange | null | undefined
): { range: SyncdMessageRange } | { rejected: SyncdMessageRangeRejection } => {
	if (!range) return { rejected: 'missing-range' }

	const hasLast = range.lastMessageTimestamp != null
	const hasLastSystem = range.lastSystemMessageTimestamp != null
	const lastMessageTimestamp = hasLast ? toNumber(range.lastMessageTimestamp) : undefined
	const lastSystemMessageTimestamp = hasLastSystem ? toNumber(range.lastSystemMessageTimestamp) : undefined
	if (hasLast && hasLastSystem && lastSystemMessageTimestamp! <= lastMessageTimestamp!) {
		return { rejected: 'system-not-after-last' }
	}

	const messages: SyncdMessageRange['messages'] = []
	const seen = { timed: new Set<string>(), untimed: new Set<string>() }
	for (const entry of range.messages ?? []) {
		const key = entry.key
		if (!key) return { rejected: 'message-without-key' }
		if (key.fromMe == null) return { rejected: 'key-without-from-me' }
		if (key.id == null) return { rejected: 'key-without-id' }
		if (key.remoteJid == null) return { rejected: 'key-without-remote-jid' }
		const chat = parseSyncdRangeJid(key.remoteJid)
		if (!chat) return { rejected: 'key-invalid-remote-jid' }
		const participantJid = parseSyncdRangeJid(key.participant)
		const participant = participantJid?.isUser ? key.participant! : null
		if (chat.isGroup && !key.fromMe && !participant) {
			return { rejected: 'group-key-without-participant' }
		}

		const timestamp = entry.timestamp != null ? toNumber(entry.timestamp) : 0
		const set = timestamp === 0 ? seen.untimed : seen.timed
		const identity = JSON.stringify([
			key.fromMe,
			key.id,
			chat.identity,
			participantJid?.isUser ? participantJid.identity : null
		])
		if (set.has(identity)) continue
		set.add(identity)
		messages.push({
			key: {
				remoteJid: key.remoteJid,
				fromMe: key.fromMe,
				id: key.id,
				...(participant ? { participant } : {})
			},
			timestamp
		})
	}

	const timestamped = seen.timed.size

	if (timestamped > SYNCD_MESSAGE_RANGE_MAX_KEYS) return { rejected: 'too-many-messages' }

	return {
		range: {
			...(lastMessageTimestamp !== undefined ? { lastMessageTimestamp } : {}),
			...(lastSystemMessageTimestamp !== undefined ? { lastSystemMessageTimestamp } : {}),
			messages
		}
	}
}

export const processSyncAction = (
	syncAction: ChatMutation,
	ev: BaileysEventEmitter,
	me: Contact,
	initialSyncOpts?: InitialAppStateSyncOptions,
	logger?: ILogger,
	// Optional chatsettings.db mirror. Only mute/pin are wired:
	// they're the only chat-level app-state actions here with a confirmed
	// column in the real schema (archive lives in msgstore.db's `chat` table,
	// out of scope). Never allowed to affect sync processing.
	chatSettingsBackend?: {
		setMuteEnd(jid: string, muteEnd: number | null): void
		setPinned(jid: string, pinned: boolean, pinnedTime: number | null): void
	},
	// Optional stickers.db mirror. `stickerAction`/
	// `removeRecentStickerAction` are the two sticker app-state actions with a
	// confirmed companion source + real-schema columns. Never affects sync
	// processing (structural type to avoid a circular import).
	stickersBackend?: {
		upsertStarred(s: {
			plaintextHash: string
			timestamp?: number | null
			url?: string | null
			encHash?: string | null
			directPath?: string | null
			mimetype?: string | null
			mediaKey?: string | null
			fileSize?: number | null
			width?: number | null
			height?: number | null
			hashOfImagePart?: string | null
			isLottie?: number | null
			isAvatar?: number | null
		}): void
		removeStarred(plaintextHash: string): boolean
		removeRecentByTs(lastStickerSentTs: number): boolean
	},
	messageRangeBackend?: {
		/** Applies the range at once, or keeps it durably deferred (never dropped), see MessageStoreBackend. */
		applySyncdRangeDelete(event: SyncdMessageRangeDelete): unknown
		setStarred(chatJid: string, fromMe: boolean, keyId: string, starred: boolean, mutationTimestampMs?: number): unknown
		applyDeleteMessageForMe?(
			chatJid: string,
			fromMe: boolean,
			keyId: string,
			options?: { mutationTimestampMs?: number }
		): unknown
	}
) => {
	const isInitialSync = !!initialSyncOpts
	const accountSettings = initialSyncOpts?.accountSettings

	logger?.trace({ syncAction, initialSync: !!initialSyncOpts }, 'processing sync action')

	const {
		syncAction: { value: action },
		index: [type, id, msgId, fromMe]
	} = syncAction

	// clearChat index: [type, jid, deleteStarred, deleteMedia] (DO0.java:20-28: index[2]
	// feeds the starred gate of C81603eM.A02, index[3] its media flag, C30467DNx.java:22-31);
	// deleteChat index: [type, jid, deleteMedia] (C30469DNz.java:14-20). The delete-chat
	// handler always deletes starred messages (C30468DNy.java:26 passes true).
	const emitMessageRangeDelete = (
		rangeAction: SyncdMessageRangeDelete['action'],
		messageRange: proto.SyncActionValue.ISyncActionMessageRange | null | undefined
	) => {
		if (!id) return
		if (!isSyncdRangeChatJid(id)) {
			logger?.warn({ jid: id, action: rangeAction, reason: 'invalid-chat-jid' }, 'ignoring invalid sync message range')
			return
		}

		const parsed = parseSyncdMessageRange(messageRange)
		if ('rejected' in parsed) {
			logger?.warn({ jid: id, action: rangeAction, reason: parsed.rejected }, 'ignoring invalid sync message range')
			return
		}

		const { range } = parsed
		const event: SyncdMessageRangeDelete = {
			action: rangeAction,
			jid: id,
			range,
			watermarkTimestamp: Math.max(range.lastMessageTimestamp ?? 0, range.lastSystemMessageTimestamp ?? 0),
			deleteStarred: rangeAction === 'deleteChat' ? true : syncAction.index[2] === '1',
			deleteMedia: (rangeAction === 'deleteChat' ? syncAction.index[2] : syncAction.index[3]) === '1',
			...(action?.timestamp != null ? { mutationTimestamp: toNumber(action.timestamp) } : {}),
			isInitialSync
		}
		// Preserve the legacy public events; strict native validation gates only persistence.
		const expectedLength = rangeAction === 'clearChat' ? 4 : 3
		if (
			messageRangeBackend &&
			syncAction.index.length === expectedLength &&
			type === rangeAction &&
			syncAction.index.slice(2).every(flag => flag === '0' || flag === '1') &&
			action?.timestamp != null &&
			syncAction.operation !== proto.SyncdMutation.SyncdOperation.REMOVE
		) {
			try {
				messageRangeBackend.applySyncdRangeDelete(event)
			} catch (err) {
				logger?.warn({ err, jid: id }, 'failed to mirror sync message range deletion')
			}
		}

		ev.emit('messages.range-delete', [event])
	}

	if (action?.muteAction) {
		const muteEndTime = action.muteAction?.muted ? toNumber(action.muteAction.muteEndTimestamp) : null
		if (chatSettingsBackend && id) {
			try {
				chatSettingsBackend.setMuteEnd(id, muteEndTime)
			} catch (err) {
				logger?.warn({ err, id }, 'failed to record chatsettings.db mute_end')
			}
		}

		ev.emit('chats.update', [
			{
				id,
				muteEndTime,
				conditional: getChatUpdateConditional(id!, undefined)
			}
		])
	} else if (action?.archiveChatAction || type === 'archive' || type === 'unarchive') {
		// okay so we've to do some annoying computation here
		// when we're initially syncing the app state
		// there are a few cases we need to handle
		// 1. if the account unarchiveChats setting is true
		//   a. if the chat is archived, and no further messages have been received -- simple, keep archived
		//   b. if the chat was archived, and the user received messages from the other person afterwards
		//		then the chat should be marked unarchved --
		//		we compare the timestamp of latest message from the other person to determine this
		// 2. if the account unarchiveChats setting is false -- then it doesn't matter,
		//	it'll always take an app state action to mark in unarchived -- which we'll get anyway
		const archiveAction = action?.archiveChatAction
		const isArchived = archiveAction ? archiveAction.archived : type === 'archive'
		// // basically we don't need to fire an "archive" update if the chat is being marked unarchvied
		// // this only applies for the initial sync
		// if(isInitialSync && !isArchived) {
		// 	isArchived = false
		// }

		const msgRange = !accountSettings?.unarchiveChats ? undefined : archiveAction?.messageRange
		// logger?.debug({ chat: id, syncAction }, 'message range archive')

		ev.emit('chats.update', [
			{
				id,
				archived: isArchived,
				conditional: getChatUpdateConditional(id!, msgRange)
			}
		])
	} else if (action?.markChatAsReadAction) {
		const markReadAction = action.markChatAsReadAction
		// basically we don't need to fire an "read" update if the chat is being marked as read
		// because the chat is read by default
		// this only applies for the initial sync
		const isNullUpdate = isInitialSync && markReadAction.read

		ev.emit('chats.update', [
			{
				id,
				unreadCount: isNullUpdate ? null : !!markReadAction?.read ? 0 : -1,
				conditional: getChatUpdateConditional(id!, markReadAction?.messageRange)
			}
		])
	} else if (action?.deleteMessageForMeAction || type === 'deleteMessageForMe') {
		// Optional msgstore persistence of a well-formed SET
		// [deleteMessageForMe, chat, id, fromMe, participant] with its action value;
		// the public event below keeps its legacy payload either way.
		if (
			messageRangeBackend?.applyDeleteMessageForMe &&
			type === 'deleteMessageForMe' &&
			syncAction.index.length === 5 &&
			isSyncdRangeChatJid(id) &&
			msgId &&
			(fromMe === '0' || fromMe === '1') &&
			action?.deleteMessageForMeAction &&
			syncAction.operation !== proto.SyncdMutation.SyncdOperation.REMOVE
		) {
			try {
				messageRangeBackend.applyDeleteMessageForMe(id, fromMe === '1', msgId, {
					...(action.timestamp != null ? { mutationTimestampMs: toNumber(action.timestamp) } : {})
				})
			} catch (err) {
				logger?.warn({ err, jid: id }, 'failed to mirror message delete-for-me')
			}
		}

		ev.emit('messages.delete', {
			keys: [
				{
					remoteJid: id,
					id: msgId,
					fromMe: fromMe === '1'
				}
			]
		})
	} else if (action?.contactAction) {
		const results = processContactAction(action.contactAction, id, logger)
		emitSyncActionResults(ev, results)
	} else if (type === 'contact' && syncAction.operation === proto.SyncdMutation.SyncdOperation.REMOVE) {
		// A removal carries only the timestamp (`X/C190048Uv.java:29-92`): the contact
		// leaves the address book, and its saved name with it. `null`, not undefined,
		// so the event buffer keeps it when it merges this upsert with another one.
		if (id) {
			ev.emit('contacts.upsert', [{ id, name: null, ...(isPnUser(id) ? { phoneNumber: id } : {}) }])
		}
	} else if (action?.pushNameSetting) {
		const name = action?.pushNameSetting?.name
		if (name && me?.name !== name) {
			ev.emit('creds.update', { me: { ...me, name } })
		}
	} else if (action?.pinAction) {
		const pinnedTime = action.pinAction?.pinned ? toNumber(action.timestamp) : null
		if (chatSettingsBackend && id) {
			try {
				chatSettingsBackend.setPinned(id, !!action.pinAction?.pinned, pinnedTime)
			} catch (err) {
				logger?.warn({ err, id }, 'failed to record chatsettings.db pinned')
			}
		}

		ev.emit('chats.update', [
			{
				id,
				pinned: pinnedTime,
				conditional: getChatUpdateConditional(id!, undefined)
			}
		])
	} else if (action?.unarchiveChatsSetting) {
		const unarchiveChats = !!action.unarchiveChatsSetting.unarchiveChats
		ev.emit('creds.update', { accountSettings: { unarchiveChats } })

		logger?.info(`archive setting updated => '${action.unarchiveChatsSetting.unarchiveChats}'`)
		if (accountSettings) {
			accountSettings.unarchiveChats = unarchiveChats
		}
	} else if (action?.starAction || type === 'star') {
		let starred = action?.starAction?.starred
		if (typeof starred !== 'boolean') {
			starred = syncAction.index[syncAction.index.length - 1] === '1'
		}

		// Persist only a well-formed SET star fact ([star, chat, id, fromMe, participant]
		// with an explicit StarAction value). The legacy index fallback above reads
		// the participant slot, and a REMOVE carries no new star state, so neither may
		// overwrite a durable fact; the public event below is unchanged either way.
		const explicitStarred = action?.starAction?.starred
		if (
			messageRangeBackend &&
			type === 'star' &&
			syncAction.index.length === 5 &&
			id &&
			msgId &&
			(fromMe === '0' || fromMe === '1') &&
			typeof explicitStarred === 'boolean' &&
			syncAction.operation !== proto.SyncdMutation.SyncdOperation.REMOVE
		) {
			try {
				messageRangeBackend.setStarred(
					id,
					fromMe === '1',
					msgId,
					explicitStarred,
					action?.timestamp != null ? toNumber(action.timestamp) : undefined
				)
			} catch (err) {
				logger?.warn({ err, jid: id }, 'failed to mirror message starred state')
			}
		}

		ev.emit('messages.update', [
			{
				key: { remoteJid: id, id: msgId, fromMe: fromMe === '1' },
				update: { starred }
			}
		])
	} else if (action?.clearChatAction || type === 'clearChat') {
		// Previously dropped. Emitted only as the additive range event: there is no
		// legacy clearChat event whose format could change.
		emitMessageRangeDelete('clearChat', action?.clearChatAction?.messageRange)
	} else if (action?.deleteChatAction || type === 'deleteChat') {
		if (!isInitialSync) {
			ev.emit('chats.delete', [id!])
		}

		emitMessageRangeDelete('deleteChat', action?.deleteChatAction?.messageRange)
	} else if (action?.quickReplyAction && type === 'quick_reply' && id) {
		// A quick reply the phone created, edited or removed (app-state `quick_reply`,
		// `X/G6X`): the store is the phone's, a companion only mirrors it.
		const reply = action.quickReplyAction
		ev.emit('quick-replies.update', {
			id,
			...(reply.shortcut ? { shortcut: reply.shortcut } : {}),
			...(reply.message ? { message: reply.message } : {}),
			keywords: reply.keywords ?? [],
			count: reply.count ?? 0,
			deleted: !!reply.deleted || syncAction.operation === proto.SyncdMutation.SyncdOperation.REMOVE,
			associatedLabelIds: reply.associatedLabelIds ?? [],
			...(action.timestamp != null ? { timestamp: toNumber(action.timestamp) } : {})
		})
	} else if (action?.labelEditAction) {
		const { name, color, deleted, predefinedId } = action.labelEditAction

		ev.emit('labels.edit', {
			id: id!,
			name: name!,
			color: color!,
			deleted: deleted!,
			predefinedId: predefinedId ? String(predefinedId) : undefined
		})
	} else if (action?.labelAssociationAction) {
		ev.emit('labels.association', {
			type: action.labelAssociationAction.labeled ? 'add' : 'remove',
			association:
				type === LabelAssociationType.Chat
					? ({
							type: LabelAssociationType.Chat,
							chatId: syncAction.index[2],
							labelId: syncAction.index[1]
						} as ChatLabelAssociation)
					: ({
							type: LabelAssociationType.Message,
							chatId: syncAction.index[2],
							messageId: syncAction.index[3],
							labelId: syncAction.index[1]
						} as MessageLabelAssociation)
		})
	} else if (action?.localeSetting?.locale) {
		ev.emit('settings.update', { setting: 'locale', value: action.localeSetting.locale })
	} else if (action?.timeFormatAction) {
		ev.emit('settings.update', { setting: 'timeFormat', value: action.timeFormatAction })
	} else if (action?.pnForLidChatAction) {
		if (action.pnForLidChatAction.pnJid) {
			ev.emit('lid-mapping.update', [{ lid: id!, pn: action.pnForLidChatAction.pnJid }])
		}
	} else if (action?.privacySettingRelayAllCalls) {
		ev.emit('settings.update', {
			setting: 'privacySettingRelayAllCalls',
			value: action.privacySettingRelayAllCalls
		})
	} else if (action?.statusPrivacy) {
		ev.emit('settings.update', { setting: 'statusPrivacy', value: action.statusPrivacy })
	} else if (action?.lockChatAction) {
		ev.emit('chats.lock', { id: id!, locked: !!action.lockChatAction.locked })
	} else if (action?.privacySettingDisableLinkPreviewsAction) {
		ev.emit('settings.update', {
			setting: 'disableLinkPreviews',
			value: action.privacySettingDisableLinkPreviewsAction
		})
	} else if (action?.notificationActivitySettingAction?.notificationActivitySetting) {
		ev.emit('settings.update', {
			setting: 'notificationActivitySetting',
			value: action.notificationActivitySettingAction.notificationActivitySetting
		})
	} else if (action?.lidContactAction) {
		ev.emit('contacts.upsert', [
			{
				id: id!,
				name:
					action.lidContactAction.fullName ||
					action.lidContactAction.firstName ||
					action.lidContactAction.username ||
					undefined,
				username: action.lidContactAction.username || undefined,
				lid: id!,
				phoneNumber: undefined
			}
		])
	} else if (action?.privacySettingChannelsPersonalisedRecommendationAction) {
		ev.emit('settings.update', {
			setting: 'channelsPersonalisedRecommendation',
			value: action.privacySettingChannelsPersonalisedRecommendationAction
		})
	} else if (action?.stickerAction && id) {
		// Favourite/unfavourite a sticker. `id` (mutation index) is
		// the sticker's plaintext SHA-256 (base64) = stickers.db PK. Fields map
		// 1:1 onto `starred_stickers` (validated against a real device). The `&& id`
		// guard keeps the mirror + event from firing with an undefined hash.
		const sa = action.stickerAction
		if (stickersBackend) {
			try {
				if (sa.isFavorite) {
					stickersBackend.upsertStarred({
						plaintextHash: id,
						// The mutation timestamp lives on SyncActionValue (`action`),
						// not on SyncActionData.
						timestamp: toNumber(action.timestamp ?? 0) || null,
						url: sa.url ?? null,
						encHash: sa.fileEncSha256 ? Buffer.from(sa.fileEncSha256).toString('base64') : null,
						directPath: sa.directPath ?? null,
						mimetype: sa.mimetype ?? null,
						mediaKey: sa.mediaKey ? Buffer.from(sa.mediaKey).toString('base64') : null,
						fileSize: sa.fileLength ? toNumber(sa.fileLength) : null,
						width: sa.width ?? null,
						height: sa.height ?? null,
						hashOfImagePart: sa.imageHash ?? null,
						isLottie: sa.isLottie ? 1 : 0,
						isAvatar: sa.isAvatarSticker ? 1 : 0
					})
				} else {
					stickersBackend.removeStarred(id)
				}
			} catch (err) {
				logger?.warn({ err, id }, 'failed to mirror stickerAction to stickers.db')
			}
		}

		ev.emit('stickers.update', { plaintextHash: id, isFavorite: !!sa.isFavorite })
	} else if (action?.removeRecentStickerAction) {
		// Drop a recently-used sticker, keyed by its send timestamp.
		const lastTs = toNumber(action.removeRecentStickerAction.lastStickerSentTs ?? 0)
		if (stickersBackend && lastTs) {
			try {
				stickersBackend.removeRecentByTs(lastTs)
			} catch (err) {
				logger?.warn({ err }, 'failed to remove recent sticker from stickers.db')
			}
		}
	} else if (action?.nctSaltSyncAction) {
		// The app parses `nct_salt_sync` only for SET (`X/AbstractC25280B9y.java:1513`)
		// and a companion stores that salt (`:5197-5205`). It is the account's
		// salt for `<cstoken>`; never logged.
		const salt = action.nctSaltSyncAction.salt
		if (syncAction.operation !== proto.SyncdMutation.SyncdOperation.REMOVE && salt?.length) {
			ev.emit('creds.update', { nctSalt: salt, nctSaltSource: 'primary' })
			logger?.debug({ saltLength: salt.length }, 'stored NCT salt from app-state sync')
		}
	} else {
		logger?.debug({ syncAction, id }, 'unprocessable update')
	}

	function getChatUpdateConditional(
		id: string,
		msgRange: proto.SyncActionValue.ISyncActionMessageRange | null | undefined
	): ChatUpdate['conditional'] {
		return isInitialSync
			? data => {
					const chat = data.historySets.chats[id] || data.chatUpserts[id]
					if (chat) {
						return msgRange ? isValidPatchBasedOnMessageRange(chat, msgRange) : true
					}
				}
			: undefined
	}

	function isValidPatchBasedOnMessageRange(
		chat: Chat,
		msgRange: proto.SyncActionValue.ISyncActionMessageRange | null | undefined
	) {
		const lastMsgTimestamp = Number(msgRange?.lastMessageTimestamp || msgRange?.lastSystemMessageTimestamp || 0)
		const chatLastMsgTimestamp = Number(chat?.lastMessageRecvTimestamp || 0)
		return lastMsgTimestamp >= chatLastMsgTimestamp
	}
}
