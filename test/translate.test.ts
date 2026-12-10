import assert from "node:assert/strict";
import { test } from "node:test";
import { TurnTracker, kindForTool, promptToText } from "../src/translate.js";
import type { SessionUpdate } from "../src/acp/types.js";

function collect() {
  const updates: SessionUpdate[] = [];
  const tracker = new TurnTracker((update) => updates.push(update), { notices: true });
  return { updates, tracker };
}

test("assistant fragments stream as one growing message", () => {
  const { updates, tracker } = collect();
  assert.equal(tracker.onFrame("assistant", { callId: "c1", text: "Tests " }), null);
  assert.equal(tracker.onFrame("assistant", { callId: "c1", text: "pass." }), null);

  assert.deepEqual(updates, [
    { sessionUpdate: "agent_message_chunk", messageId: "c1", content: { type: "text", text: "Tests " } },
    { sessionUpdate: "agent_message_chunk", messageId: "c1", content: { type: "text", text: "pass." } },
  ]);
});

test("a committed assistant entry does not duplicate streamed text", () => {
  const { updates, tracker } = collect();
  tracker.onFrame("assistant", { callId: "c1", text: "Tests pass." });
  tracker.onFrame("transcript", { id: "01J", source: "assistant", callId: "c1", text: "Tests pass." });

  assert.equal(updates.length, 1, "the transcript row must not be emitted again");
});

test("a committed assistant entry fills in when no preview arrived", () => {
  const { updates, tracker } = collect();
  tracker.onFrame("transcript", { id: "01J", source: "assistant", callId: "c9", text: "Recovered." });

  assert.deepEqual(updates, [
    { sessionUpdate: "agent_message_chunk", messageId: "c9", content: { type: "text", text: "Recovered." } },
  ]);
});

test("user transcript rows are not echoed back", () => {
  const { updates, tracker } = collect();
  tracker.onFrame("transcript", { id: "01J", source: "user", text: "do the thing" });
  assert.equal(updates.length, 0);
});

test("tool calls open in progress and complete on their transcript row", () => {
  const { updates, tracker } = collect();
  tracker.onFrame("tool_call", { callId: "t1", name: "bash", text: "Running tests" });
  tracker.onFrame("transcript", { id: "t1", source: "tool", tool: "bash", text: "Ran the test suite" });

  assert.equal(updates[0]?.sessionUpdate, "tool_call");
  assert.equal((updates[0] as { kind?: string }).kind, "execute");
  assert.equal((updates[0] as { status?: string }).status, "in_progress");
  assert.equal(updates[1]?.sessionUpdate, "tool_call_update");
  assert.equal((updates[1] as { status?: string }).status, "completed");
});

test("run end closes a turn only after activity", () => {
  const { tracker } = collect();
  assert.equal(tracker.onFrame("run", { phase: "end" }), null, "an idle stream must not end the turn");
  tracker.onFrame("run", { phase: "start" });
  const outcome = tracker.onFrame("run", { phase: "end" });
  assert.equal(outcome?.stopReason, "end_turn");
});

test("an aborted turn reports cancellation", () => {
  const { tracker } = collect();
  tracker.onFrame("turn", { phase: "start" });
  const outcome = tracker.onFrame("turn", { phase: "end", outcome: "aborted" });
  assert.equal(outcome?.stopReason, "cancelled");
  assert.equal(outcome?.cancelled, true);
});

test("a waiting thread ends the turn so the client stays responsive", () => {
  const { tracker } = collect();
  tracker.onFrame("status", { threadId: "jam_1", status: "working" });
  const outcome = tracker.onFrame("status", { threadId: "jam_1", status: "waiting" });
  assert.equal(outcome?.stopReason, "end_turn");
});

test("a failed thread reports refusal", () => {
  const { tracker } = collect();
  tracker.onFrame("status", { threadId: "jam_1", status: "working" });
  const outcome = tracker.onFrame("status", { threadId: "jam_1", status: "failed" });
  assert.equal(outcome?.failed, true);
  assert.equal(outcome?.stopReason, "refusal");
});

test("an error frame refuses the turn", () => {
  const { tracker } = collect();
  const outcome = tracker.onFrame("error", { code: "unauthorized", message: "Key revoked" });
  assert.equal(outcome?.stopReason, "refusal");
});

test("unknown frames are ignored", () => {
  const { updates, tracker } = collect();
  assert.equal(tracker.onFrame("heartbeat", {}), null);
  assert.equal(tracker.onFrame("task", { taskId: "x" }), null);
  assert.equal(tracker.onFrame("some_future_event", {}), null);
  assert.equal(updates.length, 0);
});

test("tool kinds map onto ACP categories", () => {
  assert.equal(kindForTool("bash"), "execute");
  assert.equal(kindForTool("grep"), "search");
  assert.equal(kindForTool("webfetch"), "fetch");
  assert.equal(kindForTool("read_file"), "read");
  assert.equal(kindForTool("apply_patch"), "edit");
  assert.equal(kindForTool("run_terminal_cmd"), "execute");
  assert.equal(kindForTool("something_else"), "other");
});

test("prompt text folds blocks and keeps resource links", () => {
  const result = promptToText([
    { type: "text", text: "Fix the bug" },
    { type: "resource_link", uri: "file:///repo/src/a.ts", name: "a.ts" },
  ]);
  assert.equal(result.text, "Fix the bug\n\n[a.ts](file:///repo/src/a.ts)");
  assert.deepEqual(result.resourceLinks, ["file:///repo/src/a.ts"]);
});

test("embedded text resources are inlined", () => {
  const result = promptToText([
    { type: "resource", resource: { uri: "file:///a.txt", text: "contents" } },
  ]);
  assert.equal(result.text, "contents");
});
