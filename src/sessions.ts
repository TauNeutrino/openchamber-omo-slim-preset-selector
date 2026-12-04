import type { GuestSessionRecord, SessionSnapshot } from '@openchamber/sdk';

// SDK 2.5.2 exposes agent on the current SessionSnapshot, but not yet on
// GuestSessionRecord. Newer hosts may include it in workspace snapshots; the
// SDK's host bridge passes those trusted messages through without stripping it.
export type AgentSession = GuestSessionRecord & { agent?: string };

export type SessionTreeNode = {
  id: string;
  title: string;
  record: GuestSessionRecord | null;
  children: SessionTreeNode[];
};

// Only descendants reachable from the current session are included. Archived
// parents are not traversed, so their descendants do not become false roots.
export const buildSessionTree = (
  current: SessionSnapshot | null, sessions: GuestSessionRecord[],
): SessionTreeNode | null => {
  if (!current) return null;
  const rootRecord = sessions.find((session) => session.id === current.id) ?? null;
  if (rootRecord?.archivedAt != null) return null;
  const childrenByParent = new Map<string, GuestSessionRecord[]>();
  for (const session of sessions) {
    if (session.archivedAt !== null || session.parentId === null) continue;
    const siblings = childrenByParent.get(session.parentId) ?? [];
    siblings.push(session);
    childrenByParent.set(session.parentId, siblings);
  }
  const seen = new Set([current.id]);
  const descendants = (parentId: string): SessionTreeNode[] => {
    const children: SessionTreeNode[] = [];
    for (const record of childrenByParent.get(parentId) ?? []) {
      if (seen.has(record.id)) continue;
      seen.add(record.id);
      children.push({ id: record.id, title: record.title, record, children: descendants(record.id) });
    }
    return children;
  };
  return { id: current.id, title: current.title, record: rootRecord, children: descendants(current.id) };
};

export const sameDirectory = (a: string, b: string): boolean => {
  const normalize = (path: string): string => {
    const slashes = path.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
    return /^[a-z]:(?:\/|$)/i.test(slashes) || slashes.startsWith('//') ? slashes.toLowerCase() : slashes;
  };
  return normalize(a) === normalize(b);
};

/** Activities that mean the session is still doing something. */
export const ACTIVE_ACTIVITIES = ['unknown', 'running', 'retrying', 'waiting-permission', 'waiting-question'] as const;

/** How long an active reading may rest on one `updatedAt` before it stops counting, per activity. */
export const ACTIVE_STALE_MS: Record<GuestSessionRecord['activity'], number> = {
  idle: 0,
  // The host reports 'running' only through live events, and work itself keeps
  // the session updating; a single long silent tool call can rest one
  // timestamp for a while, but nothing sane rests one for two hours.
  running: 2 * 60 * 60 * 1000,
  retrying: 2 * 60 * 60 * 1000,
  // 'unknown' is the fallback when the host has nothing live on the session;
  // genuinely busy work flips to 'running' within seconds, so a short grace
  // suffices.
  unknown: 30 * 60 * 1000,
  // Waiting states rest on the user, not the agent — overnight is normal.
  'waiting-permission': 24 * 60 * 60 * 1000,
  'waiting-question': 24 * 60 * 60 * 1000,
};

const isSessionActive = (session: AgentSession, now: number): boolean => {
  // Nach einem harten Rechner-Aus (Ausschalten, Strom weg) bleibt der zuletzt
  // gemeldete Status stehen — 'running' oder 'unknown' mit eingefrorenem
  // `updatedAt` — und es gibt kein Ereignis, das die Session je außer aktiv
  // rückt. Echte Arbeit aktualisiert die Session laufend, also gilt ein
  // aktiver Status nach seiner Frist als Überbleibsel des Abschaltens.
  return session.outcome == null
    && (ACTIVE_ACTIVITIES as readonly string[]).includes(session.activity)
    && now - session.updatedAt < ACTIVE_STALE_MS[session.activity];
};

/** Busy activities share OpenChamber's "working" state (running and retrying). */
export const isTurnRunning = (session: AgentSession): boolean => (
  session.activity === 'running' || session.activity === 'retrying'
);

/**
 * Terminal turn outcome. Older or partial host snapshots may omit `outcome`
 * for a session that is already idle; for subagent status, idle is the
 * completed state that we can observe safely. Unknown/running sessions remain
 * unclassified so they keep their live status.
 */
export const terminalSessionOutcome = (
  session: AgentSession,
): 'completed' | 'failed' | null => {
  if (session.outcome === 'completed' || session.outcome === 'failed') return session.outcome;
  if (session.outcome == null && session.activity === 'idle') return 'completed';
  return null;
};

/**
 * Client-side turn anchors. The SDK exposes no turn start, so the panel can
 * only time a turn it saw begin. `null` marks a turn that was already running
 * when observation started: its age is unknown and must not be guessed.
 */
export type TurnStartTracker = {
  /** At least one snapshot has been folded in. */
  observed: boolean;
  /** Session id → observed turn start in ms, or null when the start is unknown. */
  starts: Map<string, number | null>;
};

export const emptyTurnStartTracker = (): TurnStartTracker => ({ observed: false, starts: new Map() });

/**
 * Folds one snapshot into the turn anchors.
 *
 * - not running → running: anchor = now (a new turn started between snapshots)
 * - still running: keep the known anchor, including the null "unknown" marker
 * - waiting, idle, finished, stale or gone: no anchor (the turn paused/ended)
 * - first snapshot: running sessions get null, because their turn began before
 *   the panel could observe the transition
 */
export const trackTurnStarts = (
  tracker: TurnStartTracker,
  sessions: readonly AgentSession[],
  now: number,
): TurnStartTracker => {
  const starts = new Map<string, number | null>();
  for (const session of sessions) {
    if (!isSessionActive(session, now) || !isTurnRunning(session)) continue;
    if (!tracker.observed) {
      starts.set(session.id, null);
      continue;
    }
    starts.set(session.id, tracker.starts.has(session.id) ? tracker.starts.get(session.id) ?? null : now);
  }
  return { observed: true, starts };
};

/** Finished sessions stay listed this long after their last update. */
export const FINISHED_WINDOW_MS = 8 * 60 * 60 * 1000;

/** ①–⑩, clamped at ⑩; counts above 10 get a `+` appended by the caller. */
export const countGlyph = (n: number): string => ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'][Math.min(Math.max(n, 1), 10) - 1];

export type AgentSessionGroups = {
  /** Sessions still doing something. */
  active: AgentSession[];
  /** Finished within the recent window, newest first. */
  recent: AgentSession[];
};

// When the current session is itself a subagent, start from its parent so the
// whole sibling subtree (including the current one) stays visible.
export const rootSessionId = (currentId: string | null, sessions: AgentSession[]): string | null => {
  if (!currentId) return null;
  const current = sessions.find((session) => session.id === currentId);
  return current?.parentId ?? currentId;
};

export const descendantIds = (currentId: string | null, sessions: AgentSession[]): Set<string> => {
  const result = new Set<string>();
  const rootId = rootSessionId(currentId, sessions);
  if (!rootId) return result;
  const childrenByParent = new Map<string, string[]>();
  for (const s of sessions) {
    if (s.parentId === null) continue;
    const list = childrenByParent.get(s.parentId) ?? [];
    list.push(s.id);
    childrenByParent.set(s.parentId, list);
  }
  const stack = [rootId];
  const seen = new Set<string>([rootId]);
  while (stack.length) {
    const id = stack.pop()!;
    for (const child of childrenByParent.get(id) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      result.add(child);
      stack.push(child);
    }
  }
  return result;
};

export const groupAgentSessions = (
  sessions: AgentSession[], projectId: string, directory: string,
  now: number = Date.now(), windowMs: number = FINISHED_WINDOW_MS,
  currentSessionId: string | null = null,
): Map<string, AgentSessionGroups> => {
  const groups = new Map<string, AgentSessionGroups>();
  const windowStart = now - windowMs;
  const rootId = rootSessionId(currentSessionId, sessions);
  const descendants = descendantIds(currentSessionId, sessions);
  const allowedParents = new Set<string>();
  if (rootId) {
    allowedParents.add(rootId);
    for (const d of descendants) allowedParents.add(d);
  }
  for (const session of sessions) {
    if (session.projectId !== projectId || !sameDirectory(session.directory, directory)
      || session.parentId === null || session.archivedAt !== null
      || (typeof session.agent !== 'string' || !session.agent.trim())) continue;
    if (currentSessionId && !allowedParents.has(session.parentId)) continue;
    const active = isSessionActive(session, now);
    if (!active && session.updatedAt < windowStart) continue;
    const entry = groups.get(session.agent) ?? { active: [], recent: [] };
    if (active) {
      entry.active.push(session);
    } else {
      entry.recent.push(session);
    }
    groups.set(session.agent, entry);
  }
  for (const entry of groups.values()) {
    entry.recent.sort((a, b) => b.updatedAt - a.updatedAt);
  }
  return groups;
};

/** Merge host snapshot records with direct OpenCode session-list fallback. */
export const mergeAgentSessionRecords = (
  hostRecords: readonly AgentSession[],
  directRecords: readonly AgentSession[],
): AgentSession[] => {
  const byId = new Map<string, AgentSession>();
  for (const record of hostRecords) byId.set(record.id, record);
  for (const record of directRecords) byId.set(record.id, record);
  return [...byId.values()];
};

export const groupActiveSessions = (
  sessions: AgentSession[], projectId: string, directory: string,
  currentSessionId: string | null = null,
  now: number = Date.now(), windowMs: number = FINISHED_WINDOW_MS,
): Map<string, AgentSession[]> => {
  const groups = new Map<string, AgentSession[]>();
  for (const [agent, entry] of groupAgentSessions(sessions, projectId, directory, now, windowMs, currentSessionId)) {
    if (entry.active.length) groups.set(agent, entry.active);
  }
  return groups;
};
