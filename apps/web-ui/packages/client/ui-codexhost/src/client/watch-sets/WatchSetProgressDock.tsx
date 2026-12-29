import { HierarchyIcon } from "@hugeicons/core-free-icons";
import { OrchestrationPanel } from "./OrchestrationPanel.tsx";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type {
  RelatedThreadTarget,
  WatchSetMemberState,
  WatchSetProgress,
  WatchSetProgressMember,
} from "@codexhost/shared-contracts";
import type {
  SessionListState,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type {
  HostObservable,
  PropsLocale,
  PropsRuntime,
  TranslateNS,
} from "@deepseek-ai/dsh-client-ui-slots";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  localThreadId,
  threadReferenceUri,
} from "@deepseek-ai/dsh-client-ui-conversation/thread-reference";
import {
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  IconCloseOutlineRegular,
  UiIcon,
  RoleAvatar,
  sessionRoleAvatar,
  StateDot,
  subscribeRoleAvatars,
  roleAvatarsVersion,
  Tag,
  type StateDotState,
  type TagTone,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { RelatedThreadsStore } from "../related-threads/related-threads-store.ts";
import { WATCH_SETS_LOCALE_NS, type WatchSetsLocaleKey } from "./watch-sets-locales.ts";
import {
  allMembersCompleted,
  isEligibleWatchSetThread,
  canDismissWatchSet,
  type WatchSetsStore,
} from "./watch-sets-store.ts";
import type { RolesPageCatalogState } from "../roles/RolesPage.tsx";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import { SubsessionIdentityIcon } from "../summary-island/SubsessionIdentityIcon.tsx";
import {
  memberDotState,
  localSummary,
  activityKey,
  watchingMember,
  directChildren,
  delegationBoard,
  type TaskState,
} from "./delegation-board.ts";
import css from "./WatchSetProgressDock.module.css";

export interface WatchSetMemberNavigationActions {
  readonly relatedStore: Pick<RelatedThreadsStore, "findVerifiedChild">;
  readonly openRelatedAside: (target: RelatedThreadTarget) => void;
  readonly navigateRelated: (threadId: string) => void;
  readonly openSession: (sessionId: string) => void;
}

export interface WatchSetProgressDockInjected extends WatchSetMemberNavigationActions {
  readonly store: WatchSetsStore;
  readonly harnessCatalog: HostObservable<RolesPageCatalogState>;
  readonly sessionStatus: HostObservable<SessionStatusSnapshot>;
  readonly sessionsList: HostObservable<SessionListState>;
  readonly relatedStore: RelatedThreadsStore;
}

export type WatchSetProgressDockProps = PropsRuntime<"conversation.input.dock"> &
  PropsLocale<typeof WATCH_SETS_LOCALE_NS> &
  WatchSetProgressDockInjected;

type TranslateFn = TranslateNS<typeof WATCH_SETS_LOCALE_NS>;

function isMemberActive(state: WatchSetMemberState): boolean {
  return state === "running" || state === "pending";
}

function memberStateTone(state: TaskState): "active" | "done" | "warning" | "error" | "muted" {
  switch (state) {
    case "creating":
    case "running":
      return "active";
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
    case "pending":
    case "unknown":
    case "cancelled":
      return "muted";
  }
}

function memberStateLocaleKey(state: TaskState): WatchSetsLocaleKey {
  return `member.state.${state}`;
}

function safeTitle(id: string, ...values: (string | null | undefined)[]) {
  return values.map((v) => v?.trim()).find((v) => v && v !== id);
}

function hasErrorMember(watchSet: WatchSetProgress): boolean {
  return watchSet.members.some(
    (member) =>
      member.state === "failed" || member.state === "unreadable" || member.state === "notFound",
  );
}

function hasWarningMember(watchSet: WatchSetProgress): boolean {
  return watchSet.members.some(
    (member) =>
      member.state === "needsInput" ||
      member.state === "timedOut" ||
      member.state === "interrupted" ||
      member.state === "cancelled",
  );
}

function waveDotState(watchSet: WatchSetProgress): StateDotState {
  if (hasErrorMember(watchSet)) return "error";
  if (
    watchSet.deliveryState === "revoked" ||
    watchSet.reason === "watchTimedOut" ||
    hasWarningMember(watchSet)
  ) {
    return "warning";
  }
  return allMembersCompleted(watchSet) ? "done" : "ongoing";
}

function waveDeliveryBadge(
  watchSet: WatchSetProgress,
  t: TranslateFn,
): { readonly label: string; readonly tone: TagTone } | null {
  switch (watchSet.deliveryState) {
    case "watching":
      return null;
    case "pendingDelivery":
    case "inFlight":
      return { label: t(`delivery.${watchSet.deliveryState}`), tone: "info" };
    case "revoked":
      return { label: t("delivery.revoked"), tone: "neutral" };
    case "undeliverable":
      return { label: t("delivery.undeliverable"), tone: "danger" };
    case "deliveryUnknown":
      return { label: t("delivery.deliveryUnknown"), tone: "warning" };
    case "delivered":
    case "settled": {
      if (watchSet.reason === "watchTimedOut") {
        return { label: t("reason.watchTimedOut"), tone: "warning" };
      }
      const tone: TagTone = hasErrorMember(watchSet)
        ? "danger"
        : hasWarningMember(watchSet)
          ? "warning"
          : "success";
      return { label: t(`delivery.${watchSet.deliveryState}`), tone };
    }
  }
}

export function formatWatchSetSummary(watchSet: WatchSetProgress, t: TranslateFn): string {
  const total = watchSet.members.length;
  const completed = Math.max(0, Math.min(watchSet.completedCount, total));
  let running = 0;
  let pending = 0;
  let needsInput = 0;
  let failed = 0;
  let interrupted = 0;

  for (const member of watchSet.members) {
    switch (member.state) {
      case "running":
        running += 1;
        break;
      case "pending":
        pending += 1;
        break;
      case "needsInput":
        needsInput += 1;
        break;
      case "failed":
      case "unreadable":
      case "notFound":
        failed += 1;
        break;
      case "interrupted":
      case "timedOut":
      case "cancelled":
        interrupted += 1;
        break;
      case "completed":
        break;
    }
  }

  const segments: string[] = [
    t("summary.completed", { completed: String(completed), total: String(total) }),
  ];
  if (running > 0) segments.push(t("summary.running", { count: String(running) }));
  if (pending > 0) segments.push(t("summary.pending", { count: String(pending) }));
  if (needsInput > 0) segments.push(t("summary.needsInput", { count: String(needsInput) }));
  if (failed > 0) segments.push(t("summary.failed", { count: String(failed) }));
  if (interrupted > 0) segments.push(t("summary.interrupted", { count: String(interrupted) }));
  return segments.join(" · ");
}

export function formatElapsedDuration(elapsedMs: number, t: TranslateFn): string {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1_000));
  if (totalSeconds < 60) {
    return t("elapsed.seconds", { seconds: String(totalSeconds) });
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) {
    return t("elapsed.minutes", {
      minutes: String(totalMinutes),
      seconds: String(totalSeconds % 60),
    });
  }
  const hours = Math.floor(totalMinutes / 60);
  return t("elapsed.hours", {
    hours: String(hours),
    minutes: String(totalMinutes % 60),
  });
}

function memberElapsedMs(
  watchSet: WatchSetProgress,
  member: WatchSetProgressMember,
  nowMs: number,
): number | null {
  const startMs = member.startedAt;
  if (startMs === undefined) return null;
  if (watchSet.deliveryState === "watching" && isMemberActive(member.state)) {
    return Math.max(0, nowMs - startMs);
  }
  if (!member.lastObservedAt) return null;
  const endMs = Date.parse(member.lastObservedAt);
  if (!Number.isFinite(endMs)) return null;
  return Math.max(0, endMs - startMs);
}

function resolveMemberSessionId(
  member: Pick<WatchSetProgressMember, "threadId" | "hostId">,
): string | undefined {
  const hostId = member.hostId?.trim();
  if (hostId && hostId !== "local") {
    const href = threadReferenceUri({ threadId: member.threadId, hostId, title: "" });
    return localThreadId(href);
  }
  return member.threadId;
}

/** Route click on a watch-set member to remote session, verified aside panel, or related probe. */
export function openWatchSetMember(
  parentSessionId: string,
  member: Pick<WatchSetProgressMember, "threadId" | "hostId" | "label">,
  actions: WatchSetMemberNavigationActions,
): void {
  const hostId = member.hostId?.trim();
  if (hostId && hostId !== "local") {
    const resolved = resolveMemberSessionId(member);
    if (resolved !== undefined) {
      actions.openSession(resolved);
    }
    return;
  }

  const verified =
    actions.relatedStore.findVerifiedChild(parentSessionId, "subagent", member.threadId) ??
    actions.relatedStore.findVerifiedChild(parentSessionId, "sidechat", member.threadId);
  if (verified !== undefined) {
    actions.openRelatedAside({
      hostId: verified.hostId,
      parentId: verified.parentId,
      childId: verified.childId,
      kind: verified.kind,
    });
    return;
  }

  actions.navigateRelated(member.threadId);
}

interface WatchSetWaveRowProps {
  readonly sessionId: string;
  readonly grouped: boolean;
  readonly liveStates: ReadonlyMap<string, TaskState>;
  readonly watchSet: WatchSetProgress;
  readonly sessionsById: Readonly<Record<string, SessionSummary | undefined>>;
  readonly relatedStore: RelatedThreadsStore;
  readonly onDismiss: (watchSetId: string) => void;
  readonly onOpenMember: (member: WatchSetProgressMember) => void;
  readonly t: TranslateFn;
}

function WatchSetWaveRow({
  sessionId,
  watchSet,
  grouped,
  liveStates,
  sessionsById,
  relatedStore,
  onDismiss,
  onOpenMember,
  t,
}: WatchSetWaveRowProps): ReactNode {
  const [expanded, setExpanded] = useState(!grouped);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const listId = useId();

  const shouldTick =
    expanded &&
    watchSet.deliveryState === "watching" &&
    watchSet.members.some((member) => isMemberActive(member.state));

  // Local 1s elapsed-time ticker runs only while expanded in `watching` state with active members; zero network polling.
  useEffect(() => {
    if (!shouldTick) return;
    setNowMs(Date.now());
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => clearInterval(timer);
  }, [shouldTick]);

  const total = watchSet.members.length;
  const completed = Math.max(0, Math.min(watchSet.completedCount, total));
  const percent = total > 0 ? Math.round((completed / total) * 100) : 0;
  const summary = formatWatchSetSummary(watchSet, t);
  const summaryText = grouped
    ? summary +
      " · " +
      watchSet.members
        .map((member) => safeTitle(member.threadId, member.label) ?? t("board.untitled"))
        .join(" · ")
    : summary;
  const badge = waveDeliveryBadge(watchSet, t);
  const dotState = waveDotState(watchSet);
  const progressTone =
    watchSet.deliveryState === "revoked"
      ? "neutral"
      : dotState === "done"
        ? "success"
        : dotState === "ongoing"
          ? "active"
          : dotState;

  return (
    <div
      className={css.wave}
      data-watch-set-id={watchSet.watchSetId}
      data-watch-set-delivery={watchSet.deliveryState}
    >
      <div className={css.headerRow}>
        <button
          type="button"
          className={css.headerToggle}
          aria-expanded={expanded}
          aria-controls={listId}
          title={expanded ? t("action.collapse") : t("action.expand")}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <span className={css.leadDot}>
            <StateDot
              state={dotState}
              appearance={dotState === "done" ? "step" : "dot"}
              size={dotState === "done" ? 14 : undefined}
            />
          </span>
          <span className={css.summary} title={summaryText}>
            {summaryText}
          </span>
          {badge !== null ? (
            <Tag tone={badge.tone} className={css.statusTag}>
              {badge.label}
            </Tag>
          ) : null}
          <span
            className={css.progressTrack}
            role="progressbar"
            aria-valuenow={completed}
            aria-valuemin={0}
            aria-valuemax={total}
            aria-label={t("progress.label", {
              completed: String(completed),
              total: String(total),
            })}
          >
            <span
              className={css.progressFill}
              data-tone={progressTone}
              style={{ width: `${String(percent)}%` }}
            />
          </span>
          <span className={css.chevron} aria-hidden="true">
            {expanded ? (
              <IconChevronDownOutlineRegular size={14} />
            ) : (
              <IconChevronUpOutlineRegular size={14} />
            )}
          </span>
        </button>
        {canDismissWatchSet(watchSet) ? (
          <button
            type="button"
            className={css.dismissButton}
            aria-label={t("action.dismiss")}
            title={t("action.dismiss")}
            data-watch-set-dismiss={watchSet.watchSetId}
            onClick={() => onDismiss(watchSet.watchSetId)}
          >
            <IconCloseOutlineRegular size={12} />
          </button>
        ) : null}
      </div>

      {expanded ? (
        <div className={css.listWrap} id={listId}>
          <ul className={css.list}>
            {watchSet.members.map((member) => {
              const resolvedId = resolveMemberSessionId(member);
              const sessionRow = resolvedId ? sessionsById[resolvedId] : undefined;
              const isLocal = !member.hostId || member.hostId === "local";
              const verifiedRelated = isLocal
                ? (relatedStore.findVerifiedChild(sessionId, "subagent", member.threadId) ??
                  relatedStore.findVerifiedChild(sessionId, "sidechat", member.threadId))
                : undefined;

              const title =
                safeTitle(
                  member.threadId,
                  sessionRow?.displayTitle,
                  sessionRow?.title,
                  verifiedRelated?.title,
                  verifiedRelated?.agentNickname,
                  member.label,
                ) ?? t("board.untitled");
              const state =
                (isLocal && watchingMember(watchSet, member) && liveStates.get(member.threadId)) ||
                member.state;

              const roleSnapshot = sessionRow?.projectionValues?.roleSnapshot ?? null;
              const draftRoleSlug = sessionRow?.projectionValues?.draftRoleSlug ?? null;
              const activeRole = resolvedId
                ? sessionRoleAvatar(resolvedId, roleSnapshot, draftRoleSlug)
                : undefined;
              const roleLabel =
                activeRole?.name.trim() ||
                roleSnapshot?.name.trim() ||
                verifiedRelated?.agentRole?.trim() ||
                sessionRow?.projectionValues?.harnessIdentity?.name ||
                undefined;
              const hostOnline = sessionRow?.projectionValues?.remoteHost?.state !== "disconnected";

              const elapsed = memberElapsedMs(watchSet, member, nowMs);

              const stateText = t(memberStateLocaleKey(state));
              const memberKey = `${member.hostId ?? "local"}:${member.threadId}`;

              return (
                <li key={memberKey} className={css.listItem}>
                  <button
                    type="button"
                    className={css.memberRow}
                    data-watch-set-member={member.threadId}
                    data-watch-set-member-state={state}
                    aria-label={t("action.openMember", { title })}
                    onClick={() => onOpenMember(member)}
                  >
                    <span className={css.memberDot}>
                      <StateDot state={memberDotState(state)} size={state === "running" ? 13 : 8} />
                    </span>
                    {activeRole !== undefined ? (
                      <RoleAvatar
                        avatar={activeRole.avatar}
                        hostId={member.hostId}
                        hostOnline={hostOnline}
                        accentColor={activeRole.accentColor}
                        size={16}
                        className={css.memberAvatar}
                      />
                    ) : null}
                    <span className={css.memberTitle} title={title}>
                      {title}
                    </span>
                    {roleLabel ? (
                      <Tag tone="neutral" className={css.roleTag}>
                        {roleLabel}
                      </Tag>
                    ) : null}
                    <span className={css.memberState} data-tone={memberStateTone(state)}>
                      {stateText}
                    </span>
                    {elapsed !== null && (
                      <span className={css.elapsed}>{formatElapsedDuration(elapsed, t)}</span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

interface WatchSetProgressSessionProps extends WatchSetProgressDockInjected {
  readonly sessionId: string;
  readonly t: TranslateFn;
}

function WatchSetProgressSession({
  sessionId,
  store,
  sessionsList,
  sessionStatus,
  harnessCatalog,
  relatedStore,
  openRelatedAside,
  navigateRelated,
  openSession,
  t,
}: WatchSetProgressSessionProps): ReactNode {
  const snapshot = useSyncExternalStore(
    useCallback((listener) => store.subscribe(sessionId, listener), [sessionId, store]),
    useCallback(() => store.getSnapshot(sessionId), [sessionId, store]),
  );
  const watchSets = snapshot.visibleWatchSets;
  const catalog = useSyncExternalStore(
    useCallback((listener) => harnessCatalog.subscribe(listener), [harnessCatalog]),
    useCallback(() => harnessCatalog.getSnapshot(), [harnessCatalog]),
  ).value;
  const statuses = useSyncExternalStore(
    useCallback((listener) => sessionStatus.subscribe(listener), [sessionStatus]),
    useCallback(() => sessionStatus.getSnapshot(), [sessionStatus]),
  );
  const sessionsState = useSyncExternalStore(
    useCallback((listener) => sessionsList.subscribe(listener), [sessionsList]),
    useCallback(() => sessionsList.getSnapshot(), [sessionsList]),
    useCallback(() => sessionsList.getSnapshot(), [sessionsList]),
  );

  // Re-render when cached related-thread titles/roles update (read-only; triggers no RPC).
  useSyncExternalStore(
    useCallback(
      (listener) => {
        if (!watchSets.length) return () => undefined;
        const offSubagent = relatedStore.subscribeCatalog(sessionId, "subagent", listener);
        const offSidechat = relatedStore.subscribeCatalog(sessionId, "sidechat", listener);
        const offSummaries = relatedStore.subscribeKnownSummaries(listener);
        return () => {
          offSubagent();
          offSidechat();
          offSummaries();
        };
      },
      [relatedStore, sessionId, watchSets.length],
    ),
    useCallback(
      () =>
        watchSets
          .flatMap((ws) => ws.members)
          .filter((member) => !member.hostId || member.hostId === "local")
          .map((member) => {
            const verified =
              relatedStore.findVerifiedChild(sessionId, "subagent", member.threadId) ??
              relatedStore.findVerifiedChild(sessionId, "sidechat", member.threadId);
            return verified
              ? `${verified.childId}:${verified.title}:${verified.agentNickname ?? ""}:${verified.agentRole ?? ""}`
              : "";
          })
          .join("|"),
      [relatedStore, sessionId, watchSets],
    ),
    useCallback(() => "", []),
  );

  useSyncExternalStore(subscribeRoleAvatars, roleAvatarsVersion, roleAvatarsVersion);

  const handleDismiss = useCallback(
    (watchSetId: string) => {
      store.dismiss(sessionId, watchSetId);
    },
    [sessionId, store],
  );

  const handleOpenMember = useCallback(
    (member: WatchSetProgressMember) => {
      openWatchSetMember(sessionId, member, {
        relatedStore,
        openRelatedAside,
        navigateRelated,
        openSession,
      });
    },
    [navigateRelated, openRelatedAside, openSession, relatedStore, sessionId],
  );

  const children = useMemo(
    () => directChildren(sessionId, sessionsState),
    [sessionId, sessionsState],
  );
  const parent = sessionsState.byId[sessionId as SessionId];
  const eligible = !parent || localSummary(parent);
  const key = activityKey(children, sessionsState, statuses, snapshot);
  const previous = useRef({ key, records: snapshot.delegations });
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    if (eligible) store.ensureLoaded(sessionId);
    return () => clearTimeout(refreshTimer.current);
  }, [eligible, store, sessionId]);
  useEffect(() => {
    const before = previous.current;
    previous.current = { key, records: snapshot.delegations };
    if (!eligible || before.key === key || before.records !== snapshot.delegations) return;
    clearTimeout(refreshTimer.current);
    refreshTimer.current = setTimeout(() => {
      if (document.visibilityState !== "hidden") store.refresh(sessionId);
    }, 400);
  }, [eligible, key, sessionId, store, snapshot.delegations]);
  if (!eligible) return null;

  const board = delegationBoard(sessionId, snapshot, children, sessionsState, statuses);
  const { rows, counts, liveStates } = board;
  if (!counts.length) return null;
  const expanded = snapshot.expanded;
  const grouped = watchSets.length > 1;
  const states = watchSets.map(waveDotState);
  const allDone = watchSets.length > 0 && states.every((state) => state === "done");
  const total = counts.reduce((sum, [, count]) => sum + count, 0);
  const label = t("board.total", { count: String(total) });
  const breakdown = counts.map(([state, count]) => `${t(memberStateLocaleKey(state))} ${count}`);
  const deliveryIssue =
    watchSets.find((ws) => ws.deliveryState === "undeliverable") ??
    watchSets.find((ws) => ws.deliveryState === "deliveryUnknown");
  const deliveryBadge = deliveryIssue ? waveDeliveryBadge(deliveryIssue, t) : null;
  const delivering = watchSets.some((ws) => ws.deliveryState === "inFlight");
  const queued = watchSets.some((ws) => ws.deliveryState === "pendingDelivery");

  return (
    <section
      className={css.root}
      data-testid="watch-set-progress-dock"
      aria-label={t("region.label")}
    >
      <OrchestrationPanel
        header={
          <div className={css.headerRow}>
            <button
              type="button"
              className={css.headerToggle}
              aria-expanded={expanded}
              title={expanded ? t("action.collapseGroups") : t("action.expandGroups")}
              onClick={() => store.toggleExpanded(sessionId)}
            >
              <span className={css.boardIcon}>
                <UiIcon icon={HierarchyIcon} size={17} />
              </span>
              <span
                className={`${css.summary} ${css.boardSummary}`}
                title={[label, ...breakdown].join(" · ")}
              >
                <span className={css.boardLabel}>
                  {t("panel.label")}
                  <span className={css.total} aria-label={label}>
                    {total}
                  </span>
                </span>
                {counts.map(([state], index) => (
                  <span key={state} className={css.tally} data-tone={memberStateTone(state)}>
                    {breakdown[index]}
                  </span>
                ))}
              </span>
              {deliveryBadge ? (
                <Tag tone={deliveryBadge.tone} className={css.statusTag}>
                  {deliveryBadge.label}
                </Tag>
              ) : delivering || queued ? (
                <Tag tone="info">
                  {t(delivering ? "delivery.inFlight" : "delivery.pendingDelivery")}
                </Tag>
              ) : null}
              <span className={css.chevron} aria-hidden="true">
                {expanded ? (
                  <IconChevronDownOutlineRegular size={14} />
                ) : (
                  <IconChevronUpOutlineRegular size={14} />
                )}
              </span>
            </button>
            {allDone && !rows.length && (
              <button
                type="button"
                className={css.dismissButton}
                aria-label={t("action.dismissAll")}
                title={t("action.dismissAll")}
                onClick={() =>
                  store.dismiss(
                    sessionId,
                    watchSets.map((ws) => ws.watchSetId),
                  )
                }
              >
                <IconCloseOutlineRegular size={12} />
              </button>
            )}
          </div>
        }
        snapshot={snapshot}
        board={board}
        sessions={sessionsState}
        statuses={statuses}
        sessionId={sessionId as SessionId}
        t={t}
        onOpen={(p) => (p.member ? handleOpenMember(p.member) : navigateRelated(p.id))}
      >
        {() => (
          <div className={css.waves}>
            {rows.length > 0 && (
              <ul className={css.list}>
                {rows.map(({ id, title, state, identity }) => {
                  const name = title || t("board.untitled");
                  const harnessName =
                    identity.harnessName ||
                    catalog?.groups.find((g) => g.id === identity.harnessId)?.name;
                  const executor = identity.roleSnapshot?.name || harnessName;
                  return (
                    <li key={id} className={css.listItem}>
                      <button
                        type="button"
                        className={css.memberRow}
                        onClick={() => navigateRelated(id)}
                        title={t("action.openMember", { title: name })}
                      >
                        <span className={css.memberDot}>
                          <StateDot
                            state={memberDotState(state)}
                            size={state === "running" ? 13 : 8}
                          />
                        </span>
                        <SubsessionIdentityIcon
                          threadId={id}
                          identity={{ ...identity, harnessName: harnessName || t("region.label") }}
                          compact
                          fallback={null}
                        />
                        <span className={css.memberTitle} title={name}>
                          {name}
                        </span>
                        {executor && (
                          <Tag tone="neutral" className={css.executor}>
                            {executor}
                          </Tag>
                        )}
                        <span className={css.memberState} data-tone={memberStateTone(state)}>
                          {t(memberStateLocaleKey(state))}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            {watchSets.map((watchSet) => (
              <WatchSetWaveRow
                key={watchSet.watchSetId}
                grouped={grouped}
                liveStates={liveStates}
                sessionId={sessionId}
                watchSet={watchSet}
                sessionsById={
                  sessionsState.byId as Readonly<Record<string, SessionSummary | undefined>>
                }
                relatedStore={relatedStore}
                onDismiss={handleDismiss}
                onOpenMember={handleOpenMember}
                t={t}
              />
            ))}
          </div>
        )}
      </OrchestrationPanel>
    </section>
  );
}

export function WatchSetProgressDock({
  sessionId,
  store,
  sessionsList,
  sessionStatus,
  harnessCatalog,
  relatedStore,
  openRelatedAside,
  navigateRelated,
  openSession,
  t,
}: WatchSetProgressDockProps): ReactNode {
  if (!sessionId || !isEligibleWatchSetThread(sessionId)) return null;
  return (
    <WatchSetProgressSession
      key={sessionId}
      sessionId={sessionId as SessionId}
      store={store}
      sessionsList={sessionsList}
      sessionStatus={sessionStatus}
      harnessCatalog={harnessCatalog}
      relatedStore={relatedStore}
      openRelatedAside={openRelatedAside}
      navigateRelated={navigateRelated}
      openSession={openSession}
      t={t}
    />
  );
}
