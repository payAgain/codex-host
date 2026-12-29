import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { appendOrchestratorInstruction } from "@codexhost/shared-contracts";
import { ChSessions, PEER_PROMPT_INCLUDE_TURN_ID } from "../src/ch-sessions.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcRegistry, StreamRegistry } from "../src/transport.ts";
import { Workspaces } from "../src/workspaces.ts";
import { FakeChChannel } from "./support/ch-channel.ts";
import { nativeCodex } from "./support/native-codex.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "web-orch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = nativeCodex(new FakeChChannel());
  const settings = { available: true, reject: false, probes: 0, failRead: false };
  const modes = new Map<string, boolean>();
  const native = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method !== "codexhost/thread/orchestrator") return native<T>(method, params);
    if (!Object.keys(params).length) {
      settings.probes++;
      if (!settings.available) throw new Error("Method not found");
      return { available: true } as T;
    }
    const id = String(params.threadId);
    if (settings.failRead && params.enabled === undefined) throw new Error("Mode unavailable");
    if (typeof params.enabled === "boolean") {
      if (settings.reject) return { enabled: !params.enabled } as T;
      modes.set(id, params.enabled);
    }
    return { enabled: modes.get(id) ?? false } as T;
  };
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  sessions.registerCommands(rpc);
  const call = (method: string, request: object) => rpc.dispatch(method, { args: { request } });
  const command = (agentId: string, line: string, submittedAttachments: unknown[] = []) =>
    rpc.dispatch("commands/execute", { args: { agentId, line, submittedAttachments } });
  async function create() {
    const result = await call("session/create", { cwd: root });
    assert.ok(result.ok);
    return (result.value as { sessionId: string }).sessionId;
  }
  async function mode(sessionId: string) {
    const result = await call("session/projections", { sessionId });
    assert.ok(result.ok, result.ok ? undefined : result.error.message);
    return (result.value as { values: Record<string, unknown> }).values.orchestratorMode;
  }
  const send = (sessionId: string, text: string) =>
    call("session/prompt", { sessionId, content: [{ type: "text", text }] });
  const turns = () => host.requests.filter((r) => r.method === "turn/start").map((r) => r.params);
  return { sessions, host, root, settings, modes, call, command, create, mode, send, turns, rpc };
}

it("binds the draft before first delivery, retries rejected settings without duplicating the Thread", async (t) => {
  const { create, mode, command, settings, send, turns, host, modes, call } = fixture(t);
  const draft = await create();
  assert.equal(await mode(draft), false);
  assert.ok((await command(draft, "/orch on")).ok);
  assert.equal(await mode(draft), true);
  assert.equal(host.threads.size, 0);
  settings.reject = true;
  assert.equal((await send(draft, "first")).ok, false);
  assert.equal(turns().length, 0);
  settings.reject = false;
  settings.failRead = true;
  const content = [
    { type: "text", text: "first" },
    { type: "text", text: "second" },
  ];
  const result = await call("session/prompt", { sessionId: draft, content, mode: "queue" });
  assert.ok(result.ok, result.ok ? undefined : result.error.message);
  assert.equal(host.threads.size, 1);
  const id = [...host.threads.keys()][0]!;
  settings.failRead = false;
  assert.equal(modes.get(id), true);
  assert.equal(await mode(id), true);
  assert.deepEqual(turns()[0]?.input, [
    { ...content[0], text_elements: [] },
    { type: "text", text: appendOrchestratorInstruction("second"), text_elements: [] },
  ]);
  assert.deepEqual(turns()[0]?.presentationInput, content);
  assert.equal(content[1]?.text, "second");
  assert.ok((await send(id, "next")).ok);
  assert.deepEqual(turns()[1]?.input, [
    { type: "text", text: appendOrchestratorInstruction("next"), text_elements: [] },
  ]);
  assert.ok((await command(id, "/orch off")).ok);
  assert.equal(await mode(id), false);
  assert.ok((await send(id, "plain")).ok);
  assert.deepEqual(turns()[2]?.input, [{ type: "text", text: "plain", text_elements: [] }]);
  assert.equal(settings.probes, 1);
});

it("restores per Thread including external Harnesses and preserves explicit delegation", async (t) => {
  const { root, host, mode, modes, command, turns, send, settings } = fixture(t);
  const a = host.add("external-a", root).id;
  const b = host.add("external-b", root).id;
  modes.set(a, true);
  assert.equal(await mode(a), true);
  assert.equal(await mode(b), false);
  assert.ok((await command(b, "/orch on")).ok);
  assert.ok((await command(a, "/orch off")).ok);
  assert.equal(await mode(b), true);
  assert.equal(await mode(a), false);
  settings.reject = true;
  assert.equal((await command(b, "/orch off")).ok, false);
  assert.equal(await mode(b), true);
  const text = "Ask [#worker](subagent://codexhost.fake) to review";
  assert.ok((await send(b, text)).ok);
  assert.deepEqual(turns()[0]?.input, [{ type: "text", text, text_elements: [] }]);
  assert.ok((await send(b, "review")).ok);
  assert.deepEqual(turns()[1]?.input, [
    { type: "text", text: appendOrchestratorInstruction("review"), text_elements: [] },
  ]);
  modes.set(b, false);
  assert.equal(await mode(b), false);
});

it("rejects invalid commands and non-writable or unrelated targets on the server", async (t) => {
  const { root, host, command, sessions, mode, modes, turns } = fixture(t);
  host.add("archived", root).archived = true;
  host.add("readonly", root).canAcceptDirectInput = false;
  host.add("child", root).parentThreadId = "parent";
  host.add("group", root);
  sessions.setHiddenGroupVisibilityProvider(() => ({
    hiddenIds: new Set(),
    visibleIds: new Set(["group"]),
  }));
  for (const id of [
    "archived",
    "readonly",
    "child",
    "group",
    "web-remote:x",
    "remote-peer:x",
    "missing",
  ]) {
    assert.equal((await command(id, "/orch on")).ok, false, id);
  }
  assert.equal(await mode("readonly"), null);
  for (const line of ["/orch", "/orch toggle", "/orch on extra"])
    assert.equal((await command("group", line)).ok, false);
  assert.equal((await command("group", "/orch on", [{}])).ok, false);
  assert.equal(modes.size, 0);
  assert.equal(turns().length, 0);
});

it("hides controls on unsupported Hosts and keeps ordinary delivery unchanged", async (t) => {
  const { settings, mode, create, command, send, turns } = fixture(t);
  settings.available = false;
  const draft = await create();
  assert.equal(await mode(draft), null);
  assert.equal((await command(draft, "/orch on")).ok, false);
  assert.ok((await send(draft, "plain")).ok);
  assert.deepEqual(turns()[0]?.input, [{ type: "text", text: "plain", text_elements: [] }]);
  assert.equal(settings.probes, 1);
});

it("ignores stale projections in both directions and excludes marked Peer prompts", async (t) => {
  const { host, root, mode, modes, send, rpc, turns } = fixture(t);
  const id = host.add("external-switch", root).id;
  modes.set(id, true);
  assert.equal(await mode(id), true);
  modes.set(id, false);
  assert.ok((await send(id, "disabled elsewhere")).ok);
  assert.deepEqual(turns()[0]?.input, [
    { type: "text", text: "disabled elsewhere", text_elements: [] },
  ]);
  assert.equal(await mode(id), false);
  modes.set(id, true);
  assert.ok((await send(id, "enabled elsewhere")).ok);
  assert.deepEqual(turns()[1]?.input, [
    { type: "text", text: appendOrchestratorInstruction("enabled elsewhere"), text_elements: [] },
  ]);
  const args = { request: { sessionId: id, content: [{ type: "text", text: "peer" }] } };
  Object.defineProperty(args, PEER_PROMPT_INCLUDE_TURN_ID, { value: true, enumerable: false });
  const result = await rpc.dispatch("session/prompt", { args });
  assert.ok(result.ok);
  assert.ok((result.value as { turnId: string }).turnId);
  assert.deepEqual(turns()[2]?.input, [{ type: "text", text: "peer", text_elements: [] }]);
});

for (const setting of ["enabled", "disabled", "failed"] as const) {
  it("prepares an edit before revert with the current Host mode: " + setting, async (t) => {
    const { host, root, modes, call, turns } = fixture(t);
    host.inspection.capabilities.history.rollbackLastTurn = true;
    const source = host.add("editable", root);
    source.historyMode = "paginated";
    const sessionId = source.id;
    const original =
      setting === "disabled" ? appendOrchestratorInstruction("original") : "original";
    source.turns[0]!.items[0]!.content = [{ type: "text", text: original }];
    modes.set(sessionId, setting !== "enabled");
    const page = await call("session/page", {
      address: { sessionId },
      throughSeq: Number.MAX_SAFE_INTEGER,
    });
    assert.ok(page.ok);
    const atSeq = (
      page.value as { records: { event: { type: string; seq: number } }[] }
    ).records.findLast((r) => r.event.type === "user/message")!.event.seq;
    modes.set(sessionId, setting === "enabled");
    const request = host.request.bind(host);
    const operations: string[] = [];
    host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
      operations.push(method);
      if (setting === "failed" && method === "codexhost/thread/orchestrator")
        throw new Error("Mode unavailable");
      return request<T>(method, params);
    };
    const result = await call("codexhost/editMessage", { sessionId, atSeq, text: "edited" });
    assert.ok(result.ok);
    const receipt = result.value as { status: string; message?: string };
    if (setting === "failed") {
      assert.equal(receipt.status, "rejected");
      assert.match(receipt.message ?? "", /Could not verify Orchestrator mode/);
      assert.equal(operations.includes("thread/revert"), false);
      assert.equal(turns().length, 0);
      return;
    }
    assert.equal(receipt.status, "accepted", receipt.message);
    const revert = operations.indexOf("thread/revert");
    assert.ok(revert > 0 && operations.slice(0, revert).includes("codexhost/thread/orchestrator"));
    assert.equal(operations[revert + 1], "turn/start");
    assert.deepEqual(turns()[0]?.input, [
      {
        type: "text",
        text: setting === "enabled" ? appendOrchestratorInstruction("edited") : "edited",
        text_elements: [],
      },
    ]);
  });
}

it("keeps ordinary sends working on read failure but never silently downgrades enabled Threads", async (t) => {
  const { root, host, settings, mode, send, command, turns } = fixture(t);
  const id = host.add("external-read-failure", root).id;
  assert.equal(await mode(id), false);
  settings.failRead = true;
  assert.ok((await send(id, "ordinary")).ok);
  assert.deepEqual(turns()[0]?.input, [{ type: "text", text: "ordinary", text_elements: [] }]);
  assert.ok((await command(id, "/orch on")).ok);
  assert.equal(await mode(id), null);
  const failed = await send(id, "must not downgrade");
  assert.ok(!failed.ok);
  assert.equal(failed.error.code, "session/orchestrator-unconfirmed");
  assert.equal(turns().length, 1);
  assert.ok((await command(id, "/orch off")).ok);
  assert.ok((await send(id, "ordinary again")).ok);
  assert.deepEqual(turns()[1]?.input, [
    { type: "text", text: "ordinary again", text_elements: [] },
  ]);
});
