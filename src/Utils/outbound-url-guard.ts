import type { LookupFunction } from 'net'

/**
 * Decides what this process may fetch on behalf of a message, for a host whose media URLs
 * come from its customers. It reaches every URL that does not come from WhatsApp: media to
 * send, each redirect, link preview pages and images, sticker packs, profile and cover photos.
 * With a guard, those URLs are also never read as local files.
 */
export type OutboundUrlGuard = {
	/** Called before connecting to each URL; throwing refuses it. */
	assertUrl: (url: URL) => void | Promise<void>
	/** DNS lookup of those connections, so the address checked is the one connected to. */
	lookup?: LookupFunction
}

let guard: OutboundUrlGuard | undefined

/** A policy of the process, not of a socket: it holds no account or connection state. */
export const setOutboundUrlGuard = (value: OutboundUrlGuard | undefined): void => {
	guard = value
}

export const getOutboundUrlGuard = (): OutboundUrlGuard | undefined => guard
