/**
 * Backend smoke tests for the msgstore.db message-store mirror:
 *
 *   - `MessageStoreBackend` — message + chat + message_details/_secret/_revoked
 *   - `ReceiptBackend` — receipt_user + receipt_device + receipt_orphaned
 *   - `MessageMediaBackend` — message_media + message_thumbnail + audio_data
 *   - `MessageAddOnBackend` — reactions, polls + poll votes, location, vcard
 *
 * One file covers all four since they share setup/teardown (a single
 * MultiDbSqliteStore handle + JidMapBackend against msgstore.db).
 */
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import {
	ANDROID_MESSAGE_STATUS,
	ANDROID_MESSAGE_TYPE,
	ANDROID_VIEW_ONCE_STATE,
	JidMapBackend,
	LidChatStateBackend,
	mapMessageToAndroidType,
	mapWebMessageStatusToAndroid,
	MessageAddOnBackend,
	MessageMediaBackend,
	MessageStoreBackend,
	MultiDbSqliteStore,
	RECEIPT_ORPHAN_REPLAY_LIMIT,
	RECEIPT_ORPHAN_TTL_SECONDS,
	ReceiptBackend,
	UI_ELEMENT_TYPE
} from '../../Utils/multi-db-sqlite'

describe('msgstore.db message-store backends', () => {
	let dir: string
	let store: MultiDbSqliteStore
	let jidMap: JidMapBackend

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'message-store-backends-test-'))
		store = new MultiDbSqliteStore({ sessionDir: dir })
		await store.open()
		jidMap = new JidMapBackend(store.handle('msgstore.db'))
	})

	afterEach(async () => {
		store.close()
		await rm(dir, { recursive: true, force: true })
	})

	describe('MessageStoreBackend', () => {
		it('records a message and its chat aggregate, upserting on retry', () => {
			const backend = new MessageStoreBackend(store.handle('msgstore.db'), jidMap)
			const chatJid = '5515991426667@s.whatsapp.net'

			const rowId = backend.recordMessage({
				chatJid,
				fromMe: false,
				keyId: 'MSG-1',
				senderJid: chatJid,
				status: 4,
				timestamp: 1_000,
				receivedTimestamp: 1_001,
				messageType: 0,
				textData: 'oi',
				incrementUnread: true
			})
			expect(typeof rowId).toBe('number')

			// Retry with the same natural key must upsert, not duplicate.
			const rowId2 = backend.recordMessage({
				chatJid,
				fromMe: false,
				keyId: 'MSG-1',
				senderJid: chatJid,
				status: 5,
				timestamp: 1_000,
				receivedTimestamp: 1_050,
				messageType: 0,
				textData: 'oi',
				incrementUnread: false // must NOT double-count unread on retry
			})
			expect(rowId2).toBe(rowId)

			const row = backend.getMessageByKeyId(chatJid, false, 'MSG-1')
			expect(row).toMatchObject({ status: 5, text_data: 'oi' })

			const chat = store
				.handle('msgstore.db')
				.prepare(
					'SELECT unseen_message_count, last_message_row_id FROM chat WHERE _id = (SELECT chat_row_id FROM message WHERE _id = ?)'
				)
				.get(rowId) as { unseen_message_count: number; last_message_row_id: number }
			expect(chat.unseen_message_count).toBe(1)
			expect(chat.last_message_row_id).toBe(rowId)
		})

		it('heals message_type and text_data when a richer decode reprocesses the same row', () => {
			const backend = new MessageStoreBackend(store.handle('msgstore.db'), jidMap)
			const chatJid = '5515991426667@s.whatsapp.net'
			backend.recordMessage({ chatJid, fromMe: false, keyId: 'HEAL-1', timestamp: 1_000 })
			backend.recordMessage({
				chatJid,
				fromMe: false,
				keyId: 'HEAL-1',
				timestamp: 1_000,
				messageType: 20,
				textData: 'sticker metadata'
			})
			expect(backend.getMessageByKeyId(chatJid, false, 'HEAL-1')).toMatchObject({
				message_type: 20,
				text_data: 'sticker metadata'
			})
		})

		it('maps Android subtypes from the complete proto shape', () => {
			expect(mapMessageToAndroidType({ stickerMessage: {} })).toBe(20)
			expect(mapMessageToAndroidType({ videoMessage: { gifPlayback: true } })).toBe(13)
			expect(mapMessageToAndroidType({ ptvMessage: {} })).toBe(81)
			expect(mapMessageToAndroidType({ viewOnceMessageV2: { message: { imageMessage: {} } } })).toBe(42)
			expect(mapMessageToAndroidType({ imageMessage: { viewOnce: true } })).toBe(42)
			expect(mapMessageToAndroidType({ viewOnceMessageV2: { message: { videoMessage: {} } } })).toBe(43)
			expect(mapMessageToAndroidType({ videoMessage: { viewOnce: true } })).toBe(43)
			expect(mapMessageToAndroidType({ audioMessage: { viewOnce: true } })).toBe(82)
			expect(mapMessageToAndroidType({ pollCreationMessageV3: { name: 'poll' } })).toBe(66)
			expect(
				mapMessageToAndroidType({
					pollCreationMessageV4: { message: { pollCreationMessageV3: { name: 'wrapped poll' } } }
				})
			).toBe(66)
			expect(mapMessageToAndroidType({ eventMessage: { name: 'event' } })).toBe(92)
			expect(mapMessageToAndroidType({ albumMessage: { expectedImageCount: 4, expectedVideoCount: 3 } })).toBe(99)
			expect(
				mapMessageToAndroidType({
					templateMessage: { hydratedFourRowTemplate: { documentMessage: {} } }
				})
			).toBe(26)
			expect(
				mapMessageToAndroidType({
					interactiveMessage: { header: { imageMessage: {} }, nativeFlowMessage: {} }
				})
			).toBe(57)
			// Android stores these as message_add_on rows linked to the target
			// message. They must not fabricate a base message_type.
			expect(mapMessageToAndroidType({ reactionMessage: { text: '👍' } })).toBeNull()
			expect(mapMessageToAndroidType({ pollUpdateMessage: {} })).toBeNull()
			expect(mapMessageToAndroidType({ keepInChatMessage: {} })).toBeNull()
		})

		it.each([42, 43, 82])('persists Android view-once type %i and its unopened state atomically', messageType => {
			const backend = new MessageStoreBackend(store.handle('msgstore.db'), jidMap)
			const chatJid = '5515991426667@s.whatsapp.net'
			const rowId = backend.recordMessage({
				chatJid,
				fromMe: false,
				keyId: `VIEW-ONCE-${messageType}`,
				senderJid: chatJid,
				timestamp: 1_000,
				messageType,
				viewMode: 0,
				viewOnceState: ANDROID_VIEW_ONCE_STATE.UNOPENED
			})

			expect(backend.getMessageByKeyId(chatJid, false, `VIEW-ONCE-${messageType}`)).toMatchObject({
				message_type: messageType,
				view_mode: 0
			})
			expect(backend.getViewOnceState(rowId)).toBe(0)
		})

		it('does not downgrade a consumed view-once state during replay and deletes it with the parent', () => {
			const backend = new MessageStoreBackend(store.handle('msgstore.db'), jidMap)
			const db = store.handle('msgstore.db')
			const rowId = backend.recordMessage({
				chatJid: '5515991426667@s.whatsapp.net',
				fromMe: false,
				keyId: 'VIEW-ONCE-REPLAY',
				messageType: 42,
				viewMode: 0,
				viewOnceState: 0
			})

			backend.updateViewOnceState(rowId, 2)
			backend.recordMessage({
				chatJid: '5515991426667@s.whatsapp.net',
				fromMe: false,
				keyId: 'VIEW-ONCE-REPLAY',
				messageType: 42,
				viewMode: 0,
				viewOnceState: 0
			})
			expect(backend.getViewOnceState(rowId)).toBe(2)

			db.prepare('DELETE FROM message WHERE _id = ?').run(rowId)
			expect(backend.getViewOnceState(rowId)).toBeNull()
		})

		it('does not create view-once state for an ordinary message', () => {
			const backend = new MessageStoreBackend(store.handle('msgstore.db'), jidMap)
			const rowId = backend.recordMessage({
				chatJid: '5515991426667@s.whatsapp.net',
				fromMe: false,
				keyId: 'ORDINARY-IMAGE',
				messageType: 1
			})

			expect(backend.getViewOnceState(rowId)).toBeNull()
		})

		it('records an Android album root and its expected media counters atomically', () => {
			const backend = new MessageStoreBackend(store.handle('msgstore.db'), jidMap)
			const rowId = backend.recordMessage({
				chatJid: '5515991426667@s.whatsapp.net',
				fromMe: false,
				keyId: 'ALBUM-ROOT',
				messageType: 99,
				album: { expectedImageCount: 4, expectedVideoCount: 3 }
			})

			expect(backend.getMessageByKeyId('5515991426667@s.whatsapp.net', false, 'ALBUM-ROOT')).toMatchObject({
				message_type: 99
			})
			expect(
				store
					.handle('msgstore.db')
					.prepare(
						'SELECT image_count, video_count, expected_image_count, expected_video_count ' +
							'FROM message_album WHERE message_row_id = ?'
					)
					.get(rowId)
			).toMatchObject({
				image_count: 0,
				video_count: 0,
				expected_image_count: 4,
				expected_video_count: 3
			})
		})

		it('records the complete Android sticker-pack manifest and pack media atomically', () => {
			const backend = new MessageStoreBackend(store.handle('msgstore.db'), jidMap)
			const chatJid = '5515991426667@s.whatsapp.net'
			const rowId = backend.recordMessage({
				chatJid,
				fromMe: false,
				keyId: 'STICKER-PACK',
				messageType: 105,
				stickerPack: {
					stickerPackId: 'PACK-1',
					trayIconFileName: 'tray.png',
					packName: 'Pacote',
					packDescription: 'Descrição',
					publisher: 'InfiniteAPI',
					imageDataHash: 'image-data-hash',
					stickerPackSize: 424_035,
					stickerPackOrigin: 2,
					fileLength: 425_251,
					mediaKey: Buffer.alloc(32, 1),
					mediaKeyTimestamp: 1_785_013_000_000,
					directPath: '/m1/sticker-pack.enc',
					fileSha256: Buffer.alloc(32, 2),
					fileEncSha256: Buffer.alloc(32, 3),
					stickers: [
						{
							fileName: 'one.webp',
							isAnimated: false,
							emojis: '😀, 🚀',
							accessibilityLabel: 'primeira',
							isLottie: false,
							mimetype: 'image/webp'
						},
						{
							fileName: 'two.webp',
							isAnimated: true,
							emojis: '',
							accessibilityLabel: '',
							isLottie: false,
							mimetype: 'image/webp'
						}
					]
				}
			})

			expect(backend.getMessageByKeyId(chatJid, false, 'STICKER-PACK')).toMatchObject({ message_type: 105 })
			expect(
				store.handle('msgstore.db').prepare('SELECT * FROM message_sticker_pack WHERE message_row_id = ?').get(rowId)
			).toMatchObject({
				sticker_pack_id: 'PACK-1',
				tray_icon_file_name: 'tray.png',
				pack_name: 'Pacote',
				pack_description: 'Descrição',
				publisher: 'InfiniteAPI',
				image_data_hash: 'image-data-hash',
				sticker_pack_size: 424_035,
				sticker_pack_origin: 2
			})
			expect(
				store
					.handle('msgstore.db')
					.prepare(
						'SELECT file_name, is_animated, emojis, accessibility_label, is_lottie, mimetype ' +
							'FROM message_sticker_pack_stickers WHERE message_row_id = ? ORDER BY _id'
					)
					.all(rowId)
			).toEqual([
				{
					file_name: 'one.webp',
					is_animated: 0,
					emojis: '😀, 🚀',
					accessibility_label: 'primeira',
					is_lottie: 0,
					mimetype: 'image/webp'
				},
				{
					file_name: 'two.webp',
					is_animated: 1,
					emojis: '',
					accessibility_label: '',
					is_lottie: 0,
					mimetype: 'image/webp'
				}
			])
			expect(
				store
					.handle('msgstore.db')
					.prepare(
						'SELECT mime_type, file_length, length(media_key) AS media_key_len, media_key_timestamp, ' +
							'direct_path, file_hash, enc_file_hash FROM message_media WHERE message_row_id = ?'
					)
					.get(rowId)
			).toMatchObject({
				mime_type: null,
				file_length: 425_251,
				media_key_len: 32,
				media_key_timestamp: 1_785_013_000_000,
				direct_path: '/m1/sticker-pack.enc',
				file_hash: Buffer.alloc(32, 2).toString('base64'),
				enc_file_hash: Buffer.alloc(32, 3).toString('base64')
			})

			// A richer/retried decode replaces the manifest instead of
			// duplicating children under the same natural message key.
			const retriedRowId = backend.recordMessage({
				chatJid,
				fromMe: false,
				keyId: 'STICKER-PACK',
				messageType: 105,
				stickerPack: {
					stickerPackId: 'PACK-1',
					trayIconFileName: 'tray.png',
					packName: 'Pacote atualizado',
					packDescription: 'Descrição',
					publisher: 'InfiniteAPI',
					imageDataHash: 'image-data-hash',
					stickerPackSize: 424_035,
					stickerPackOrigin: 2,
					fileLength: 425_251,
					mediaKey: Buffer.alloc(32, 1),
					mediaKeyTimestamp: 1_785_013_000_000,
					directPath: '/m1/sticker-pack.enc',
					fileSha256: Buffer.alloc(32, 2),
					fileEncSha256: Buffer.alloc(32, 3),
					stickers: [
						{
							fileName: 'one.webp',
							isAnimated: false,
							emojis: '😀, 🚀',
							accessibilityLabel: 'primeira',
							isLottie: false,
							mimetype: 'image/webp'
						}
					]
				}
			})
			expect(retriedRowId).toBe(rowId)
			expect(
				store
					.handle('msgstore.db')
					.prepare('SELECT pack_name FROM message_sticker_pack WHERE message_row_id = ?')
					.get(rowId)
			).toEqual({ pack_name: 'Pacote atualizado' })
			expect(
				store
					.handle('msgstore.db')
					.prepare('SELECT COUNT(*) AS count FROM message_sticker_pack_stickers WHERE message_row_id = ?')
					.get(rowId)
			).toEqual({ count: 1 })
		})

		it('rolls back the base message when a sticker-pack manifest row is invalid', () => {
			const backend = new MessageStoreBackend(store.handle('msgstore.db'), jidMap)
			const chatJid = '5515991426667@s.whatsapp.net'

			expect(() =>
				backend.recordMessage({
					chatJid,
					fromMe: false,
					keyId: 'INVALID-STICKER-PACK',
					messageType: 105,
					stickerPack: {
						stickerPackId: 'PACK-INVALID',
						trayIconFileName: 'tray.png',
						packName: 'Inválido',
						packDescription: null,
						publisher: null,
						imageDataHash: null,
						stickerPackSize: null,
						stickerPackOrigin: null,
						fileLength: null,
						mediaKey: null,
						mediaKeyTimestamp: null,
						directPath: null,
						fileSha256: null,
						fileEncSha256: null,
						stickers: [
							{
								fileName: null as unknown as string,
								isAnimated: false,
								emojis: '',
								accessibilityLabel: null,
								isLottie: false,
								mimetype: null
							}
						]
					}
				})
			).toThrow()
			expect(backend.getMessageByKeyId(chatJid, false, 'INVALID-STICKER-PACK')).toBeNull()
		})

		it('does not move the chat last-message pointer backwards for older history', () => {
			const backend = new MessageStoreBackend(store.handle('msgstore.db'), jidMap)
			const chatJid = '5515991426667@s.whatsapp.net'
			const newest = backend.recordMessage({
				chatJid,
				fromMe: false,
				keyId: 'NEWEST',
				timestamp: 2_000,
				incrementUnread: true
			})
			backend.recordMessage({
				chatJid,
				fromMe: false,
				keyId: 'OLDER-HISTORY',
				timestamp: 1_000,
				incrementUnread: true
			})

			const chat = store
				.handle('msgstore.db')
				.prepare('SELECT last_message_row_id, sort_timestamp, last_message_sort_id, unseen_message_count FROM chat')
				.get() as Record<string, unknown>
			expect(chat).toMatchObject({
				last_message_row_id: newest,
				sort_timestamp: 2_000,
				last_message_sort_id: 2_000,
				unseen_message_count: 2
			})
		})

		it('records a history page atomically and rolls the whole page back on failure', () => {
			const backend = new MessageStoreBackend(store.handle('msgstore.db'), jidMap)
			const chatJid = '5515991426667@s.whatsapp.net'

			const rowIds = backend.recordMessages([
				{ chatJid, fromMe: false, keyId: 'BATCH-1', timestamp: 1_000 },
				{ chatJid, fromMe: false, keyId: 'BATCH-2', timestamp: 1_001 }
			])
			expect(rowIds).toHaveLength(2)

			expect(() =>
				backend.recordMessages([
					{ chatJid, fromMe: false, keyId: 'ROLLBACK-1', timestamp: 2_000 },
					{ chatJid, fromMe: false, keyId: undefined as unknown as string, timestamp: 2_001 }
				])
			).toThrow()
			expect(backend.getMessageByKeyId(chatJid, false, 'ROLLBACK-1')).toBeNull()
		})

		it('uses Android status values and advances receipts without numeric-order bugs', () => {
			const backend = new MessageStoreBackend(store.handle('msgstore.db'), jidMap)
			const chatJid = '5515991426667@s.whatsapp.net'
			backend.recordMessage({
				chatJid,
				fromMe: true,
				keyId: 'STATUS-1',
				status: mapWebMessageStatusToAndroid(1)
			})

			expect(backend.updateMessageStatus(chatJid, true, 'STATUS-1', mapWebMessageStatusToAndroid(2)!)).toBe(true)
			expect(backend.updateMessageStatus(chatJid, true, 'STATUS-1', mapWebMessageStatusToAndroid(4)!)).toBe(true)
			backend.recordMessage({
				chatJid,
				fromMe: true,
				keyId: 'STATUS-1',
				status: mapWebMessageStatusToAndroid(1)
			})
			expect(backend.getMessageByKeyId(chatJid, true, 'STATUS-1')?.status).toBe(13)
			// DELIVERY_ACK=5 numerically, READ=13, PLAYED=8. Explicit app
			// ordering must reject both replayed pending state and a late
			// delivery receipt, but accept played.
			expect(backend.updateMessageStatus(chatJid, true, 'STATUS-1', mapWebMessageStatusToAndroid(3)!)).toBe(false)
			expect(backend.updateMessageStatus(chatJid, true, 'STATUS-1', mapWebMessageStatusToAndroid(5)!)).toBe(true)
			expect(backend.getMessageByKeyId(chatJid, true, 'STATUS-1')?.status).toBe(8)

			backend.recordMessage({ chatJid, fromMe: true, keyId: 'SYSTEM-STATUS', status: 6 })
			expect(backend.updateMessageStatus(chatJid, true, 'SYSTEM-STATUS', 5)).toBe(false)
			expect(backend.getMessageByKeyId(chatJid, true, 'SYSTEM-STATUS')?.status).toBe(6)
		})

		it('recordRevoke updates the target row to the tombstone type and links message_revoked', () => {
			const backend = new MessageStoreBackend(store.handle('msgstore.db'), jidMap)
			const chatJid = '5515991426667@s.whatsapp.net'
			backend.recordMessage({ chatJid, fromMe: true, keyId: 'MSG-REVOKE', timestamp: 1_000, textData: 'oops' })

			backend.recordRevoke({ chatJid, fromMe: true, revokedKeyId: 'MSG-REVOKE', revokeTimestamp: 2_000 })

			const row = backend.getMessageByKeyId(chatJid, true, 'MSG-REVOKE')
			expect(row?.message_type).toBe(15)
			expect(row?.text_data).toBeNull()

			const revoked = store
				.handle('msgstore.db')
				.prepare('SELECT * FROM message_revoked WHERE message_row_id = ?')
				.get(row!._id) as Record<string, unknown>
			expect(revoked).toMatchObject({ revoked_key_id: 'MSG-REVOKE', revoke_timestamp: 2_000 })
		})

		it('recordRevoke removes view-once state while preserving the tombstone row', () => {
			const backend = new MessageStoreBackend(store.handle('msgstore.db'), jidMap)
			const chatJid = '5515991426667@s.whatsapp.net'
			const rowId = backend.recordMessage({
				chatJid,
				fromMe: false,
				keyId: 'VIEW-ONCE-REVOKE',
				messageType: ANDROID_MESSAGE_TYPE.VIEW_ONCE_IMAGE,
				viewMode: 0,
				viewOnceState: ANDROID_VIEW_ONCE_STATE.UNOPENED
			})

			backend.recordRevoke({ chatJid, fromMe: false, revokedKeyId: 'VIEW-ONCE-REVOKE', revokeTimestamp: 2_000 })

			expect(backend.getMessageByKeyId(chatJid, false, 'VIEW-ONCE-REVOKE')).toMatchObject({
				_id: rowId,
				message_type: ANDROID_MESSAGE_TYPE.REVOKED,
				view_mode: 0
			})
			expect(backend.getViewOnceState(rowId)).toBeNull()
		})

		it('rolls back view-once cleanup when the revoke tombstone fails', () => {
			const backend = new MessageStoreBackend(store.handle('msgstore.db'), jidMap)
			const db = store.handle('msgstore.db')
			const chatJid = '5515991426667@s.whatsapp.net'
			const rowId = backend.recordMessage({
				chatJid,
				fromMe: false,
				keyId: 'VIEW-ONCE-REVOKE-ROLLBACK',
				messageType: ANDROID_MESSAGE_TYPE.VIEW_ONCE_IMAGE,
				viewMode: 0,
				viewOnceState: ANDROID_VIEW_ONCE_STATE.UNOPENED
			})
			db.exec(`
				CREATE TRIGGER fail_view_once_revoke
				BEFORE INSERT ON message_revoked
				BEGIN
					SELECT RAISE(ABORT, 'forced view-once revoke failure');
				END;
			`)

			expect(() =>
				backend.recordRevoke({
					chatJid,
					fromMe: false,
					revokedKeyId: 'VIEW-ONCE-REVOKE-ROLLBACK',
					revokeTimestamp: 2_000
				})
			).toThrow('forced view-once revoke failure')

			expect(backend.getMessageByKeyId(chatJid, false, 'VIEW-ONCE-REVOKE-ROLLBACK')?.message_type).toBe(
				ANDROID_MESSAGE_TYPE.VIEW_ONCE_IMAGE
			)
			expect(backend.getViewOnceState(rowId)).toBe(ANDROID_VIEW_ONCE_STATE.UNOPENED)
		})

		it('recordRevoke is a no-op (does not throw) when the target message is unknown', () => {
			const backend = new MessageStoreBackend(store.handle('msgstore.db'), jidMap)
			expect(() =>
				backend.recordRevoke({
					chatJid: 'unknown@s.whatsapp.net',
					fromMe: true,
					revokedKeyId: 'NEVER-SEEN',
					revokeTimestamp: 1_000
				})
			).not.toThrow()
		})

		it('getMessageByKeyId is a pure read — never materializes a jid row for an unknown chat', () => {
			const backend = new MessageStoreBackend(store.handle('msgstore.db'), jidMap)
			const db = store.handle('msgstore.db')
			const before = (db.prepare('SELECT COUNT(*) AS n FROM jid').get() as { n: number }).n

			expect(backend.getMessageByKeyId('never-messaged@s.whatsapp.net', false, 'NO-MSG')).toBeNull()

			const after = (db.prepare('SELECT COUNT(*) AS n FROM jid').get() as { n: number }).n
			expect(after).toBe(before) // no phantom jid row created on a read miss
		})
	})

	describe('ReceiptBackend', () => {
		it('records a user receipt progression (delivery then read)', () => {
			const messageStore = new MessageStoreBackend(store.handle('msgstore.db'), jidMap)
			const receipts = new ReceiptBackend(store.handle('msgstore.db'), jidMap, messageStore)
			const chatJid = '5515991426667@s.whatsapp.net'
			messageStore.recordMessage({ chatJid, fromMe: true, keyId: 'MSG-R1', timestamp: 1_000 })

			receipts.recordUserReceipt({
				chatJid,
				fromMe: true,
				keyId: 'MSG-R1',
				receiptUserJid: chatJid,
				kind: 'delivery',
				timestamp: 1_100
			})
			receipts.recordUserReceipt({
				chatJid,
				fromMe: true,
				keyId: 'MSG-R1',
				receiptUserJid: chatJid,
				kind: 'read',
				timestamp: 1_200
			})

			const row = messageStore.getMessageByKeyId(chatJid, true, 'MSG-R1')
			const userReceipts = receipts.listUserReceipts(row!._id)
			expect(userReceipts).toHaveLength(1) // same (message, user) upserts, doesn't duplicate
			expect(userReceipts[0]).toMatchObject({ receipt_timestamp: 1_100, read_timestamp: 1_200 })
		})

		it('records a device receipt', () => {
			const messageStore = new MessageStoreBackend(store.handle('msgstore.db'), jidMap)
			const receipts = new ReceiptBackend(store.handle('msgstore.db'), jidMap, messageStore)
			const chatJid = '5515991426667@s.whatsapp.net'
			messageStore.recordMessage({ chatJid, fromMe: true, keyId: 'MSG-D1', timestamp: 1_000 })

			receipts.recordDeviceReceipt({
				chatJid,
				fromMe: true,
				keyId: 'MSG-D1',
				receiptDeviceJid: `${chatJid.split('@')[0]}.0:5@s.whatsapp.net`,
				timestamp: 1_100
			})

			const row = messageStore.getMessageByKeyId(chatJid, true, 'MSG-D1')
			expect(receipts.listDeviceReceipts(row!._id)).toHaveLength(1)
		})

		it('falls back to receipt_orphaned when the target message is unknown', () => {
			const messageStore = new MessageStoreBackend(store.handle('msgstore.db'), jidMap)
			const receipts = new ReceiptBackend(store.handle('msgstore.db'), jidMap, messageStore)
			const chatJid = 'unknown@s.whatsapp.net'

			expect(() =>
				receipts.recordUserReceipt({
					chatJid,
					fromMe: true,
					keyId: 'NEVER-SEEN',
					receiptUserJid: chatJid,
					kind: 'delivery',
					timestamp: 1_000
				})
			).not.toThrow()

			const orphaned = store.handle('msgstore.db').prepare('SELECT * FROM receipt_orphaned').all() as Record<
				string,
				unknown
			>[]
			expect(orphaned).toHaveLength(1)
			expect(orphaned[0]).toMatchObject({ key_id: 'NEVER-SEEN' })
		})

		it('replays an orphaned receipt with its original kind after the message arrives', () => {
			const messageStore = new MessageStoreBackend(store.handle('msgstore.db'), jidMap)
			const receipts = new ReceiptBackend(store.handle('msgstore.db'), jidMap, messageStore)
			const chatJid = '5515991426667@s.whatsapp.net'
			const now = Math.floor(Date.now() / 1000)
			receipts.recordUserReceipt({
				chatJid,
				fromMe: true,
				keyId: 'LATE-MESSAGE',
				receiptUserJid: chatJid,
				kind: 'read',
				timestamp: now
			})
			const messageRowId = messageStore.recordMessage({
				chatJid,
				fromMe: true,
				keyId: 'LATE-MESSAGE',
				timestamp: now - 1
			})

			expect(receipts.replayOrphaned(chatJid, true, 'LATE-MESSAGE')).toBe(1)
			expect(receipts.listUserReceipts(messageRowId)[0]).toMatchObject({ read_timestamp: now })
			expect(store.handle('msgstore.db').prepare('SELECT COUNT(*) AS n FROM receipt_orphaned').get()).toMatchObject({
				n: 0
			})
			expect(messageStore.getMessageByKeyId(chatJid, true, 'LATE-MESSAGE')?.status).toBe(ANDROID_MESSAGE_STATUS.READ)
		})

		// Audit R-09 + R6: read-self/played-self/inactive exist only as the message
		// status in the app. An orphan keeps the exact wire value (17/18/15) until
		// the message is mirrored; the REPLAY then applies the app's pipeline
		// (MessageStatusUpdateHelper + MessageStatusStore.A02, 2.26.38.10):
		// read-self replays verbatim as 17, played-self is normalized 18 → PLAYED
		// 8 ("applyingorphanedreceipt", X/C17C.java:124-129), and inactive is
		// consumed without ever touching message.status ("statusunchanged",
		// X/C17C.java:400).
		it('replays a status-only orphan through the app status pipeline after the message arrives', () => {
			const db = store.handle('msgstore.db')
			const messageStore = new MessageStoreBackend(db, jidMap)
			const receipts = new ReceiptBackend(db, jidMap, messageStore)
			const chatJid = '5515991426667@s.whatsapp.net'
			const myDevice = '5511999999999:2@s.whatsapp.net'
			const now = Math.floor(Date.now() / 1000)
			const cases = [
				{ keyId: 'LATE-READ-SELF', fromMe: false, androidStatus: ANDROID_MESSAGE_STATUS.READ_SELF, applied: 17 },
				{ keyId: 'LATE-PLAYED-SELF', fromMe: false, androidStatus: ANDROID_MESSAGE_STATUS.PLAYED_SELF, applied: 8 },
				{ keyId: 'LATE-INACTIVE', fromMe: true, androidStatus: ANDROID_MESSAGE_STATUS.INACTIVE, applied: null }
			]
			for (const { keyId, fromMe, androidStatus } of cases) {
				receipts.recordStatusOrphan({
					chatJid,
					fromMe,
					keyId,
					receiptDeviceJid: myDevice,
					androidStatus,
					timestamp: now
				})
			}

			expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_orphaned').get()).toMatchObject({ n: 3 })
			// The stored orphan rows keep the raw wire integers (key_id order:
			// INACTIVE, PLAYED-SELF, READ-SELF).
			const storedStatuses = (
				db.prepare('SELECT status FROM receipt_orphaned ORDER BY key_id').all() as Array<{ status: number }>
			).map(row => row.status)
			expect(storedStatuses).toEqual([15, 18, 17])
			for (const { keyId, fromMe, applied } of cases) {
				const messageRowId = messageStore.recordMessage({ chatJid, fromMe, keyId, timestamp: now - 1 })
				expect(receipts.replayOrphaned(chatJid, fromMe, keyId)).toBe(1)
				expect(messageStore.getMessageByKeyId(chatJid, fromMe, keyId)?.status).toBe(applied)
				expect(receipts.listUserReceipts(messageRowId)).toEqual([])
			}

			expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_orphaned').get()).toMatchObject({ n: 0 })
		})

		it('lets a read-self orphan win over the read orphan of the same receipt', () => {
			const db = store.handle('msgstore.db')
			const messageStore = new MessageStoreBackend(db, jidMap)
			const receipts = new ReceiptBackend(db, jidMap, messageStore)
			const chatJid = '5515991426667@s.whatsapp.net'
			const now = Math.floor(Date.now() / 1000)
			receipts.recordUserReceipt({
				chatJid,
				fromMe: false,
				keyId: 'LATE-BOTH',
				receiptUserJid: chatJid,
				kind: 'read',
				timestamp: now
			})
			receipts.recordStatusOrphan({
				chatJid,
				fromMe: false,
				keyId: 'LATE-BOTH',
				receiptDeviceJid: '5511999999999:2@s.whatsapp.net',
				androidStatus: ANDROID_MESSAGE_STATUS.READ_SELF,
				timestamp: now
			})
			messageStore.recordMessage({ chatJid, fromMe: false, keyId: 'LATE-BOTH', timestamp: now - 1 })

			expect(receipts.replayOrphaned(chatJid, false, 'LATE-BOTH')).toBe(2)
			expect(messageStore.getMessageByKeyId(chatJid, false, 'LATE-BOTH')?.status).toBe(ANDROID_MESSAGE_STATUS.READ_SELF)
		})

		it('only holds status-only states as status orphans', () => {
			const db = store.handle('msgstore.db')
			const receipts = new ReceiptBackend(db, jidMap, new MessageStoreBackend(db, jidMap))
			expect(() =>
				receipts.recordStatusOrphan({
					chatJid: '5515991426667@s.whatsapp.net',
					fromMe: true,
					keyId: 'NOT-STATUS-ONLY',
					receiptDeviceJid: '5515991426667@s.whatsapp.net',
					androidStatus: ANDROID_MESSAGE_STATUS.READ,
					timestamp: 1
				})
			).toThrow(/not a status-only receipt state/)
		})

		it('keeps the newest timestamp when orphan receipts replay out of order', () => {
			const messageStore = new MessageStoreBackend(store.handle('msgstore.db'), jidMap)
			const receipts = new ReceiptBackend(store.handle('msgstore.db'), jidMap, messageStore)
			const chatJid = '5515991426667@s.whatsapp.net'
			const now = Math.floor(Date.now() / 1000)
			for (const timestamp of [now, now - 100]) {
				receipts.recordUserReceipt({
					chatJid,
					fromMe: true,
					keyId: 'LATE-ORDERED',
					receiptUserJid: chatJid,
					kind: 'read',
					timestamp
				})
			}

			const messageRowId = messageStore.recordMessage({
				chatJid,
				fromMe: true,
				keyId: 'LATE-ORDERED',
				timestamp: now - 200
			})

			expect(receipts.replayOrphaned(chatJid, true, 'LATE-ORDERED')).toBe(2)
			expect(receipts.listUserReceipts(messageRowId)[0]).toMatchObject({ read_timestamp: now })
		})

		// R6: without message.recipient_count (a send whose fan-out list this
		// engine never saw, e.g. history-synced) the aggregate cannot run — the
		// receipts still materialize per recipient, the status stays untouched.
		it('materializes an orphan group receipt without promoting the aggregate message status when recipient_count is unknown', () => {
			const db = store.handle('msgstore.db')
			const messageStore = new MessageStoreBackend(db, jidMap)
			const receipts = new ReceiptBackend(db, jidMap, messageStore)
			const chatJid = '120363000000000000@g.us'
			const participantJid = '5515991426667@s.whatsapp.net'
			const now = Math.floor(Date.now() / 1000)

			receipts.recordUserReceipt({
				chatJid,
				fromMe: true,
				keyId: 'GROUP-ORPHAN',
				receiptUserJid: participantJid,
				kind: 'read',
				timestamp: now
			})
			const messageRowId = messageStore.recordMessage({
				chatJid,
				fromMe: true,
				keyId: 'GROUP-ORPHAN',
				status: ANDROID_MESSAGE_STATUS.SERVER_ACK,
				timestamp: now - 1
			})

			expect(receipts.replayOrphaned(chatJid, true, 'GROUP-ORPHAN')).toBe(1)
			expect(receipts.listUserReceipts(messageRowId)[0]).toMatchObject({ read_timestamp: now })
			expect(messageStore.getMessageByKeyId(chatJid, true, 'GROUP-ORPHAN')?.status).toBe(
				ANDROID_MESSAGE_STATUS.SERVER_ACK
			)
		})

		// R6 (MessageStatusStore.A02, X/C17C.java:823-891 in 2.26.38.10): a group
		// message's status is the aggregate of the per-user receipt states counted
		// against recipient_count (participants excluding the sender, X/A7L.java).
		// played(8) counts played+read+delivered, read(13) counts read+delivered,
		// delivered(5) counts delivered; every counter must reach recipient_count
		// before the corresponding status applies, otherwise SERVER_ACK 4.
		it('promotes group message status through the recipient aggregate like MessageStatusStore.A02', () => {
			const db = store.handle('msgstore.db')
			const messageStore = new MessageStoreBackend(db, jidMap)
			const receipts = new ReceiptBackend(db, jidMap, messageStore)
			const chatJid = '120363000000000001@g.us'
			const alice = '5515991426667@s.whatsapp.net'
			const bob = '5515998888888@s.whatsapp.net'
			const now = Math.floor(Date.now() / 1000)
			const keyId = 'GROUP-AGGREGATE'
			messageStore.recordMessage({
				chatJid,
				fromMe: true,
				keyId,
				status: ANDROID_MESSAGE_STATUS.PENDING,
				timestamp: now - 1,
				recipientCount: 2
			})

			const record = (receiptUserJid: string, kind: 'delivery' | 'read' | 'played', timestamp: number) =>
				receipts.recordUserReceipt({ chatJid, fromMe: true, keyId, receiptUserJid, kind, timestamp })
			const status = () => messageStore.getMessageByKeyId(chatJid, true, keyId)!.status

			record(alice, 'delivery', now) // 1/2 delivered → sent
			expect(status()).toBe(ANDROID_MESSAGE_STATUS.SERVER_ACK)
			record(bob, 'delivery', now + 1) // 2/2 delivered → double tick
			expect(status()).toBe(ANDROID_MESSAGE_STATUS.DELIVERY_ACK)
			record(alice, 'read', now + 2) // 1/2 read → still delivered
			expect(status()).toBe(ANDROID_MESSAGE_STATUS.DELIVERY_ACK)
			record(bob, 'read', now + 3) // 2/2 read → blue
			expect(status()).toBe(ANDROID_MESSAGE_STATUS.READ)
			record(alice, 'played', now + 4) // 1/2 played → still read
			expect(status()).toBe(ANDROID_MESSAGE_STATUS.READ)
			record(bob, 'played', now + 5) // 2/2 played → played
			expect(status()).toBe(ANDROID_MESSAGE_STATUS.PLAYED)
			expect(receipts.listUserReceipts(messageStore.getMessageByKeyId(chatJid, true, keyId)!._id)).toHaveLength(2)
		})

		it('keeps a partial group aggregate at the lower status while recipient_count is not reached', () => {
			const db = store.handle('msgstore.db')
			const messageStore = new MessageStoreBackend(db, jidMap)
			const receipts = new ReceiptBackend(db, jidMap, messageStore)
			const chatJid = '120363000000000002@g.us'
			const now = Math.floor(Date.now() / 1000)
			const keyId = 'GROUP-PARTIAL'
			messageStore.recordMessage({
				chatJid,
				fromMe: true,
				keyId,
				status: ANDROID_MESSAGE_STATUS.PENDING,
				timestamp: now - 1,
				recipientCount: 3
			})

			for (const index of [0, 1]) {
				receipts.recordUserReceipt({
					chatJid,
					fromMe: true,
					keyId,
					receiptUserJid: `55159777000${index}@s.whatsapp.net`,
					kind: 'read',
					timestamp: now + index
				})
			}

			// 2/3 read (and delivered) — neither counter reaches 3.
			expect(messageStore.getMessageByKeyId(chatJid, true, keyId)!.status).toBe(ANDROID_MESSAGE_STATUS.SERVER_ACK)
		})

		// The multi-participant path applies the aggregate whenever it differs from
		// the current status, DOWNGRADES INCLUDED — the app only logs
		// "MessageStatusStore/statusDowngrade" telemetry (X/C17C.java:856-891);
		// the 1:1 single path (A07) is the one that refuses regressions.
		it('applies a group aggregate downgrade like the app multi-participant path', () => {
			const db = store.handle('msgstore.db')
			const messageStore = new MessageStoreBackend(db, jidMap)
			const receipts = new ReceiptBackend(db, jidMap, messageStore)
			const chatJid = '120363000000000003@g.us'
			const now = Math.floor(Date.now() / 1000)
			const keyId = 'GROUP-DOWNGRADE'
			const messageRowId = messageStore.recordMessage({
				chatJid,
				fromMe: true,
				keyId,
				timestamp: now - 1,
				recipientCount: 2
			})
			// Message claims READ (e.g. imported from a device snapshot) but only
			// one receipt exists: 1 read + 1 delivered → aggregate DELIVERY_ACK.
			db.prepare('UPDATE message SET status = ? WHERE _id = ?').run(ANDROID_MESSAGE_STATUS.READ, messageRowId)
			receipts.recordUserReceipt({
				chatJid,
				fromMe: true,
				keyId,
				receiptUserJid: '5515991426667@s.whatsapp.net',
				kind: 'read',
				timestamp: now
			})
			receipts.recordUserReceipt({
				chatJid,
				fromMe: true,
				keyId,
				receiptUserJid: '5515998888888@s.whatsapp.net',
				kind: 'delivery',
				timestamp: now
			})

			expect(messageStore.getMessageByKeyId(chatJid, true, keyId)!.status).toBe(ANDROID_MESSAGE_STATUS.DELIVERY_ACK)
		})

		it('promotes a group message from orphaned receipts through the aggregate once the message arrives', () => {
			const db = store.handle('msgstore.db')
			const messageStore = new MessageStoreBackend(db, jidMap)
			const receipts = new ReceiptBackend(db, jidMap, messageStore)
			const chatJid = '120363000000000004@g.us'
			const now = Math.floor(Date.now() / 1000)
			const keyId = 'GROUP-ORPHAN-AGGREGATE'
			const alice = '551596660000@s.whatsapp.net'
			const bob = '551596661000@s.whatsapp.net'
			// Alice progressed delivery → read while the message was still
			// missing (same user, two rows); Bob only read it.
			const orphanReceipts = [
				{ receiptUserJid: alice, kind: 'delivery' as const, timestamp: now },
				{ receiptUserJid: alice, kind: 'read' as const, timestamp: now + 1 },
				{ receiptUserJid: bob, kind: 'read' as const, timestamp: now + 2 }
			]
			for (const { receiptUserJid, kind, timestamp } of orphanReceipts) {
				receipts.recordUserReceipt({ chatJid, fromMe: true, keyId, receiptUserJid, kind, timestamp })
			}

			const messageRowId = messageStore.recordMessage({
				chatJid,
				fromMe: true,
				keyId,
				status: ANDROID_MESSAGE_STATUS.SERVER_ACK,
				timestamp: now - 1,
				recipientCount: 2
			})

			expect(receipts.replayOrphaned(chatJid, true, keyId)).toBe(3)
			// Two distinct readers reach recipient_count → READ, and Alice's two
			// rows merged into one receipt_user row.
			expect(messageStore.getMessageByKeyId(chatJid, true, keyId)!.status).toBe(ANDROID_MESSAGE_STATUS.READ)
			const userRows = receipts.listUserReceipts(messageRowId)
			expect(userRows).toHaveLength(2)
			expect(userRows.find(row => row.receipt_timestamp !== null)).toMatchObject({
				receipt_timestamp: now,
				read_timestamp: now + 1
			})
		})

		// R6: the orphan row stores the app's Android status integer — delivery 5,
		// read 13, played 8 — with the recipient set on user rows and NULL on the
		// device-level ack (MessageStatusUpdateHelper, X/C28106CSb.java:427-470).
		// A participant can hold one receipt_user row under its LID (receipt
		// before the mapping was known) and another under its PN: the
		// aggregate counts users, not rows. jid_map is written by the
		// lid-mapping keys as bare user strings, which must fold too.
		it('counts LID and PN rows of one participant once in the group aggregate', () => {
			const db = store.handle('msgstore.db')
			const messageStore = new MessageStoreBackend(db, jidMap)
			const receipts = new ReceiptBackend(db, jidMap, messageStore)
			const chatJid = '120363000000000005@g.us'
			const now = Math.floor(Date.now() / 1000)
			const keyId = 'GROUP-ALIASES'
			messageStore.recordMessage({
				chatJid,
				fromMe: true,
				keyId,
				status: ANDROID_MESSAGE_STATUS.SERVER_ACK,
				timestamp: now - 1,
				recipientCount: 2
			})
			const record = (receiptUserJid: string, kind: 'delivery' | 'read') =>
				receipts.recordUserReceipt({ chatJid, fromMe: true, keyId, receiptUserJid, kind, timestamp: now })

			record('900000000000001@lid', 'delivery')
			jidMap.storeMapping('5515997770001', '900000000000001')
			record('5515997770001@s.whatsapp.net', 'read')
			// One participant (two rows) of two → still SERVER_ACK.
			expect(messageStore.getMessageByKeyId(chatJid, true, keyId)!.status).toBe(ANDROID_MESSAGE_STATUS.SERVER_ACK)

			record('5515997770002@s.whatsapp.net', 'delivery')
			expect(messageStore.getMessageByKeyId(chatJid, true, keyId)!.status).toBe(ANDROID_MESSAGE_STATUS.DELIVERY_ACK)
		})

		// A group played-self orphan keeps the raw 18; on replay it is applied
		// as played(8) under the device's user (ourselves), like the app's
		// "applyingorphanedreceipt" (18 → 8, fed back as (device, null)).
		it('replays a group played-self orphan as the own-user played row', () => {
			const db = store.handle('msgstore.db')
			const messageStore = new MessageStoreBackend(db, jidMap)
			const receipts = new ReceiptBackend(db, jidMap, messageStore)
			const chatJid = '120363000000000006@g.us'
			const me = '5511999999999@s.whatsapp.net'
			const now = Math.floor(Date.now() / 1000)
			const keyId = 'GROUP-PLAYED-SELF-ORPHAN'
			receipts.recordUserReceipt({
				chatJid,
				fromMe: true,
				keyId,
				receiptUserJid: me,
				kind: 'played',
				orphanStatus: ANDROID_MESSAGE_STATUS.PLAYED_SELF,
				timestamp: now
			})
			expect(db.prepare('SELECT status FROM receipt_orphaned').all()).toEqual([{ status: 18 }])

			const messageRowId = messageStore.recordMessage({
				chatJid,
				fromMe: true,
				keyId,
				status: ANDROID_MESSAGE_STATUS.SERVER_ACK,
				timestamp: now - 1,
				recipientCount: 1
			})

			expect(receipts.replayOrphaned(chatJid, true, keyId)).toBe(1)
			expect(receipts.listUserReceipts(messageRowId)).toEqual([expect.objectContaining({ played_timestamp: now })])
			expect(messageStore.getMessageByKeyId(chatJid, true, keyId)!.status).toBe(ANDROID_MESSAGE_STATUS.PLAYED)
		})

		// A group device orphan carrying a device-qualified jid is replayed
		// under its user, merging with that participant's user receipt.
		it('replays a device-qualified group device orphan under its user', () => {
			const db = store.handle('msgstore.db')
			const messageStore = new MessageStoreBackend(db, jidMap)
			const receipts = new ReceiptBackend(db, jidMap, messageStore)
			const chatJid = '120363000000000007@g.us'
			const now = Math.floor(Date.now() / 1000)
			const keyId = 'GROUP-DEVICE-ORPHAN'
			receipts.recordUserReceipt({
				chatJid,
				fromMe: true,
				keyId,
				receiptUserJid: '5515997770003@s.whatsapp.net',
				kind: 'delivery',
				timestamp: now
			})
			receipts.recordDeviceReceipt({
				chatJid,
				fromMe: true,
				keyId,
				receiptDeviceJid: '5515997770003:5@s.whatsapp.net',
				timestamp: now
			})
			const messageRowId = messageStore.recordMessage({
				chatJid,
				fromMe: true,
				keyId,
				status: ANDROID_MESSAGE_STATUS.SERVER_ACK,
				timestamp: now - 1,
				recipientCount: 2
			})

			expect(receipts.replayOrphaned(chatJid, true, keyId)).toBe(2)
			expect(receipts.listUserReceipts(messageRowId)).toHaveLength(1)
			expect(messageStore.getMessageByKeyId(chatJid, true, keyId)!.status).toBe(ANDROID_MESSAGE_STATUS.SERVER_ACK)
		})

		it('writes receipt_orphaned rows with the app Android status integer', () => {
			const db = store.handle('msgstore.db')
			const messageStore = new MessageStoreBackend(db, jidMap)
			const receipts = new ReceiptBackend(db, jidMap, messageStore)
			const chatJid = 'unknown-group-orphans@g.us'
			const now = Math.floor(Date.now() / 1000)

			const kinds = ['delivery', 'read', 'played'] as const
			for (const [index, kind] of kinds.entries()) {
				receipts.recordUserReceipt({
					chatJid,
					fromMe: true,
					keyId: `ORPHAN-INT-${kind}`,
					receiptUserJid: '5515991426667@s.whatsapp.net',
					kind,
					timestamp: now + index
				})
			}

			receipts.recordDeviceReceipt({
				chatJid,
				fromMe: true,
				keyId: 'ORPHAN-INT-DEVICE',
				receiptDeviceJid: '5515991426667.0:5@s.whatsapp.net',
				timestamp: now
			})

			const rows = db
				.prepare('SELECT key_id, receipt_recipient_jid_row_id, status FROM receipt_orphaned ORDER BY _id')
				.all() as Array<{ key_id: string; receipt_recipient_jid_row_id: number | null; status: number }>
			expect(rows).toEqual([
				{ key_id: 'ORPHAN-INT-delivery', receipt_recipient_jid_row_id: expect.any(Number), status: 5 },
				{ key_id: 'ORPHAN-INT-read', receipt_recipient_jid_row_id: expect.any(Number), status: 13 },
				{ key_id: 'ORPHAN-INT-played', receipt_recipient_jid_row_id: expect.any(Number), status: 8 },
				{ key_id: 'ORPHAN-INT-DEVICE', receipt_recipient_jid_row_id: null, status: 5 }
			])
		})

		it.each(['5515991426667@c.us', '120363000000000000@newsletter', 'updates@broadcast'])(
			'promotes orphan receipt status for non-group chat %s like the live path',
			chatJid => {
				const db = store.handle('msgstore.db')
				const messageStore = new MessageStoreBackend(db, jidMap)
				const receipts = new ReceiptBackend(db, jidMap, messageStore)
				const keyId = `NON-GROUP-${chatJid}`
				const now = Math.floor(Date.now() / 1000)

				receipts.recordUserReceipt({
					chatJid,
					fromMe: true,
					keyId,
					receiptUserJid: chatJid,
					kind: 'read',
					timestamp: now
				})
				messageStore.recordMessage({
					chatJid,
					fromMe: true,
					keyId,
					status: ANDROID_MESSAGE_STATUS.SERVER_ACK,
					timestamp: now - 1
				})

				expect(receipts.replayOrphaned(chatJid, true, keyId)).toBe(1)
				expect(messageStore.getMessageByKeyId(chatJid, true, keyId)?.status).toBe(ANDROID_MESSAGE_STATUS.READ)
			}
		)

		it('does not promote orphan receipt status for status broadcasts', () => {
			const db = store.handle('msgstore.db')
			const messageStore = new MessageStoreBackend(db, jidMap)
			const receipts = new ReceiptBackend(db, jidMap, messageStore)
			const chatJid = 'status@broadcast'
			const now = Math.floor(Date.now() / 1000)

			receipts.recordUserReceipt({
				chatJid,
				fromMe: true,
				keyId: 'STATUS-ORPHAN',
				receiptUserJid: '5515991426667@s.whatsapp.net',
				kind: 'read',
				timestamp: now
			})
			messageStore.recordMessage({
				chatJid,
				fromMe: true,
				keyId: 'STATUS-ORPHAN',
				status: ANDROID_MESSAGE_STATUS.SERVER_ACK,
				timestamp: now - 1
			})

			expect(receipts.replayOrphaned(chatJid, true, 'STATUS-ORPHAN')).toBe(1)
			expect(messageStore.getMessageByKeyId(chatJid, true, 'STATUS-ORPHAN')?.status).toBe(
				ANDROID_MESSAGE_STATUS.SERVER_ACK
			)
		})

		it('does not downgrade READ when a late DELIVERY orphan replays', () => {
			const db = store.handle('msgstore.db')
			const messageStore = new MessageStoreBackend(db, jidMap)
			const receipts = new ReceiptBackend(db, jidMap, messageStore)
			const chatJid = '5515991426667@s.whatsapp.net'
			const now = Math.floor(Date.now() / 1000)
			receipts.recordUserReceipt({
				chatJid,
				fromMe: true,
				keyId: 'MONOTONIC',
				receiptUserJid: chatJid,
				kind: 'delivery',
				timestamp: now
			})
			const messageRowId = messageStore.recordMessage({
				chatJid,
				fromMe: true,
				keyId: 'MONOTONIC',
				timestamp: now - 1
			})
			db.prepare('UPDATE message SET status = ? WHERE _id = ?').run(ANDROID_MESSAGE_STATUS.READ, messageRowId)

			expect(receipts.replayOrphaned(chatJid, true, 'MONOTONIC')).toBe(1)
			expect(messageStore.getMessageByKeyId(chatJid, true, 'MONOTONIC')?.status).toBe(ANDROID_MESSAGE_STATUS.READ)
		})

		it('rolls back receipt materialization, status promotion and orphan deletion together', () => {
			const db = store.handle('msgstore.db')
			const messageStore = new MessageStoreBackend(db, jidMap)
			const receipts = new ReceiptBackend(db, jidMap, messageStore)
			const chatJid = '5515991426667@s.whatsapp.net'
			const now = Math.floor(Date.now() / 1000)
			receipts.recordUserReceipt({
				chatJid,
				fromMe: true,
				keyId: 'ROLLBACK',
				receiptUserJid: chatJid,
				kind: 'read',
				timestamp: now
			})
			const messageRowId = messageStore.recordMessage({
				chatJid,
				fromMe: true,
				keyId: 'ROLLBACK',
				timestamp: now - 1
			})
			db.exec(
				"CREATE TRIGGER fail_receipt_status BEFORE UPDATE OF status ON message BEGIN SELECT RAISE(ABORT, 'forced'); END"
			)

			expect(() => receipts.replayOrphaned(chatJid, true, 'ROLLBACK')).toThrow('forced')
			expect(receipts.listUserReceipts(messageRowId)).toHaveLength(0)
			expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_orphaned').get()).toMatchObject({ n: 1 })
			expect(messageStore.getMessageByKeyId(chatJid, true, 'ROLLBACK')?.status).toBeNull()
		})

		it('is idempotent after a successful replay', () => {
			const db = store.handle('msgstore.db')
			const messageStore = new MessageStoreBackend(db, jidMap)
			const receipts = new ReceiptBackend(db, jidMap, messageStore)
			const chatJid = '5515991426667@s.whatsapp.net'
			const now = Math.floor(Date.now() / 1000)
			receipts.recordUserReceipt({
				chatJid,
				fromMe: true,
				keyId: 'IDEMPOTENT',
				receiptUserJid: chatJid,
				kind: 'read',
				timestamp: now
			})
			const messageRowId = messageStore.recordMessage({
				chatJid,
				fromMe: true,
				keyId: 'IDEMPOTENT',
				timestamp: now - 1
			})

			expect(receipts.replayOrphaned(chatJid, true, 'IDEMPOTENT')).toBe(1)
			expect(receipts.replayOrphaned(chatJid, true, 'IDEMPOTENT')).toBe(0)
			expect(receipts.listUserReceipts(messageRowId)).toHaveLength(1)
		})

		it('replays successive bounded batches in one transaction', () => {
			const db = store.handle('msgstore.db')
			const messageStore = new MessageStoreBackend(db, jidMap)
			const receipts = new ReceiptBackend(db, jidMap, messageStore)
			const chatJid = '5515991426667@s.whatsapp.net'
			const now = Math.floor(Date.now() / 1000)
			const receiptCount = RECEIPT_ORPHAN_REPLAY_LIMIT + 1

			for (let index = 0; index < receiptCount; index++) {
				receipts.recordUserReceipt({
					chatJid,
					fromMe: true,
					keyId: 'MULTI-BATCH',
					receiptUserJid: `${5515000000000 + index}@s.whatsapp.net`,
					kind: index === receiptCount - 1 ? 'read' : 'delivery',
					timestamp: now + index
				})
			}

			const messageRowId = messageStore.recordMessage({
				chatJid,
				fromMe: true,
				keyId: 'MULTI-BATCH',
				timestamp: now - 1
			})

			expect(receipts.replayOrphaned(chatJid, true, 'MULTI-BATCH')).toBe(receiptCount)
			expect(receipts.listUserReceipts(messageRowId)).toHaveLength(receiptCount)
			expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_orphaned').get()).toMatchObject({ n: 0 })
			expect(messageStore.getMessageByKeyId(chatJid, true, 'MULTI-BATCH')?.status).toBe(ANDROID_MESSAGE_STATUS.READ)
		})

		it('does not let retained unknown statuses block a later valid orphan', () => {
			const db = store.handle('msgstore.db')
			const messageStore = new MessageStoreBackend(db, jidMap)
			const receipts = new ReceiptBackend(db, jidMap, messageStore)
			const chatJid = '5515991426667@s.whatsapp.net'
			const now = Math.floor(Date.now() / 1000)

			const unknownCount = RECEIPT_ORPHAN_REPLAY_LIMIT
			for (let index = 0; index <= unknownCount; index++) {
				receipts.recordUserReceipt({
					chatJid,
					fromMe: true,
					keyId: 'UNKNOWN-PREFIX',
					receiptUserJid: `${5514000000000 + index}@s.whatsapp.net`,
					kind: index === unknownCount ? 'read' : 'delivery',
					timestamp: now + index
				})
			}

			db.prepare(
				'UPDATE receipt_orphaned SET status = 99 WHERE _id IN ' +
					`(SELECT _id FROM receipt_orphaned WHERE key_id = ? ORDER BY _id ASC LIMIT ${unknownCount})`
			).run('UNKNOWN-PREFIX')
			const messageRowId = messageStore.recordMessage({
				chatJid,
				fromMe: true,
				keyId: 'UNKNOWN-PREFIX',
				timestamp: now - 1
			})

			expect(receipts.replayOrphaned(chatJid, true, 'UNKNOWN-PREFIX')).toBe(1)
			expect(receipts.listUserReceipts(messageRowId)).toHaveLength(1)
			expect(
				db.prepare('SELECT COUNT(*) AS n FROM receipt_orphaned WHERE key_id = ?').get('UNKNOWN-PREFIX')
			).toMatchObject({ n: unknownCount })
			expect(messageStore.getMessageByKeyId(chatJid, true, 'UNKNOWN-PREFIX')?.status).toBe(ANDROID_MESSAGE_STATUS.READ)
		})

		it('prunes orphan receipts after Androids 60-day retention window', () => {
			const db = store.handle('msgstore.db')
			const messageStore = new MessageStoreBackend(db, jidMap)
			const receipts = new ReceiptBackend(db, jidMap, messageStore)
			const now = Math.floor(Date.now() / 1000)
			receipts.recordUserReceipt({
				chatJid: 'expired@s.whatsapp.net',
				fromMe: true,
				keyId: 'EXPIRED',
				receiptUserJid: 'expired@s.whatsapp.net',
				kind: 'read',
				timestamp: now - RECEIPT_ORPHAN_TTL_SECONDS - 1
			})

			expect(receipts.pruneExpiredOrphaned(now)).toBe(1)
			expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_orphaned').get()).toMatchObject({ n: 0 })
		})

		it('assigns a local arrival time when an orphan receipt has no server timestamp', () => {
			const db = store.handle('msgstore.db')
			const messageStore = new MessageStoreBackend(db, jidMap)
			const receipts = new ReceiptBackend(db, jidMap, messageStore)
			const before = Math.floor(Date.now() / 1000)

			receipts.recordUserReceipt({
				chatJid: 'missing-time@s.whatsapp.net',
				fromMe: true,
				keyId: 'MISSING-TIME',
				receiptUserJid: 'missing-time@s.whatsapp.net',
				kind: 'read',
				timestamp: 0
			})

			const row = db.prepare('SELECT timestamp FROM receipt_orphaned WHERE key_id = ?').get('MISSING-TIME') as {
				timestamp: number
			}
			expect(row.timestamp).toBeGreaterThanOrEqual(before)
			expect(row.timestamp).toBeLessThanOrEqual(Math.floor(Date.now() / 1000))
		})

		it('throttles automatic orphan retention scans across message replays', () => {
			const db = store.handle('msgstore.db')
			const messageStore = new MessageStoreBackend(db, jidMap)
			const receipts = new ReceiptBackend(db, jidMap, messageStore)
			const expiredTimestamp = Math.floor(Date.now() / 1000) - RECEIPT_ORPHAN_TTL_SECONDS - 1
			const addExpired = (keyId: string) =>
				receipts.recordUserReceipt({
					chatJid: 'expired-throttle@s.whatsapp.net',
					fromMe: true,
					keyId,
					receiptUserJid: 'expired-throttle@s.whatsapp.net',
					kind: 'read',
					timestamp: expiredTimestamp
				})

			addExpired('FIRST-EXPIRED')
			receipts.replayOrphaned('missing@s.whatsapp.net', true, 'NO-MESSAGE-1')
			expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_orphaned').get()).toMatchObject({ n: 0 })

			addExpired('SECOND-EXPIRED')
			receipts.replayOrphaned('missing@s.whatsapp.net', true, 'NO-MESSAGE-2')
			expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_orphaned').get()).toMatchObject({ n: 1 })
		})

		it('routes a device receipt for an add-on (reaction) to message_add_on_receipt_device', () => {
			const messageStore = new MessageStoreBackend(store.handle('msgstore.db'), jidMap)
			const addOns = new MessageAddOnBackend(store.handle('msgstore.db'), jidMap, messageStore)
			const receipts = new ReceiptBackend(store.handle('msgstore.db'), jidMap, messageStore)
			const chatJid = '5515991426667@s.whatsapp.net'
			const parentRowId = messageStore.recordMessage({
				chatJid,
				fromMe: true,
				keyId: 'MSG-PARENT-AR',
				timestamp: 1_000
			})

			// A reaction we sent, addressed by its OWN key id (a message_add_on row,
			// not a message row).
			addOns.recordReaction({
				chatJid,
				fromMe: true,
				keyId: 'REACT-1',
				parentMessageRowId: parentRowId,
				timestamp: 1_050,
				reaction: '👍',
				senderTimestamp: 1_050
			})

			// A device receipt whose target is the reaction — must land in the
			// add-on receipt table, NOT receipt_orphaned.
			receipts.recordDeviceReceipt({
				chatJid,
				fromMe: true,
				keyId: 'REACT-1',
				receiptDeviceJid: `${chatJid.split('@')[0]}:5@s.whatsapp.net`,
				timestamp: 1_100
			})

			const db = store.handle('msgstore.db')
			expect(db.prepare('SELECT COUNT(*) AS n FROM message_add_on_receipt_device').get()).toMatchObject({ n: 1 })
			expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_orphaned').get()).toMatchObject({ n: 0 })

			// Idempotent per device (upsert, not a duplicate row).
			receipts.recordDeviceReceipt({
				chatJid,
				fromMe: true,
				keyId: 'REACT-1',
				receiptDeviceJid: `${chatJid.split('@')[0]}:5@s.whatsapp.net`,
				timestamp: 1_200
			})
			expect(db.prepare('SELECT COUNT(*) AS n FROM message_add_on_receipt_device').get()).toMatchObject({ n: 1 })
		})
	})

	describe('MessageMediaBackend', () => {
		it('records media metadata, thumbnail, and audio waveform', () => {
			const messageStore = new MessageStoreBackend(store.handle('msgstore.db'), jidMap)
			const media = new MessageMediaBackend(store.handle('msgstore.db'))
			const chatJid = '5515991426667@s.whatsapp.net'
			const rowId = messageStore.recordMessage({ chatJid, fromMe: false, keyId: 'MSG-MEDIA', timestamp: 1_000 })

			media.recordMedia({
				messageRowId: rowId,
				mimeType: 'image/jpeg',
				fileLength: 12_345,
				mediaKey: Buffer.from([1, 2, 3]),
				fileSha256: Buffer.from([4, 5, 6]),
				width: 1280,
				height: 720,
				caption: 'a photo'
			})
			media.recordThumbnail({ messageRowId: rowId, thumbnail: Buffer.from([9, 9, 9]) })
			media.recordAudioData({ messageRowId: rowId, waveform: Buffer.from([1, 1, 1]) })

			const mediaRow = store
				.handle('msgstore.db')
				.prepare('SELECT * FROM message_media WHERE message_row_id = ?')
				.get(rowId) as Record<string, unknown>
			expect(mediaRow).toMatchObject({ mime_type: 'image/jpeg', width: 1280, height: 720, media_caption: 'a photo' })

			const thumb = store
				.handle('msgstore.db')
				.prepare('SELECT thumbnail FROM message_thumbnail WHERE message_row_id = ?')
				.get(rowId) as { thumbnail: Uint8Array }
			expect(Buffer.from(thumb.thumbnail)).toEqual(Buffer.from([9, 9, 9]))
		})

		it('recordAudioData is a no-op when no waveform is provided', () => {
			const media = new MessageMediaBackend(store.handle('msgstore.db'))
			media.recordAudioData({ messageRowId: 1, waveform: null })
			const rows = store.handle('msgstore.db').prepare('SELECT * FROM audio_data').all()
			expect(rows).toHaveLength(0)
		})
	})

	describe('MessageAddOnBackend', () => {
		it('records a reaction linked to its parent message', () => {
			const messageStore = new MessageStoreBackend(store.handle('msgstore.db'), jidMap)
			const addOns = new MessageAddOnBackend(store.handle('msgstore.db'), jidMap, messageStore)
			const chatJid = '5515991426667@s.whatsapp.net'
			const parentRowId = messageStore.recordMessage({ chatJid, fromMe: false, keyId: 'MSG-PARENT', timestamp: 1_000 })

			addOns.recordReaction({
				chatJid,
				fromMe: false,
				keyId: 'REACTION-1',
				senderJid: chatJid,
				parentMessageRowId: parentRowId,
				timestamp: 1_100,
				reaction: '❤️',
				senderTimestamp: 1_100
			})

			const addOnRow = store
				.handle('msgstore.db')
				.prepare('SELECT * FROM message_add_on WHERE key_id = ?')
				.get('REACTION-1') as { _id: number }
			expect(addOnRow).toMatchObject({ parent_message_row_id: parentRowId })

			const reactionRow = store
				.handle('msgstore.db')
				.prepare('SELECT * FROM message_add_on_reaction WHERE message_add_on_row_id = ?')
				.get(addOnRow._id) as { reaction: string }
			expect(reactionRow.reaction).toBe('❤️')
		})

		it('records a poll, its options, and a vote that updates vote_total', () => {
			const messageStore = new MessageStoreBackend(store.handle('msgstore.db'), jidMap)
			const addOns = new MessageAddOnBackend(store.handle('msgstore.db'), jidMap, messageStore)
			const chatJid = '5515991426667@s.whatsapp.net'
			const pollRowId = messageStore.recordMessage({ chatJid, fromMe: true, keyId: 'MSG-POLL', timestamp: 1_000 })

			addOns.recordPoll({ messageRowId: pollRowId, selectableOptionsCount: 1 })
			const optA = addOns.recordPollOption({ messageRowId: pollRowId, optionSha256: 'hashA', optionName: 'Option A' })
			const optB = addOns.recordPollOption({ messageRowId: pollRowId, optionSha256: 'hashB', optionName: 'Option B' })

			addOns.recordPollVote({
				chatJid,
				fromMe: false,
				keyId: 'VOTE-1',
				senderJid: chatJid,
				parentMessageRowId: pollRowId,
				timestamp: 1_100,
				senderTimestamp: 1_100,
				selectedOptionRowIds: [optA]
			})

			let optionRows = store
				.handle('msgstore.db')
				.prepare('SELECT _id, vote_total FROM message_poll_option WHERE message_row_id = ?')
				.all(pollRowId) as { _id: number; vote_total: number }[]
			expect(optionRows.find(r => r._id === optA)?.vote_total).toBe(1)
			expect(optionRows.find(r => r._id === optB)?.vote_total).toBe(0)

			// Vote update — voter changes their mind to option B. Must replace, not add.
			addOns.recordPollVote({
				chatJid,
				fromMe: false,
				keyId: 'VOTE-1',
				senderJid: chatJid,
				parentMessageRowId: pollRowId,
				timestamp: 1_200,
				senderTimestamp: 1_200,
				selectedOptionRowIds: [optB]
			})

			optionRows = store
				.handle('msgstore.db')
				.prepare('SELECT _id, vote_total FROM message_poll_option WHERE message_row_id = ?')
				.all(pollRowId) as { _id: number; vote_total: number }[]
			expect(optionRows.find(r => r._id === optA)?.vote_total).toBe(0) // decremented — voter moved away from A
			expect(optionRows.find(r => r._id === optB)?.vote_total).toBe(1)
		})

		it('deduplicates poll selections and rejects an option from another poll', () => {
			const messageStore = new MessageStoreBackend(store.handle('msgstore.db'), jidMap)
			const addOns = new MessageAddOnBackend(store.handle('msgstore.db'), jidMap, messageStore)
			const chatJid = '5515991426667@s.whatsapp.net'
			const pollA = messageStore.recordMessage({ chatJid, fromMe: true, keyId: 'POLL-A', timestamp: 1_000 })
			const pollB = messageStore.recordMessage({ chatJid, fromMe: true, keyId: 'POLL-B', timestamp: 1_001 })
			const optionA = addOns.recordPollOption({ messageRowId: pollA, optionSha256: 'a', optionName: 'A' })
			const optionB = addOns.recordPollOption({ messageRowId: pollB, optionSha256: 'b', optionName: 'B' })

			addOns.recordPollVote({
				chatJid,
				fromMe: false,
				keyId: 'VOTE-DEDUP',
				senderJid: chatJid,
				parentMessageRowId: pollA,
				timestamp: 1_100,
				senderTimestamp: 1_100,
				selectedOptionRowIds: [optionA, optionA]
			})
			expect(
				store.handle('msgstore.db').prepare('SELECT vote_total FROM message_poll_option WHERE _id = ?').get(optionA)
			).toMatchObject({ vote_total: 1 })

			expect(() =>
				addOns.recordPollVote({
					chatJid,
					fromMe: false,
					keyId: 'VOTE-CROSS-POLL',
					senderJid: chatJid,
					parentMessageRowId: pollA,
					timestamp: 1_200,
					senderTimestamp: 1_200,
					selectedOptionRowIds: [optionB]
				})
			).toThrow('does not belong to parent message')
		})

		it('records a location and a vcard attached to a message', () => {
			const messageStore = new MessageStoreBackend(store.handle('msgstore.db'), jidMap)
			const addOns = new MessageAddOnBackend(store.handle('msgstore.db'), jidMap, messageStore)
			const chatJid = '5515991426667@s.whatsapp.net'
			const locRowId = messageStore.recordMessage({ chatJid, fromMe: false, keyId: 'MSG-LOC', timestamp: 1_000 })
			const vcardRowId = messageStore.recordMessage({ chatJid, fromMe: false, keyId: 'MSG-VCARD', timestamp: 1_001 })

			addOns.recordLocation({
				messageRowId: locRowId,
				chatJid,
				latitude: -23.5,
				longitude: -46.6,
				placeName: 'SP',
				liveLocationShareDurationSecs: 900,
				liveLocationSequenceNumber: 123,
				liveLocationFinalLatitude: -23.51,
				liveLocationFinalLongitude: -46.61,
				liveLocationFinalTimestampMs: 1_700_000_030_000,
				mapDownloadStatus: 0
			})
			addOns.recordVcard({ messageRowId: vcardRowId, vcard: 'BEGIN:VCARD\nEND:VCARD' })

			const locRow = store
				.handle('msgstore.db')
				.prepare('SELECT * FROM message_location WHERE message_row_id = ?')
				.get(locRowId) as Record<string, unknown>
			expect(locRow).toMatchObject({
				latitude: -23.5,
				longitude: -46.6,
				place_name: 'SP',
				live_location_share_duration: 900,
				live_location_sequence_number: 123,
				live_location_final_latitude: -23.51,
				live_location_final_longitude: -46.61,
				live_location_final_timestamp: 1_700_000_030_000,
				map_download_status: 0
			})

			addOns.recordFinalLiveLocation({
				messageRowId: locRowId,
				latitude: -23.52,
				longitude: -46.62,
				timestampMs: 1_700_000_060_000
			})
			expect(
				store
					.handle('msgstore.db')
					.prepare(
						'SELECT place_name, live_location_final_latitude, live_location_final_longitude, ' +
							'live_location_final_timestamp FROM message_location WHERE message_row_id = ?'
					)
					.get(locRowId)
			).toMatchObject({
				live_location_final_latitude: -23.52,
				live_location_final_longitude: -46.62,
				live_location_final_timestamp: 1_700_000_060_000
			})

			expect(
				addOns.recordFinalLiveLocation({
					messageRowId: locRowId,
					latitude: 0,
					longitude: 0,
					timestampMs: 1_700_000_059_000
				})
			).toBe(false)

			addOns.recordLocation({
				messageRowId: locRowId,
				chatJid,
				latitude: -23.53,
				longitude: -46.63,
				liveLocationShareDurationSecs: 900,
				liveLocationSequenceNumber: 124,
				liveLocationFinalLatitude: 0,
				liveLocationFinalLongitude: 0,
				liveLocationFinalTimestampMs: 1_700_000_059_000
			})
			expect(
				store
					.handle('msgstore.db')
					.prepare(
						'SELECT place_name, live_location_final_latitude, live_location_final_longitude, ' +
							'live_location_final_timestamp FROM message_location WHERE message_row_id = ?'
					)
					.get(locRowId)
			).toMatchObject({
				place_name: 'SP',
				live_location_final_latitude: -23.52,
				live_location_final_longitude: -46.62,
				live_location_final_timestamp: 1_700_000_060_000
			})

			const vcardRow = store
				.handle('msgstore.db')
				.prepare('SELECT * FROM message_vcard WHERE message_row_id = ?')
				.get(vcardRowId) as { vcard: string }
			expect(vcardRow.vcard).toContain('BEGIN:VCARD')
		})

		it('materializes the vCard embedded WA jids into message_vcard_jid', () => {
			const messageStore = new MessageStoreBackend(store.handle('msgstore.db'), jidMap)
			const addOns = new MessageAddOnBackend(store.handle('msgstore.db'), jidMap, messageStore)
			const chatJid = '5515991426667@s.whatsapp.net'
			const rowId = messageStore.recordMessage({ chatJid, fromMe: false, keyId: 'MSG-VCARD-JIDS', timestamp: 2_000 })

			// A vCard carrying two contactable numbers (two `waid=` params).
			const vcard =
				'BEGIN:VCARD\nVERSION:3.0\nFN:Ana\n' +
				'TEL;type=CELL;waid=5511999999999:+55 11 99999-9999\n' +
				'TEL;type=CELL;waid=5511888888888:+55 11 88888-8888\nEND:VCARD'
			addOns.recordVcard({ messageRowId: rowId, vcard })

			const db = store.handle('msgstore.db')
			const jidRows = db
				.prepare(
					'SELECT j.raw_string AS raw FROM message_vcard_jid mvj ' +
						'JOIN jid j ON j._id = mvj.vcard_jid_row_id WHERE mvj.message_row_id = ? ORDER BY mvj._id'
				)
				.all(rowId) as Array<{ raw: string }>
			expect(jidRows.map(r => r.raw)).toEqual(['5511999999999@s.whatsapp.net', '5511888888888@s.whatsapp.net'])

			// Idempotent: re-recording the same vcard must not duplicate jids.
			addOns.recordVcard({ messageRowId: rowId, vcard })
			const count = db.prepare('SELECT COUNT(*) AS n FROM message_vcard_jid WHERE message_row_id = ?').get(rowId) as {
				n: number
			}
			expect(count.n).toBe(2)
		})

		it('backfills message_vcard_jid for a card that exists without jids', () => {
			const messageStore = new MessageStoreBackend(store.handle('msgstore.db'), jidMap)
			const addOns = new MessageAddOnBackend(store.handle('msgstore.db'), jidMap, messageStore)
			const chatJid = '5515991426667@s.whatsapp.net'
			const rowId = messageStore.recordMessage({ chatJid, fromMe: false, keyId: 'MSG-VCARD-BF', timestamp: 2_500 })
			const vcard = 'BEGIN:VCARD\nTEL;type=CELL;waid=5511777777777:+55 11 77777-7777\nEND:VCARD'

			// Simulate a card recorded before jid extraction existed: insert the
			// message_vcard row directly, with NO jids.
			store
				.handle('msgstore.db')
				.prepare('INSERT INTO message_vcard (message_row_id, vcard) VALUES (?, ?)')
				.run(rowId, vcard)

			// A later reprocess must backfill the jids (not early-return).
			addOns.recordVcard({ messageRowId: rowId, vcard })
			const count = store
				.handle('msgstore.db')
				.prepare('SELECT COUNT(*) AS n FROM message_vcard_jid WHERE message_row_id = ?')
				.get(rowId) as { n: number }
			expect(count.n).toBe(1)
		})

		it('records interactive UI elements and reads them back (replace-on-redecode)', () => {
			const messageStore = new MessageStoreBackend(store.handle('msgstore.db'), jidMap)
			const addOns = new MessageAddOnBackend(store.handle('msgstore.db'), jidMap, messageStore)
			const chatJid = '5515991426667@s.whatsapp.net'
			const rowId = messageStore.recordMessage({ chatJid, fromMe: false, keyId: 'MSG-UI', timestamp: 3_000 })

			addOns.recordUiElements(rowId, [
				{ elementType: UI_ELEMENT_TYPE.QUICK_REPLY, buttonText: 'Yes', elementContent: 'id-yes', footerText: 'ft' },
				{ elementType: UI_ELEMENT_TYPE.QUICK_REPLY, buttonText: 'No', elementContent: 'id-no', footerText: 'ft' }
			])

			const read = addOns.getUiElements(rowId)
			expect(read.map(e => e.buttonText)).toEqual(['Yes', 'No'])
			expect(read[0]).toMatchObject({
				elementType: UI_ELEMENT_TYPE.QUICK_REPLY,
				elementContent: 'id-yes',
				footerText: 'ft'
			})

			addOns.recordUiElements(rowId, [
				{
					elementType: UI_ELEMENT_TYPE.NATIVE_FLOW,
					buttonText: 'First',
					elementContent: '{"id":"first"}',
					nativeFlowName: 'quick_reply',
					context: { containerType: 'carousel', cardIndex: 0, buttonIndex: 0 }
				},
				{
					elementType: UI_ELEMENT_TYPE.NATIVE_FLOW,
					buttonText: 'Second',
					elementContent: '{"id":"second"}',
					nativeFlowName: 'quick_reply',
					context: { containerType: 'carousel', cardIndex: 1, buttonIndex: 0 }
				}
			])
			expect(addOns.getUiElementsWithContext(rowId).map(e => e.context)).toEqual([
				{ containerType: 'carousel', cardIndex: 0, buttonIndex: 0 },
				{ containerType: 'carousel', cardIndex: 1, buttonIndex: 0 }
			])
			expect(addOns.getUiElementsWithContext(rowId).map(e => e.nativeFlowName)).toEqual(['quick_reply', 'quick_reply'])
			// The compatibility reader retains its original row shape.
			expect(addOns.getUiElements(rowId)[0]).not.toHaveProperty('context')

			// A context failure rolls the entire replacement back. Existing buttons
			// remain available to both readers instead of exposing a partial layout.
			expect(() =>
				addOns.recordUiElements(rowId, [
					{
						elementType: UI_ELEMENT_TYPE.NATIVE_FLOW,
						buttonText: 'Invalid',
						context: { containerType: 'carousel', cardIndex: -1, buttonIndex: 0 }
					}
				])
			).toThrow()
			expect(addOns.getUiElements(rowId).map(e => e.buttonText)).toEqual(['First', 'Second'])
			expect(addOns.getUiElementsWithContext(rowId).map(e => e.context)).toEqual([
				{ containerType: 'carousel', cardIndex: 0, buttonIndex: 0 },
				{ containerType: 'carousel', cardIndex: 1, buttonIndex: 0 }
			])

			// Replace-on-redecode: re-recording swaps the set, never duplicates.
			addOns.recordUiElements(rowId, [{ elementType: UI_ELEMENT_TYPE.LIST, buttonText: 'Open' }])
			expect(addOns.getUiElements(rowId).map(e => e.buttonText)).toEqual(['Open'])
			const contextCount = store
				.handle('msgstore.db')
				.prepare('SELECT COUNT(*) AS n FROM message_ui_element_context')
				.get() as { n: number }
			expect(contextCount.n).toBe(0)

			// Root native-flow buttons preserve their internal action key without
			// pretending it is the user-visible label or carousel context.
			addOns.recordUiElements(rowId, [
				{
					elementType: UI_ELEMENT_TYPE.NATIVE_FLOW,
					buttonText: 'Visit',
					elementContent: '{"display_text":"Visit","url":"https://example.com"}',
					nativeFlowName: 'cta_url'
				}
			])
			const rootNative = addOns.getUiElementsWithContext(rowId)[0]
			expect(rootNative).toMatchObject({ buttonText: 'Visit', nativeFlowName: 'cta_url' })
			expect(rootNative).not.toHaveProperty('context')

			// An empty set CLEARS — a re-decode that yields no UI must not leave
			// stale rows behind.
			addOns.recordUiElements(rowId, [])
			expect(addOns.getUiElements(rowId)).toHaveLength(0)
		})
	})

	describe('LidChatStateBackend', () => {
		it('marks is_pn_shared idempotently (one row per LID) sharing the jid table', () => {
			const backend = new LidChatStateBackend(store.handle('msgstore.db'), jidMap)
			const lidUser = '123456789'

			backend.markPnShared(lidUser)
			backend.markPnShared(lidUser) // idempotent

			const db = store.handle('msgstore.db')
			const count = db.prepare('SELECT COUNT(*) AS n FROM lid_chat_state').get() as { n: number }
			expect(count.n).toBe(1)
			// The row hangs off the SAME jid row storeMapping would resolve for this LID.
			const jidRowId = jidMap.resolveJidRowId(lidUser)
			const row = db.prepare('SELECT is_pn_shared FROM lid_chat_state WHERE jid_row_id = ?').get(jidRowId) as {
				is_pn_shared: number
			}
			expect(row.is_pn_shared).toBe(1)
		})
	})
})
