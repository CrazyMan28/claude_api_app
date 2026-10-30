import { describe, expect, it } from 'vitest'
import { addUsageRecord, mergeAppended } from '../src/renderer/src/lib'
import type { ApiMessage, MessageUsageRecord } from '../src/shared/types'

const msg = (t: string): ApiMessage => ({ role: 'user', content: [{ type: 'text', text: t }] })

describe('live history merging (opening a running agent mid-stream)', () => {
  it('appends new messages, skips ones a snapshot already had, and reports gaps', () => {
    const a = msg('a')
    const b = msg('b')
    const c = msg('c')
    expect(mergeAppended([a], [b], 1)).toEqual([a, b]) // in order
    expect(mergeAppended([a, b], [b], 1)).toEqual([a, b]) // the snapshot already contained it
    expect(mergeAppended([a, b], [b, c], 1)).toEqual([a, b, c]) // partly contained
    expect(mergeAppended([a], [c], 2)).toBeNull() // missed one: reload
    expect(mergeAppended([a], [b])).toEqual([a, b]) // older PC build without startIndex
  })

  it('adds a usage record once per message index', () => {
    const u = (index: number): MessageUsageRecord => ({ index, model: 'm', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 }, cost: 0, stopReason: 'end_turn' })
    expect(addUsageRecord([u(1)], u(1))).toHaveLength(1)
    expect(addUsageRecord([u(1)], u(3))).toHaveLength(2)
    expect(addUsageRecord([u(1)], undefined)).toHaveLength(1)
  })
})
