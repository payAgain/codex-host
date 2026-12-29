import type { StateDotState } from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  SessionListState,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  DELEGATION_PROGRESS_LIMIT,
  type WatchSetMemberState,
  type WatchSetProgress,
  type WatchSetProgressMember,
} from "@codexhost/shared-contracts";
import { pendingKindFromActiveFlags, summaryActiveFlags } from "../summary-island/model.ts";
import { isEligibleWatchSetThread, type WatchSetsBucketSnapshot } from "./watch-sets-store.ts";

export type TaskState = WatchSetMemberState | "unknown" | "creating";

export function localSummary(row: SessionSummary): boolean {
  const p = row.projectionValues;
  return (
    row.origin !== "subagent" &&
    !p?.remoteHost &&
    (p?.threadReference?.hostId ?? "local") === "local" &&
    isEligibleWatchSetThread(row.id)
  );
}

export function directChildren(parent: string, sessions: SessionListState) {
  const children: SessionSummary[] = [];
  for (const id in sessions.byId) {
    const row = sessions.byId[id as SessionId];
    if (
      row?.projectionValues?.threadTreeParent === parent &&
      row.id !== parent &&
      localSummary(row)
    )
      children.push(row);
  }
  return children;
}

function activity(id: string, row: SessionSummary | undefined, statuses: SessionStatusSnapshot) {
  const live = statuses.get(id as SessionId);
  if (live?.pendingInteraction || (row && pendingKindFromActiveFlags(summaryActiveFlags(row))))
    return "needsInput";
  if (live?.running ?? row?.running) return "running";
  return undefined;
}

// A settled batch describes the observed run, even if its Thread is reused.
export function watchingMember(wave: WatchSetProgress, member: WatchSetProgressMember) {
  return (
    wave.deliveryState === "watching" && (member.state === "pending" || member.state === "running")
  );
}

export function activityKey(
  children: readonly SessionSummary[],
  sessions: SessionListState,
  statuses: SessionStatusSnapshot,
  snapshot: WatchSetsBucketSnapshot,
) {
  const ids = new Set(snapshot.delegations.map((item) => item.threadId));
  const edges = children.map((row) => String(row.id)).sort();
  for (const id of edges) ids.add(id);
  return JSON.stringify([
    edges,
    ...[...ids].sort().map((id) => {
      const row = sessions.byId[id as SessionId];
      const running = statuses.get(id as SessionId)?.running ?? row?.running;
      return [id, activity(id, row, statuses) ?? running];
    }),
  ]);
}

export function delegationBoard(
  parent: string,
  snapshot: WatchSetsBucketSnapshot,
  children: readonly SessionSummary[],
  sessions: SessionListState,
  statuses: SessionStatusSnapshot,
) {
  // Sidebar metadata can supplement only a verified parent response.
  if (snapshot.status !== "ready")
    return { rows: [], counts: [], liveStates: new Map<string, TaskState>() };
  const history = new Map(snapshot.hiddenThrough);
  const watching = new Set<string>();
  for (const wave of snapshot.watchSets) {
    for (const member of wave.members) {
      if (member.hostId && member.hostId !== "local") continue;
      if (watchingMember(wave, member)) watching.add(member.threadId);
      else
        history.set(member.threadId, Math.max(history.get(member.threadId) ?? 0, wave.updatedAt));
    }
  }

  const states = new Map<string, TaskState>();
  const liveStates = new Map<string, TaskState>();
  for (const wave of snapshot.visibleWatchSets) {
    for (const member of wave.members) {
      const local = !member.hostId || member.hostId === "local";
      const key = JSON.stringify([member.hostId || "local", member.threadId]);
      const active =
        local && watchingMember(wave, member)
          ? activity(member.threadId, sessions.byId[member.threadId as SessionId], statuses)
          : undefined;
      if (active) liveStates.set(member.threadId, active);
      if (!states.has(key) || watchingMember(wave, member)) states.set(key, active ?? member.state);
    }
  }

  const records = new Map(snapshot.delegations.map((item) => [item.threadId, item]));
  const ids = new Set([...records.keys(), ...children.map((row) => String(row.id))]);
  const rows = [];
  for (const id of ids) {
    if (id === parent || watching.has(id) || !isEligibleWatchSetThread(id)) continue;
    const row = sessions.byId[id as SessionId];
    if (
      row &&
      (!localSummary(row) ||
        (row.projectionValues?.threadTreeParent &&
          row.projectionValues.threadTreeParent !== parent))
    )
      continue;
    const record = records.get(id);
    const active = activity(id, row, statuses);
    const persisted = record?.status;
    const state: TaskState =
      active ??
      (persisted === "running" && (statuses.get(id as SessionId)?.running ?? row?.running) === false
        ? "unknown"
        : (persisted ?? "unknown"));
    const through = history.get(id);
    if (through !== undefined && !active && (!record || record.updatedAt <= through)) continue;
    const projection = row?.projectionValues;
    const title = [row?.title, record?.title, row?.displayTitle]
      .map((value) => value?.trim())
      .find((value) => value && value !== id);
    const harness = projection?.harnessIdentity;
    rows.push({
      id: id as SessionId,
      title,
      state,
      identity: {
        harnessId: harness?.id ?? record?.harnessId,
        harnessName: harness?.name,
        roleSnapshot: projection?.roleSnapshot ?? undefined,
        draftRoleSlug: projection?.draftRoleSlug ?? undefined,
      },
      persisted: record !== undefined,
      time: record?.createdAt ?? row?.updatedAt ?? 0,
    });
  }
  const isActive = (state: TaskState) =>
    state === "running" || state === "needsInput" || state === "creating";
  if (rows.length > DELEGATION_PROGRESS_LIMIT) {
    rows.sort(
      (a, b) =>
        Number(isActive(b.state)) - Number(isActive(a.state)) ||
        Number(b.persisted) - Number(a.persisted) ||
        b.time - a.time,
    );
    rows.length = DELEGATION_PROGRESS_LIMIT;
  }
  const shown = rows.sort((a, b) => priority(a.state) - priority(b.state) || b.time - a.time);
  for (const row of shown) states.set(JSON.stringify(["local", row.id]), row.state);
  const counts = new Map<TaskState, number>();
  for (const state of states.values()) counts.set(state, (counts.get(state) ?? 0) + 1);
  return {
    rows: shown,
    liveStates,
    counts: [...counts].sort(([a], [b]) => priority(a) - priority(b)),
  };
}

function priority(state: TaskState): number {
  switch (state) {
    case "needsInput":
      return 0;
    case "failed":
    case "notFound":
    case "unreadable":
      return 1;
    case "interrupted":
    case "timedOut":
      return 2;
    case "running":
    case "creating":
      return 3;
    case "pending":
      return 4;
    case "completed":
      return 6;
    default:
      return 5;
  }
}

export function memberDotState(state: TaskState): StateDotState {
  switch (state) {
    case "creating":
    case "running":
      return "ongoing";
    case "unknown":
    case "pending":
    case "cancelled":
      return "idle";
    case "completed":
      return "done";
    case "needsInput":
    case "interrupted":
    case "timedOut":
      return "warning";
    case "failed":
    case "unreadable":
    case "notFound":
      return "error";
  }
}
