import { createHash } from "node:crypto";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { JsonObject } from "@codexhost/protocol-core";
import { hostThreadIdSchema } from "@codexhost/shared-contracts";
import type { ClientChannelHostDependencies } from "./client-channel-host.js";
import type { NativeClientChannel, NativeClientReply } from "./native-client-channel.js";
import { codexhostDataDirectory } from "./external-clients.js";
import { isSyntheticOrigin } from "./external-client-origin.js";
import { DelegationControlError } from "./delegation-types.js";
import {
  CODEX_DANGER_FULL_ACCESS_PROFILE,
  CODEX_READ_ONLY_PROFILE,
  hasCompleteNativePermissionSettings,
  nativeInheritedPermissionSettings,
  nativePermissionModeId,
} from "./codex-runtime/native-permission-presets.js";

export const ORCHESTRATOR_METHOD = "codexhost/thread/orchestrator";
const request = z.strictObject({ threadId: hostThreadIdSchema, enabled: z.boolean().optional() });

function marker(env: NodeJS.ProcessEnv, id: string) {
  return path.join(
    codexhostDataDirectory(env),
    "orchestrator-v1",
    createHash("sha256").update(id).digest("hex"),
  );
}

// A marker per Thread avoids read-modify-write races between independent Hosts.
export async function orchestratorEnabled(env: NodeJS.ProcessEnv, id: string) {
  try {
    await stat(marker(env, id));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function checkOrchestratorParent(
  env: NodeJS.ProcessEnv = process.env,
  caller: string | undefined,
  parent: string | undefined,
  peer: boolean,
) {
  if (peer) {
    for (const id of new Set([caller, parent]))
      if (id && !isSyntheticOrigin(id) && (await orchestratorEnabled(env, id)))
        deny("Orchestrator only supports local delegation. Remote Peer delegation is unavailable");
  } else if (caller && caller !== parent && (await orchestratorEnabled(env, caller))) {
    if (parent) deny("Orchestrator cannot delegate under a different parent Thread");
    return caller;
  }
  return undefined;
}

function deny(message: string): never {
  throw new DelegationControlError("FORBIDDEN", message);
}

export class ThreadOrchestrator {
  constructor(
    private readonly host: Pick<
      ClientChannelHostDependencies,
      "environment" | "locateExternalThread" | "listGroupRooms" | "executionHostId"
    >,
    private readonly native?: Pick<NativeClientChannel, "orchestratorSource" | "request">,
  ) {}

  async forget(threadId: string) {
    await rm(marker(this.host.environment(), threadId), { force: true });
  }

  async handle(input: unknown): Promise<NativeClientReply> {
    if (z.strictObject({}).safeParse(input).success) return { result: { available: true } };
    const parsed = request.safeParse(input);
    if (!parsed.success)
      return { error: { code: -32602, message: "Invalid Orchestrator request" } };
    const { threadId, enabled } = parsed.data;
    try {
      await this.source(threadId, false);
      const env = this.host.environment();
      if (enabled === undefined)
        return { result: { enabled: await orchestratorEnabled(env, threadId) } };
      if (enabled) {
        const file = marker(env, threadId);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, "", { mode: 0o600 });
      } else await this.forget(threadId);
      return { result: { enabled } };
    } catch (error) {
      return {
        error: {
          code: -32078,
          message:
            error instanceof DelegationControlError
              ? error.message
              : "Could not access Orchestrator settings",
        },
      };
    }
  }

  private async source(id: string, permissions: boolean) {
    const unavailable = "Orchestrator requires a local writable conversation";
    const hostId = this.host.executionHostId?.(id);
    if (
      isSyntheticOrigin(id) ||
      id.startsWith("web-remote:") ||
      id.startsWith("remote-peer:") ||
      (hostId && hostId !== "local")
    )
      deny(unavailable);
    const rooms = await this.host.listGroupRooms?.();
    if (
      rooms?.some((room) =>
        room.members.some(
          (member) =>
            member.threadId === id &&
            member.status !== "removed" &&
            (!member.hostId || member.hostId === "local"),
        ),
      )
    )
      deny(unavailable);
    const parent = await this.host.locateExternalThread(id);
    if (parent.kind === "external") {
      const r = parent.record;
      if (
        r.hostThreadId !== id ||
        r.archived ||
        r.ephemeral ||
        r.subagent ||
        r.attachedToThreadId ||
        parent.thread?.thread.canAcceptDirectInput === false
      )
        deny(unavailable);
      return {
        kind: "external" as const,
        harnessId: r.harnessId,
        cwd: r.cwd,
        mode: parent.thread?.stateObserver.state.effectivePermissionModeId,
      };
    }
    if (parent.kind !== "official") deny(unavailable);
    const settings = await this.native?.orchestratorSource(id);
    if (!settings || !this.native) deny(unavailable);
    if (permissions && !hasCompleteNativePermissionSettings(settings)) {
      const resumed = await this.native.request("thread/resume", {
        threadId: id,
        excludeTurns: true,
      });
      if (
        "result" in resumed &&
        resumed.result &&
        typeof resumed.result === "object" &&
        !Array.isArray(resumed.result) &&
        hasCompleteNativePermissionSettings(resumed.result)
      )
        return {
          kind: "codex" as const,
          settings: { cwd: settings.cwd ?? null, ...resumed.result } as JsonObject,
        };
    }
    return { kind: "codex" as const, settings };
  }

  async permissions({
    parentThreadId: id,
    harnessId: target,
    cwd,
    permissionModeId: requested,
  }: {
    parentThreadId: string;
    harnessId: string;
    cwd: string;
    permissionModeId?: string;
  }) {
    if (isSyntheticOrigin(id) || !(await orchestratorEnabled(this.host.environment(), id)))
      return undefined;
    const parent = await this.source(id, true);
    if (parent.kind === "external") {
      if (
        target !== parent.harnessId ||
        !parent.mode ||
        (requested !== undefined && requested !== parent.mode) ||
        path.resolve(cwd) !== path.resolve(parent.cwd)
      )
        deny("Orchestrator cannot confirm an equivalent external permission mode and workspace");
      return { external: parent.mode };
    }
    const settings = parent.settings;
    if (!hasCompleteNativePermissionSettings(settings))
      deny("Codex did not confirm the parent permissions");
    const inherited = nativeInheritedPermissionSettings(settings);
    const full =
      inherited.permissions === CODEX_DANGER_FULL_ACCESS_PROFILE &&
      inherited.approvalPolicy === "never";
    if (target !== "codex") {
      if (!full)
        deny("Orchestrator cannot transfer restricted Codex permissions to another Harness");
      return undefined;
    }
    if (
      !full &&
      (typeof settings.cwd !== "string" || path.resolve(cwd) !== path.resolve(settings.cwd))
    )
      deny("Orchestrator cannot change the restricted parent workspace");
    const mode = nativePermissionModeId(settings) ?? inherited.permissions;
    if (requested !== undefined && requested !== mode) {
      if (requested !== CODEX_READ_ONLY_PROFILE)
        deny("Orchestrator cannot change the parent permission mode");
      inherited.permissions = requested;
    }
    return { native: inherited };
  }
}

export function verifyOrchestratorPermissions(expected: JsonObject, actual: JsonObject) {
  const applied = nativeInheritedPermissionSettings(actual);
  if (
    !hasCompleteNativePermissionSettings(actual) ||
    (!expected.approvalsReviewer &&
      applied.approvalsReviewer !== undefined &&
      applied.approvalsReviewer !== "user") ||
    !Object.entries(expected).every(([key, value]) => isDeepStrictEqual(applied[key], value))
  )
    deny("Codex did not confirm the inherited Orchestrator permissions");
}
