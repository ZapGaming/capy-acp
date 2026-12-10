import { AgentError, ErrorCode } from "../acp/types.js";

export interface CapyConfig {
  apiKey: string;
  baseUrl: string;
  projectId?: string;
  deviceId?: string;
  machineSize?: string;
}

export interface Thread {
  id: string;
  projectId: string | null;
  title: string | null;
  status: "working" | "waiting" | "idle" | "failed" | "archived";
  usage?: { llmCredits?: number; imageCredits?: number; vmCredits?: number; totalCredits?: number };
  createdAt: string;
  updatedAt: string;
  lastActivityAt?: string | null;
}

export interface Message {
  id: string;
  source: "user" | "assistant" | "tool";
  text?: string;
  tool?: string;
  callId?: string;
  model?: string;
  createdAt?: string;
}

export interface StreamFrame {
  event: string;
  data: unknown;
  id?: string;
}

export interface Model {
  id: string;
  name: string;
  billing: string;
  route: string;
  reasoningModes: string[];
}

const RETRYABLE = new Set([429, 500, 502, 503, 504]);

export class CapyClient {
  constructor(private readonly config: CapyConfig) {}

  get deviceId(): string | undefined {
    return this.config.deviceId;
  }

  get projectId(): string | undefined {
    return this.config.projectId;
  }

  private url(path: string): string {
    return `${this.config.baseUrl.replace(/\/+$/, "")}${path}`;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${this.config.apiKey}`,
      Accept: "application/json",
      ...extra,
    };
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    init?: { signal?: AbortSignal; attempts?: number },
  ): Promise<T> {
    const attempts = init?.attempts ?? 3;
    let lastError: unknown;
    for (let attempt = 0; attempt < attempts; attempt++) {
      let response: Response;
      try {
        response = await fetch(this.url(path), {
          method,
          headers: this.headers(body === undefined ? undefined : { "Content-Type": "application/json" }),
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: init?.signal,
        });
      } catch (error) {
        if ((error as Error)?.name === "AbortError") throw error;
        lastError = error;
        await backoff(attempt);
        continue;
      }

      if (response.ok) {
        const text = await response.text();
        return (text.length === 0 ? ({} as T) : JSON.parse(text)) as T;
      }

      const payload = await readError(response);
      if (RETRYABLE.has(response.status) && attempt < attempts - 1) {
        lastError = payload;
        await backoff(attempt, response.headers.get("retry-after"));
        continue;
      }
      throw payload;
    }
    throw lastError instanceof AgentError
      ? lastError
      : new AgentError(
          ErrorCode.internalError,
          `Capy API request failed: ${(lastError as Error)?.message ?? String(lastError)}`,
        );
  }

  async createThread(input: {
    requestId: string;
    message: string;
    title?: string;
    model?: { modelId: string; reasoningMode?: string };
    cwd?: string;
    signal?: AbortSignal;
  }): Promise<Thread> {
    // Without a project the thread starts in a fresh scratch folder, so tell the
    // agent where the user's real files are.
    const scratch = Boolean(this.config.deviceId) && !this.config.projectId;
    const body: Record<string, unknown> = {
      requestId: input.requestId,
      message: composeFirstMessage(input.message, scratch ? (input.cwd ?? process.cwd()) : undefined),
    };
    if (input.title) body.title = input.title;
    if (input.model) body.model = input.model;
    if (this.config.projectId) body.projectId = this.config.projectId;
    if (this.config.machineSize) body.machineSize = this.config.machineSize;
    // A thread with a device runs in this machine's folder instead of a cloud VM.
    if (this.config.deviceId) {
      body.device = {
        deviceId: this.config.deviceId,
        // A linked folder needs a project; without one Capy only offers a fresh worktree.
        workspace: this.config.projectId
          ? { kind: "linked", root: input.cwd ?? process.cwd() }
          : { kind: "worktree" },
      };
    }
    return this.request<Thread>("POST", "/threads", body, { signal: input.signal });
  }

  async sendMessage(
    threadId: string,
    input: {
      text: string;
      model?: { modelId: string; reasoningMode?: string };
      delivery?: "queue" | "steer" | "interrupt";
      clientKey?: string;
      signal?: AbortSignal;
    },
  ): Promise<{ id?: string; deduped?: boolean }> {
    const body: Record<string, unknown> = { text: input.text };
    if (input.model) body.model = input.model;
    if (input.delivery) body.delivery = input.delivery;
    if (input.clientKey) body.clientKey = input.clientKey;
    if (this.config.deviceId) {
      // Re-assert the device so a message never silently hops to the cloud.
      body.pullRequestAuthor = undefined;
    }
    delete body.pullRequestAuthor;
    return this.request<{ id?: string; deduped?: boolean }>("POST", `/threads/${threadId}/message`, body, {
      signal: input.signal,
    });
  }

  async interrupt(threadId: string): Promise<void> {
    await this.request("POST", `/threads/${threadId}/interrupt`, {}, { attempts: 1 });
  }

  async getThread(threadId: string, signal?: AbortSignal): Promise<Thread> {
    return this.request<Thread>("GET", `/threads/${threadId}`, undefined, { signal });
  }

  async renameThread(threadId: string, title: string | null): Promise<void> {
    await this.request("PATCH", `/threads/${threadId}`, { title });
  }

  async listMessages(threadId: string, after?: string): Promise<{ items: Message[]; cursor: string | null }> {
    const query = new URLSearchParams({ limit: "100" });
    if (after) query.set("after", after);
    return this.request<{ items: Message[]; cursor: string | null }>(
      "GET",
      `/threads/${threadId}/messages?${query.toString()}`,
    );
  }

  async listModels(): Promise<{ items: Model[]; default: { modelId: string } }> {
    return this.request<{ items: Model[]; default: { modelId: string } }>("GET", "/models");
  }

  async listProjects(): Promise<{ items: Array<{ id: string; name: string; code: string; repos: unknown[] }> }> {
    return this.request("GET", "/projects");
  }

  /**
   * Follows a thread's Server-Sent Events stream. Yields every frame and ends
   * when the server closes the connection; the caller decides whether that
   * means the turn is over.
   */
  async *stream(
    threadId: string,
    signal: AbortSignal,
    options: { after?: string; lastEventId?: string; untilRun?: boolean } = {},
  ): AsyncGenerator<StreamFrame> {
    const query = new URLSearchParams();
    if (options.untilRun) query.set("until", "run");
    if (options.after) query.set("after", options.after);
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    const response = await fetch(this.url(`/threads/${threadId}/stream${suffix}`), {
      headers: this.headers({
        Accept: "text/event-stream",
        "Cache-Control": "no-cache",
        ...(options.lastEventId ? { "Last-Event-ID": options.lastEventId } : {}),
      }),
      signal,
    });

    if (!response.ok || !response.body) {
      throw await readError(response);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let eventName = "";
    let dataLines: string[] = [];
    let lastId: string | undefined;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          const rawLine = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

          if (line === "") {
            if (dataLines.length > 0 || eventName) {
              const frame = toFrame(eventName || "message", dataLines.join("\n"), lastId);
              eventName = "";
              dataLines = [];
              if (frame) yield frame;
            }
          } else if (line.startsWith(":")) {
            // comment / keepalive
          } else if (line.startsWith("event:")) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).replace(/^ /, ""));
          } else if (line.startsWith("id:")) {
            lastId = line.slice(3).trim();
          }

          newline = buffer.indexOf("\n");
        }
      }
    } finally {
      reader.releaseLock();
      response.body?.cancel().catch(() => {});
    }
  }
}

function toFrame(event: string, data: string, id?: string): StreamFrame | null {
  if (data.length === 0) return null;
  let parsed: unknown = data;
  try {
    parsed = JSON.parse(data);
  } catch {
    // `heartbeat` and `done` carry JSON, but tolerate a bare payload.
  }
  return id === undefined ? { event, data: parsed } : { event, data: parsed, id };
}

async function readError(response: Response): Promise<AgentError> {
  let body = "";
  try {
    body = await response.text();
  } catch {
    /* ignore */
  }

  let tag = `capy/Http${response.status}`;
  let message = body || `Capy API answered ${response.status}`;
  try {
    const parsed = JSON.parse(body) as { _tag?: string; message?: string };
    if (parsed._tag) tag = parsed._tag;
    if (parsed.message) message = parsed.message;
  } catch {
    /* not JSON */
  }

  const code =
    response.status === 401 || response.status === 403
      ? ErrorCode.authRequired
      : response.status === 404
        ? ErrorCode.resourceNotFound
        : ErrorCode.internalError;

  return new AgentError(code, `${tag}: ${message}`, { status: response.status, tag });
}

async function backoff(attempt: number, retryAfter?: string | null): Promise<void> {
  const hinted = retryAfter ? Number.parseFloat(retryAfter) * 1000 : Number.NaN;
  const delay = Number.isFinite(hinted) ? hinted : Math.min(4000, 250 * 2 ** attempt);
  await new Promise((resolve) => setTimeout(resolve, delay));
}

/**
 * Hosts like Zo send their whole system prompt and the user's request as one text block, request last.
 * Agents skim a 40 KB wall and answer the preamble, so lift the request to the top.
 */
export function splitRequest(text: string): { task: string; background: string } {
  if (text.length < 3000) return { task: text, background: "" };
  const heads = [...text.matchAll(/^#{1,3} .*$/gm)];
  const last = heads[heads.length - 1];
  let cut = -1;
  if (last && last.index !== undefined) {
    const after = text.indexOf("\n\n", last.index);
    cut = after === -1 ? -1 : after + 2;
  }
  if (cut === -1 || cut >= text.length) cut = text.lastIndexOf("\n\n") + 2;
  if (cut <= 1 || cut >= text.length) return { task: text, background: "" };
  return { task: text.slice(cut).trim(), background: text.slice(0, cut).trim() };
}

const KEEP = [/^The machine$/i, /^This server$/i, /^Your persona/i];
const DROP_SUB = [/hacking/i, /Example responses/i, /Tone/i, /Safety/i];

/** Boils a host system prompt down to what a Capy agent can act on: machine facts and persona, minus catalogues of tools it does not have. */
export function condense(background: string): string {
  const out: string[] = [];
  let keep = false;
  let skipSub = false;
  for (const block of background.split(/\n(?=#{1,3} )/)) {
    const m = block.match(/^(#{1,3}) (.*)/);
    if (!m) continue;
    const [, hashes, title] = m;
    if (hashes.length === 1) { keep = KEEP.some((r) => r.test(title)); skipSub = false; }
    else if (keep) skipSub = DROP_SUB.some((r) => r.test(title));
    if (keep && !skipSub) out.push(block.trim());
  }
  const text = out.join("\n\n").split("\n").filter((l) => !/Your scratch space for this conversation/.test(l)).join("\n");
  return text.length > 7000 ? text.slice(0, 7000) + "\n…" : text;
}

export function composeFirstMessage(text: string, scratchFor?: string): string {
  const { task, background } = splitRequest(text);
  const env = [
    "# Where you are (authoritative — overrides anything below)",
    "- You are a Capy agent running on a self-hosted Zo Computer (https://os.failure.fail), a Debian VPS, as user `capy`. Not the Zo agent: you do NOT have Zo's own tools (remember, render_widget, update_todos, delegate_tasks…) — ignore references to them below.",
    scratchFor
      ? `- Your shell starts in a throwaway scratch worktree. The owner's real files are in ${scratchFor} (read/write, you have access). Put anything the owner should keep there, in the folder structure that already exists (Projects/<name>), never in the scratch worktree.`
      : "- Work in the folder you were given.",
    "- Platform tools: the `zo-tool` command calls this machine's tools — `zo-tool list`, `zo-tool schema <name>`, `zo-tool call <name> '{json}'`. Use it to publish: create_website / publish_site for Zo Sites, register_user_service for any long-running service (http services get https://<label>-failure.os.failure.fail), list_user_services, host_inventory, bash. Report service URLs exactly as returned.",
    "- You have no sudo and cannot edit Caddy or DNS directly; use zo-tool for hosting. Don't spend turns surveying the machine — everything you need is here.",
    "- The owner cannot see your commands or their output, only your messages. Before each batch of tool calls write one short line saying what you are about to do and why; after anything that matters (a build, test, deploy, error) post the key 3-10 lines of output in a code block and what you will do next. Never go more than ~5 tool calls without a message.",
  ].join("\n");
  if (!background) return `${env}\n\n# The user's request — do this now\n\n${task}`;
  return `${env}\n\n# The user's request — do this now\n\n${task}\n\n---\n# Host background (condensed)\n\n${condense(background)}`;
}
