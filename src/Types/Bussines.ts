import type { proto } from '../../WAProto'

export type DayOfWeekBussines = 'sun' | 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat'

export type HoursDay =
	| { day: DayOfWeekBussines; mode: 'specific_hours'; openTimeInMinutes: string; closeTimeInMinutes: string }
	| { day: DayOfWeekBussines; mode: 'open_24h' | 'appointment_only' }

export type UpdateBussinesProfileProps = {
	address?: string
	/** Sent with the address, as the app does ("0.0" when unknown). */
	latitude?: number
	longitude?: number
	/** Up to 2 websites; an empty list clears them. */
	websites?: string[]
	email?: string
	description?: string
	/** 1 to 3 category ids, as the app sends them (`categories > category id`). */
	categories?: string[]
	/** `null` clears the opening hours. */
	hours?: {
		timezone?: string
		days: HoursDay[]
	} | null
}

export type QuickReplyAction = proto.SyncActionValue.IQuickReplyAction & {
	/** The reply's integer id (the app's row id); `timestamp` is its former name. */
	id?: string
	timestamp?: string
}

/** A quick reply as the phone syncs it (app-state `quick_reply`). */
export type QuickReplyUpdate = {
	id: string
	shortcut?: string
	message?: string
	keywords: string[]
	count: number
	/**
	 * The phone also marks a reply that has media as deleted while keeping its
	 * shortcut: here it is gone either way.
	 */
	deleted: boolean
	associatedLabelIds: string[]
	timestamp?: number
}
