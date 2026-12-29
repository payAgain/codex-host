import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  ORCHESTRATION_EVENT_LIMIT,
  ORCHESTRATION_TEXT_LIMIT,
  orchestrationEventSchema,
  type OrchestrationEvent,
} from "@codexhost/shared-contracts";
import {
  getCallerAuthContext,
  AUTOMATIC_THREAD_DELIVERY,
  type ThreadSendInput,
  type ThreadSendResult,
  type DelegationStartResult,
  type DelegationThreadSnapshot,
} from "./delegation-types.js";
import { isSyntheticOrigin } from "./external-client-origin.js";
import { isRemoteHostId } from "./remote-peer-delegation.js";

const storedEvents = orchestrationEventSchema
  .extend({ turnId: orchestrationEventSchema.shape.from.optional() })
  .array()
  .max(ORCHESTRATION_EVENT_LIMIT);

function local(id: string | undefined): id is string {
  return typeof id === "string" && !!id.trim() && !isSyntheticOrigin(id);
}

/** The shared Host is the sole writer. History is best effort and never changes delivery. */
export class OrchestrationEvents {
  #writes = Promise.resolve();

  constructor(
    private readonly directory: string,
    private readonly parentOf: (id: string) => Promise<string | undefined>,
    private readonly changed: (parent: string) => void,
    private readonly diagnose?: (error: unknown) => void,
  ) {}

  delegate(parent: string | undefined, result: DelegationStartResult, task: string) {
    if (
      !local(parent) ||
      isRemoteHostId(result.hostId) ||
      result.status === "failed" ||
      result.status === "interrupted"
    )
      return;
    return this.#record("delegate", parent, result.threadId, task);
  }

  sent(input: ThreadSendInput, result: ThreadSendResult) {
    const auth = getCallerAuthContext(input);
    if (
      auth?.kind === "external-client" ||
      input[AUTOMATIC_THREAD_DELIVERY] ||
      isRemoteHostId(result.hostId)
    )
      return;
    const from = auth?.boundThreadId ?? input.callerThreadId;
    if (local(from)) return this.#record("message", from, result.threadId, input.message);
  }

  result(snapshot: DelegationThreadSnapshot) {
    const { threadId, status, turn, result } = snapshot;
    if (
      isRemoteHostId(snapshot.hostId) ||
      status !== "completed" ||
      turn?.status !== "completed" ||
      !turn.turnId ||
      result.availability !== "available" ||
      !result.text
    )
      return;
    return this.#record("result", threadId, undefined, result.text, turn.turnId);
  }

  #file(parent: string) {
    return path.join(this.directory, createHash("sha256").update(parent).digest("hex") + ".json");
  }

  async #read(parent: string) {
    try {
      return storedEvents.parse(JSON.parse(await readFile(this.#file(parent), "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return [];
    }
  }

  async list(parent: string): Promise<OrchestrationEvent[]> {
    if (!local(parent)) return [];
    try {
      const events = await this.#read(parent);
      // Detached or reparented children no longer belong to this view.
      const members = new Set([parent]);
      for (const id of new Set(events.flatMap(({ from, to }) => [from, to]))) {
        if (id !== parent && local(id) && (await this.parentOf(id)) === parent) members.add(id);
      }
      return events
        .filter(({ from, to }) => members.has(from) && members.has(to) && from !== to)
        .map((event) => orchestrationEventSchema.parse(event));
    } catch (error) {
      this.diagnose?.(error);
      return [];
    }
  }

  #record(
    kind: OrchestrationEvent["kind"],
    from: string,
    target: string | undefined,
    raw: string,
    turnId?: string,
  ) {
    if (typeof raw !== "string" || !local(from) || from === target) return;
    const text = raw
      .slice(0, ORCHESTRATION_TEXT_LIMIT)
      .replace(/[\uD800-\uDBFF]$/, "")
      .trim();
    if (!text) return;
    const at = Date.now();
    this.#writes = this.#writes
      .then(async () => {
        const sourceParent = kind === "delegate" ? undefined : await this.parentOf(from);
        const to = kind === "result" ? sourceParent : target;
        if (!local(to) || from === to) return;
        const targetParent = kind === "result" ? undefined : await this.parentOf(to);
        const parent =
          targetParent === from
            ? from
            : sourceParent === to || sourceParent === targetParent
              ? sourceParent
              : undefined;
        if (!local(parent)) return;
        const events = await this.#read(parent);
        if (kind === "delegate" && events.some((e) => e.kind === kind && e.to === to)) return;
        if (turnId && events.some((e) => e.from === from && e.turnId === turnId)) return;
        const seq = (events.at(-1)?.seq ?? 0) + 1;
        events.push({ seq, at, kind, from, to, text, turnId });
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        const file = this.#file(parent);
        const temp = file + "." + randomUUID() + ".tmp";
        try {
          await writeFile(temp, JSON.stringify(events.slice(-ORCHESTRATION_EVENT_LIMIT)), {
            flag: "wx",
            mode: 0o600,
          });
          await rename(temp, file);
        } finally {
          await rm(temp, { force: true });
        }
        this.changed(parent);
      })
      .catch((error: unknown) => {
        this.diagnose?.(error);
      });
    return this.#writes;
  }
}
