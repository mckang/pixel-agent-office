import { describe, expect, it } from 'vitest'
import { EVENT_BUFFER_SIZE, RingBuffer } from '../../src/main/eventBuffer'

describe('RingBuffer', () => {
  it('starts empty', () => {
    const buffer = new RingBuffer<number>(3)
    expect(buffer.size).toBe(0)
    expect(buffer.toArray()).toEqual([])
  })

  it('returns items oldest first below capacity', () => {
    const buffer = new RingBuffer<number>(3)
    buffer.push(1)
    buffer.push(2)
    expect(buffer.size).toBe(2)
    expect(buffer.toArray()).toEqual([1, 2])
  })

  it('drops the oldest items beyond capacity', () => {
    const buffer = new RingBuffer<number>(3)
    for (let i = 1; i <= 8; i++) buffer.push(i)
    expect(buffer.size).toBe(3)
    expect(buffer.toArray()).toEqual([6, 7, 8])
  })

  it('keeps exactly the last 200 of 205 events at the default size', () => {
    const buffer = new RingBuffer<number>(EVENT_BUFFER_SIZE)
    for (let i = 0; i < 205; i++) buffer.push(i)
    const items = buffer.toArray()
    expect(EVENT_BUFFER_SIZE).toBe(200)
    expect(items).toHaveLength(200)
    expect(items[0]).toBe(5)
    expect(items.at(-1)).toBe(204)
  })

  it('returns a copy that does not change with later pushes', () => {
    const buffer = new RingBuffer<number>(2)
    buffer.push(1)
    const snapshot = buffer.toArray()
    buffer.push(2)
    buffer.push(3)
    expect(snapshot).toEqual([1])
  })

  it.each([0, -1, 1.5, Number.NaN])('rejects capacity %s', (capacity) => {
    expect(() => new RingBuffer<number>(capacity)).toThrow(RangeError)
  })
})
