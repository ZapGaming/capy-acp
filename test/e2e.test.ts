import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { FakeCapy } from "./fake-capy.js";
import { TestClient } from "./acp-client.js";

let api: FakeCapy;
let baseUrl: string;
let configDir: string;

before(async () => {
  api = new FakeCapy({ apiKey: "capy_test_key" });
  baseUrl = await api.start();
  configDir = mkdtempSync(join(tmpdir(), "capy-acp-test-"));
  writeFileSync(join(configDir, "config.json"), JSON.stringify({ apiKey: "capy_test_key" }));
});

after(async () => {
  await api.stop();
});

function client(env: Record<string, string> = {}): TestClient {
  return new TestClient({
    CAPY_API_KEY: "capy_test_key",
    CAPY_API_BASE_URL: baseUrl,
    CAPY_ACP_CONFIG: join(configDir, "config.json"),
    ...env,
  });
}

test("initialize negotiates version 1 and advertises what it implements", async () => {
  const c = client();
  try {
    const result = (await c.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true }, session: { notices: {} } },
      clientInfo: { name: "test", version: "1.0.0" },
    })) as Record<string, any>;

    assert.equal(result.protocolVersion, 1);
    assert.equal(result.agentInfo.name, "capy-acp");
    assert.equal(result.agentCapabilities.loadSession, true);
    assert.deepEqual(result.agentCapabilities.sessionCapabilities.list, {});
    assert.deepEqual(result.agentCapabilities.sessionCapabilities.title, {});
    assert.equal(result.agentCapabilities.promptCapabilities.image, false);
    assert.deepEqual(result.authMethods, [], "a configured key needs no auth prompt");
  } finally {
    await c.close();
  }
});

test("session/new returns an id and a model picker", async () => {
  const c = client();
  try {
    await c.request("initialize", { protocolVersion: 1 });
    const result = (await c.request("session/new", {
      cwd: process.cwd(),
      mcpServers: [],
    })) as Record<string, any>;

    assert.match(result.sessionId, /^sess_/);
    assert.equal(result.configOptions.length, 1);
    assert.equal(result.configOptions[0].id, "model");
    assert.equal(result.configOptions[0].currentValue, "claude-sonnet-5");
    assert.equal(result.configOptions[0].options.length, 2);
  } finally {
    await c.close();
  }
});

test("a prompt creates a thread and streams the reply", async () => {
  api.script([
    { event: "status", data: { threadId: "jam_1", status: "working" } },
    { event: "run", data: { phase: "start" } },
    { event: "turn", data: { phase: "start" } },
    { event: "assistant", data: { callId: "call_a", text: "Looks " } },
    { event: "assistant", data: { callId: "call_a", text: "good." } },
    { event: "turn", data: { phase: "end", outcome: "settled" } },
    { event: "transcript", id: "01JEVENT1", data: { id: "01JEVENT1", source: "assistant", callId: "call_a", text: "Looks good." } },
    { event: "run", data: { phase: "end" } },
    { event: "status", data: { threadId: "jam_1", status: "idle" } },
  ]);

  const c = client();
  try {
    await c.request("initialize", { protocolVersion: 1 });
    const created = (await c.request("session/new", { cwd: process.cwd(), mcpServers: [] })) as { sessionId: string };

    const result = (await c.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "Review the change" }],
    })) as Record<string, any>;

    assert.equal(result.stopReason, "end_turn");
    assert.match(result._meta.capy.threadId, /^jam_/, "the response names the Capy thread");

    const text = c.updates
      .filter((entry) => entry.update.sessionUpdate === "agent_message_chunk")
      .map((entry) => (entry.update.content as { text: string }).text)
      .join("");
    assert.equal(text, "Looks good.");

    const create = api.calls.find((call) => call.method === "POST" && call.path.endsWith("/threads"));
    assert.ok(create, "a thread must be created");
    assert.equal((create!.body as { message: string }).message, "Review the change");
    assert.equal((create!.body as { title: string }).title, `${process.cwd().split(/[\\/]/).pop()}: Review the change`);
  } finally {
    await c.close();
  }
});

test("tool calls reach the client as tool_call and tool_call_update", async () => {
  api.script([
    { event: "run", data: { phase: "start" } },
    { event: "tool_call", data: { callId: "tool_1", name: "bash", text: "Running the tests" } },
    { event: "transcript", id: "tool_1", data: { id: "tool_1", source: "tool", tool: "bash", text: "Ran the tests" } },
    { event: "assistant", data: { callId: "call_b", text: "Done." } },
    { event: "run", data: { phase: "end" } },
  ]);

  const c = client();
  try {
    await c.request("initialize", { protocolVersion: 1 });
    const created = (await c.request("session/new", { cwd: process.cwd(), mcpServers: [] })) as { sessionId: string };
    await c.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "Run the tests" }],
    });

    const toolCall = c.updates.find((entry) => entry.update.sessionUpdate === "tool_call");
    const toolDone = c.updates.find((entry) => entry.update.sessionUpdate === "tool_call_update");
    assert.ok(toolCall, "a tool_call update must be sent");
    assert.equal(toolCall!.update.kind, "execute");
    assert.equal(toolCall!.update.status, "in_progress");
    assert.ok(toolDone, "a completion update must be sent");
    assert.equal(toolDone!.update.status, "completed");
  } finally {
    await c.close();
  }
});

test("a second prompt continues the same thread instead of creating another", async () => {
  api.script([
    { event: "run", data: { phase: "start" } },
    { event: "assistant", data: { callId: "call_c", text: "Second." } },
    { event: "run", data: { phase: "end" } },
  ]);

  const c = client();
  try {
    await c.request("initialize", { protocolVersion: 1 });
    const created = (await c.request("session/new", { cwd: process.cwd(), mcpServers: [] })) as { sessionId: string };

    await c.request("session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "first" }] });
    const threadCreates = api.calls.filter((call) => call.method === "POST" && call.path.endsWith("/threads")).length;

    await c.request("session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "second" }] });
    const after = api.calls.filter((call) => call.method === "POST" && call.path.endsWith("/threads")).length;

    assert.equal(after, threadCreates, "the second prompt must not create a thread");
    const sends = api.calls.filter((call) => call.path.endsWith("/message"));
    assert.equal(sends.length, 1, "the second prompt is sent as a message on the existing thread");
    assert.equal((sends[0]!.body as { text: string }).text, "second");
  } finally {
    await c.close();
  }
});

test("cancel interrupts the thread and returns cancelled", async () => {
  api.script([
    { event: "run", data: { phase: "start" } },
    { event: "assistant", data: { callId: "call_d", text: "Working…" } },
  ]);

  const c = client();
  try {
    await c.request("initialize", { protocolVersion: 1 });
    const created = (await c.request("session/new", { cwd: process.cwd(), mcpServers: [] })) as { sessionId: string };
    const pending = c.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "long job" }],
    });

    await new Promise((resolve) => setTimeout(resolve, 350));
    c.notify("session/cancel", { sessionId: created.sessionId });

    const result = (await pending) as Record<string, any>;
    assert.equal(result.stopReason, "cancelled", "a cancelled turn must say so");
  } finally {
    await c.close();
  }
});

test("set_config_option changes the model used by the next thread", async () => {
  api.script([
    { event: "run", data: { phase: "start" } },
    { event: "turn", data: { phase: "start" } },
    { event: "turn", data: { phase: "end", outcome: "settled" } },
    { event: "run", data: { phase: "end" } },
  ]);

  const c = client();
  try {
    await c.request("initialize", { protocolVersion: 1 });
    const created = (await c.request("session/new", { cwd: process.cwd(), mcpServers: [] })) as { sessionId: string };
    const result = (await c.request("session/set_config_option", {
      sessionId: created.sessionId,
      configId: "model",
      value: "gpt-6",
    })) as Record<string, any>;
    assert.equal(result.configOptions[0].currentValue, "gpt-6");

    await c.request("session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "hi" }] });
    const create = api.calls.filter((call) => call.method === "POST" && call.path.endsWith("/threads")).at(-1);
    assert.equal((create!.body as { model: { modelId: string } }).model.modelId, "gpt-6");
  } finally {
    await c.close();
  }
});

test("unknown methods and sessions answer JSON-RPC errors without dying", async () => {
  const c = client();
  try {
    await c.request("initialize", { protocolVersion: 1 });
    await assert.rejects(
      () => c.request("session/prompt", { sessionId: "sess_missing", prompt: [{ type: "text", text: "x" }] }),
      (error: Error & { code?: number }) => error.code === -32002,
    );
    await assert.rejects(
      () => c.request("nope/nothing", {}),
      (error: Error & { code?: number }) => error.code === -32601,
    );
    // Still alive.
    const again = (await c.request("session/new", { cwd: process.cwd(), mcpServers: [] })) as { sessionId: string };
    assert.match(again.sessionId, /^sess_/);
    assert.deepEqual(c.stdoutNoise, [], "stdout must carry only JSON-RPC messages");
  } finally {
    await c.close();
  }
});

test("a missing key answers an auth error rather than crashing", async () => {
  const c = new TestClient({
    CAPY_API_KEY: "",
    CAPY_API_BASE_URL: baseUrl,
    CAPY_ACP_CONFIG: join(configDir, "empty.json"),
  });
  try {
    const result = (await c.request("initialize", { protocolVersion: 1 })) as Record<string, any>;
    assert.equal(result.authMethods.length, 1);
    assert.equal(result.authMethods[0].id, "capy-api-key");
    await assert.rejects(
      () => c.request("session/new", { cwd: process.cwd(), mcpServers: [] }),
      (error: Error & { code?: number }) => error.code === -32000,
    );
  } finally {
    await c.close();
  }
});

test("session/load replays the thread transcript", async () => {
  api.transcript = [
    { id: "01JUSER", source: "user", text: "add a changelog" },
    { id: "01JTOOL", source: "tool", tool: "edit", text: "Edited CHANGELOG.md" },
    { id: "01JASST", source: "assistant", text: "Added the entry." },
  ];
  api.script([
    { event: "run", data: { phase: "start" } },
    { event: "run", data: { phase: "end" } },
  ]);

  const c = client();
  try {
    await c.request("initialize", { protocolVersion: 1 });
    const created = (await c.request("session/new", { cwd: process.cwd(), mcpServers: [] })) as { sessionId: string };
    await c.request("session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "hello" }] });

    // A fresh connection can reopen the same session by id.
    const second = client();
    try {
      await second.request("initialize", { protocolVersion: 1 });
      const loaded = (await second.request("session/load", {
        sessionId: created.sessionId,
        cwd: process.cwd(),
        mcpServers: [],
      })) as Record<string, any>;
      assert.ok(loaded.configOptions, "a loaded session reports its config options");

      const replayed = second.updates.map((entry) => entry.update.sessionUpdate);
      assert.deepEqual(replayed, ["user_message_chunk", "tool_call", "agent_message_chunk"]);
      const tool = second.updates.find((entry) => entry.update.sessionUpdate === "tool_call")!;
      assert.equal(tool.update.status, "completed", "historical tool calls are already done");
      assert.equal(tool.update.kind, "edit");

      const listed = (await second.request("session/list", { cwd: process.cwd() })) as { sessions: Array<{ sessionId: string }> };
      assert.ok(listed.sessions.some((s) => s.sessionId === created.sessionId), "the session is listable");
    } finally {
      await second.close();
    }
  } finally {
    await c.close();
    api.transcript = [];
  }
});

test("session/set_title renames the Capy thread", async () => {
  const c = client();
  try {
    await c.request("initialize", { protocolVersion: 1 });
    const created = (await c.request("session/new", { cwd: process.cwd(), mcpServers: [] })) as { sessionId: string };
    api.script([{ event: "run", data: { phase: "start" } }, { event: "run", data: { phase: "end" } }]);
    await c.request("session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "x" }] });

    await c.request("session/set_title", { sessionId: created.sessionId, title: "Renamed" });
    const patch = api.calls.filter((call) => call.method === "PATCH").at(-1);
    assert.ok(patch, "a rename must reach the API");
    assert.equal((patch!.body as { title: string }).title, "Renamed");
  } finally {
    await c.close();
  }
});

test("a configured device puts the thread in this folder", async () => {
  const cwd = join(configDir, "project");
  const c = client({
    CAPY_DEVICE_ID: "device_01ABC",
    CAPY_PROJECT_ID: "proj_01XYZ",
  });
  try {
    await c.request("initialize", { protocolVersion: 1 });
    const created = (await c.request("session/new", { cwd, mcpServers: [] })) as { sessionId: string };
    api.script([{ event: "run", data: { phase: "start" } }, { event: "run", data: { phase: "end" } }]);
    await c.request("session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "edit me" }] });

    const create = api.calls.filter((call) => call.method === "POST" && call.path.endsWith("/threads")).at(-1);
    const body = create!.body as {
      projectId: string;
      device: { deviceId: string; workspace: { kind: string; root: string } };
    };
    assert.equal(body.projectId, "proj_01XYZ");
    assert.equal(body.device.deviceId, "device_01ABC");
    assert.equal(body.device.workspace.kind, "linked");
    assert.equal(body.device.workspace.root, cwd, "the agent must work in the session's folder");
  } finally {
    await c.close();
  }
});

test("an API rejection surfaces as a JSON-RPC error and the session survives", async () => {
  const c = new TestClient({
    CAPY_API_KEY: "wrong_key",
    CAPY_API_BASE_URL: baseUrl,
    CAPY_ACP_CONFIG: join(configDir, "wrong.json"),
  });
  try {
    const init = (await c.request("initialize", { protocolVersion: 1 })) as Record<string, any>;
    assert.equal(init.protocolVersion, 1);

    // The fake server only accepts capy_test_key, so every call 401s.
    await assert.rejects(
      () => c.request("session/new", { cwd: process.cwd(), mcpServers: [] }),
      (error: Error & { code?: number }) => error.code === -32000,
    );
    // And the process is still serving.
    const again = (await c.request("initialize", { protocolVersion: 1 })) as Record<string, any>;
    assert.equal(again.protocolVersion, 1);
  } finally {
    await c.close();
  }
});
