import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { CapyClient, type Model } from "./capy/client.js";
import type { Config } from "./config.js";

/**
 * Runs one prompt against a fresh Capy thread and prints the turn as it
 * happens. This is the fastest way to check a key works without opening an
 * editor, so it stays deliberately small: create, stream, report.
 */
export async function runOnce(
  config: Config,
  prompt: string,
  options: { cwd: string; model?: string; keepOpen?: boolean },
): Promise<number> {
  const client = new CapyClient(config);

  let model: Model | undefined;
  try {
    const list = await client.listModels();
    model = options.model
      ? list.items.find((item) => item.id === options.model)
      : list.items.find((item) => item.id === list.default?.modelId);
    if (options.model && !model) {
      process.stderr.write(`capy: unknown model "${options.model}". Try \`capy models\`.\n`);
      return 2;
    }
  } catch (error) {
    process.stderr.write(`capy: could not list models — ${(error as Error).message}\n`);
    return 1;
  }

  const title = titleFor(options.cwd, prompt);
  process.stderr.write(`capy: creating a thread${model ? ` on ${model.name}` : ""}${config.deviceId ? ` in ${options.cwd}` : " (cloud machine)"}\n`);

  let thread;
  try {
    thread = await client.createThread({
      requestId: `cli_${randomUUID()}`,
      message: prompt,
      title,
      cwd: options.cwd,
      ...(model ? { model: { modelId: model.id } } : {}),
    });
  } catch (error) {
    process.stderr.write(`capy: ${(error as Error).message}\n`);
    return 1;
  }

  process.stderr.write(`capy: thread ${thread.id}\n\n`);

  const abort = new AbortController();
  const onSignal = () => {
    abort.abort();
    void client.interrupt(thread.id).catch(() => {});
  };
  process.on("SIGINT", onSignal);

  let wroteText = false;
  let cursor: string | undefined;
  let attempts = 0;
  let sawActivity = false;

  try {
    for (;;) {
      try {
        for await (const frame of client.stream(thread.id, abort.signal, cursor ? { after: cursor } : {})) {
          if (frame.id) cursor = frame.id;
          if (render(frame.event, frame.data, () => (wroteText = true))) sawActivity = true;
          if (frame.event === "run" && (frame.data as { phase?: string })?.phase === "end" && sawActivity) {
            if (wroteText) process.stdout.write("\n");
            await reportCredits(client, thread.id);
            return 0;
          }
          if (frame.event === "done") {
            if (wroteText) process.stdout.write("\n");
            return 0;
          }
          if (frame.event === "error") return 1;
        }
      } catch (error) {
        if (abort.signal.aborted) {
          process.stderr.write("\ncapy: interrupted\n");
          return 130;
        }
        attempts += 1;
        if (attempts > 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, 400 * 2 ** attempts));
        continue;
      }

      attempts += 1;
      if (attempts > 4) {
        if (wroteText) process.stdout.write("\n");
        return 0;
      }
      await new Promise((resolve) => setTimeout(resolve, 400 * 2 ** attempts));
    }
  } catch (error) {
    process.stderr.write(`\ncapy: ${(error as Error).message}\n`);
    return 1;
  } finally {
    process.off("SIGINT", onSignal);
  }
}

function render(event: string, data: unknown, markText: () => void): boolean {
  switch (event) {
    case "assistant": {
      const text = (data as { text?: string })?.text;
      if (typeof text === "string" && text.length > 0) {
        process.stdout.write(text);
        markText();
      }
      return true;
    }
    case "tool_call": {
      const call = data as { name?: string; text?: string };
      process.stderr.write(`\n  · ${call.name ?? "tool"}: ${call.text ?? ""}\n`);
      return true;
    }
    case "transcript": {
      const row = data as { source?: string; text?: string };
      if (row.source === "tool" && row.text) {
        process.stderr.write(`  ✓ ${row.text}\n`);
        return true;
      }
      return false;
    }
    case "status": {
      const status = (data as { status?: string })?.status;
      if (status === "failed") process.stderr.write("\ncapy: the thread failed\n");
      if (status === "waiting") process.stderr.write("\ncapy: the thread is waiting and will resume on its own\n");
      return false;
    }
    case "error": {
      const error = data as { message?: string; code?: string };
      process.stderr.write(`\ncapy: stream error — ${error.message ?? error.code ?? "unknown"}\n`);
      return false;
    }
    default:
      return false;
  }
}

async function reportCredits(client: CapyClient, threadId: string): Promise<void> {
  try {
    const thread = await client.getThread(threadId);
    const credits = thread.usage?.totalCredits;
    if (typeof credits === "number" && Number.isFinite(credits)) {
      process.stderr.write(`\ncapy: ${credits.toFixed(4)} credits · thread ${threadId}\n`);
    }
  } catch {
    // Usage is informational.
  }
}

function titleFor(cwd: string, text: string): string {
  const line = text.split("\n").find((part) => part.trim().length > 0)?.trim() ?? "";
  const summary = line.length > 60 ? `${line.slice(0, 57)}…` : line;
  const folder = basename(cwd) || "capy";
  return summary.length > 0 ? `${folder}: ${summary}` : folder;
}
