import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  Button,
  SegmentedControl,
  SelectField,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  ArrowRight02Icon,
  BubbleChatIcon,
  CheckmarkCircle02Icon,
  EyeIcon,
  GitBranchIcon,
  Activity01Icon,
} from "@hugeicons/core-free-icons";
import { interruptedTurnResumeApi, stopSession } from "../api.ts";
import {
  buildCollaboration,
  type Board,
  type Collaboration,
  type Participant,
  type Translate,
} from "./orchestration-model.ts";
import type { WatchSetsBucketSnapshot } from "./watch-sets-store.ts";
import { localSummary } from "./delegation-board.ts";
import { OrchestrationGraph } from "./OrchestrationGraph.tsx";
import css from "./OrchestrationPanel.module.css";

export interface ViewProps {
  data: Collaboration;
  t: Translate;
  onOpen: (participant: Participant) => void;
}

const activityIcons = {
  delegate: GitBranchIcon,
  message: BubbleChatIcon,
  result: CheckmarkCircle02Icon,
  watch: EyeIcon,
  status: Activity01Icon,
};
type Tab = "overview" | "messages" | "graph";

export function OrchestrationPanel({
  sessionId,
  snapshot,
  sessions,
  statuses,
  board,
  t,
  onOpen,
  header,
  children,
}: {
  sessionId: SessionId;
  snapshot: WatchSetsBucketSnapshot;
  board: Board;
  sessions: SessionListState;
  statuses: SessionStatusSnapshot;
  t: Translate;
  onOpen: ViewProps["onOpen"];
  header: ReactNode;
  children: () => ReactNode;
}) {
  const id = useId();
  const [tab, setTab] = useState<Tab>("graph");
  const [author, setAuthor] = useState("");
  const [cursor, setCursor] = useState<string>();
  const parentRunning =
    statuses.get(sessionId)?.running ?? sessions.byId[sessionId]?.running ?? false;
  const data = useMemo(
    () =>
      snapshot.expanded
        ? buildCollaboration(sessionId, parentRunning, snapshot, board, sessions, t)
        : null,
    [snapshot, sessionId, parentRunning, board, sessions, t],
  );
  if (!data)
    return (
      <div className={css.panel}>
        <div>{header}</div>
      </div>
    );
  const props = { data, t, onOpen };
  const authors = new Set(data.activity.map((a) => a.from));
  const selected = authors.has(author) ? author : "";
  return (
    <div className={css.panel}>
      <div className={css.toolbar}>
        {header}
        {tab === "messages" && authors.size > 0 && (
          <SelectField
            className={css.select ?? ""}
            size="sm"
            side="top"
            ariaLabel={t("panel.author")}
            value={selected}
            options={[
              { value: "", label: t("panel.everyone") },
              ...[...authors].map((value) => ({ value, label: data.people.get(value)!.title })),
            ]}
            onChange={setAuthor}
          />
        )}
        <SegmentedControl
          id={id}
          label={t("panel.label")}
          options={(["overview", "messages", "graph"] as const).map((value) => ({
            value,
            label: t(`panel.${value}`),
          }))}
          value={tab}
          onChange={setTab}
        />
      </div>
      <div role="tabpanel" id={id + "-" + tab + "-panel"} aria-labelledby={id + "-" + tab}>
        {tab === "overview" && children()}
        {tab === "messages" && (
          <MessageBoard
            {...props}
            key={selected}
            author={selected}
            replay={(key) => {
              setCursor(key);
              setTab("graph");
            }}
          />
        )}
        {tab === "graph" && <OrchestrationGraph {...props} cursor={cursor} seek={setCursor} />}
      </div>
      <SessionActions
        data={data}
        statuses={statuses}
        sessions={sessions}
        t={t}
        visible={tab === "overview"}
      />
    </div>
  );
}

function SessionActions({
  data,
  statuses,
  sessions,
  t,
  visible,
}: Pick<ViewProps, "data" | "t"> & {
  statuses: SessionStatusSnapshot;
  sessions: SessionListState;
  visible: boolean;
}) {
  const [choice, choose] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState("");
  if (!visible) return null;
  const running: Participant[] = [];
  const resumable: Participant[] = [];
  for (const person of data.people.values()) {
    if (person !== data.root && !person.delegated) continue;
    const id = person.id as SessionId;
    const row = sessions.byId[id];
    if (!row || !localSummary(row)) continue;
    const parent = row.projectionValues?.threadTreeParent;
    if (person !== data.root && parent && parent !== data.root.id) continue;
    if (statuses.get(id)?.running ?? row.running) running.push(person);
    else if (person.resumeId) resumable.push(person);
  }
  const workers = running.filter((p) => p !== data.root);
  const options = [
    ...running.map((p) => ({ value: p.key, label: p.title, targets: [p], stop: true })),
    ...resumable.map((p) => ({ value: p.key, label: p.title, targets: [p], stop: false })),
    ...(workers.length > 1
      ? [
          {
            value: "all",
            label: t("panel.workers", { count: String(workers.length) }),
            targets: workers,
            stop: true,
          },
        ]
      : []),
  ];
  const action = options.find((o) => o.value === choice) ?? options[0];
  if (!action && !error && !pending) return null;
  const token = action?.stop ? JSON.stringify(action.targets.map((p) => p.key).sort()) : "";
  const confirmed = token === confirm && !!token;
  async function run() {
    if (!action || pending) return;
    if (action.stop && !confirmed) {
      setConfirm(token);
      return;
    }
    setError("");
    setPending(true);
    setConfirm("");
    const result = await Promise.allSettled(
      action.targets.map((p) =>
        action.stop ? stopSession(p.id) : interruptedTurnResumeApi.resume(p.id, p.resumeId!),
      ),
    );
    const failures = result.flatMap((r, i) =>
      r.status === "rejected" ? [action.targets[i]!.title] : [],
    );
    if (failures.length) setError(t("panel.failure", { names: failures.join(", ") }));
    setPending(false);
  }
  return (
    <div className={css.actions}>
      {error && <span role="alert">{error}</span>}
      {action && (
        <>
          <SelectField
            size="sm"
            side="top"
            ariaLabel={t("panel.target")}
            className={css.select ?? ""}
            value={action.value}
            options={options}
            disabled={pending}
            onChange={(v) => {
              choose(v);
              setConfirm("");
              setError("");
            }}
          />
          {confirmed && (
            <Button size="sm" onClick={() => setConfirm("")}>
              {t("panel.cancel")}
            </Button>
          )}
          <Button size="sm" variant="outline" disabled={pending} onClick={() => void run()}>
            {t(confirmed ? "panel.confirm" : action.stop ? "panel.stop" : "panel.resume")}
          </Button>
        </>
      )}
    </div>
  );
}

function MessageBoard({
  data,
  t,
  onOpen,
  author,
  replay,
}: ViewProps & { author: string; replay: (key: string) => void }) {
  const list = useRef<HTMLDivElement>(null);
  const [following, follow] = useState(true);
  const items = data.activity.filter((a) => !author || author === a.from);
  const steps = new Map(
    data.activity.filter((a) => a.kind !== "status").map((a, i) => [a.key, i + 1]),
  );
  const last = items.at(-1)?.key;
  useLayoutEffect(() => {
    const el = list.current;
    if (el && following) el.scrollTop = el.scrollHeight;
  }, [last, following]);
  function name(key: string) {
    const person = data.people.get(key)!;
    return person === data.root ? (
      <strong>{person.title}</strong>
    ) : (
      <button
        type="button"
        title={t("action.openMember", { title: person.title })}
        onClick={() => onOpen(person)}
      >
        {person.title}
      </button>
    );
  }
  return (
    <div className={css.feed}>
      <div
        ref={list}
        className={css.messages}
        onScroll={(e) => {
          const el = e.currentTarget;
          follow(el.scrollHeight - el.scrollTop - el.clientHeight < 12);
        }}
      >
        {!items.length && <div className={css.empty}>{t("panel.empty")}</div>}
        {items.map((a) => (
          <article className={css.item} data-kind={a.kind} key={a.key}>
            <span className={css.eventIcon}>
              <UiIcon icon={activityIcons[a.kind]} size={15} />
            </span>
            <div className={css.meta}>
              <span className={css.eventLabel}>{t(`event.${a.kind}`)}</span>
              {name(a.from)}
              <UiIcon icon={ArrowRight02Icon} size={13} />
              {name(a.to)}
              {steps.has(a.key) && steps.size > 1 && (
                <button
                  className={css.reference}
                  type="button"
                  title={t("graph.locate")}
                  onClick={() => replay(a.key)}
                >
                  #{steps.get(a.key)}
                </button>
              )}
              <time title={new Date(a.at).toLocaleString()}>
                {new Date(a.at).toLocaleTimeString([], {
                  hour: "2-digit",
                  minute: "2-digit",
                  second: "2-digit",
                  hour12: false,
                })}
              </time>
            </div>
            <div className={css.text}>{a.text}</div>
          </article>
        ))}
      </div>
      {!following && (
        <Button size="sm" variant="outline" className={css.latest} onClick={() => follow(true)}>
          {t("panel.latest")}
        </Button>
      )}
    </div>
  );
}
