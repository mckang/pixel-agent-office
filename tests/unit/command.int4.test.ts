// command-center INT-4 (real-CLI M1): with the drawer open, approval cards sit in the run rows
// (the drawer would cover a card on the character); with it closed, on the character when it is
// in the office. One place per card: both sides derive it from `cardPlace` and one flag store.
import { describe, expect, it, vi } from 'vitest'
import { cardPlace, drawerToggleLabel, panelCardCount } from '../../src/renderer/ui/approvalModel'
import type { ApprovalCardModel } from '../../src/renderer/ui/approvalModel'
import { commandPanelShown, createFlagStore } from '../../src/renderer/ui/approvalPlacement'

const card = (runId: string, sessionId?: string): ApprovalCardModel => ({
  runId,
  project: 'p',
  ...(sessionId !== undefined && { sessionId }),
  requestId: `req-${runId}`,
  tool: 'Bash',
  preview: 'ls',
  deadline: 0,
  count: 1
})

describe('INT-4 M1: where a card is shown', () => {
  it('drawer open → always the run row; closed → the character if it is in the office', () => {
    expect(cardPlace(true, true)).toBe('panel')
    expect(cardPlace(false, true)).toBe('panel')
    expect(cardPlace(true, false)).toBe('office')
    expect(cardPlace(false, false)).toBe('panel')
  })

  it('exactly one place for every combination (office xor panel)', () => {
    for (const anchored of [true, false]) {
      for (const shown of [true, false]) {
        const place = cardPlace(anchored, shown)
        const inOffice = place === 'office'
        const inPanel = place === 'panel'
        expect(inOffice !== inPanel).toBe(true)
      }
    }
  })

  it('F4 unchanged: the closed toggle counts cards whose character is not in the office', () => {
    const cards = [card('a', 's-a'), card('b', 's-b'), card('c')]
    const n = panelCardCount(cards, new Set(['s-a']))
    expect(n).toBe(2)
    expect(drawerToggleLabel(n, false)).toBe('Toggle panels (2 approvals waiting)')
    expect(drawerToggleLabel(n, true)).toBe('Toggle panels')
  })
})

describe('INT-4 M1: the drawer flag store', () => {
  it('notifies only on a change and stops after unsubscribe', () => {
    const store = createFlagStore()
    const listener = vi.fn()
    const off = store.subscribe(listener)
    expect(store.get()).toBe(false)
    store.set(false)
    expect(listener).not.toHaveBeenCalled()
    store.set(true)
    expect(store.get()).toBe(true)
    expect(listener).toHaveBeenCalledTimes(1)
    store.set(true)
    expect(listener).toHaveBeenCalledTimes(1)
    off()
    store.set(false)
    expect(listener).toHaveBeenCalledTimes(1)
    expect(store.get()).toBe(false)
  })

  it("the app's flag starts closed (the drawer starts closed)", () => {
    expect(commandPanelShown.get()).toBe(false)
  })
})
