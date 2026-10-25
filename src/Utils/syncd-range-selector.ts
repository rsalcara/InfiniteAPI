import type { SyncdMessageRange, SyncdMessageRangeDelete, WAMessageKey } from '../Types'
import { parseSyncdRangeJid } from './syncd-range-jid'

export type NativeRangeMessage = {
	rowId: number
	key: WAMessageKey
	sortId: number
	timestampMs: number
	receiptServerTimestampMs: number
	status: number | null
	starred: boolean
	messageType: number | null
	systemStubType?: number
	expireTimestampMs?: number | null
	keepInChat?: boolean
	viewMode?: number | null
}

const RECENT_SYSTEM_TYPES = new Set([
	28, 4, 7, 10, 12, 14, 18, 67, 201, 129, 20, 79, 5, 51, 52, 13, 22, 23, 24, 25, 26, 34, 35, 36, 46, 47, 48, 49, 50, 55,
	37, 39, 40, 41, 42, 43, 44, 45, 56, 57, 59, 60, 61, 69, 62, 63, 64, 65, 66, 68, 71, 75, 113, 112, 114, 116, 122, 123,
	124, 144, 125, 126, 127, 128, 76, 77, 78, 86, 87, 90, 93, 94, 97, 98, 105, 106, 108, 109, 171, 143, 148, 149, 147,
	155, 156, 166, 194, 218, 219
])

export const nativeRangeClock = (row: NativeRangeMessage): number =>
	row.key.fromMe && row.status === 0
		? 0
		: row.key.fromMe && row.receiptServerTimestampMs > 0
			? row.receiptServerTimestampMs
			: row.timestampMs

const identity = (key: WAMessageKey) =>
	JSON.stringify([
		parseSyncdRangeJid(key.remoteJid)?.identity,
		!!key.fromMe,
		key.id,
		parseSyncdRangeJid(key.participant)?.identity ?? null
	])

/** EN6.A03: timestamp is deliberately not part of key equality. */
export const syncdRangeCovers = (incoming: SyncdMessageRange, local: SyncdMessageRange): boolean => {
	const keys = new Set(incoming.messages.map(entry => identity(entry.key)))
	return local.messages.every(
		entry =>
			(entry.timestamp !== 0 && entry.timestamp <= (incoming.lastMessageTimestamp ?? 0)) ||
			keys.has(identity(entry.key))
	)
}

/**
 * The app's range comparison (consumer 2.26.42.2 `C32823Edk.java:190-197`, Business
 * 2.26.40.73 `EN6.A00`): 2 when each range covers the other, 0 when only `a`
 * covers `b`, 1 when only `b` covers `a`, 3 when neither does. Coverage reads
 * only the keys of the covered range, never its watermarks (`C32823Edk.java:125-137`).
 */
export const compareSyncdRanges = (a: SyncdMessageRange, b: SyncdMessageRange): 0 | 1 | 2 | 3 => {
	const aCoversB = syncdRangeCovers(a, b)
	const bCoversA = syncdRangeCovers(b, a)
	return aCoversB ? (bCoversA ? 2 : 0) : bCoversA ? 1 : 3
}

/**
 * The app's range merge (consumer 2.26.42.2 `C32823Edk.java:34-57`, Business
 * 2.26.40.73 `EN6.A01`), in the wire seconds the mirror keeps: the larger
 * watermarks; the timed keys of both (the first range's entry wins for a key in
 * both) without those older than the merged last watermark, at most the newest
 * 1000, the last watermark then raised to the oldest kept one; the untimed keys of
 * both; the system watermark only while it is after the last one.
 */
export const mergeSyncdRanges = (a: SyncdMessageRange, b: SyncdMessageRange): SyncdMessageRange => {
	let last = Math.max(a.lastMessageTimestamp ?? 0, b.lastMessageTimestamp ?? 0)
	const system = Math.max(a.lastSystemMessageTimestamp ?? 0, b.lastSystemMessageTimestamp ?? 0)
	const timed = new Map<string, SyncdMessageRange['messages'][number]>()
	const untimed = new Map<string, SyncdMessageRange['messages'][number]>()
	for (const entry of [...a.messages, ...b.messages]) {
		const set = entry.timestamp === 0 ? untimed : timed
		const key = identity(entry.key)
		if (!set.has(key)) set.set(key, entry)
	}

	let kept = [...timed.values()].filter(entry => entry.timestamp >= last)
	if (kept.length > 1000) {
		kept = kept.sort((x, y) => y.timestamp - x.timestamp).slice(0, 1000)
		last = kept[kept.length - 1]!.timestamp
	}

	return {
		...(last > 0 ? { lastMessageTimestamp: last } : {}),
		...(system > last ? { lastSystemMessageTimestamp: system } : {}),
		messages: [...kept, ...untimed.values()]
	}
}

/** Mirrors 0ol.A05, not a max(message.timestamp) approximation of the local range. */
export const createNativeLocalRange = (rows: readonly NativeRangeMessage[], nowMs: number): SyncdMessageRange => {
	const available = rows.filter(
		row =>
			row.expireTimestampMs === null ||
			row.expireTimestampMs === undefined ||
			row.expireTimestampMs >= nowMs ||
			row.keepInChat
	)
	const sorted = [...available].sort((a, b) => b.sortId - a.sortId)
	const ordinary = sorted.filter(row => row.messageType !== 7)
	const lastMs = ordinary
		.filter(row => !row.key.fromMe)
		.slice(0, 1000)
		.reduce((max, row) => Math.max(max, row.timestampMs), 0)
	const systemMs =
		[...rows].sort((a, b) => b.sortId - a.sortId).find(row => row.key.fromMe && row.messageType === 7)?.timestampMs ?? 0
	const messages = ordinary
		.filter(row => {
			if (row.status === 7 || row.viewMode === 100) return false
			if (!row.key.fromMe) return row.timestampMs >= lastMs
			if (row.status === 0) return true
			if (row.status === 6) return false
			return nativeRangeClock(row) >= lastMs
		})
		.slice(0, 1000)
		.map(row => ({ key: row.key, timestamp: nativeRangeClock(row) / 1000 }))
	const last = Math.trunc(lastMs / 1000)
	const system = Math.trunc(systemMs / 1000)
	return { lastMessageTimestamp: last, ...(system > last ? { lastSystemMessageTimestamp: system } : {}), messages }
}

export type NativeRangeSelection = {
	rowIds: number[]
	coversAll: boolean
	deleteChat: boolean
	upperSortId: number
	lowerSortId: number
}

/** Native 8VJ.A02 interval boundaries; incomplete mirrors never authorize a chat removal. */
export const selectNativeRange = (
	event: SyncdMessageRangeDelete,
	rows: readonly NativeRangeMessage[],
	options: { complete?: boolean; nowMs?: number } = {}
): NativeRangeSelection => {
	const nowMs = options.nowMs ?? Date.now()
	const available = rows.filter(
		row =>
			row.expireTimestampMs === null ||
			row.expireTimestampMs === undefined ||
			row.expireTimestampMs >= nowMs ||
			row.keepInChat
	)
	const last = (event.range.lastMessageTimestamp ?? 0) * 1000
	const max = Math.max(last, (event.range.lastSystemMessageTimestamp ?? 0) * 1000)
	const coversAll = options.complete === true && syncdRangeCovers(event.range, createNativeLocalRange(rows, nowMs))
	// W4B 0WB.smali:5144-5175 binds [chat,max,max,now] to FIVE slots.
	// SQLiteProgram.java:71-80 pads the missing expiry argument with NULL.
	// The highest matching sort id, negative for a companion history row, or -1
	// when no row matches (W4B C0WB.java:1106-1113).
	const upperSortId =
		rows.reduce<number | undefined>((upper, row) => {
			if (row.expireTimestampMs !== null && row.expireTimestampMs !== undefined && !row.keepInChat) return upper
			const matches = !row.key.fromMe
				? row.timestampMs <= nowMs
				: row.status !== 0 &&
					(row.receiptServerTimestampMs > 0
						? row.receiptServerTimestampMs <= max
						: row.timestampMs > 0 && row.timestampMs <= max)
			return matches ? Math.max(upper ?? row.sortId, row.sortId) : upper
		}, undefined) ?? -1
	const window = available
		.filter(row => row.messageType !== 7 && row.sortId <= upperSortId)
		.sort((a, b) => b.sortId - a.sortId)
		.slice(0, 1000)
	const windowIds = new Set(window.map(row => row.rowId))
	const firstAtOrAfter = window.reduce(
		(min, row) => (nativeRangeClock(row) >= last ? Math.min(min, row.sortId) : min),
		Infinity
	)
	// The lower bound starts at -1 and only rises (W4B 8VJ.smali:914-972), so a
	// companion history row (negative sort id) never becomes it.
	const lowerSortId = window.reduce(
		(lower, row) => (row.sortId < firstAtOrAfter && nativeRangeClock(row) < last ? Math.max(lower, row.sortId) : lower),
		-1
	)
	// Explicit lookup uses the mutation chat plus (fromMe,id), not the embedded participant/chat.
	const explicit = new Set(event.range.messages.map(entry => JSON.stringify([!!entry.key.fromMe, entry.key.id])))
	const selected = (coversAll ? rows : available).filter(row => {
		if (coversAll) return event.action === 'deleteChat' || event.deleteStarred || !row.starred
		if (explicit.has(JSON.stringify([!!row.key.fromMe, row.key.id]))) return event.deleteStarred || !row.starred
		// No prefix clear while the lower bound is still -1 (W4B 8VJ.smali:1704-1728).
		if (lowerSortId !== -1 && row.sortId <= lowerSortId) return event.deleteStarred || !row.starred
		// Ordinary and system rows need lower < sort <= upper (8VJ.smali:1153-1157,
		// C17160ol.java:23-27 `sort_id > ? AND sort_id <= ?`).
		if (row.sortId <= lowerSortId || row.sortId > upperSortId) return false
		if (row.messageType === 7) {
			// The mirror must know the native system subtype before applying the one-day exclusion.
			return (
				row.systemStubType !== undefined &&
				![67, 194, 218, 219].includes(row.systemStubType) &&
				row.timestampMs <= max &&
				nativeRangeClock(row) <= max &&
				(!RECENT_SYSTEM_TYPES.has(row.systemStubType) || nativeRangeClock(row) < nowMs - 86_400_000)
			)
		}

		return (
			windowIds.has(row.rowId) &&
			nativeRangeClock(row) < last &&
			(event.action === 'deleteChat' || event.deleteStarred || !row.starred)
		)
	})
	return {
		rowIds: selected.map(row => row.rowId),
		coversAll,
		deleteChat: coversAll && event.action === 'deleteChat',
		upperSortId,
		lowerSortId
	}
}
