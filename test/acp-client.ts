import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const BIN = join(here, "..", "dist", "main.js");

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

export interface UpdateRecord {
  sessionId: string;
  update: { sessionUpdate: string; [key: string]: unknown };
}

/** A minimal ACP client that launches the built adapter over stdio. */
export class TestClient {
  private readonly child: ChildProcess;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  readonly updates: UpdateRecord[] = [];
  readonly stderr: string[] = [];
  readonly stdoutNoise: string[] = [];

  constructor(env: Record<string, string>) {
    this.child = spawn(process.execPath, [BIN, "serve"], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const lines = createInterface({ input: this.child.stdout! });
    lines.on("line", (line) => this.onLine(line));

    const errLines = createInterface({ input: this.child.stderr! });
    errLines.on("line", (line) => this.stderr.push(line));
  }

  private onLine(line: string): void {
    if (line.trim().length === 0) return;
    let message: { id?: number; method?: string; params?: unknown; result?: unknown; error?: { message?: string; code?: number } };
    try {
      message = JSON.parse(line);
    } catch {
      this.stdoutNoise.push(line);
      return;
    }

    if (typeof message.method === "string") {
      if (message.method === "session/update") {
        this.updates.push(message.params as UpdateRecord);
      }
      return;
    }

    if (typeof message.id === "number") {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(Object.assign(new Error(message.error.message ?? "rpc error"), { code: message.error.code }));
      else pending.resolve(message.result);
    }
  }

  request(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin!.write(payload);
    });
  }

  notify(method: string, params: unknown): void {
    this.child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  updateKinds(): string[] {
    return this.updates.map((entry) => entry.update.sessionUpdate);
  }

  async close(): Promise<void> {
    this.child.stdin?.end();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.child.kill();
        resolve();
      }, 2000);
      this.child.on("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}
