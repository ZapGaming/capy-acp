import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedCall {
  method: string;
  path: string;
  body: unknown;
  headers: Record<string, unknown>;
}

export type Script = (ctx: {
  threadId: string;
  call: RecordedCall;
  res: ServerResponse;
}) => void;

/**
 * A stand-in for api.capy.ai that speaks the shapes documented in the OpenAPI
 * contract: create a thread, send a message, and hold an SSE stream open.
 */
export class FakeCapy {
  readonly calls: RecordedCall[] = [];
  private server: Server | null = null;
  private streamScript: Array<{ event: string; data: unknown; id?: string }> = [];
  private keepStreamOpen = false;
  threadCounter = 0;
  /** Committed rows `GET /threads/{id}/messages` returns. */
  transcript: Array<{ id: string; source: string; text?: string; tool?: string }> = [];

  constructor(private readonly options: { apiKey?: string } = {}) {}

  async start(): Promise<string> {
    this.server = createServer((req, res) => this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    const address = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${address.port}/api/v1`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
    this.server = null;
  }

  /** Frames the next stream connection will emit, in order. */
  script(frames: Array<{ event: string; data: unknown; id?: string }>): void {
    this.streamScript = frames;
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw.length > 0 ? safeParse(raw) : undefined;
      const call: RecordedCall = {
        method: req.method ?? "GET",
        path: url.pathname,
        body,
        headers: req.headers,
      };
      this.calls.push(call);

      if (this.options.apiKey !== undefined) {
        const auth = String(req.headers.authorization ?? "");
        if (auth !== `Bearer ${this.options.apiKey}`) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ _tag: "capy/Unauthorized", message: "Unauthorized" }));
          return;
        }
      }

      this.route(req, res, url, call);
    });
  }

  private route(req: IncomingMessage, res: ServerResponse, url: URL, call: RecordedCall): void {
    const path = url.pathname.replace(/^\/api\/v1/, "");
    const method = req.method ?? "GET";

    if (method === "GET" && path === "/models") {
      return json(res, {
        items: [
          { id: "claude-sonnet-5", name: "Claude Sonnet 5", billing: "Capy API", route: "capy", reasoningModes: ["none", "medium"], fast: false, pro: false, ultrafast: false },
          { id: "gpt-6", name: "GPT-6", billing: "Capy API", route: "capy", reasoningModes: ["medium"], fast: false, pro: false, ultrafast: false },
        ],
        default: { modelId: "claude-sonnet-5", source: "org", skipped: [] },
      });
    }

    if (method === "GET" && path === "/projects") {
      return json(res, { items: [{ id: "proj_1", name: "Demo", code: "demo", repos: [] }] });
    }

    if (method === "POST" && path === "/threads") {
      this.threadCounter += 1;
      const id = `jam_test${this.threadCounter}`;
      return json(res, {
        id,
        projectId: null,
        authorId: null,
        title: (call.body as { title?: string })?.title ?? null,
        status: "working",
        archived: false,
        usage: { llmCredits: 0, imageCredits: 0, vmCredits: 0, totalCredits: 0 },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        hasUnreads: false,
        mentionCount: 0,
        owed: false,
        member: true,
      });
    }

    const threadMatch = /^\/threads\/([^/]+)$/.exec(path);
    if (threadMatch && method === "GET") {
      return json(res, {
        id: threadMatch[1],
        projectId: null,
        authorId: null,
        title: "Demo",
        status: "idle",
        archived: false,
        usage: { llmCredits: 1.5, imageCredits: 0, vmCredits: 0, totalCredits: 1.5 },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        hasUnreads: false,
        mentionCount: 0,
        owed: false,
        member: true,
      });
    }
    if (threadMatch && method === "PATCH") {
      return json(res, {});
    }

    const messageMatch = /^\/threads\/([^/]+)\/message$/.exec(path);
    if (messageMatch && method === "POST") {
      return json(res, { id: "01JNEWMESSAGE000000000000", deduped: false });
    }

    const interruptMatch = /^\/threads\/([^/]+)\/interrupt$/.exec(path);
    if (interruptMatch && method === "POST") {
      return json(res, {});
    }

    const messagesMatch = /^\/threads\/([^/]+)\/messages$/.exec(path);
    if (messagesMatch && method === "GET") {
      return json(res, { items: this.transcript, cursor: null });
    }

    const streamMatch = /^\/threads\/([^/]+)\/stream$/.exec(path);
    if (streamMatch && method === "GET") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write("retry: 2000\n\n");
      for (const frame of this.streamScript) {
        if (frame.id) res.write(`id: ${frame.id}\n`);
        res.write(`event: ${frame.event}\n`);
        res.write(`data: ${JSON.stringify(frame.data)}\n\n`);
      }
      if (!this.keepStreamOpen) {
        res.end();
        return;
      }
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ _tag: "capy/NotFound", message: `No route for ${method} ${path}` }));
  }
}

function json(res: ServerResponse, body: unknown): void {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function safeParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}
