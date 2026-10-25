/**
 * Typed static/live-location storage backed by WhatsApp's `location.db`
 * schema.
 *
 * Mobile parity details:
 *   - timestamps and `expires` are unix milliseconds;
 *   - the live share duration is carried by `<enc duration="…">`, outside
 *     `LiveLocationMessage`;
 *   - a received duration of zero uses Java's `Long.MAX_VALUE` sentinel;
 *   - `remote_resource` is the sender/recipient user jid, never an invented
 *     gateway placeholder;
 *   - the canonical table has no gateway-only retention columns.
 */
import type { DeletedMessageKey, PendingLocationCleanup } from './message-store-backend'
import type { SqliteDbLike, SqliteStatementLike } from './types'

const SQLITE_LONG_MAX_TEXT = '9223372036854775807'

/**
 * JSON-safe representation exposed to JS callers for SQLite/Java Long.MAX.
 * The backend stores the exact signed-64-bit value in SQLite.
 */
export const LOCATION_OPEN_ENDED_EXPIRES_MS = Number.MAX_SAFE_INTEGER

export type LocationCacheRow = {
	jid: string
	latitude: number
	longitude: number
	accuracy: number
	speed: number
	bearing: number
	/** Unix milliseconds. */
	locationTs: number
}

export type LocationSharerRow = {
	remoteJid: string
	fromMe: number
	remoteResource: string
	/** Unix milliseconds, or {@link LOCATION_OPEN_ENDED_EXPIRES_MS}. */
	expires: number
	messageId: string
	/**
	 * @deprecated Compatibility-only input from the former retention
	 * heuristic. It is ignored and is never persisted.
	 */
	receivedTs?: number
}

const toDbExpires = (expires: number): number | string =>
	expires >= LOCATION_OPEN_ENDED_EXPIRES_MS ? SQLITE_LONG_MAX_TEXT : expires

const fromDbExpires = (expires: number): number =>
	expires >= LOCATION_OPEN_ENDED_EXPIRES_MS ? LOCATION_OPEN_ENDED_EXPIRES_MS : expires

export class LocationBackend {
	private readonly stmts: {
		replaceLocationCache: SqliteStatementLike
		getLocationCache: SqliteStatementLike
		replaceLocationKeyDistribution: SqliteStatementLike
		getLocationKeyDistribution: SqliteStatementLike
		replaceLocationSharer: SqliteStatementLike
		getLocationSharer: SqliteStatementLike
		listLocationSharers: SqliteStatementLike
		listActiveLocationSharers: SqliteStatementLike
		endLocationSharer: SqliteStatementLike
		endLocationSharersForMessage: SqliteStatementLike
		getSharerResourcesForMessage: SqliteStatementLike
		deleteLocationCacheWithoutReceivedShare: SqliteStatementLike
	}

	/**
	 * `opts` is retained for source compatibility with older callers. The old
	 * received-share retention heuristic is intentionally no longer applied.
	 */
	constructor(
		private readonly db: SqliteDbLike,
		_opts?: { retentionSecs?: number; pruneIntervalMs?: number }
	) {
		void _opts
		this.stmts = {
			replaceLocationCache: this.db.prepare(
				'INSERT INTO location_cache ' +
					'(jid, latitude, longitude, accuracy, speed, bearing, location_ts) VALUES (?, ?, ?, ?, ?, ?, ?) ' +
					'ON CONFLICT(jid) DO UPDATE SET ' +
					'latitude = excluded.latitude, longitude = excluded.longitude, accuracy = excluded.accuracy, ' +
					'speed = excluded.speed, bearing = excluded.bearing, location_ts = excluded.location_ts ' +
					'WHERE excluded.location_ts >= location_cache.location_ts'
			),
			getLocationCache: this.db.prepare(
				'SELECT jid, latitude, longitude, accuracy, speed, bearing, location_ts FROM location_cache WHERE jid = ?'
			),
			replaceLocationKeyDistribution: this.db.prepare(
				'INSERT INTO location_key_distribution (jid, sent_to_server) VALUES (?, ?) ' +
					'ON CONFLICT(jid) DO UPDATE SET sent_to_server = excluded.sent_to_server'
			),
			getLocationKeyDistribution: this.db.prepare('SELECT sent_to_server FROM location_key_distribution WHERE jid = ?'),
			replaceLocationSharer: this.db.prepare(
				'INSERT OR REPLACE INTO location_sharer ' +
					'(remote_jid, from_me, remote_resource, expires, message_id) VALUES (?, ?, ?, ?, ?)'
			),
			getLocationSharer: this.db.prepare(
				'SELECT remote_jid, from_me, remote_resource, expires, message_id FROM location_sharer ' +
					'WHERE remote_jid = ? AND from_me = ? AND remote_resource = ? AND message_id = ?'
			),
			listLocationSharers: this.db.prepare(
				'SELECT remote_jid, from_me, remote_resource, expires, message_id FROM location_sharer ORDER BY _id'
			),
			listActiveLocationSharers: this.db.prepare(
				'SELECT remote_jid, from_me, remote_resource, expires, message_id FROM location_sharer ' +
					'WHERE expires >= ? ORDER BY _id DESC'
			),
			endLocationSharer: this.db.prepare(
				'DELETE FROM location_sharer WHERE remote_jid = ? AND from_me = ? AND remote_resource = ? AND message_id = ?'
			),
			endLocationSharersForMessage: this.db.prepare(
				'DELETE FROM location_sharer WHERE remote_jid = ? AND from_me = ? AND message_id = ?'
			),
			getSharerResourcesForMessage: this.db.prepare(
				'SELECT DISTINCT remote_resource FROM location_sharer WHERE remote_jid = ? AND from_me = ? AND message_id = ?'
			),
			deleteLocationCacheWithoutReceivedShare: this.db.prepare(
				'DELETE FROM location_cache WHERE jid = ? AND NOT EXISTS ' +
					'(SELECT 1 FROM location_sharer WHERE from_me = 0 AND remote_resource = ?)'
			)
		}
	}

	upsertLocationCache(row: LocationCacheRow): void {
		this.stmts.replaceLocationCache.run(
			row.jid,
			row.latitude,
			row.longitude,
			row.accuracy,
			row.speed,
			row.bearing,
			row.locationTs
		)
	}

	getLocationCache(jid: string): LocationCacheRow | null {
		const r = this.stmts.getLocationCache.get(jid) as
			| {
					jid: string
					latitude: number
					longitude: number
					accuracy: number
					speed: number
					bearing: number
					location_ts: number
			  }
			| undefined
		if (!r) return null
		return {
			jid: r.jid,
			latitude: r.latitude,
			longitude: r.longitude,
			accuracy: r.accuracy,
			speed: r.speed,
			bearing: r.bearing,
			locationTs: r.location_ts
		}
	}

	setLocationKeyDistribution(jid: string, sentToServer: boolean): void {
		this.stmts.replaceLocationKeyDistribution.run(jid, sentToServer ? 1 : 0)
	}

	getLocationKeyDistribution(jid: string): boolean | null {
		const row = this.stmts.getLocationKeyDistribution.get(jid) as { sent_to_server: number | boolean } | undefined
		return row ? Number(row.sent_to_server) === 1 : null
	}

	upsertLocationSharer(row: LocationSharerRow): void {
		this.stmts.replaceLocationSharer.run(
			row.remoteJid,
			row.fromMe,
			row.remoteResource,
			toDbExpires(row.expires),
			row.messageId
		)
	}

	getLocationSharer(
		remoteJid: string,
		fromMe: number,
		remoteResource: string,
		messageId: string
	): LocationSharerRow | null {
		const r = this.stmts.getLocationSharer.get(remoteJid, fromMe, remoteResource, messageId) as
			| { remote_jid: string; from_me: number; remote_resource: string; expires: number; message_id: string }
			| undefined
		return r ? this.mapSharer(r) : null
	}

	listLocationSharers(): LocationSharerRow[] {
		const rows = this.stmts.listLocationSharers.all() as Array<{
			remote_jid: string
			from_me: number
			remote_resource: string
			expires: number
			message_id: string
		}>
		return rows.map(row => this.mapSharer(row))
	}

	/** Returns rows whose official millisecond expiry has not elapsed. */
	listActiveLocationSharers(nowMs: number): LocationSharerRow[] {
		const rows = this.stmts.listActiveLocationSharers.all(nowMs) as Array<{
			remote_jid: string
			from_me: number
			remote_resource: string
			expires: number
			message_id: string
		}>
		return rows.map(row => this.mapSharer(row))
	}

	endLocationSharer(remoteJid: string, fromMe: number, remoteResource: string, messageId: string): boolean {
		return this.stmts.endLocationSharer.run(remoteJid, fromMe, remoteResource, messageId).changes > 0
	}

	endLocationSharersForMessage(remoteJid: string, fromMe: number, messageId: string): number {
		return this.stmts.endLocationSharersForMessage.run(remoteJid, fromMe, messageId).changes
	}

	/**
	 * Ends the shares of a deleted live-location message (revoked, deleted for
	 * me, or removed by a clear/delete of its chat): deletes its sharer rows
	 * (`remote_jid`, `from_me`, `message_id`) under each chat form in
	 * `remoteJids` (the chat's PN and LID forms, as a share is recorded under the
	 * chat text its message carried) and, for a received share, the
	 * `location_cache` row of each of their senders (`remote_resource`) left with
	 * no received share. With `remoteResources`, only the sharer rows of those
	 * senders are ended (a revoke ends the shares of the senders of the rows it
	 * revoked, see processMessage; the app stops the deleted message's own
	 * sender's share, `AJJ.java:134-138`). The app does this when it deletes the
	 * message: its deleted-messages notification (consumer 2.26.42.2
	 * `C252819r.java:701` -> `FLE.java:177-180` -> `C09350bu.java:94-98`,
	 * `C09350bu.A0V` for every deletion) reaches the live-location observer
	 * (`AJJ.java:95-138`, `AJJ.C1x`/`C1w`), which cancels an
	 * own share with reason MESSAGE_DELETED (`C13W.java:349`) and stops a received
	 * share whose message is the deleted one (`C13W.java:662-689`: sharer rows
	 * deleted, `I14.java:105-122`; then `A0I`, `C13W.java:897-910`, deletes the
	 * cached location of every user left with no received share,
	 * `I14.java:226-236`). Returns the number of sharer and cache rows deleted.
	 */
	endRevokedLocationShares(
		remoteJids: string | readonly string[],
		fromMe: number,
		messageId: string,
		options: { remoteResources?: readonly string[] } = {}
	): { sharers: number; caches: number } {
		const chats = [...new Set(typeof remoteJids === 'string' ? [remoteJids] : remoteJids)]
		const only = options.remoteResources ? new Set(options.remoteResources) : undefined
		return this.db.transaction(() => {
			let sharers = 0
			const ended = new Set<string>()
			for (const remoteJid of chats) {
				const resources = (
					this.stmts.getSharerResourcesForMessage.all(remoteJid, fromMe, messageId) as Array<{
						remote_resource: string
					}>
				).map(row => row.remote_resource)
				for (const resource of resources) {
					if (only && !only.has(resource)) continue
					if (this.stmts.endLocationSharer.run(remoteJid, fromMe, resource, messageId).changes) {
						sharers++
						ended.add(resource)
					}
				}
			}

			let caches = 0
			if (!fromMe) {
				for (const resource of ended)
					caches += this.stmts.deleteLocationCacheWithoutReceivedShare.run(resource, resource).changes
			}

			return { sharers, caches }
		})()
	}

	/**
	 * {@link endRevokedLocationShares} for every deleted message key (see
	 * {@link endLocationSharesOnMessageDelete}), in one location.db transaction:
	 * all of them commit, or none. Returns the totals.
	 */
	endDeletedMessagesLocationShares(
		deleted: ReadonlyArray<{
			chatForms: readonly string[]
			fromMe: boolean
			keyId: string
			remoteResources?: readonly string[]
		}>
	): { sharers: number; caches: number } {
		return this.db.transaction(() => {
			const total = { sharers: 0, caches: 0 }
			for (const key of deleted) {
				if (!key.keyId) continue
				const ended = this.endRevokedLocationShares(
					key.chatForms,
					key.fromMe ? 1 : 0,
					key.keyId,
					key.remoteResources ? { remoteResources: key.remoteResources } : undefined
				)
				total.sharers += ended.sharers
				total.caches += ended.caches
			}

			return total
		})()
	}

	/**
	 * @deprecated The official client uses duration/final-location state, not
	 * a received-activity timeout. Kept as a harmless no-op for compatibility.
	 */
	pruneStaleReceivedSharers(_cutoff: number): number {
		void _cutoff
		return 0
	}

	private mapSharer(row: {
		remote_jid: string
		from_me: number
		remote_resource: string
		expires: number
		message_id: string
	}): LocationSharerRow {
		return {
			remoteJid: row.remote_jid,
			fromMe: row.from_me,
			remoteResource: row.remote_resource,
			expires: fromDbExpires(row.expires),
			messageId: row.message_id
		}
	}
}

/**
 * The msgstore.db side of the location.db cleanup of deleted messages
 * (`MessageStoreBackend`): its deletions queue the cleanup in their own
 * transaction (`engine_pending_location_cleanup`) and notify after it.
 */
export interface LocationCleanupQueue {
	onMessagesDeleted(listener: (deleted: DeletedMessageKey[]) => void): () => void
	queueLocationCleanups(entries: readonly PendingLocationCleanup[]): void
	pendingLocationCleanups(limit: number): PendingLocationCleanup[]
	pendingLocationCleanup(chatJid: string, fromMe: boolean, keyId: string): PendingLocationCleanup | null
	completeLocationCleanups(entries: ReadonlyArray<Pick<PendingLocationCleanup, 'chatJid' | 'fromMe' | 'keyId'>>): void
}

/** Queued cleanups one drain step ends at most: the work of one turn. */
const LOCATION_CLEANUP_STEP = 128

/**
 * One bounded drain step: ends the oldest queued cleanups (at most `limit`) in
 * one location.db transaction and, only after it committed, removes them from
 * the msgstore.db queue in a second one. The two files never commit together:
 * a failure in either leaves the cleanups queued (never dropped) and throws,
 * and one re-run after a crash between the commits ends nothing more. `more`
 * is true when the step was full.
 */
export const drainPendingLocationCleanups = (
	messageStore: LocationCleanupQueue,
	locations: LocationBackend,
	limit = LOCATION_CLEANUP_STEP
): { ended: number; more: boolean } => {
	const pending = messageStore.pendingLocationCleanups(limit)
	if (!pending.length) return { ended: 0, more: false }
	locations.endDeletedMessagesLocationShares(pending)
	messageStore.completeLocationCleanups(pending)
	return { ended: pending.length, more: pending.length === limit }
}

/**
 * Ends the shares of one deleted message key through the queue, for a deletion
 * that keeps its message row (a revoke): the cleanup is queued in msgstore.db
 * first, ended in location.db, then removed from the queue. A key already
 * queued ends with what the queue holds for it after the merge. A location.db
 * failure leaves the key queued for the next drain and throws. Without a queue,
 * or when msgstore.db cannot queue it, the shares are ended directly
 * ({@link LocationBackend.endDeletedMessagesLocationShares}), with no retry.
 */
export const endLocationSharesThroughQueue = (
	messageStore: LocationCleanupQueue | undefined,
	locations: LocationBackend,
	cleanup: PendingLocationCleanup
): { sharers: number; caches: number } => {
	let queued: PendingLocationCleanup | undefined
	try {
		messageStore?.queueLocationCleanups([cleanup])
		queued = messageStore?.pendingLocationCleanup(cleanup.chatJid, cleanup.fromMe, cleanup.keyId) ?? undefined
	} catch {
		// not queued: ended directly below, as without a queue
	}

	const ended = locations.endDeletedMessagesLocationShares([queued ?? cleanup])
	if (queued && messageStore) messageStore.completeLocationCleanups([queued])
	return ended
}

/**
 * Wires the msgstore.db deletions to `location.db`, as the app's live-location
 * observer follows its deleted-messages notification (see
 * {@link LocationBackend.endRevokedLocationShares}): every message a
 * delete-for-me or a clear/delete of its chat removes ends its share and the
 * cached location of a sender left with no received share. The deletion queues
 * that cleanup in its own msgstore transaction; this drains the queue now (an
 * open) and after every deletion, one bounded step per turn, continuing on the
 * next turn while a step comes back full. A failure is logged and never
 * affects the deletion: the cleanup stays queued for the next deletion or
 * open. The app runs its observer after the deletion commits, on a background
 * executor and with no queue (consumer 2.26.42.2: commit `C233411t.java:2690`,
 * post `:3267`, notification `RunnableC34691FJe.java:53`), and its startup
 * checks shares against expiry and known chats, never against the stored
 * messages (`I12.java:26-30` -> `C13W.java:434-641`); the queue is the
 * engine's, as a received share without duration here never expires. Returns
 * the unsubscribe function.
 */
export const endLocationSharesOnMessageDelete = (
	messageStore: LocationCleanupQueue,
	locations: LocationBackend,
	logger?: { warn(obj: unknown, msg?: string): void }
): (() => void) => {
	let next: ReturnType<typeof setImmediate> | undefined
	let wired = true
	const drain = () => {
		if (!wired) return
		try {
			if (drainPendingLocationCleanups(messageStore, locations).more && !next) {
				next = setImmediate(() => {
					next = undefined
					drain()
				})
			}
		} catch (err) {
			logger?.warn(
				{ err },
				'failed to end the location.db shares of deleted messages; they stay queued for the next deletion or open'
			)
		}
	}

	const unsubscribe = messageStore.onMessagesDeleted(() => drain())
	drain()
	return () => {
		wired = false
		unsubscribe()
		if (next) clearImmediate(next)
		next = undefined
	}
}
