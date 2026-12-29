import type { OrchestrationEvent, WatchSetProgressMember } from "@codexhost/shared-contracts";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import type { SummaryIslandSubsessionIdentity } from "../summary-island/model.ts";
import type { WatchSetsBucketSnapshot } from "./watch-sets-store.ts";
import type { WATCH_SETS_LOCALE_NS } from "./watch-sets-locales.ts";
import { watchingMember, type delegationBoard, type TaskState } from "./delegation-board.ts";

export type Translate = TranslateNS<typeof WATCH_SETS_LOCALE_NS>;
export type Board = ReturnType<typeof delegationBoard>;
export interface Participant {
  key: string;
  id: string;
  title: string;
  state: TaskState;
  identity: SummaryIslandSubsessionIdentity;
  delegated: boolean;
  member?: WatchSetProgressMember;
  resumeId?: string;
}
export type Activity = {
  key: string;
  at: number;
  from: string;
  to: string;
  kind: OrchestrationEvent["kind"] | "watch" | "status";
  text: string;
};

export interface Collaboration {
  root: Participant;
  people: Map<string, Participant>;
  activity: Activity[];
}

export function buildCollaboration(
  sessionId: string,
  parentRunning: boolean,
  snapshot: WatchSetsBucketSnapshot,
  board: Board,
  sessions: SessionListState,
  t: Translate,
): Collaboration {
  const records = new Map(snapshot.delegations.map((r) => [r.threadId, r]));
  const people = new Map<string, Participant>();
  const activity: Activity[] = [];
  const keyFor = (id: string, host = "local") => JSON.stringify([host || "local", id]);
  function participant(
    id: string,
    state: TaskState,
    label: string,
    member?: WatchSetProgressMember,
  ) {
    const host = member?.hostId || "local";
    const local = host === "local";
    const row = local ? sessions.byId[id as SessionId] : undefined;
    const projection = row?.projectionValues;
    const record = local ? records.get(id) : undefined;
    const delegated = Boolean(record || projection?.threadTreeParent === sessionId);
    const name = [row?.title, record?.title, row?.displayTitle, label]
      .map((v) => v?.trim())
      .find((v) => v && v !== id);
    const person: Participant = {
      id,
      key: keyFor(id, host),
      title: id === sessionId && local ? t("panel.main") : name || t("board.untitled"),
      state,
      delegated,
      identity: {
        harnessId: projection?.harnessIdentity?.id ?? record?.harnessId,
        harnessName: projection?.harnessIdentity?.name,
        roleSnapshot: projection?.roleSnapshot ?? undefined,
        draftRoleSlug: projection?.draftRoleSlug ?? undefined,
        hostId: host,
      },
      ...(member ? { member } : {}),
      ...(projection?.codexhostResumableTurnId
        ? { resumeId: projection.codexhostResumableTurnId }
        : {}),
    };
    people.set(person.key, person);
    return person;
  }
  const root = participant(sessionId, parentRunning ? "running" : "unknown", "");
  const active = new Set<string>();
  for (const wave of snapshot.visibleWatchSets) {
    for (const member of wave.members) {
      const key = keyFor(member.threadId, member.hostId);
      if (key === root.key) continue;
      const watching = watchingMember(wave, member);
      if (!people.has(key) || (watching && !active.has(key))) {
        const state =
          watching && (!member.hostId || member.hostId === "local")
            ? (board.liveStates.get(member.threadId) ?? member.state)
            : member.state;
        participant(member.threadId, state, member.label, member);
      }
      if (watching) active.add(key);
      if (!watching && member.lastObservedAt) {
        const at = Date.parse(member.lastObservedAt);
        if (Number.isFinite(at))
          activity.push({
            key: JSON.stringify([wave.watchSetId, key]),
            at,
            from: key,
            to: root.key,
            kind: "status",
            text: t(`member.state.${member.state}`),
          });
      }
    }
  }
  for (const row of [...board.rows].sort((a, b) => a.time - b.time))
    participant(row.id, row.state, row.title ?? "");
  const dispatched = new Set<string>();
  for (const event of snapshot.events) {
    const from = keyFor(event.from),
      to = keyFor(event.to);
    if (!people.has(from) || !people.has(to) || from === to) continue;
    if (event.kind === "delegate") {
      dispatched.add(to);
      people.get(to)!.delegated = true;
    }
    activity.push({ ...event, key: "event-" + event.seq, from, to });
  }
  // A watch is an observation, not evidence of a delegation or a message.
  for (const person of people.values()) {
    if (person === root || dispatched.has(person.key)) continue;
    const record = person.delegated ? records.get(person.id) : undefined;
    if (record)
      activity.push({
        key: "delegate-" + person.key,
        at: record.createdAt,
        from: root.key,
        to: person.key,
        kind: "delegate",
        text: person.title,
      });
    else if (person.member && !person.delegated) {
      const wave = snapshot.visibleWatchSets.find((w) => w.members.includes(person.member!));
      if (wave)
        activity.push({
          key: "watch-" + person.key,
          at: wave.startedAt,
          from: root.key,
          to: person.key,
          kind: "watch",
          text: person.title,
        });
    }
  }
  activity.sort((a, b) => a.at - b.at);
  return { root, people, activity };
}
