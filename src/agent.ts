import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { CapyClient, type Model, type Thread } from "./capy/client.js";
import type { Config } from "./config.js";
import type { SessionIndex } from "./sessions.js";
import { TurnTracker, kindForTool, promptToText } from "./translate.js";
import {
  AgentError,
  ErrorCode,
  type ClientCapabilities,
  type ContentBlock,
  type SessionConfigOption,
  type SessionUpdate,
  type StopReason,
} from "./acp/types.js";
import type { Connection } from "./acp/rpc.js";

const PROTOCOL_VERSION = 1;
const DEFAULT_SLUG = "capy";

interface Session {
  sessionId: string;
  cwd: string;
  threadId: string | null;
  model: string | null;
  reasoningMode: string | null;
  notes: string[];
  abort: AbortController | null;
  busy: boolean;
  /** Last transcript event id read, so a resubscribe resumes instead of replaying. */
  cursor?: string;
}

interface PromptParams {
  sessionId: string;
  prompt: ContentBlock[];
  _meta?: unknown;
}

export class CapyAgent {
  private readonly sessions = new Map<string, Session>();
  private client: CapyClient | null = null;
  private models: Model[] = [];
  private defaultModel: string | null = null;
  private clientCapabilities: ClientCapabilities = {};

  constructor(
    private readonly conn: Connection,
    private readonly config: Config,
    private readonly index: SessionIndex,
    private readonly version: string,
  ) {}

  register(): void {
    this.conn.on("initialize", (params) => this.initialize(params));
    this.conn.on("authenticate", (params) => this.authenticate(params));
    this.conn.on("session/new", (params) => this.newSession(params));
    this.conn.on("session/load", (params) => this.loadSession(params));
    this.conn.on("session/list", (params) => this.listSessions(params));
    this.conn.on("session/prompt", (params) => this.prompt(params));
    this.conn.on("session/cancel", (params) => this.cancel(params));
    this.conn.on("session/set_title", (params) => this.setTitle(params));
    this.conn.on("session/set_config_option", (params) => this.setConfigOption(params));
  }

  private requireClient(): CapyClient {
    if (!this.client) {
      if (!this.config.apiKey) {
        throw new AgentError(
          ErrorCode.authRequired,
          "No Capy API key. Set CAPY_API_KEY, or run `npx capy-acp-adapter login`.",
        );
      }
      this.client = new CapyClient(this.config);
    }
    return this.client;
  }

  private initialize(raw: unknown): unknown {
    const params = (raw ?? {}) as {
      protocolVersion?: number;
      clientCapabilities?: ClientCapabilities;
      clientInfo?: { name?: string; version?: string };
    };
    this.clientCapabilities = params.clientCapabilities ?? {};
    const negotiated = params.protocolVersion === PROTOCOL_VERSION ? PROTOCOL_VERSION : PROTOCOL_VERSION;

    const authMethods = this.config.apiKey
      ? []
      : [
          {
            id: "capy-api-key",
            name: "Capy API key",
            description:
              "Mint a key in Capy under Settings → API, then set CAPY_API_KEY or run `npx capy-acp-adapter login`.",
          },
        ];

    return {
      protocolVersion: negotiated,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: false, audio: false, embeddedContext: true },
        mcpCapabilities: { http: false, sse: false },
        sessionCapabilities: {
          list: {},
          title: {},
          additionalDirectories: {},
        },
        auth: {},
      },
      authMethods,
      agentInfo: { name: "capy-acp", title: "Capy", version: this.version },
    };
  }

  private authenticate(raw: unknown): unknown {
    const params = (raw ?? {}) as { methodId?: string };
    if (params.methodId && params.methodId !== "capy-api-key") {
      throw new AgentError(ErrorCode.invalidParams, `Unknown authentication method: ${params.methodId}`);
    }
    if (!this.config.apiKey) {
      throw new AgentError(
        ErrorCode.authRequired,
        "No Capy API key is available to this process. Set CAPY_API_KEY and restart the agent.",
      );
    }
    return {};
  }

  private async newSession(raw: unknown): Promise<unknown> {
    const params = (raw ?? {}) as {
      cwd?: string;
      mcpServers?: unknown[];
      additionalDirectories?: string[];
      systemPrompt?: unknown;
    };
    if (!params.cwd || typeof params.cwd !== "string") {
      throw new AgentError(ErrorCode.invalidParams, "session/new requires an absolute cwd");
    }
    // Fail here rather than at the first prompt, so a client with no key sees
    // its authentication prompt before the user types anything.
    this.requireClient();

    const sessionId = `sess_${randomUUID()}`;
    const session: Session = {
      sessionId,
      cwd: params.cwd,
      threadId: null,
      model: null,
      reasoningMode: null,
      notes: [],
      abort: null,
      busy: false,
    };
    this.sessions.set(sessionId, session);
    this.index.put({
      sessionId,
      threadId: null,
      cwd: params.cwd,
      title: null,
      updatedAt: new Date().toISOString(),
    });

    if (Array.isArray(params.mcpServers) && params.mcpServers.length > 0) {
      session.notes.push(
        "MCP servers are configured in Capy itself (project settings or integrations), so the ones passed by this client were not applied.",
      );
    }
    if (typeof params.systemPrompt === "string" && params.systemPrompt.length > 0) {
      session.notes.push(
        "Capy owns the agent's instructions. Put repository conventions in a Capy instruction or Drive skill so every thread sees them.",
      );
    }

    const configOptions = await this.configOptions(session);
    return { sessionId, configOptions };
  }

  private async loadSession(raw: unknown): Promise<unknown> {
    const params = (raw ?? {}) as { sessionId?: string; cwd?: string; mcpServers?: unknown[] };
    if (!params.sessionId) throw new AgentError(ErrorCode.invalidParams, "session/load requires a sessionId");

    const record = this.index.get(params.sessionId);
    if (!record?.threadId) {
      throw new AgentError(ErrorCode.resourceNotFound, `Unknown session: ${params.sessionId}`);
    }

    const client = this.requireClient();
    const thread = await client.getThread(record.threadId);

    const session: Session = {
      sessionId: params.sessionId,
      cwd: params.cwd ?? record.cwd,
      threadId: record.threadId,
      model: null,
      reasoningMode: null,
      notes: [],
      abort: null,
      busy: false,
    };
    this.sessions.set(session.sessionId, session);

    await this.replay(session, thread.id);

    return { configOptions: await this.configOptions(session) };
  }

  /** Replays a thread's committed transcript so a reopened session is not blank. */
  private async replay(session: Session, threadId: string): Promise<void> {
    const client = this.requireClient();
    let cursor: string | undefined;
    const items: Array<{ id: string; source: string; text?: string; tool?: string }> = [];

    for (let page = 0; page < 20; page++) {
      const result = await client.listMessages(threadId, cursor);
      items.push(...result.items);
      if (!result.cursor) break;
      cursor = result.cursor;
    }

    for (const item of items) {
      if (item.source === "user") {
        if (!item.text) continue;
        this.emit(session.sessionId, {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: item.text },
        });
      } else if (item.source === "assistant") {
        if (!item.text) continue;
        this.emit(session.sessionId, {
          sessionUpdate: "agent_message_chunk",
          messageId: item.id,
          content: { type: "text", text: item.text },
        });
      } else if (item.source === "tool") {
        const name = item.tool ?? "tool";
        this.emit(session.sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: item.id,
          title: item.text ?? name,
          name,
          kind: kindForTool(name),
          status: "completed",
        });
      }
    }
  }

  private async listSessions(raw: unknown): Promise<unknown> {
    const params = (raw ?? {}) as { cwd?: string | null; cursor?: string | null };
    const records = this.index
      .list()
      .filter((record) => !params.cwd || record.cwd === params.cwd)
      .filter((record) => Boolean(record.threadId));

    return {
      sessions: records.map((record) => ({
        sessionId: record.sessionId,
        cwd: record.cwd,
        title: record.title,
        updatedAt: record.updatedAt,
      })),
      nextCursor: null,
    };
  }

  private async setTitle(raw: unknown): Promise<unknown> {
    const params = (raw ?? {}) as { sessionId?: string; title?: string | null };
    if (!params.sessionId) throw new AgentError(ErrorCode.invalidParams, "session/set_title requires a sessionId");
    const record = this.index.get(params.sessionId);
    if (!record?.threadId) throw new AgentError(ErrorCode.resourceNotFound, `Unknown session: ${params.sessionId}`);

    const title = typeof params.title === "string" ? params.title : null;
    await this.requireClient().renameThread(record.threadId, title);
    this.index.patch(params.sessionId, { title });
    return {};
  }

  private async setConfigOption(raw: unknown): Promise<unknown> {
    const params = (raw ?? {}) as {
      sessionId?: string;
      configId?: string;
      value?: string | boolean;
      type?: string;
    };
    const session = params.sessionId ? this.session(params.sessionId) : null;
    if (!session) throw new AgentError(ErrorCode.resourceNotFound, `Unknown session: ${params.sessionId}`);

    if (params.configId === "model" && typeof params.value === "string") {
      const model = this.models.find((item) => item.id === params.value);
      if (!model) throw new AgentError(ErrorCode.invalidParams, `Unknown model: ${params.value}`);
      session.model = model.id;
      session.reasoningMode = model.reasoningModes.includes("medium") ? "medium" : (model.reasoningModes[0] ?? null);
    }

    return { configOptions: await this.configOptions(session) };
  }

  private async configOptions(session: Session): Promise<SessionConfigOption[]> {
    const client = this.requireClient();

    if (this.models.length === 0) {
      try {
        const list = await client.listModels();
        this.models = list.items;
        this.defaultModel = list.default?.modelId ?? list.items[0]?.id ?? null;
      } catch (error) {
        // A rejected key is worth failing loudly on now, rather than letting
        // the user type a prompt and watch every turn fail. Anything else
        // (a flaky network, a 5xx) only costs the picker: the thread falls
        // back to the key's own default model.
        if (error instanceof AgentError && error.code === ErrorCode.authRequired) throw error;
        return [];
      }
    }
    if (this.models.length === 0) return [];

    const current = session.model ?? this.defaultModel ?? this.models[0]!.id;
    return [
      {
        id: "model",
        name: "Model",
        description: "Which Capy model runs this thread. Models on Capy credits are billed to your organization.",
        category: "model",
        type: "select",
        currentValue: current,
        options: this.models.map((model) => ({
          value: model.id,
          name: model.name,
          description: `${model.billing} · ${model.route === "capy" ? "Capy credits" : model.route.replaceAll("_", " ")}`,
        })),
      },
    ];
  }

  private session(sessionId: string): Session {
    const session = this.sessions.get(sessionId);
    if (session) return session;

    // A session resumed in a previous process is not in memory yet; treat the
    // call as a load so the client's first prompt does not fail.
    const record = this.index.get(sessionId);
    if (record) {
      const restored: Session = {
        sessionId,
        cwd: record.cwd,
        threadId: record.threadId,
        model: null,
        reasoningMode: null,
        notes: [],
        abort: null,
        busy: false,
      };
      this.sessions.set(sessionId, restored);
      return restored;
    }
    throw new AgentError(ErrorCode.resourceNotFound, `Unknown session: ${sessionId}`);
  }

  private async prompt(raw: unknown): Promise<unknown> {
    const params = (raw ?? {}) as PromptParams;
    const session = this.session(params.sessionId);
    if (!Array.isArray(params.prompt)) {
      throw new AgentError(ErrorCode.invalidParams, "session/prompt requires a prompt array");
    }
    if (session.busy) {
      throw new AgentError(ErrorCode.invalidRequest, "This session is already running a turn");
    }

    const { text } = promptToText(params.prompt as Array<{ type: string; [key: string]: unknown }>);
    if (text.length === 0) {
      throw new AgentError(ErrorCode.invalidParams, "The prompt contained no text");
    }

    for (const note of session.notes.splice(0)) {
      this.emit(session.sessionId, {
        sessionUpdate: "notice",
        severity: "info",
        title: "Not applied by capy-acp",
        description: note,
      });
    }

    this.requireClient();
    const abort = new AbortController();
    session.abort = abort;
    session.busy = true;

    try {
      if (!session.threadId) {
        return await this.startThread(session, text, abort.signal);
      }
      return await this.continueThread(session, text, abort.signal);
    } finally {
      session.busy = false;
      session.abort = null;
    }
  }

  private async startThread(session: Session, text: string, signal: AbortSignal): Promise<unknown> {
    const thread = await this.createOrRecoverThread(session, text, signal);
    session.threadId = thread.id;
    this.index.patch(session.sessionId, { threadId: thread.id, title: thread.title ?? null });

    // The create call already started the run, so subscribe from the top: the
    // transcript replay plus live frames cover it.
    const outcome = await this.follow(session, thread.id, signal, {});
    return this.finishTurn(session, outcome);
  }

  private async createOrRecoverThread(session: Session, text: string, signal: AbortSignal): Promise<Thread> {
    const client = this.requireClient();
    const title = titleFor(session.cwd, text);
    const requestId = `acp_${session.sessionId}`;

    try {
      return await client.createThread({
        requestId,
        message: text,
        title,
        cwd: session.cwd,
        ...(session.model ? { model: modelSelection(session) } : {}),
        signal,
      });
    } catch (error) {
      // A replay of the same requestId (a retry after a timeout) converges on
      // the first thread through the index rather than failing.
      const known = this.index.get(session.sessionId)?.threadId;
      if (known) return client.getThread(known);
      throw error;
    }
  }

  private async continueThread(session: Session, text: string, signal: AbortSignal): Promise<unknown> {
    const client = this.requireClient();
    const threadId = session.threadId!;
    const after = session.cursor ?? (await this.newestCursor(threadId));

    // Subscribe before sending so the first frames of the turn are not missed,
    // and settle the subscription into a settled promise so a failed send
    // cannot leave an unhandled rejection behind.
    const stream = new AbortController();
    const stopStream = () => stream.abort();
    signal.addEventListener("abort", stopStream, { once: true });

    const follow = this.follow(session, threadId, stream.signal, after ? { after } : {}).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );

    try {
      await client.sendMessage(threadId, {
        text,
        delivery: "interrupt",
        clientKey: `acp_${randomUUID()}`,
        ...(session.model ? { model: modelSelection(session) } : {}),
        signal,
      });
    } catch (error) {
      // Tear the subscription down instead of waiting on a run that never starts.
      stream.abort();
      await follow;
      throw error;
    } finally {
      signal.removeEventListener("abort", stopStream);
    }

    const settled = await follow;
    if (!settled.ok) throw settled.error;
    return this.finishTurn(session, settled.value);
  }

  private async isWorking(threadId: string): Promise<boolean> {
    try {
      const thread = await this.requireClient().getThread(threadId);
      return thread.status === "working";
    } catch {
      return false;
    }
  }

  /** The transcript's newest event id, so a fresh subscription skips history. */
  private async newestCursor(threadId: string): Promise<string | undefined> {
    const client = this.requireClient();
    let cursor: string | undefined;
    for (let page = 0; page < 40; page++) {
      const result = await client.listMessages(threadId, cursor);
      if (!result.cursor) return cursor;
      cursor = result.cursor;
    }
    return cursor;
  }

  private finishTurn(session: Session, outcome: TurnOutcome): unknown {
    const threadId = session.threadId;
    return {
      stopReason: outcome.stopReason,
      ...(threadId ? { _meta: { capy: { threadId } } } : {}),
    };
  }

  /**
   * Reads a thread's stream until the turn ends, reconnecting through dropped
   * connections and replaying from the last cursor it saw.
   */
  private async follow(
    session: Session,
    threadId: string,
    signal: AbortSignal,
    options: { after?: string },
  ): Promise<TurnOutcome> {
    const client = this.requireClient();
    const tracker = new TurnTracker(
      (update) => this.emit(session.sessionId, update),
      { notices: Boolean(this.clientCapabilities.session?.notices) },
    );

    const deadline = Date.now() + 60 * 60 * 1000;
    let cursor = options.after;
    let attempts = 0;

    for (;;) {
      if (signal.aborted) return { stopReason: "cancelled", failed: false, cancelled: true };
      if (Date.now() > deadline) {
        throw new AgentError(ErrorCode.internalError, "The turn exceeded the one-hour adapter limit");
      }

      try {
        for await (const frame of client.stream(threadId, signal, cursor ? { after: cursor } : {})) {
          attempts = 0;
          if (frame.id) {
            cursor = frame.id;
            session.cursor = frame.id;
          }
          const outcome = tracker.onFrame(frame.event, frame.data);
          if (outcome) {
            // A cancelled turn is cancelled even if the run's own end frame
            // beat the interrupt's acknowledgement to the wire.
            const final = signal.aborted ? { ...outcome, stopReason: "cancelled" as const } : outcome;
            await this.reportUsage(session, threadId);
            return final;
          }
        }
      } catch (error) {
        if (signal.aborted) return { stopReason: "cancelled", failed: false, cancelled: true };
        attempts += 1;
        if (attempts > 5) throw error;
        await sleep(Math.min(8000, 400 * 2 ** attempts));
        continue;
      }

      // The connection closed without a terminal frame. Resubscribe from the
      // cursor while there is still work to wait for.
      const working = await this.isWorking(threadId);
      if (!working) return { stopReason: "end_turn", failed: false, cancelled: false };
      // Still working: keep following. Only a stream that keeps closing with
      // no frames at all counts against the retry budget.
      attempts += 1;
      await sleep(Math.min(4000, 300 * 2 ** Math.min(attempts, 4)));
    }
  }

  private async reportUsage(session: Session, threadId: string): Promise<void> {
    try {
      const thread = await this.requireClient().getThread(threadId);
      const credits = thread.usage?.totalCredits;
      if (typeof credits !== "number" || !Number.isFinite(credits)) return;
      if (!this.clientCapabilities.session?.notices) return;
      this.emit(session.sessionId, {
        sessionUpdate: "notice",
        severity: "info",
        title: `Thread spent ${formatCredits(credits)} credits`,
        description: `Capy thread ${threadId}`,
      });
    } catch {
      // Usage is a nicety; never fail a finished turn over it.
    }
  }

  private async cancel(raw: unknown): Promise<void> {
    const params = (raw ?? {}) as { sessionId?: string };
    if (!params.sessionId) return;
    const session = this.sessions.get(params.sessionId);
    if (!session) return;

    session.abort?.abort();
    if (session.threadId) {
      try {
        await this.requireClient().interrupt(session.threadId);
      } catch {
        // The stream abort above already stopped our side of the turn.
      }
    }
  }

  private emit(sessionId: string, update: SessionUpdate): void {
    this.conn.notify("session/update", { sessionId, update });
  }
}

type TurnOutcome = { stopReason: StopReason; failed: boolean; cancelled: boolean };

function modelSelection(session: Session): { modelId: string; reasoningMode?: string } {
  return session.reasoningMode
    ? { modelId: session.model!, reasoningMode: session.reasoningMode }
    : { modelId: session.model! };
}

function titleFor(cwd: string, text: string): string {
  const firstLine = text.split("\n").find((line) => line.trim().length > 0)?.trim() ?? "";
  const summary = firstLine.length > 60 ? `${firstLine.slice(0, 57)}…` : firstLine;
  const folder = basename(cwd) || DEFAULT_SLUG;
  return summary.length > 0 ? `${folder}: ${summary}` : folder;
}

function formatCredits(value: number): string {
  return value >= 1 ? value.toFixed(2) : value.toFixed(4);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
