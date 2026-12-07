// Recent tool calls per agent for the detail panel (glanceability US-005 AC1). Built from the
// renderer's event feed (no new IPC): every PreToolUse is recorded on its agent, newest first.
// State snapshots alone would miss calls that start and end between two pushes.
import { MAIN_AGENT_ID, type IngestEvent } from '../../shared/types'
import type { EventFeed } from './eventFeed'

/** Tool calls kept per agent (AC1: ≤ 16). */
export const RECENT_TOOLS_MAX = 16
/** Agents remembered; the least recently active is forgotten first. */
export const RECENT_AGENTS_MAX = 256

export interface RecentTool {
  tool: string
  target?: string
  toolUseId?: string
  /** When main received the PreToolUse (ms since the epoch). */
  at: number
}

export interface RecentToolsStore {
  /** Newest first; the same array until the agent's list changes. */
  get: (sessionId: string, agentId: string) => readonly RecentTool[]
  /** Records one event (only PreToolUse with a tool counts). */
  add: (event: IngestEvent) => void
  /** Bumped on every change (for `useSyncExternalStore`). */
  version: () => number
  subscribe: (listener: () => void) => () => void
}

const NONE: readonly RecentTool[] = []

const keyOf = (sessionId: string, agentId: string): string => `${sessionId}/${agentId}`

export function createRecentTools(
  maxTools = RECENT_TOOLS_MAX,
  maxAgents = RECENT_AGENTS_MAX
): RecentToolsStore {
  const lists = new Map<string, readonly RecentTool[]>()
  const listeners = new Set<() => void>()
  let version = 0
  return {
    get: (sessionId, agentId) => lists.get(keyOf(sessionId, agentId)) ?? NONE,
    add: (event) => {
      if (event.kind !== 'PreToolUse' || typeof event.tool !== 'string' || !event.tool) return
      const key = keyOf(event.sessionId, event.agentId ?? MAIN_AGENT_ID)
      const current = lists.get(key) ?? NONE
      // A duplicate delivery of the same call is recorded once.
      if (event.toolUseId && current.some((t) => t.toolUseId === event.toolUseId)) return
      const entry: RecentTool = {
        tool: event.tool,
        at: event.receivedAt,
        ...(event.target !== undefined && { target: event.target }),
        ...(event.toolUseId !== undefined && { toolUseId: event.toolUseId })
      }
      const next = [entry, ...current].sort((a, b) => b.at - a.at).slice(0, Math.max(1, maxTools))
      lists.delete(key)
      lists.set(key, next)
      while (lists.size > maxAgents) {
        const oldest = lists.keys().next().value
        if (oldest === undefined) break
        lists.delete(oldest)
      }
      version++
      for (const listener of [...listeners]) listener()
    },
    version: () => version,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
}

let shared: RecentToolsStore | undefined

/** The renderer's store, fed (with replay) from `feed` on first use. */
export function recentTools(feed: () => EventFeed): RecentToolsStore {
  if (!shared) {
    const store = createRecentTools()
    shared = store
    feed().subscribe((event) => store.add(event), { replay: true })
  }
  return shared
}
