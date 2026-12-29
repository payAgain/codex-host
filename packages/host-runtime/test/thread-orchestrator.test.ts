import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { it, expect } from "vitest";
import type { JsonObject } from "@codexhost/protocol-core";
import { ClientChannelEvents } from "../src/client-channel-events.js";
import { NativeClientChannel } from "../src/native-client-channel.js";
import { ThreadOrchestrator } from "../src/thread-orchestrator.js";
import { startOfficialDelegationThread } from "../src/schedule-host-bridge.js";
import { DelegationControlRegistry } from "../src/delegation-control-registry.js";
import { attachCallerAuthContext } from "../src/delegation-types.js";

const cwd = "/synthetic";
const threadId = "parent";
async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), "orch-"));
  const environment = { CODEXHOST_DATA_DIR: directory };
  const settings: JsonObject = {
    activePermissionProfile: { id: ":workspace" },
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
  };
  const create = () =>
    new ThreadOrchestrator(
      { environment: () => environment, locateExternalThread: async () => ({ kind: "official" }) },
      new NativeClientChannel({
        events: new ClientChannelEvents(),
        async request(method, params) {
          const thread = {
            id: params.threadId!,
            cwd,
            canAcceptDirectInput: params.threadId !== "readonly",
          };
          if (method === "thread/read") return { result: { thread } };
          if (method === "thread/resume" && params.excludeTurns === true)
            return { result: { thread, ...settings } };
          throw Error(method);
        },
        respond: async () => {},
      }),
    );
  return {
    create,
    environment,
    settings,
    close: () => rm(directory, { recursive: true, force: true }),
  };
}

it("restores Orchestrator per native Thread, confines delegation and requires confirmation", async () => {
  const f = await fixture();
  try {
    const first = f.create();
    expect(await first.handle({ threadId: "readonly", enabled: true })).toHaveProperty("error");
    expect(await first.handle({ threadId, enabled: true })).toEqual({ result: { enabled: true } });
    const orch = f.create();
    expect(await orch.handle({ threadId })).toEqual({ result: { enabled: true } });
    const input = { parentThreadId: threadId, harnessId: "codex", cwd };
    const policy = (await orch.permissions(input))?.native;
    expect(policy).toEqual({
      permissions: ":workspace",
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
    });
    expect((await orch.permissions({ ...input, permissionModeId: ":workspace" }))?.native).toEqual(
      policy,
    );
    expect(
      (await orch.permissions({ ...input, permissionModeId: ":read-only" }))?.native?.permissions,
    ).toBe(":read-only");
    for (const change of [
      { permissionModeId: ":danger-full-access" },
      { cwd: "/elsewhere" },
      { harnessId: "pi" },
      { harnessId: "pi", permissionModeId: ":workspace" },
    ])
      await expect(orch.permissions({ ...input, ...change })).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
    const start = () =>
      startOfficialDelegationThread(
        async (method, params) => {
          expect(method).toBe("thread/start");
          expect(params).toEqual({ cwd, ...policy });
          return { result: { ...f.settings } };
        },
        { cwd },
        undefined,
        policy,
      );
    await expect(start()).resolves.toHaveProperty("result");
    delete f.settings.approvalPolicy;
    await expect(orch.permissions(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
    f.settings.activePermissionProfile = { id: ":danger-full-access" };
    f.settings.approvalPolicy = "never";
    await expect(start()).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await orch.permissions({ ...input, harnessId: "pi" })).toBeUndefined();
    await orch.forget(threadId);
    expect(await first.handle({ threadId })).toEqual({ result: { enabled: false } });
  } finally {
    await f.close();
  }
});

it("blocks a Peer start before forwarding for either the bound caller or the declared Orchestrator parent", async () => {
  const f = await fixture();
  const sent: JsonObject[] = [];
  const registry = new DelegationControlRegistry({
    environment: f.environment,
    remotePeer: {
      listHosts: async () => ({ hosts: [] }),
      call: async ({ input }) => {
        sent.push(input);
        return { threadId: "child" };
      },
    },
  });
  try {
    const orch = f.create();
    const request = attachCallerAuthContext(
      {
        hostId: "remote-peer:mac",
        callerThreadId: "other",
        parentThreadId: threadId,
        harnessId: "codex" as const,
        task: "example",
        cwd,
      },
      { kind: "agent", boundThreadId: "bound" },
    );
    for (const id of ["bound", threadId]) {
      expect(await orch.handle({ threadId: id, enabled: true })).toEqual({
        result: { enabled: true },
      });
      await expect(registry.start(request)).rejects.toMatchObject({
        code: "FORBIDDEN",
        message: expect.stringMatching(/Orchestrator.*local/),
      });
      await orch.handle({ threadId: id, enabled: false });
    }
    expect(sent).toEqual([]);
    await expect(registry.start(request)).resolves.toMatchObject({ threadId: "child" });
    expect(sent).toEqual([{ task: "example", harnessId: "codex", cwd }]);
  } finally {
    registry.close();
    await f.close();
  }
});
