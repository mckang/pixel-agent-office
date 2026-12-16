// replay US-003 T2: the renderer side of replay — the replay session store (start / frames /
// end hold / exit / main-ended), the office's view feed (replay vs live, instant return to the
// cached live snapshot) and the replay bar model (time text, progress, Esc rules, live banner).
// US-004 T2: the scrubber — fraction ↔ offset, clamp, ←/→ keys, the seek throttle, mark positions,
// and the store's optimistic seek (snaps to the answering frame, never toggles play).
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
  escapeLeavesReplay,
  isReplayView,
  NOTICE_MS,
  REPLAY_ENDED_NOTICES,
  shownOffset,
  type ReplayApi
} from '../../src/renderer/ui/replaySession'
import { createViewFeed, type ViewFrame } from '../../src/renderer/ui/viewFeed'
import {
  barView,
  clampOffset,
  clockText,
  createSeekThrottle,
  escapeAction,
  fractionAtClientX,
  fractionAtOffset,
  frameOffset,
  LIVE_BANNER_SHORT_TEXT,
  LIVE_BANNER_TEXT,
  liveApprovalWaiting,
  liveBannerLabel,
  NARROW_BAR_QUERY,
  offsetAtFraction,
  SEEK_STEP_MS,
  SEEK_THROTTLE_MS,
  seekKeyStep,
  startErrorText,
  type SeekKey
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
  /** Answers the oldest unanswered seek (true unless given). */
  answerSeek: (ok?: boolean | Error) => Promise<void>
} {
  let onState: ((p: ReplayStatePush) => void) | undefined
  let onEnded: ((e: ReplayEnded) => void) | undefined
  let resolveStart: ((r: ReplayStartResult) => void) | undefined
  const calls: string[] = []
  const seekAnswers: Array<{ resolve: (ok: boolean) => void; reject: (e: Error) => void }> = []
  const api: ReplayApi = {
    seekReplay: (offset) => {
      calls.push(`seek:${offset}`)
      return new Promise((resolve, reject) => seekAnswers.push({ resolve, reject }))
    },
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
    calls,
    answerSeek: async (ok = true) => {
      const next = seekAnswers.shift()
      if (ok instanceof Error) next?.reject(ok)
      else next?.resolve(ok)
      // Let the store's promise handlers run.
      await Promise.resolve()
      await Promise.resolve()
    }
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

  it('Esc before the first frame cancels the start instead of clearing the selection (QA-US003-I2)', async () => {
    const f = fakeApi()
    const s = createReplaySession(f.api, fakeTimers().timers)
    expect(escapeAction(false, escapeLeavesReplay(s.get()))).toBe('clear-selection')
    const p = s.start(7)
    // No frame yet: no bar, but Esc (drawer closed) leaves the replay being started.
    expect(barShown(s.get())).toBe(false)
    expect(escapeAction(false, escapeLeavesReplay(s.get()))).toBe('exit-replay')
    // With the drawer open it still closes the drawer first.
    expect(escapeAction(true, escapeLeavesReplay(s.get()))).toBe('close-drawer')
    s.exit()
    expect(s.get()).toEqual({ phase: 'live', holding: false })
    expect(f.calls).toEqual(['start:7', 'stop'])
    // The late success is stopped in main, its frames ignored; nothing is shown.
    f.push(frame())
    f.answer(OK)
    expect(await p).toEqual({ ok: false, error: 'cancelled' })
    expect(f.calls).toEqual(['start:7', 'stop', 'stop'])
    expect(s.get()).toEqual({ phase: 'live', holding: false })
    expect(escapeAction(false, escapeLeavesReplay(s.get()))).toBe('clear-selection')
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

  it('live banner label: short in a narrow bar, keeping "Live" and "approval" (QA-US004-m3)', () => {
    expect(liveBannerLabel(false)).toBe(LIVE_BANNER_TEXT)
    expect(liveBannerLabel(true)).toBe(LIVE_BANNER_SHORT_TEXT)
    expect(LIVE_BANNER_SHORT_TEXT).toMatch(/^Live\b.*\bapproval\b/)
    expect(LIVE_BANNER_SHORT_TEXT.length).toBeLessThan(LIVE_BANNER_TEXT.length)
    // The same breakpoint as the narrow rules in styles.css.
    expect(NARROW_BAR_QUERY).toBe('(max-width: 679px)')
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

describe('scrubber model (US-004)', () => {
  it('fraction ↔ offset, clamped to the recording', () => {
    expect(offsetAtFraction(0, 60_000)).toBe(0)
    expect(offsetAtFraction(0.25, 60_000)).toBe(15_000)
    expect(offsetAtFraction(1, 60_000)).toBe(60_000)
    expect(offsetAtFraction(-0.5, 60_000)).toBe(0)
    expect(offsetAtFraction(1.5, 60_000)).toBe(60_000)
    expect(offsetAtFraction(Number.NaN, 60_000)).toBe(0)
    expect(offsetAtFraction(0.5, 0)).toBe(0)
    expect(fractionAtOffset(15_000, 60_000)).toBe(0.25)
    expect(fractionAtOffset(-1, 60_000)).toBe(0)
    expect(fractionAtOffset(90_000, 60_000)).toBe(1)
    expect(fractionAtOffset(5, 0)).toBe(0)
    for (const f of [0, 0.1, 0.333, 0.5, 0.999, 1]) {
      expect(fractionAtOffset(offsetAtFraction(f, 7_200_000), 7_200_000)).toBeCloseTo(f, 9)
    }
  })

  it('pointer x → fraction over the track (outside the track clamps)', () => {
    expect(fractionAtClientX(100, 100, 400)).toBe(0)
    expect(fractionAtClientX(300, 100, 400)).toBe(0.5)
    expect(fractionAtClientX(500, 100, 400)).toBe(1)
    expect(fractionAtClientX(20, 100, 400)).toBe(0)
    expect(fractionAtClientX(900, 100, 400)).toBe(1)
    expect(fractionAtClientX(300, 100, 0)).toBe(0)
  })

  it('clampOffset / frameOffset', () => {
    expect(clampOffset(-5, 100)).toBe(0)
    expect(clampOffset(50, 100)).toBe(50)
    expect(clampOffset(500, 100)).toBe(100)
    expect(clampOffset(Number.POSITIVE_INFINITY, 100)).toBe(0)
    expect(clampOffset(5, 0)).toBe(0)
    expect(frameOffset(frame({ t: 31_000 }))).toBe(30_000)
    expect(frameOffset(frame({ t: 0 }))).toBe(0)
    expect(frameOffset(frame({ t: 999_999 }))).toBe(60_000)
  })

  it('barView: a shown position overrides the frame; frameMs stays the frame; marks as fractions', () => {
    const v = barView(frame({ t: 11_000, marks: [15_000, 45_000] }), 30_000)
    expect(v).toMatchObject({
      elapsed: '0:30',
      total: '1:00',
      elapsedMs: 30_000,
      totalMs: 60_000,
      frameMs: 10_000,
      progress: 0.5,
      marks: [0.25, 0.75],
      label: '0:30 of 1:00'
    })
    expect(barView(frame({ t: 11_000 }), 90_000).elapsedMs).toBe(60_000)
    expect(barView(frame({ t: 11_000 }), Number.NaN).elapsedMs).toBe(10_000)
    // 2 h recording: a mark at 1 h is the middle of the track.
    expect(barView(frame({ end: 1_000 + 7_200_000, marks: [3_600_000] })).marks).toEqual([0.5])
  })

  it('←/→ step ±10 s; other keys, modifiers, handled events and text fields do not', () => {
    const key = (k: string, extra: Partial<SeekKey> = {}): SeekKey => ({
      key: k,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      defaultPrevented: false,
      inTextEntry: false,
      ...extra
    })
    expect(SEEK_STEP_MS).toBe(10_000)
    expect(seekKeyStep(key('ArrowLeft'))).toBe(-10_000)
    expect(seekKeyStep(key('ArrowRight'))).toBe(10_000)
    for (const k of ['Escape', 'ArrowUp', 'ArrowDown', ' ', 'Enter', 'Home', 'l']) {
      expect(seekKeyStep(key(k))).toBeUndefined()
    }
    for (const mod of ['altKey', 'ctrlKey', 'metaKey', 'shiftKey'] as const) {
      expect(seekKeyStep(key('ArrowRight', { [mod]: true }))).toBeUndefined()
    }
    expect(seekKeyStep(key('ArrowRight', { defaultPrevented: true }))).toBeUndefined()
    expect(seekKeyStep(key('ArrowLeft', { inTextEntry: true }))).toBeUndefined()
  })

  it('seek throttle: leading at once, latest trailing per interval, flush now, click sends once', () => {
    const t = fakeTimers()
    const sent: number[] = []
    const th = createSeekThrottle((o) => sent.push(o), t.timers)
    th.push(1)
    expect(sent).toEqual([1])
    th.push(2)
    th.push(3)
    expect(th.pending()).toBe(true)
    expect(sent).toEqual([1])
    t.fire(SEEK_THROTTLE_MS - 1)
    expect(sent).toEqual([1])
    t.fire(1)
    expect(sent).toEqual([1, 3])
    expect(th.pending()).toBe(false)
    // 1 s of 60 Hz pointer moves → about 10 sends.
    sent.length = 0
    t.fire(SEEK_THROTTLE_MS)
    for (let i = 0; i < 60; i++) {
      th.push(100 + i)
      t.fire(1000 / 60)
    }
    expect(sent.length).toBeGreaterThanOrEqual(9)
    expect(sent.length).toBeLessThanOrEqual(11)
    // Release: the final position goes at once, the trailing one is dropped.
    th.push(500)
    expect(th.flush(600)).toBe(true)
    expect(sent.at(-1)).toBe(600)
    t.fire(SEEK_THROTTLE_MS * 3)
    expect(sent.at(-1)).toBe(600)
    // A click (down, then up at the same spot within the interval) sends once.
    sent.length = 0
    th.push(700)
    expect(th.flush(700)).toBe(false)
    expect(sent).toEqual([700])
    // After the interval the same position is sent again (main may have moved on).
    t.fire(SEEK_THROTTLE_MS)
    expect(th.flush(700)).toBe(true)
    expect(sent).toEqual([700, 700])
    th.push(800)
    th.cancel()
    t.fire(SEEK_THROTTLE_MS * 2)
    expect(sent).toEqual([700, 700])
    expect(t.pending()).toBe(0)
  })
})

describe('replay session store: seek (US-004)', () => {
  it('shows the position at once, sends it, snaps to the frame after main answered', async () => {
    const { s, f } = await started()
    s.seek(30_000, true)
    expect(f.calls.at(-1)).toBe('seek:30000')
    expect(s.get().seekTo).toBe(30_000)
    expect(shownOffset(s.get())).toBe(30_000)
    // A frame sent before main handled the seek keeps the optimistic position.
    f.push(frame({ t: 1_100 }))
    expect(shownOffset(s.get())).toBe(30_000)
    await f.answerSeek()
    f.push(frame({ t: 31_000 }))
    expect(s.get().seekTo).toBeUndefined()
    expect(shownOffset(s.get())).toBe(30_000)
    f.push(frame({ t: 31_100 }))
    expect(shownOffset(s.get())).toBe(30_100)
  })

  it('never toggles play: paused stays paused, playing stays playing (no play / pause calls)', async () => {
    const { s, f } = await started()
    s.seek(10_000, true)
    s.seek(50_000, true)
    expect(f.calls.filter((c) => c === 'play' || c === 'pause')).toEqual([])
  })

  it('clamps to the recording; ignores non-finite offsets', async () => {
    const { s, f } = await started()
    s.seek(-5_000, true)
    expect(f.calls.at(-1)).toBe('seek:0')
    await f.answerSeek()
    s.seek(999_999, true)
    expect(f.calls.at(-1)).toBe('seek:60000')
    const before = f.calls.length
    s.seek(Number.NaN, true)
    s.seek(Number.POSITIVE_INFINITY)
    expect(f.calls.length).toBe(before)
  })

  it('drag: moves throttled ~10/s with the latest trailing; the release goes at once', async () => {
    const { s, f, t } = await started()
    s.seek(1_000)
    s.seek(2_000)
    s.seek(3_000)
    expect(f.calls.filter((c) => c.startsWith('seek:'))).toEqual(['seek:1000'])
    expect(s.get().seekTo).toBe(3_000)
    t.fire(SEEK_THROTTLE_MS)
    expect(f.calls.filter((c) => c.startsWith('seek:'))).toEqual(['seek:1000', 'seek:3000'])
    s.seek(4_000)
    s.seek(5_000, true)
    expect(f.calls.filter((c) => c.startsWith('seek:'))).toEqual([
      'seek:1000',
      'seek:3000',
      'seek:5000'
    ])
    // Only the latest seek's answer clears the optimistic position.
    await f.answerSeek()
    await f.answerSeek()
    f.push(frame({ t: 2_000 }))
    expect(s.get().seekTo).toBe(5_000)
    await f.answerSeek()
    f.push(frame({ t: 6_000 }))
    expect(s.get().seekTo).toBeUndefined()
  })

  it('a click whose frame arrived before the release does not bring the position back', async () => {
    const { s, f } = await started()
    s.seek(20_000)
    await f.answerSeek()
    f.push(frame({ t: 21_000, playing: true }))
    expect(s.get().seekTo).toBeUndefined()
    s.seek(20_000, true)
    expect(f.calls.filter((c) => c.startsWith('seek:'))).toEqual(['seek:20000'])
    expect(s.get().seekTo).toBeUndefined()
  })

  it('←/→ step from the shown position (repeated presses accumulate before frames arrive)', async () => {
    const { s, f, t } = await started()
    f.push(frame({ t: 21_000 }))
    s.step(SEEK_STEP_MS)
    expect(s.get().seekTo).toBe(30_000)
    s.step(SEEK_STEP_MS)
    s.step(SEEK_STEP_MS)
    expect(s.get().seekTo).toBe(50_000)
    t.fire(SEEK_THROTTLE_MS)
    expect(f.calls.filter((c) => c.startsWith('seek:'))).toEqual(['seek:30000', 'seek:50000'])
    s.step(-SEEK_STEP_MS * 10)
    expect(s.get().seekTo).toBe(0)
  })

  it('a refused or failed seek drops the optimistic position', async () => {
    const { s, f } = await started()
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    s.seek(30_000, true)
    await f.answerSeek(false)
    expect(s.get().seekTo).toBeUndefined()
    s.seek(40_000, true)
    await f.answerSeek(new Error('boom'))
    expect(s.get().seekTo).toBeUndefined()
    expect(error).toHaveBeenCalled()
    error.mockRestore()
  })

  it('no-op while live or starting; a seek during the end hold cancels it and stays paused', async () => {
    const f = fakeApi()
    const t = fakeTimers()
    const s = createReplaySession(f.api, t.timers)
    s.seek(1_000, true)
    s.step(SEEK_STEP_MS)
    const p = s.start(7)
    f.push(frame())
    s.seek(1_000, true)
    expect(f.calls.some((c) => c.startsWith('seek:'))).toBe(false)
    f.answer(OK)
    await p
    f.push(frame({ t: 61_000, playing: false }))
    expect(s.get().holding).toBe(true)
    s.seek(10_000, true)
    expect(s.get().holding).toBe(false)
    t.fire(END_HOLD_MS * 2)
    expect(s.get().phase).toBe('replaying')
    // The seek from the hold pauses main first (drops a play intent kept by a seek to the end).
    expect(f.calls.filter((c) => c === 'play' || c === 'pause' || c.startsWith('seek:'))).toEqual([
      'pause',
      'seek:10000'
    ])
  })

  it('a seek to the end while playing: the end frame arms the hold as usual', async () => {
    const { s, f, t } = await started()
    s.seek(60_000, true)
    await f.answerSeek()
    f.push(frame({ t: 61_000, playing: false }))
    expect(s.get().holding).toBe(true)
    t.fire(END_HOLD_MS)
    expect(s.get().phase).toBe('live')
  })

  it('QA-US004-M1: paused, End / a drag to the end never arms the hold (also held there)', async () => {
    const { s, f, t } = await started()
    f.push(frame({ t: 20_000, playing: false }))
    // End key (a final seek without a drag).
    s.seek(60_000, true)
    await f.answerSeek()
    f.push(frame({ t: 61_000, playing: false }))
    expect(s.get().holding).toBe(false)
    t.fire(END_HOLD_MS * 2)
    expect(s.get().phase).toBe('replaying')
    // Back, then a drag to the right edge held there, then released there.
    s.seek(10_000, true)
    await f.answerSeek()
    f.push(frame({ t: 11_000, playing: false }))
    s.seek(40_000)
    t.fire(SEEK_THROTTLE_MS)
    s.seek(60_000)
    t.fire(SEEK_THROTTLE_MS)
    await f.answerSeek()
    await f.answerSeek()
    f.push(frame({ t: 61_000, playing: false }))
    t.fire(END_HOLD_MS * 2)
    expect(s.get()).toMatchObject({ phase: 'replaying', holding: false })
    s.seek(60_000, true)
    t.fire(END_HOLD_MS * 2)
    expect(s.get()).toMatchObject({ phase: 'replaying', holding: false })
    expect(f.calls.filter((c) => c === 'play' || c === 'pause')).toEqual([])
  })

  it('playing: a drag held at the end does not exit; dragged back and released it plays on', async () => {
    const { s, f, t } = await started()
    f.push(frame({ t: 20_000, playing: true }))
    s.seek(50_000)
    t.fire(SEEK_THROTTLE_MS)
    s.seek(60_000)
    await f.answerSeek()
    await f.answerSeek()
    // Main stops at the end (normal end frame) while the pointer is still down.
    f.push(frame({ t: 61_000, playing: false }))
    expect(s.get().holding).toBe(false)
    t.fire(END_HOLD_MS * 3)
    expect(s.get().phase).toBe('replaying')
    // Back to the middle: main plays on from there (its play intent); release mid-track.
    s.seek(30_000)
    await f.answerSeek()
    f.push(frame({ t: 31_000, playing: true }))
    s.seek(30_000, true)
    f.push(frame({ t: 31_100, playing: true }))
    t.fire(END_HOLD_MS * 2)
    expect(s.get()).toMatchObject({ phase: 'replaying', holding: false })
    expect(f.calls.filter((c) => c === 'play' || c === 'pause')).toEqual([])
  })

  it('playing: a drag released at the end ends like playback (hold, then live)', async () => {
    // The end frame arrived before the release (pointer held at the edge).
    const a = await started()
    a.f.push(frame({ t: 20_000, playing: true }))
    a.s.seek(60_000)
    await a.f.answerSeek()
    a.f.push(frame({ t: 61_000, playing: false }))
    a.t.fire(SEEK_THROTTLE_MS * 5)
    expect(a.s.get().holding).toBe(false)
    a.s.seek(60_000, true)
    expect(a.s.get().holding).toBe(true)
    a.t.fire(END_HOLD_MS)
    expect(a.s.get().phase).toBe('live')
    // Released before main reached the end: the end frame arms it.
    const b = await started()
    b.f.push(frame({ t: 20_000, playing: false }))
    b.f.push(frame({ t: 20_000, playing: true }))
    b.s.seek(40_000)
    b.t.fire(SEEK_THROTTLE_MS)
    b.s.seek(60_000, true)
    expect(b.s.get().holding).toBe(false)
    await b.f.answerSeek()
    await b.f.answerSeek()
    b.f.push(frame({ t: 61_000, playing: false }))
    expect(b.s.get().holding).toBe(true)
    // A seek from the hold pauses main first, then seeks; the hold is gone.
    b.s.step(-SEEK_STEP_MS)
    expect(b.s.get().holding).toBe(false)
    b.t.fire(SEEK_THROTTLE_MS)
    expect(b.f.calls.filter((c) => c === 'pause' || c.startsWith('seek:')).slice(-2)).toEqual([
      'pause',
      'seek:50000'
    ])
  })

  it('playing: → past the end (steps, not a drag) arms the hold', async () => {
    const { s, f, t } = await started()
    f.push(frame({ t: 55_000, playing: true }))
    s.step(SEEK_STEP_MS)
    await f.answerSeek()
    f.push(frame({ t: 61_000, playing: false }))
    expect(s.get().holding).toBe(true)
    t.fire(END_HOLD_MS)
    expect(s.get().phase).toBe('live')
  })

  it('exit drops a waiting seek and a late answer', async () => {
    const { s, f, t } = await started()
    s.seek(1_000)
    s.seek(2_000)
    s.exit()
    t.fire(SEEK_THROTTLE_MS * 2)
    expect(f.calls.filter((c) => c.startsWith('seek:'))).toEqual(['seek:1000'])
    await f.answerSeek()
    expect(s.get()).toEqual({ phase: 'live', holding: false })
  })
})
