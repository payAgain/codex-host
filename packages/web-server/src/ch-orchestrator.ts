import {
  appendOrchestratorInstruction,
  DELEGATION_MENTION_PATH_PREFIX,
  REMOTE_DELEGATION_MENTION_PATH_PREFIX,
  ROLE_DELEGATION_MENTION_PATH_PREFIX,
  parseDelegationMentionFooter,
} from "@codexhost/shared-contracts";
import { randomUUID } from "node:crypto";
import type { Draft } from "./ch-session-helpers.ts";
import type { ChThreadHistory } from "./ch-thread-history.ts";
import type { WebThreadState, WebThreadStates } from "./web-thread-state.ts";
import type { ChHostClient } from "./ch-host-client.ts";
import type { ChThread } from "./ch-thread-view.ts";
import type { WebGroupsSidebarVisibility } from "./group-sidebar-visibility.ts";
import { isVisibleMainParentThread } from "./related-threads-relation.ts";
import { RpcError } from "./transport.ts";

function orchestratorUnavailable(): RpcError {
  return new RpcError(
    "session/orchestrator-unavailable",
    "Orchestrator requires a writable local conversation and a compatible Host.",
  );
}

function remoteId(id: string): boolean {
  return id.startsWith("web-remote:") || id.startsWith("remote-peer:");
}

function orchestratorCommand(args: Record<string, unknown>): boolean {
  if (
    typeof args.agentId !== "string" ||
    !args.agentId.trim() ||
    remoteId(args.agentId) ||
    typeof args.line !== "string" ||
    !/^\/orch[ \t]+(on|off)$/u.test(args.line.trim()) ||
    (args.submittedAttachments !== undefined &&
      (!Array.isArray(args.submittedAttachments) || args.submittedAttachments.length))
  ) {
    throw new RpcError(
      "session/orchestrator-argument",
      "Use /orch on or /orch off without attachments.",
    );
  }
  return args.line.trim().endsWith("on");
}

function writableOrchestratorThread(
  thread: ChThread,
  groups?: WebGroupsSidebarVisibility,
): boolean {
  return (
    thread.canAcceptDirectInput !== false &&
    !thread.archived &&
    isVisibleMainParentThread(thread) &&
    !groups?.stale &&
    !groups?.hiddenIds.has(thread.id) &&
    !groups?.visibleIds.has(thread.id)
  );
}

/** The Host owns durable state. Never acknowledge a write on an empty or mismatched reply. */
async function hostOrchestratorMode(
  host: ChHostClient,
  threadId: string,
  enabled?: boolean,
): Promise<boolean> {
  const result = await host.request<{ enabled?: unknown }>("codexhost/thread/orchestrator", {
    threadId,
    ...(enabled === undefined ? {} : { enabled }),
  });
  if (
    typeof result?.enabled !== "boolean" ||
    (enabled !== undefined && result.enabled !== enabled)
  ) {
    throw orchestratorUnavailable();
  }
  return result.enabled;
}

const targets = [
  DELEGATION_MENTION_PATH_PREFIX,
  REMOTE_DELEGATION_MENTION_PATH_PREFIX,
  ROLE_DELEGATION_MENTION_PATH_PREFIX,
];

/** Only replace a prepared text part. Original composer content and queue presentation stay clean. */
function orchestratorInput(input: unknown[]): unknown[] {
  let last: { index: number; part: object; text: string } | undefined;
  for (const [index, part] of input.entries()) {
    if (
      !part ||
      typeof part !== "object" ||
      !("type" in part) ||
      part.type !== "text" ||
      !("text" in part) ||
      typeof part.text !== "string"
    )
      continue;
    const text = part.text;
    if (targets.some((prefix) => text.includes(prefix)) || parseDelegationMentionFooter(text))
      return input;
    last = { index, part, text };
  }
  if (!last) return input;
  const copy = input.slice();
  copy[last.index] = { ...last.part, text: appendOrchestratorInstruction(last.text) };
  return copy;
}

interface SessionAccess {
  drafts: Map<string, Draft>;
  threads: WebThreadStates;
  online(): boolean;
  archived(id: string): boolean;
  groups(): Promise<WebGroupsSidebarVisibility | undefined>;
  read(id: string): Promise<ChThread>;
  cached(id: string): ChThread | undefined;
  publishDraft(id: string, enabled: boolean): void;
}

export class ChOrchestrator {
  private probe: Promise<boolean> | undefined;
  private readonly pendingReads = new WeakMap<ChThreadHistory, symbol>();
  private readonly changing = new Set<string>();
  // Only used to avoid silently downgrading a known enabled Thread on a failed read.
  private readonly previouslyEnabled = new WeakSet<WebThreadState>();

  private remember(id: string, enabled: boolean): void {
    if (enabled) this.previouslyEnabled.add(this.sessions.threads.ensure(id));
    else {
      const state = this.sessions.threads.get(id);
      if (state) this.previouslyEnabled.delete(state);
    }
  }

  constructor(
    private readonly host: ChHostClient,
    private readonly sessions: SessionAccess,
  ) {}

  disconnect(): void {
    this.probe = undefined;
  }

  available(): Promise<boolean> {
    if (!this.sessions.online()) return Promise.resolve(false);
    return (this.probe ??= this.host
      .request<{ available?: unknown }>("codexhost/thread/orchestrator", {})
      .then(
        (reply) => reply?.available === true,
        () => false,
      ));
  }

  private async writable(thread: ChThread): Promise<boolean> {
    const groups = await this.sessions.groups();
    return !this.sessions.archived(thread.id) && writableOrchestratorThread(thread, groups);
  }

  async project(view: ChThreadHistory): Promise<void> {
    const id = view.thread.id;
    const read = Symbol();
    this.pendingReads.set(view, read);
    const probe = this.available();
    let mode: boolean | null = null;
    if (!remoteId(id) && (await probe) && (await this.writable(view.thread).catch(() => false))) {
      mode = await hostOrchestratorMode(this.host, id).catch(() => null);
    }
    if (
      this.pendingReads.get(view) === read &&
      !this.changing.has(id) &&
      this.sessions.threads.view(id) === view &&
      (probe === this.probe || !this.sessions.online())
    ) {
      if (mode !== null) this.remember(id, mode);
      view.log.setProjection("orchestratorMode", mode);
    }
  }

  private async set(thread: ChThread, enabled: boolean): Promise<void> {
    const id = thread.id;
    const probe = this.available();
    if (!(await probe) || !(await this.writable(thread)) || probe !== this.probe)
      throw orchestratorUnavailable();
    await hostOrchestratorMode(this.host, id, enabled);
    if (probe !== this.probe || !this.sessions.online()) throw orchestratorUnavailable();
    this.remember(id, enabled);
    const view = this.sessions.threads.view(id);
    if (view) {
      this.pendingReads.delete(view);
      view.log.setProjection("orchestratorMode", enabled);
    }
  }

  async bind(draft: Draft, thread: ChThread): Promise<void> {
    if (draft.orchestratorMode) await this.set(thread, true);
  }

  async execute(args: Record<string, unknown>) {
    const enabled = orchestratorCommand(args);
    const sessionId = String(args.agentId);
    const draft = this.sessions.drafts.get(sessionId);
    const id = draft?.canonicalId ?? sessionId;
    if (remoteId(id) || !(await this.available())) throw orchestratorUnavailable();
    if (draft && !draft.canonicalId) {
      if (draft.creating || this.sessions.drafts.get(id) !== draft || !this.sessions.online())
        throw new RpcError("session/busy", "Draft selection changed.");
      draft.orchestratorMode = enabled;
      this.sessions.publishDraft(id, enabled);
    } else {
      if ((draft && id !== draft.canonicalId) || id.startsWith("draft-"))
        throw orchestratorUnavailable();
      if (this.changing.has(id))
        throw new RpcError("session/busy", "Orchestrator mode is changing.");
      this.changing.add(id);
      try {
        const thread = await this.sessions.read(id);
        if (thread.id !== id) throw orchestratorUnavailable();
        await this.set(thread, enabled);
      } finally {
        this.changing.delete(id);
      }
    }
    return { commandId: randomUUID(), result: { kind: "success" } };
  }

  async prepare(id: string, input: unknown[], firstDraft?: Draft): Promise<unknown[]> {
    if (remoteId(id)) return input;
    // The first prompt follows bind(), which already confirmed any requested enablement.
    if (firstDraft) return firstDraft.orchestratorMode ? orchestratorInput(input) : input;
    if (this.changing.has(id)) throw new RpcError("session/busy", "Orchestrator mode is changing.");
    const view = this.sessions.threads.view(id);
    const read = Symbol();
    if (view) this.pendingReads.set(view, read);
    let enabled: boolean;
    try {
      if (!(await this.available())) throw orchestratorUnavailable();
      const thread = view?.thread ?? this.sessions.cached(id) ?? (await this.sessions.read(id));
      if (!(await this.writable(thread))) return input;
      // Other Web clients can change the Host setting without updating this view.
      enabled = await hostOrchestratorMode(this.host, id);
    } catch {
      const state = this.sessions.threads.get(id);
      if (state && this.previouslyEnabled.has(state)) {
        throw new RpcError(
          "session/orchestrator-unconfirmed",
          "Could not verify Orchestrator mode. No message was sent. Refresh and retry.",
        );
      }
      return input;
    }
    if (this.changing.has(id) || (view && !this.pendingReads.has(view)))
      throw new RpcError("session/busy", "Orchestrator mode changed. Try again.");
    if (
      !view ||
      (this.pendingReads.get(view) === read && this.sessions.threads.view(id) === view)
    ) {
      this.remember(id, enabled);
      view?.log.setProjection("orchestratorMode", enabled);
    }
    return enabled ? orchestratorInput(input) : input;
  }
}
