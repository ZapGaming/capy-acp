import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { configPath } from "./config.js";

export interface SessionRecord {
  sessionId: string;
  threadId: string | null;
  cwd: string;
  title: string | null;
  updatedAt: string;
}

/**
 * A small on-disk index so `session/list` and `session/load` survive a restart.
 * It maps an ACP session id to the Capy thread behind it; Capy itself holds the
 * conversation, this file only holds the addressing.
 */
export class SessionIndex {
  private readonly records = new Map<string, SessionRecord>();
  private readonly path: string;

  constructor(path?: string) {
    this.path = path ?? join(dirname(configPath()), "sessions.json");
    this.load();
  }

  private load(): void {
    if (!existsSync(this.path)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as { sessions?: SessionRecord[] };
      for (const record of parsed.sessions ?? []) {
        if (record && typeof record.sessionId === "string") this.records.set(record.sessionId, record);
      }
    } catch {
      // A corrupt index is not worth failing startup over; rebuild on next write.
    }
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const sessions = [...this.records.values()]
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
      .slice(0, 200);
    writeFileSync(this.path, JSON.stringify({ sessions }, null, 2) + "\n");
  }

  get(sessionId: string): SessionRecord | undefined {
    return this.records.get(sessionId);
  }

  put(record: SessionRecord): void {
    this.records.set(record.sessionId, { ...record, updatedAt: new Date().toISOString() });
    this.save();
  }

  patch(sessionId: string, patch: Partial<Omit<SessionRecord, "sessionId">>): void {
    const existing = this.records.get(sessionId);
    if (!existing) return;
    this.records.set(sessionId, { ...existing, ...patch, updatedAt: new Date().toISOString() });
    this.save();
  }

  list(): SessionRecord[] {
    return [...this.records.values()].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  }

  findByThread(threadId: string): SessionRecord | undefined {
    for (const record of this.records.values()) if (record.threadId === threadId) return record;
    return undefined;
  }
}
