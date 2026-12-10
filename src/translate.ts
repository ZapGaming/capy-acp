import type {
  SessionUpdate,
  SessionUpdateToolCall,
  StopReason,
  ToolKind,
  ToolCallStatus,
} from "./acp/types.js";

export interface AssistantFrame {
  callId: string;
  text: string;
}

export interface ToolCallFrame {
  callId: string;
  name: string;
  text: string;
}

export interface TranscriptFrame {
  id: string;
  source: "user" | "assistant" | "tool";
  text?: string;
  tool?: string;
  callId?: string;
}

export interface StatusFrame {
  threadId?: string;
  status: "working" | "waiting" | "idle" | "failed" | "archived";
}

export interface TurnFrame {
  phase: "start" | "end";
  outcome?: "settled" | "aborted" | "dropped";
}

export interface RunFrame {
  phase: "start" | "end";
}

export interface TurnOutcome {
  stopReason: StopReason;
  failed: boolean;
  cancelled: boolean;
}

/**
 * Turns one Capy turn's worth of stream frames into ACP `session/update`
 * notifications.
 *
 * Capy streams a *preview* (`assistant` fragments, `tool_call` summaries) and
 * then the committed `transcript` rows. ACP wants a single growing message per
 * reply and one `tool_call` per tool, so the tracker keeps just enough state to
 * avoid double-emitting: fragments own the live text, and a committed
 * assistant entry only emits when nothing was streamed for that call.
 */
export class TurnTracker {
  private readonly streamedText = new Map<string, string>();
  private readonly toolCalls = new Map<string, { name: string; kind: ToolKind }>();
  private sawActivity = false;
  private finished = false;

  constructor(
    private readonly emit: (update: SessionUpdate) => void,
    private readonly options: { notices: boolean } = { notices: false },
  ) {}

  /** Returns an outcome once the turn is over, otherwise null. */
  onFrame(event: string, data: unknown): TurnOutcome | null {
    switch (event) {
      case "status":
        return this.onStatus(data as StatusFrame);
      case "run":
        return this.onRun(data as RunFrame);
      case "turn":
        return this.onTurn(data as TurnFrame);
      case "assistant":
        this.onAssistant(data as AssistantFrame);
        return null;
      case "tool_call":
        this.onToolCall(data as ToolCallFrame);
        return null;
      case "transcript":
        this.onTranscript(data as TranscriptFrame);
        return null;
      case "error": {
        const error = data as { code?: string; message?: string };
        this.notice("error", "Capy stream closed with an error", error.message ?? error.code ?? "Unknown error");
        return { stopReason: "refusal", failed: true, cancelled: false };
      }
      case "done":
        return this.finish("end_turn", false);
      case "heartbeat":
      case "subagent":
      case "task":
      default:
        return null;
    }
  }

  private onStatus(frame: StatusFrame): TurnOutcome | null {
    if (!frame || typeof frame.status !== "string") return null;
    if (frame.status === "working") {
      this.sawActivity = true;
      return null;
    }
    if (frame.status === "failed") {
      return this.finish("refusal", true);
    }
    if (frame.status === "archived") {
      return this.finish("end_turn", false);
    }
    if (frame.status === "waiting") {
      // The agent paused and resumes on its own (CI, a subagent, a timer).
      this.notice("info", "Capy is waiting", "The thread paused and resumes when what it waits on arrives.");
      return this.finish("end_turn", false);
    }
    // idle: only a turn boundary once the thread has done something this turn.
    if (frame.status === "idle" && this.sawActivity) {
      return this.finish("end_turn", false);
    }
    return null;
  }

  private onRun(frame: RunFrame): TurnOutcome | null {
    if (frame?.phase === "start") {
      this.sawActivity = true;
      return null;
    }
    // A run that ends before this subscription saw it start belongs to work the
    // subscriber did not wait on (an interrupted previous turn), so only a run
    // observed from its start closes this turn.
    if (frame?.phase === "end" && this.sawActivity) {
      return this.finish("end_turn", false);
    }
    return null;
  }

  private onTurn(frame: TurnFrame): TurnOutcome | null {
    if (frame?.phase === "start") {
      this.sawActivity = true;
      return null;
    }
    if (frame?.phase === "end" && frame.outcome === "aborted") {
      return this.finish("cancelled", false);
    }
    return null;
  }

  private onAssistant(frame: AssistantFrame): void {
    if (!frame?.callId || typeof frame.text !== "string" || frame.text.length === 0) return;
    this.sawActivity = true;
    this.streamedText.set(frame.callId, (this.streamedText.get(frame.callId) ?? "") + frame.text);
    this.emit({
      sessionUpdate: "agent_message_chunk",
      messageId: frame.callId,
      content: { type: "text", text: frame.text },
    });
  }

  private onToolCall(frame: ToolCallFrame): void {
    if (!frame?.callId || typeof frame.name !== "string") return;
    this.sawActivity = true;
    const kind = kindForTool(frame.name);
    const already = this.toolCalls.get(frame.callId);
    const update: SessionUpdateToolCall = {
      sessionUpdate: "tool_call",
      toolCallId: frame.callId,
      title: frame.text || frame.name,
      name: frame.name,
      kind,
      status: "in_progress",
    };
    if (already) update.kind = already.kind;
    this.toolCalls.set(frame.callId, { name: frame.name, kind });
    this.emit(update);
  }

  private onTranscript(frame: TranscriptFrame): void {
    if (!frame || typeof frame.id !== "string") return;
    this.sawActivity = true;

    if (frame.source === "tool") {
      let known = this.toolCalls.get(frame.id);
      if (!known) {
        const name = frame.tool ?? "tool";
        const kind = kindForTool(name);
        known = { name, kind };
        this.toolCalls.set(frame.id, known);
        this.emit({
          sessionUpdate: "tool_call",
          toolCallId: frame.id,
          title: frame.text || name,
          name,
          kind,
          status: "in_progress",
        });
      }
      const status: ToolCallStatus = "completed";
      this.emit({
        sessionUpdate: "tool_call_update",
        toolCallId: frame.id,
        title: frame.text ?? known?.name ?? frame.tool ?? "Tool call",
        status,
      });
      return;
    }

    if (frame.source === "assistant") {
      const key = frame.callId ?? frame.id;
      const streamed = this.streamedText.get(key);
      // The committed text replaces the fragments. Only emit when the preview
      // never arrived (a reconnect, or a dropped turn) so the client is not
      // shown the reply twice.
      if (!streamed && typeof frame.text === "string" && frame.text.length > 0) {
        this.emit({
          sessionUpdate: "agent_message_chunk",
          messageId: key,
          content: { type: "text", text: frame.text },
        });
      }
      this.streamedText.set(key, frame.text ?? streamed ?? "");
    }
  }

  private finish(stopReason: StopReason, failed: boolean): TurnOutcome {
    this.finished = true;
    return { stopReason, failed, cancelled: stopReason === "cancelled" };
  }

  private notice(severity: "info" | "warning" | "error", title: string, description?: string): void {
    if (!this.options.notices) return;
    this.emit({ sessionUpdate: "notice", severity, title, description: description ?? null });
  }

  get isFinished(): boolean {
    return this.finished;
  }

  get hasActivity(): boolean {
    return this.sawActivity;
  }
}

export function kindForTool(name: string): ToolKind {
  const tool = name.toLowerCase();
  if (/(bash|shell|terminal|exec|command|run)/.test(tool)) return "execute";
  if (/(grep|glob|find|search|rg\b)/.test(tool)) return "search";
  if (/(webfetch|websearch|fetch|http|url)/.test(tool)) return "fetch";
  if (/(read|cat|view|open)/.test(tool)) return "read";
  if (/(write|edit|patch|apply|create|multiedit)/.test(tool)) return "edit";
  if (/(delete|remove|rm\b)/.test(tool)) return "delete";
  if (/(mv|move|rename)/.test(tool)) return "move";
  if (/(todo|plan|task|think)/.test(tool)) return "think";
  return "other";
}

/** Folds ACP prompt content blocks into the text a Capy message carries. */
export function promptToText(
  blocks: Array<{ type: string; [key: string]: unknown }>,
): { text: string; resourceLinks: string[] } {
  const parts: string[] = [];
  const resourceLinks: string[] = [];

  for (const block of blocks) {
    switch (block.type) {
      case "text":
        if (typeof block.text === "string") parts.push(block.text);
        break;
      case "resource_link": {
        const uri = typeof block.uri === "string" ? block.uri : "";
        const name = typeof block.name === "string" ? block.name : uri;
        if (uri) {
          resourceLinks.push(uri);
          parts.push(`[${name}](${uri})`);
        }
        break;
      }
      case "resource": {
        const resource = block.resource as { uri?: string; text?: string } | undefined;
        if (resource?.text) parts.push(resource.text);
        else if (resource?.uri) parts.push(`Referenced resource: ${resource.uri}`);
        break;
      }
      case "image":
        parts.push(`[image attachment omitted: Capy messages carry text only]`);
        break;
      default:
        break;
    }
  }

  return { text: parts.join("\n\n").trim(), resourceLinks };
}
