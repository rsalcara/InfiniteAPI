import { jest } from '@jest/globals'
import { createLidPnFetcher } from '../../Socket/lid-pn-fetch'
import type { BinaryNode } from '../../WABinary'

const lid = (n: number) => `${String(n).padStart(15, '0')}@lid`
const pn = (n: number) => `551199999${String(n).padStart(4, '0')}@s.whatsapp.net`

const logger = { warn: jest.fn(), debug: jest.fn(), info: jest.fn(), trace: jest.fn(), error: jest.fn() } as any

describe('createLidPnFetcher (broadcast-list LID→PN)', () => {
	beforeEach(() => jest.clearAllMocks())

	it('creates a temporary list, reads pn_jid from the response and deletes it', async () => {
		const sent: BinaryNode[] = []
		const query = jest.fn(async (node: BinaryNode): Promise<BinaryNode> => {
			sent.push(node)
			if (node.attrs.xmlns === 'w:b' && node.attrs.type === 'set') {
				const list = node.content?.[0] as BinaryNode
				if (list.tag === 'delete') return { tag: 'iq', attrs: { type: 'result' }, content: [] }
				return {
					tag: 'iq',
					attrs: { type: 'result' },
					content: [
						{
							tag: 'list',
							attrs: { id: '1', jid: '123@g.us', name: String(list.attrs?.name ?? '') },
							content: [
								{ tag: 'recipient', attrs: { jid: lid(1), pn_jid: pn(1) } },
								{ tag: 'recipient', attrs: { jid: lid(2), pn_jid: pn(2) } }
							]
						}
					]
				}
			}

			return { tag: 'iq', attrs: { type: 'result' }, content: [{ tag: 'lists', attrs: {}, content: [] }] }
		})

		const result = await createLidPnFetcher({ query, generateMessageTag: () => 'tag', logger })([lid(1), lid(2)])

		expect(result.pairs).toEqual([
			{ lid: lid(1), pn: pn(1) },
			{ lid: lid(2), pn: pn(2) }
		])
		expect(result.unresolved).toEqual([])
		const deleteCall = sent.find(node => (node.content?.[0] as BinaryNode | undefined)?.tag === 'delete')
		expect(deleteCall?.content?.[0]).toMatchObject({
			tag: 'delete',
			content: [{ tag: 'list', attrs: { id: '123@g.us' } }]
		})
	})

	it('falls back to the list snapshot and leaves unknown LIDs unresolved', async () => {
		const query = jest.fn(async (node: BinaryNode): Promise<BinaryNode> => {
			if (node.attrs.type === 'set') {
				const list = node.content?.[0] as BinaryNode
				if (list.tag === 'delete') return { tag: 'iq', attrs: {}, content: [] }
				return { tag: 'iq', attrs: {}, content: [{ tag: 'list', attrs: { id: '1', jid: '123@g.us' } }] }
			}

			return {
				tag: 'iq',
				attrs: {},
				content: [
					{
						tag: 'lists',
						attrs: {},
						content: [
							{
								tag: 'list',
								attrs: { jid: '123@g.us' },
								content: [{ tag: 'recipient', attrs: { jid: lid(1), pn_jid: pn(1) } }]
							}
						]
					}
				]
			}
		})

		const result = await createLidPnFetcher({ query, generateMessageTag: () => 'tag', logger })([lid(1), lid(3)])

		expect(result.pairs).toEqual([{ lid: lid(1), pn: pn(1) }])
		expect(result.unresolved).toEqual([lid(3)])
	})

	it('ignores non-LID input and survives a failing create', async () => {
		const query = jest.fn(async (node: BinaryNode): Promise<BinaryNode> => {
			if (node.attrs.type === 'set') throw new Error('boom')
			return { tag: 'iq', attrs: {}, content: [] }
		})
		const fetch = createLidPnFetcher({ query, generateMessageTag: () => 'tag', logger })

		await expect(fetch([pn(1)])).resolves.toEqual({ pairs: [], unresolved: [] })
		await expect(fetch([lid(1)])).resolves.toEqual({ pairs: [], unresolved: [lid(1)] })
		expect(logger.warn).toHaveBeenCalled()
	})
})
