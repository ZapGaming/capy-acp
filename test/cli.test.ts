import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { FakeCapy } from "./fake-capy.js";

const here = dirname(fileURLToPath(import.meta.url));
const BIN = join(here, "..", "dist", "main.js");

let api: FakeCapy;
let baseUrl: string;
let dir: string;

before(async () => {
  api = new FakeCapy({ apiKey: "capy_cli_key" });
  baseUrl = await api.start();
  dir = mkdtempSync(join(tmpdir(), "capy-acp-cli-"));
  writeFileSync(join(dir, "config.json"), JSON.stringify({ apiKey: "capy_cli_key" }));
});

after(async () => {
  await api.stop();
});

function capy(args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      env: {
        ...process.env,
        CAPY_API_KEY: "capy_cli_key",
        CAPY_API_BASE_URL: baseUrl,
        CAPY_ACP_CONFIG: join(dir, "config.json"),
        ...env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("exit", (code) => resolve({ code: code ?? 0, out, err }));
    child.stdin.end();
  });
}

test("capy models lists the catalogue with billing routes", async () => {
  const { code, out } = await capy(["models"]);
  assert.equal(code, 0);
  assert.match(out, /claude-sonnet-5/);
  assert.match(out, /gpt-6/);
  assert.match(out, /Capy credits/);
  assert.match(out, /\(default\)/);
});

test("capy models --json is machine readable", async () => {
  const { code, out } = await capy(["models", "--json"]);
  assert.equal(code, 0);
  const parsed = JSON.parse(out) as { models: Array<{ id: string }>; default: string };
  assert.equal(parsed.models.length, 2);
  assert.equal(parsed.default, "claude-sonnet-5");
});

test("capy login stores the key and shows the models", async () => {
  const target = join(dir, "login.json");
  const { code, out } = await capy(["login", "--key", "capy_cli_key"], { CAPY_ACP_CONFIG: target });
  assert.equal(code, 0, out);
  assert.match(out, /key works/);
  assert.match(out, /claude-sonnet-5/, "login must show what the key can run");
  assert.match(out, /capy run/);
  const saved = JSON.parse(readFileSync(target, "utf8")) as { apiKey: string };
  assert.equal(saved.apiKey, "capy_cli_key");
});

test("capy login reports a rejected key instead of claiming success", async () => {
  const target = join(dir, "bad.json");
  const { code, out, err } = await capy(["login", "--key", "capy_wrong"], { CAPY_ACP_CONFIG: target });
  assert.equal(code, 1);
  assert.match(err, /rejected/i, "a bad key must be reported, not silently saved");
  assert.doesNotMatch(out, /key works/, "login must not claim success for a rejected key");
});

test("capy run streams a thread's reply to the terminal", async () => {
  api.script([
    { event: "status", data: { threadId: "jam_1", status: "working" } },
    { event: "run", data: { phase: "start" } },
    { event: "assistant", data: { callId: "c1", text: "Hello " } },
    { event: "assistant", data: { callId: "c1", text: "from Capy." } },
    { event: "run", data: { phase: "end" } },
    { event: "status", data: { threadId: "jam_1", status: "idle" } },
  ]);

  const { code, out, err } = await capy(["run", "say", "hello"]);
  assert.equal(code, 0, err);
  assert.match(out, /Hello from Capy\./);
  assert.match(err, /thread jam_/);

  const create = api.calls.filter((call) => call.method === "POST" && call.path.endsWith("/threads")).at(-1);
  assert.equal((create!.body as { message: string }).message, "say hello");
});

test("capy run requires a prompt", async () => {
  const { code, err } = await capy(["run"]);
  assert.equal(code, 2);
  assert.match(err, /give a prompt/);
});

test("capy run says so when the model is unknown", async () => {
  const { code, err } = await capy(["run", "hi", "--model", "no-such-model"]);
  assert.equal(code, 2);
  assert.match(err, /unknown model/i);
});

test("capy config prints a pasteable editor snippet", async () => {
  const { code, out } = await capy(["config"]);
  assert.equal(code, 0);
  const json = out.slice(out.indexOf("{"));
  const parsed = JSON.parse(json) as { agent_servers: { Capy: { command: string } } };
  assert.equal(parsed.agent_servers.Capy.command, "npx");
});

test("capy doctor reports a missing key without crashing", async () => {
  const { code, out } = await capy(["doctor"], { CAPY_API_KEY: "", CAPY_ACP_CONFIG: join(dir, "empty.json") });
  assert.equal(code, 1);
  assert.match(out, /MISSING/);
  assert.match(out, /capy login/);
});
