# capy-acp

**Run Capy threads from any Agent Client Protocol client.** Zed, JetBrains IDEs, T3 Code, or
anything else that speaks [ACP](https://agentclientprotocol.com) gets Capy as its agent: the model
runs on **Capy credits**, and when the Capy desktop app is paired, the agent edits **your actual
working folder** instead of a cloud checkout.

```
harness (Zed) ──stdio JSON-RPC──▶ capy-acp ──HTTPS + SSE──▶ api.capy.ai
                                      │
                                      └─ session ─▶ thread ─▶ your machine's folder
```

This is a community adapter. It is not an official Capy product.

---

## Why this exists

ACP is the protocol editors use to host an agent. Capy already runs agents well — with threads,
subagents, machines, and a credit balance — but it has no ACP face. This adapter is that face and
nothing more: it does not reimplement an agent, it maps one protocol onto the other.

The mapping is the whole design:

| ACP | Capy |
| --- | --- |
| `session/new` | a thread, created lazily on the first prompt |
| `session/prompt` | `POST /threads/{id}/message`, then the thread's SSE stream |
| `session/cancel` | `POST /threads/{id}/interrupt` |
| `session/load` | replay the thread's committed transcript |
| `session/list` | the adapter's own session index |
| `session/set_config_option` | the model the next thread runs on |
| `agent_message_chunk` | `assistant` frames, de-duplicated against `transcript` |
| `tool_call` / `tool_call_update` | `tool_call` frames and their committed rows |
| `stopReason` | `run`/`turn`/`status` frames, or a real cancellation |

## Install

```bash
npm install -g capy-acp-adapter   # or: npx capy-acp-adapter
capy login                        # paste a key from Capy → Settings → API
```

`capy login` checks the key immediately and prints every model it can run, with which ones bill to
Capy credits:

```
MODEL              NAME               BILLED TO
-----------------  -----------------  --------------------
claude-sonnet-5    Claude Sonnet 5    Capy credits  (default)
gpt-6              GPT-6              Capy credits

2 models. Billing follows the connection that serves each one.
```

Then try one prompt without opening an editor:

```bash
capy run "summarise this repository in three bullets"
```

That creates a real thread and streams the reply to your terminal. Node 20 or newer, no other
dependencies.

Both `capy` and `capy-acp` are installed as the same binary, so either spelling works.

## Point a harness at it

Zed, `~/.config/zed/settings.json`:

```json
{
  "agent_servers": {
    "Capy": {
      "type": "custom",
      "command": "npx",
      "args": ["-y", "capy-acp-adapter"],
      "env": { "CAPY_API_KEY": "capy_..." }
    }
  }
}
```

`capy config` prints exactly this. Any client that launches an ACP agent as a subprocess
over stdio works the same way.

## Configuration

Environment wins over the config file, because a harness passes env when it launches the agent.

| Variable | Meaning |
| --- | --- |
| `CAPY_API_KEY` | Capy API key. Required. |
| `CAPY_API_BASE_URL` | API root. Default `https://api.capy.ai/api/v1`. |
| `CAPY_PROJECT_ID` | Project for new threads. Absent, threads clone no repositories. |
| `CAPY_DEVICE_ID` | Pairing id of this computer. Set it to run threads in your own folder. |
| `CAPY_MACHINE_SIZE` | `small` … `bigguy` for cloud threads. |
| `CAPY_ACP_CONFIG` | Alternate config file path. |

The config file lives at `%APPDATA%\capy-acp\config.json` on Windows,
`~/Library/Application Support/capy-acp/config.json` on macOS, and
`~/.config/capy-acp/config.json` elsewhere. `capy login` writes it with `0600` permissions.

### Running on your own machine

Capy threads run on a cloud VM by default — they clone the project's repositories and never see
your working tree. To make the agent work in the folder the editor opened, pair the machine with
the Capy desktop app and set its device id:

```bash
capy login --device device_01... --project proj_01...
```

The adapter then creates each thread with
`device: { deviceId, workspace: { kind: "linked", root: <the session's cwd> } }`, so edits land on
your disk. Threads on your computer cost no machine time; model tokens still bill to Capy credits.

## What the adapter does and does not do

**It does:**

- Negotiate ACP v1, advertising `loadSession`, `session/list`, `session/set_title` and a model picker.
- Stream assistant text as `agent_message_chunk` without duplicating it when the committed
  `transcript` row arrives — Capy sends a preview and then the record, and the client must see the
  reply once.
- Report tool calls as `tool_call` (in progress) and `tool_call_update` (completed), with an ACP
  tool kind inferred from the Capy tool name.
- Turn `run`, `turn` and `status` frames into the right `stopReason`, including `cancelled` when the
  client calls `session/cancel`.
- Reconnect the stream from its cursor if the connection drops, and resume rather than restart.
- Surface thread credits as a `notice` after each turn, when the client advertises support.

**It does not:**

- Run an agent loop. Capy's own agent does the thinking; this is a protocol bridge.
- Apply MCP servers or a system prompt from `session/new`. Those are configured in Capy itself, and
  the adapter says so in a notice instead of silently ignoring them.
- Send images. Capy messages carry text; image blocks in a prompt are summarised, not uploaded.
  (`promptCapabilities.image` is therefore `false`, so a well-behaved client will not offer them.)
- Handle permissions. Capy's agent does not ask the client for approval; it runs tools on the
  machine it was given.

## Commands

| Command | Does |
| --- | --- |
| `capy` / `capy serve` | Speak ACP over stdio. This is what a harness launches. |
| `capy login [--key] [--device] [--project]` | Store a key, verify it, and list the models it can run. |
| `capy models [--json]` | List every model the key can use, with its billing route. |
| `capy run "<prompt>" [--model] [--cwd]` | Run one prompt in a new thread and stream it to the terminal. |
| `capy logout` | Clear the stored key. |
| `capy doctor` | Validate the key, models, projects and device. |
| `capy config` | Print a Zed `agent_servers` snippet. |

## Development

```bash
npm install
npm run build
npm test          # unit, end-to-end over real stdio, and ACP schema conformance
```

The test suite stands up a fake Capy API that speaks the documented contract, launches the built
adapter as a subprocess, and drives it with a real ACP client over stdin/stdout. Every message the
adapter emits is validated against the published ACP JSON Schema
(`test/fixtures/acp-schema.json`), and a negative test proves that validation can fail.

```
src/
  main.ts         CLI: serve, login, doctor, print-config
  agent.ts        ACP methods → Capy threads; the turn lifecycle
  translate.ts    Capy stream frames → ACP session updates
  sessions.ts     session id ↔ thread id index, survives restarts
  config.ts       env/file resolution
  capy/client.ts  REST + SSE client for api.capy.ai
  acp/rpc.ts      newline-delimited JSON-RPC 2.0 over stdio
  acp/types.ts    the slice of ACP this adapter speaks
```

## License

MIT. See [LICENSE](LICENSE).
