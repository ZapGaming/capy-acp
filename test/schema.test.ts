import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import Ajv, { type ValidateFunction } from "ajv";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { FakeCapy } from "./fake-capy.js";
import { TestClient } from "./acp-client.js";

const here = dirname(fileURLToPath(import.meta.url));
const schema = JSON.parse(readFileSync(join(here, "fixtures", "acp-schema.json"), "utf8"));

const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: false });
const validators = new Map<string, ValidateFunction>();

function validatorFor(name: string): ValidateFunction {
  const existing = validators.get(name);
  if (existing) return existing;
  const fn = ajv.compile({ $ref: `#/$defs/${name}`, $defs: schema.$defs });
  validators.set(name, fn);
  return fn;
}

function assertValid(name: string, value: unknown): void {
  const validate = validatorFor(name);
  if (!validate(value)) {
    assert.fail(`${name} did not validate: ${ajv.errorsText(validate.errors)}\n${JSON.stringify(value, null, 2)}`);
  }
}

/**
 * Conformance: every message this adapter puts on the wire must validate
 * against the published Agent Client Protocol schema, not just against this
 * repository's own expectations.
 */
test("every emitted message validates against the ACP schema", async () => {
  const api = new FakeCapy({ apiKey: "capy_key" });
  const baseUrl = await api.start();
  const dir = mkdtempSync(join(tmpdir(), "capy-acp-schema-"));
  writeFileSync(join(dir, "config.json"), JSON.stringify({ apiKey: "capy_key" }));

  api.script([
    { event: "status", data: { threadId: "jam_1", status: "working" } },
    { event: "run", data: { phase: "start" } },
    { event: "turn", data: { phase: "start" } },
    { event: "tool_call", data: { callId: "tool_1", name: "bash", text: "Running tests" } },
    { event: "transcript", id: "tool_1", data: { id: "tool_1", source: "tool", tool: "bash", text: "Ran tests" } },
    { event: "assistant", data: { callId: "call_1", text: "All " } },
    { event: "assistant", data: { callId: "call_1", text: "green." } },
    { event: "turn", data: { phase: "end", outcome: "settled" } },
    { event: "transcript", id: "01JEV", data: { id: "01JEV", source: "assistant", callId: "call_1", text: "All green." } },
    { event: "run", data: { phase: "end" } },
    { event: "status", data: { threadId: "jam_1", status: "idle" } },
  ]);

  const c = new TestClient({
    CAPY_API_KEY: "capy_key",
    CAPY_API_BASE_URL: baseUrl,
    CAPY_ACP_CONFIG: join(dir, "config.json"),
  });

  try {
    const init = (await c.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { session: { notices: {} } },
    })) as Record<string, unknown>;
    assertValid("InitializeResponse", init);

    const created = (await c.request("session/new", {
      cwd: process.cwd(),
      mcpServers: [],
    })) as { sessionId: string; configOptions?: unknown[] };

    const promptResult = (await c.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "Check it" }],
    })) as Record<string, unknown>;
    assertValid("PromptResponse", promptResult);

    assert.ok(c.updates.length >= 4, "the turn produced updates to validate");
    for (const entry of c.updates) {
      assertValid("SessionNotification", entry);
    }

    const kinds = c.updateKinds();
    assert.ok(kinds.includes("tool_call"));
    assert.ok(kinds.includes("tool_call_update"));
    assert.ok(kinds.includes("agent_message_chunk"));
  } finally {
    await c.close();
    await api.stop();
  }
});

test("the schema validator actually rejects malformed messages", () => {
  assert.throws(
    () =>
      assertValid("SessionNotification", {
        sessionId: "sess_1",
        // `update` is required; without it this must not pass.
      }),
    /did not validate/,
  );
  assert.throws(
    () =>
      assertValid("SessionNotification", {
        sessionId: "sess_1",
        // Not one of the protocol's update kinds.
        update: { sessionUpdate: "not_a_real_update" },
      }),
    /did not validate/,
  );
  assert.throws(
    () =>
      assertValid("SessionNotification", {
        sessionId: "sess_1",
        // A tool_call without its title.
        update: { sessionUpdate: "tool_call", toolCallId: "t1" },
      }),
    /did not validate/,
  );
  // And the shape the adapter really emits passes.
  assertValid("SessionNotification", {
    sessionId: "sess_1",
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } },
  });
});
