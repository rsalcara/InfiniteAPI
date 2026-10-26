import { resolveSessionFetchJids } from '../../Utils/session-fetch-addressing'

describe('session fetch addressing', () => {
	it('uses mapped LIDs and preserves unmapped PNs for session fetch', () => {
		expect(
			resolveSessionFetchJids(
				[
					'5511000000001@s.whatsapp.net',
					'5511000000002@s.whatsapp.net',
					'100000000000001@lid',
					'5511000000002@s.whatsapp.net'
				],
				[{ pn: '5511000000001@s.whatsapp.net', lid: '100000000000002@lid' }]
			)
		).toEqual(['100000000000001@lid', '100000000000002@lid', '5511000000002@s.whatsapp.net'])
	})

	it('fetches every bot by its own @bot JID, as the app does', () => {
		// Meta AI (Consumer), Business assistant, the group bot and a device of one of them.
		expect(
			resolveSessionFetchJids(
				[
					'867051314767696@bot',
					'718584497008509@bot',
					'718584497008509:2@bot',
					'1273596044787272@bot',
					'100000000000002@lid',
					'718584497008509@bot'
				],
				[]
			)
		).toEqual([
			'100000000000002@lid',
			'867051314767696@bot',
			'718584497008509@bot',
			'718584497008509:2@bot',
			'1273596044787272@bot'
		])
	})
})
