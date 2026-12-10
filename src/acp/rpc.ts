import {
  AgentError,
  ErrorCode,
  type JsonRpcError,
  type JsonRpcId,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from "./types.js";

export type Handler = (params: unknown) => Promise<unknown> | unknown;

/**
 * Newline-delimited JSON-RPC 2.0 over a pair of streams.
 *
 * ACP uses one JSON object per line on stdin/stdout. Nothing else may be
 * written to stdout, so all diagnostics go to stderr.
 */
export class Connection {
  private readonly handlers = new Map<string, Handler>();
  private buffer = "";
  private closed = false;

  constructor(
    private readonly input: NodeJS.ReadableStream,
    private readonly output: NodeJS.WritableStream,
  ) {}

  on(method: string, handler: Handler): void {
    this.handlers.set(method, handler);
  }

  send(message: JsonRpcResponse | { jsonrpc: "2.0"; method: string; params?: unknown }): void {
    if (this.closed) return;
    this.output.write(JSON.stringify(message) + "\n");
  }

  notify(method: string, params: unknown): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  respond(id: JsonRpcId, result: unknown): void {
    this.send({ jsonrpc: "2.0", id, result });
  }

  respondError(id: JsonRpcId, error: JsonRpcError): void {
    this.send({ jsonrpc: "2.0", id, error });
  }

  listen(): void {
    this.input.setEncoding?.("utf8");
    this.input.on("data", (chunk: string | Buffer) => {
      this.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let index = this.buffer.indexOf("\n");
      while (index !== -1) {
        const line = this.buffer.slice(0, index).trim();
        this.buffer = this.buffer.slice(index + 1);
        if (line.length > 0) void this.dispatch(line);
        index = this.buffer.indexOf("\n");
      }
    });
    this.input.on("end", () => {
      this.closed = true;
    });
  }

  close(): void {
    this.closed = true;
  }

  private async dispatch(line: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.respondError(null, {
        code: ErrorCode.parseError,
        message: "Parse error: the message was not valid JSON",
      });
      return;
    }

    if (typeof parsed !== "object" || parsed === null) {
      this.respondError(null, {
        code: ErrorCode.invalidRequest,
        message: "Invalid request: expected a JSON-RPC object",
      });
      return;
    }

    const message = parsed as Partial<JsonRpcRequest> & { id?: JsonRpcId };
    const isNotification = message.id === undefined || message.id === null;

    if (typeof message.method !== "string") {
      // A response to something we sent. This adapter sends no requests, so
      // there is nothing to correlate; ignore it rather than fail the client.
      return;
    }

    const handler = this.handlers.get(message.method);
    if (!handler) {
      if (!isNotification) {
        this.respondError(message.id ?? null, {
          code: ErrorCode.methodNotFound,
          message: `Method not found: ${message.method}`,
        });
      }
      return;
    }

    try {
      const result = await handler(message.params);
      if (!isNotification) this.respond(message.id ?? null, result ?? {});
    } catch (error) {
      const rpcError = toRpcError(error);
      if (!isNotification) this.respondError(message.id ?? null, rpcError);
      else process.stderr.write(`capy-acp: ${message.method} failed: ${rpcError.message}\n`);
    }
  }
}

export function toRpcError(error: unknown): JsonRpcError {
  if (error instanceof AgentError) {
    return error.data === undefined
      ? { code: error.code, message: error.message }
      : { code: error.code, message: error.message, data: error.data };
  }
  if (error instanceof Error) {
    return { code: ErrorCode.internalError, message: error.message };
  }
  return { code: ErrorCode.internalError, message: String(error) };
}
