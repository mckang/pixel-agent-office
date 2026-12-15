// replay US-003 T2: the renderer side of replay — the replay session store (start / frames /
// end hold / exit / main-ended), the office's view feed (replay vs live, instant return to the
// cached live snapshot) and the replay bar model (time text, progress, Esc rules, live banner).
import { describe, expect, it, vi } from 'vitest'
import type {
  OfficeState,
  ReplayEnded,
  ReplayStartResult,
  ReplayStatePush,
  RunView,
  SessionState
} from '../../src/shared/types'
import {
  atEnd,
  barShown,
  createReplaySession,
  END_HOLD_MS,
  isReplayView,
  NOTICE_MS,
  REPLAY_ENDED_NOTICES,
  type ReplayApi
} from '../../src/renderer/ui/replaySession'
import { createViewFeed, type ViewFrame } from '../../src/renderer/ui/viewFeed'
import {
  barView,
  clockText,
  escapeAction,
  liveApprovalWaiting,
  startErrorText
} from '../../src/renderer/ui/replayBarModel'

function session(id: string, extra: Partial<SessionState> = {}): SessionState {
  return {
    id,
    project: 'p',
    status: 'working',
    agents: {},
    lastEventAt: 1_000,
    ...extra
  }
}

function frame(extra: Partial<ReplayStatePush> = {}): ReplayStatePush {
  return {
    handle: 7,
    state: { sessions: { rec: session('rec') }, updatedAt: 1 },
    t: 1_000,
    start: 1_000,
    end: 61_000,
    playing: true,
    speed: 1,
    truncated: false,
    marks: [],
    ...extra
  }
}

function fakeApi(): {
  api: ReplayApi
  push: (p: ReplayStatePush) => void
  end: (e: ReplayEnded) => void
  answer: (r: ReplayStartResult) => void
  calls: string[]
} {
  let onState: ((p: ReplayStatePush) => void) | undefined
  let onEnded: ((e: ReplayEnded) => void) | undefined
  let resolveStart: ((r: ReplayStartResult) => void) | undefined
  const calls: string[] = []
  const api: ReplayApi = {
    startReplay: (handle) => {
      calls.push(`start:${handle}`)
      return new Promise((resolve) => {
        resolveStart = resolve
      })
    },
    stopReplay: async () => {
      calls.push('stop')
      return true
    },
    playReplay: async () => {
      calls.push('play')
      return true
    },
    pauseReplay: async () => {
      calls.push('pause')
      return true
    },
    setReplaySpeed: async (speed) => {
      calls.push(`speed:${speed}`)
      return true
    },
    onReplayState: (cb) => {
      onState = cb
      return () => undefined
    },
    onReplayEnded: (cb) => {
      onEnded = cb
      return () => undefined
    }
  }
  return {
    api,
    push: (p) => onState?.(p),
    end: (e) => onEnded?.(e),
    answer: (r) => resolveStart?.(r),
    calls
  }
}

const OK: ReplayStartResult = { ok: true, start: 1_000, end: 61_000, events: 3, truncated: false }

function fakeTimers(): {
  timers: { set: (cb: () => void, ms: number) => unknown; clear: (id: unknown) => void }
  fire: (ms: number) => void
  pending: () => number
} {
  let now = 0
  let next = 1
  const queue = new Map<number, { at: number; cb: () => void }>()
  return {
    timers: {
      set: (cb, ms) => {
        const id = next++
        queue.set(id, { at: now + ms, cb })
        return id
      },
      clear: (id) => {
        queue.delete(id as number)
      }
    },
    fire: (ms) => {
      now += ms
      for (const [id, t] of [...queue]) {
        if (t.at <= now && queue.has(id)) {
          queue.delete(id)
          t.cb()
        }
      }
    },
    pending: () => queue.size
  }
}

async function started(): Promise<{
  s: ReturnType<typeof createReplaySession>
  f: ReturnType<typeof fakeApi>
  t: ReturnType<typeof fakeTimers>
}> {
  const f = fakeApi()
  const t = fakeTimers()
  const s = createReplaySession(f.api, t.timers)
  const p = s.start(7)
  f.push(frame())
  f.answer(OK)
  expect(await p).toEqual({ ok: true })
  return { s, f, t }
}

describe('replay session store', () => {
  it('start → starting → replaying with the first frame; bar shown, view is replay', async () => {
    const f = fakeApi()
    const s = createReplaySession(f.api, fakeTimers().timers)
    expect(s.get().phase).toBe('live')
    const p = s.start(7)
    expect(s.get()).toMatchObject({ phase: 'starting', handle: 7 })
    expect(barShown(s.get())).toBe(false)
    f.push(frame())
    expect(isReplayView(s.get())).toBe(true)
    f.answer(OK)
    await p
    expect(s.get()).toMatchObject({ phase: 'replaying', handle: 7 })
    expect(barShown(s.get())).toBe(true)
    expect(f.calls).toEqual(['start:7'])
  })

  it('ignores frames while live and frames of another handle', async () => {
    const f = fakeApi()
    const s = createReplaySession(f.api, fakeTimers().timers)
    f.push(frame())
    expect(s.get().frame).toBeUndefined()
    const p = s.start(7)
    f.push(frame({ handle: 3 }))
    expect(s.get().frame).toBeUndefined()
    f.answer(OK)
    await p
    f.push(frame({ handle: 3 }))
    expect(s.get().frame).toBeUndefined()
  })

  it('a refused start returns the error and stays live; the ended push is ignored', async () => {
    for (const error of ['invalid', 'error'] as const) {
      const f = fakeApi()
      const s = createReplaySession(f.api, fakeTimers().timers)
      const p = s.start(9)
      f.end({ reason: error })
      expect(s.get().phase).toBe('starting')
      f.answer({ ok: false, error })
      expect(await p).toEqual({ ok: false, error })
      expect(s.get()).toEqual({ phase: 'live', holding: false })
    }
  })

  it('a start that throws reports error', async () => {
    const f = fakeApi()
    ;(f.api as { startReplay: ReplayApi['startReplay'] }).startReplay = () =>
      Promise.reject(new Error('x'))
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const s = createReplaySession(f.api, fakeTimers().timers)
    expect(await s.start(1)).toEqual({ ok: false, error: 'error' })
    expect(s.get().phase).toBe('live')
    spy.mockRestore()
  })

  it('exit is instant (live at once) and tells main; later frames / ended "user" are ignored', async () => {
    const { s, f } = await started()
    s.exit()
    expect(s.get()).toEqual({ phase: 'live', holding: false })
    expect(f.calls).toContain('stop')
    f.push(frame({ t: 2_000 }))
    f.end({ reason: 'user' })
    expect(s.get()).toEqual({ phase: 'live', holding: false })
  })

  it('exit during a start: the late success is stopped in main and reported cancelled', async () => {
    const f = fakeApi()
    const s = createReplaySession(f.api, fakeTimers().timers)
    const p = s.start(7)
    s.exit()
    // Nothing to stop yet in the store's eyes (phase was starting → exit ran).
    f.answer(OK)
    expect(await p).toEqual({ ok: false, error: 'cancelled' })
    expect(s.get().phase).toBe('live')
    expect(f.calls.filter((c) => c === 'stop').length).toBeGreaterThanOrEqual(1)
  })

  it('starting another replay keeps the old frame on screen until the new one arrives', async () => {
    const { s, f } = await started()
    const p = s.start(8)
    expect(s.get().phase).toBe('starting')
    expect(isReplayView(s.get())).toBe(true)
    expect(s.get().frame?.handle).toBe(7)
    f.push(frame({ handle: 7, t: 5_000 }))
    expect(s.get().frame?.t).toBe(1_000)
    f.push(frame({ handle: 8 }))
    f.answer(OK)
    await p
    expect(s.get()).toMatchObject({ phase: 'replaying', handle: 8 })
    expect(s.get().frame?.handle).toBe(8)
  })

  it('end hold: at the end (paused, t === end) it waits END_HOLD_MS then returns to live', async () => {
    const { s, f, t } = await started()
    f.push(frame({ t: 61_000, playing: false }))
    expect(s.get().holding).toBe(true)
    t.fire(END_HOLD_MS - 1)
    expect(s.get().phase).toBe('replaying')
    t.fire(1)
    expect(s.get().phase).toBe('live')
    expect(f.calls).toContain('stop')
  })

  it('end hold: a user control during the hold keeps the replay', async () => {
    for (const act of ['play', 'pause', 'speed'] as const) {
      const { s, f, t } = await started()
      f.push(frame({ t: 61_000, playing: false }))
      if (act === 'play') s.play()
      else if (act === 'pause') s.pause()
      else s.setSpeed(4)
      expect(s.get().holding).toBe(false)
      t.fire(END_HOLD_MS * 3)
      expect(s.get().phase).toBe('replaying')
      // Another frame still at the end does not re-arm the hold.
      f.push(frame({ t: 61_000, playing: false, speed: 4 }))
      expect(s.get().holding).toBe(false)
    }
  })

  it('end hold re-arms after playing again to the end; a frame off the end disarms it', async () => {
    const { s, f, t } = await started()
    f.push(frame({ t: 61_000, playing: false }))
    s.play()
    f.push(frame({ t: 1_000, playing: true }))
    expect(s.get().holding).toBe(false)
    f.push(frame({ t: 61_000, playing: false }))
    expect(s.get().holding).toBe(true)
    f.push(frame({ t: 30_000, playing: true }))
    expect(s.get().holding).toBe(false)
    t.fire(END_HOLD_MS * 2)
    expect(s.get().phase).toBe('replaying')
  })

  it('a paused frame mid-recording is not the end', async () => {
    const { s, f } = await started()
    f.push(frame({ t: 30_000, playing: false }))
    expect(s.get().holding).toBe(false)
    expect(atEnd(frame({ t: 30_000, playing: false }))).toBe(false)
    expect(atEnd(frame({ t: 61_000, playing: true }))).toBe(false)
    expect(atEnd(undefined)).toBe(false)
  })

  it('a start answered after a frame already at the end arms the hold', async () => {
    const f = fakeApi()
    const t = fakeTimers()
    const s = createReplaySession(f.api, t.timers)
    const p = s.start(7)
    f.push(frame({ t: 61_000, playing: false }))
    f.answer(OK)
    await p
    expect(s.get().holding).toBe(true)
    t.fire(END_HOLD_MS)
    expect(s.get().phase).toBe('live')
  })

  it('main ends the replay: live at once, a fixed notice for deleted / error (cleared later)', async () => {
    for (const reason of ['deleted', 'error', 'window-closed', 'quit', 'user'] as const) {
      const { s, f, t } = await started()
      f.end({ reason })
      expect(s.get().phase).toBe('live')
      expect(s.get().notice).toBe(REPLAY_ENDED_NOTICES[reason])
      expect(f.calls).not.toContain('stop')
      t.fire(NOTICE_MS)
      expect(s.get().notice).toBeUndefined()
    }
    expect(REPLAY_ENDED_NOTICES.deleted).toBeTruthy()
    expect(REPLAY_ENDED_NOTICES.error).toBeTruthy()
  })

  it('controls are no-ops while live; speed / play / pause reach main while replaying', async () => {
    const f = fakeApi()
    const s = createReplaySession(f.api, fakeTimers().timers)
    s.play()
    s.pause()
    s.setSpeed(16)
    s.exit()
    expect(f.calls).toEqual([])
    const r = await started()
    r.s.setSpeed(16)
    r.s.pause()
    r.s.play()
    expect(r.f.calls).toEqual(['start:7', 'speed:16', 'pause', 'play'])
  })

  it('a throwing listener does not stop the others', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { s, f } = await started()
    const seen: number[] = []
    s.subscribe(() => {
      throw new Error('boom')
    })
    s.subscribe(() => seen.push(s.get().frame?.t ?? -1))
    f.push(frame({ t: 2_000 }))
    expect(seen).toEqual([2_000])
    spy.mockRestore()
  })
})

describe('view feed', () => {
  function liveFeed(): {
    feed: {
      subscribe: (l: (s: OfficeState) => void) => () => void
      latest: () => OfficeState | undefined
    }
    push: (s: OfficeState) => void
  } {
    let latest: OfficeState | undefined
    const listeners = new Set<(s: OfficeState) => void>()
    return {
      feed: {
        subscribe: (l) => {
          listeners.add(l)
          if (latest) l(latest)
          return () => listeners.delete(l)
        },
        latest: () => latest
      },
      push: (s) => {
        latest = s
        for (const l of listeners) l(s)
      }
    }
  }
  const liveState = (n: number): OfficeState => ({
    sessions: { live: session('live') },
    updatedAt: n
  })

  it('live snapshots while live; replay frames (with t as now) while replaying; live cached meanwhile', async () => {
    const live = liveFeed()
    const f = fakeApi()
    const s = createReplaySession(f.api, fakeTimers().timers)
    const seen: ViewFrame[] = []
    createViewFeed(live.feed, s).subscribe((v) => seen.push(v))
    live.push(liveState(1))
    expect(seen.at(-1)).toEqual({ mode: 'live', state: liveState(1) })
    const p = s.start(7)
    // Starting: still live.
    live.push(liveState(2))
    expect(seen.at(-1)).toMatchObject({ mode: 'live', state: { updatedAt: 2 } })
    f.push(frame({ t: 4_000 }))
    f.answer(OK)
    await p
    expect(seen.at(-1)).toMatchObject({ mode: 'replay', handle: 7, now: 4_000 })
    expect(Object.keys(seen.at(-1)!.state.sessions)).toEqual(['rec'])
    // Live snapshots during replay never reach the office…
    const count = seen.length
    live.push(liveState(3))
    expect(seen).toHaveLength(count)
    // …nor do status-only changes (end hold) re-emit a frame.
    f.push(frame({ t: 61_000, playing: false }))
    expect(seen).toHaveLength(count + 1)
    // Exit: the cached live snapshot at once.
    s.exit()
    expect(seen.at(-1)).toEqual({ mode: 'live', state: liveState(3) })
    expect(seen).toHaveLength(count + 2)
    live.push(liveState(4))
    expect(seen.at(-1)).toEqual({ mode: 'live', state: liveState(4) })
  })

  it('a subscriber arriving mid-replay gets the replay frame, not live', async () => {
    const live = liveFeed()
    live.push(liveState(1))
    const r = await started()
    const seen: ViewFrame[] = []
    createViewFeed(live.feed, r.s).subscribe((v) => seen.push(v))
    expect(seen.map((v) => v.mode)).toEqual(['replay'])
  })

  it('main ending the replay returns the view to live; unsubscribe stops both feeds', async () => {
    const live = liveFeed()
    live.push(liveState(1))
    const r = await started()
    const seen: ViewFrame[] = []
    const stop = createViewFeed(live.feed, r.s).subscribe((v) => seen.push(v))
    r.f.end({ reason: 'deleted' })
    expect(seen.at(-1)).toEqual({ mode: 'live', state: liveState(1) })
    stop()
    live.push(liveState(2))
    expect(seen.at(-1)).toEqual({ mode: 'live', state: liveState(1) })
  })
})

describe('replay bar model', () => {
  it('clockText', () => {
    expect(clockText(0)).toBe('0:00')
    expect(clockText(42_999)).toBe('0:42')
    expect(clockText(12 * 60_000 + 5_000)).toBe('12:05')
    expect(clockText(3_600_000 + 2 * 60_000 + 9_000)).toBe('1:02:09')
    expect(clockText(-5)).toBe('0:00')
    expect(clockText(Number.NaN)).toBe('0:00')
  })

  it('barView: elapsed / total relative to start, progress, marks, truncated', () => {
    const v = barView(
      frame({ t: 31_000, marks: [0, 30_000, 60_000, Number.NaN], truncated: true, speed: 16 })
    )
    expect(v).toMatchObject({
      elapsed: '0:30',
      total: '1:00',
      progress: 0.5,
      marks: [0, 0.5, 1],
      truncated: true,
      speed: 16,
      playing: true,
      label: '0:30 of 1:00'
    })
    expect(barView(frame({ t: 999_999 })).progress).toBe(1)
    expect(barView(frame({ t: 0 })).progress).toBe(0)
    expect(barView(frame({ start: 5, end: 5, t: 5, playing: false })).progress).toBe(1)
    expect(barView(undefined)).toMatchObject({ elapsed: '0:00', playing: false, marks: [] })
  })

  it('escape: drawer first, then replay, then the selection', () => {
    expect(escapeAction(true, true)).toBe('close-drawer')
    expect(escapeAction(true, false)).toBe('close-drawer')
    expect(escapeAction(false, true)).toBe('exit-replay')
    expect(escapeAction(false, false)).toBe('clear-selection')
  })

  it('live banner: a live approval wait or a live run with a pending approval', () => {
    expect(liveApprovalWaiting(undefined)).toBe(false)
    expect(liveApprovalWaiting({ sessions: { a: session('a') } })).toBe(false)
    expect(liveApprovalWaiting({ sessions: { a: session('a', { waiting: 'approval' }) } })).toBe(
      true
    )
    // Waiting for input is not an approval.
    expect(liveApprovalWaiting({ sessions: { a: session('a', { waiting: 'input' }) } })).toBe(false)
    const run: RunView = {
      id: 'run-1',
      projectName: 'p',
      status: 'running',
      startedAt: 1,
      pending: [{ requestId: 'req-1', tool: 'Bash', preview: 'x', deadline: 5_000 } as never]
    }
    expect(liveApprovalWaiting({ sessions: {}, runs: [run] })).toBe(true)
    expect(liveApprovalWaiting({ sessions: {}, runs: [{ ...run, status: 'done' }] })).toBe(false)
    expect(liveApprovalWaiting({ sessions: {}, runs: [{ ...run, pending: [] }] })).toBe(false)
  })

  it('start error texts are fixed', () => {
    expect(startErrorText('invalid')).toMatch(/no longer available/)
    expect(startErrorText('error')).toMatch(/could not be played/)
  })
})
