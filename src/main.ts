#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { stdin, stdout, stderr } from "node:process";
import { CapyAgent } from "./agent.js";
import { Connection } from "./acp/rpc.js";
import { CapyClient, type Model } from "./capy/client.js";
import { configPath, readStoredConfig, resolveConfig, writeStoredConfig } from "./config.js";
import { runOnce } from "./run.js";
import { SessionIndex } from "./sessions.js";
import { VERSION } from "./version.js";

const HELP = `capy — run Capy threads from any ACP client, or straight from a terminal

Usage:
  capy                     Speak ACP over stdio (what an editor launches)
  capy login               Save a Capy API key and show what it can run
  capy models              List every model this key can use
  capy run "<prompt>"      Run one prompt in a new thread and stream it here
  capy doctor              Check the key, models, projects and device
  capy config              Print the editor snippet to paste
  capy logout              Remove the stored key
  capy --version

Options for \`run\`:
  --model <id>             Model to run (default: the key's default)
  --cwd <dir>              Folder the thread works in (default: current directory)

Environment:
  CAPY_API_KEY        Capy API key (wins over the config file)
  CAPY_API_BASE_URL   API root, default https://api.capy.ai/api/v1
  CAPY_PROJECT_ID     Project for new threads; absent clones no repositories
  CAPY_DEVICE_ID      Pairing id of this computer, to run threads in this folder
  CAPY_MACHINE_SIZE   Cloud machine size when no device is used
  CAPY_ACP_CONFIG     Alternate config file path

Docs: https://github.com/ZapGaming/capy-acp
`;

async function main(argv: string[]): Promise<number> {
  const command = argv[0] ?? "serve";
  const rest = argv.slice(1);

  switch (command) {
    case "serve":
    case "acp":
      return serve();
    case "login":
      return login(rest);
    case "logout":
      return logout();
    case "models":
    case "model":
      return models(rest);
    case "run":
      return run(rest);
    case "doctor":
      return doctor();
    case "config":
    case "print-config":
      return printConfig();
    case "--version":
    case "-v":
    case "version":
      stdout.write(`${VERSION}\n`);
      return 0;
    case "--help":
    case "-h":
    case "help":
      stdout.write(HELP);
      return 0;
    default:
      stderr.write(`capy: unknown command "${command}"\n\n${HELP}`);
      return 2;
  }
}

function serve(): number {
  const config = resolveConfig();
  if (!config.apiKey) {
    stderr.write(
      "capy: no Capy API key found. Run `capy login`, or set CAPY_API_KEY.\n" +
        "The agent still starts so the editor can show its authentication prompt.\n",
    );
  }
  if (!config.deviceId) {
    stderr.write(
      "capy: no device configured, so threads run on a cloud machine without your folder.\n" +
        "Run `capy login --device <id>` to run them on this computer instead.\n",
    );
  }

  const connection = new Connection(stdin, stdout);
  const agent = new CapyAgent(connection, config, new SessionIndex(), VERSION);
  agent.register();
  connection.listen();

  const shutdown = () => {
    connection.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  return 0;
}

async function login(args: string[]): Promise<number> {
  let apiKey = valueOf(args, "--key") ?? process.env.CAPY_API_KEY ?? "";

  if (!apiKey) {
    const rl = createInterface({ input: stdin, output: stdout });
    try {
      stdout.write("Mint a key in Capy under Settings → API, then paste it here.\n");
      apiKey = (await rl.question("Capy API key: ")).trim();
    } finally {
      rl.close();
    }
  }

  if (!apiKey) {
    stderr.write("capy: no key entered; nothing was saved.\n");
    return 1;
  }
  if (!apiKey.startsWith("capy_")) {
    stderr.write("capy: warning: Capy API keys start with `capy_`.\n");
  }

  const projectId = valueOf(args, "--project") ?? process.env.CAPY_PROJECT_ID;
  const deviceId = valueOf(args, "--device") ?? process.env.CAPY_DEVICE_ID;
  const path = writeStoredConfig({ apiKey, projectId, deviceId });
  stdout.write(`\nSaved ${path}\n`);

  // Prove the key that was just entered works, not whichever one happens to be
  // in the environment: a stale CAPY_API_KEY must not mask a bad paste.
  const config = { ...resolveConfig(), apiKey };
  const client = new CapyClient(config);
  stdout.write("\nChecking the key…\n");

  let ok = true;
  try {
    const list = await client.listModels();
    stdout.write(`  key works. ${list.items.length} models available.\n`);
    stdout.write("\n");
    printModelTable(list.items, list.default?.modelId ?? null);
  } catch (error) {
    ok = false;
    stderr.write(`  the key was rejected: ${(error as Error).message}\n`);
    stderr.write("  Mint a fresh key under Settings → API and run `capy login` again.\n");
  }

  if (ok) {
    try {
      const projects = await client.listProjects();
      if (projects.items.length > 0) {
        stdout.write(`\nProjects: ${projects.items.map((p) => `${p.name} (${p.id})`).join(", ")}\n`);
        if (!config.projectId) {
          stdout.write("Pick one with `capy login --project <id>` so threads clone its repositories.\n");
        }
      }
    } catch {
      // Projects are optional.
    }
  }

  stdout.write(
    "\nNext:\n" +
      "  capy run \"say hello\"     try one prompt from this terminal\n" +
      "  capy config               print the snippet to paste into your editor\n",
  );
  return ok ? 0 : 1;
}

function logout(): number {
  const path = writeStoredConfig({ apiKey: "" });
  stdout.write(`Cleared the stored key in ${path}\n`);
  return 0;
}

async function models(args: string[]): Promise<number> {
  const config = resolveConfig();
  if (!config.apiKey) {
    stderr.write("capy: no API key. Run `capy login` first.\n");
    return 1;
  }
  const client = new CapyClient(config);
  let list;
  try {
    list = await client.listModels();
  } catch (error) {
    stderr.write(`capy: ${(error as Error).message}\n`);
    return 1;
  }
  printModelTable(list.items, list.default?.modelId ?? null, { verbose: args.includes("--json") });
  return 0;
}

function printModelTable(models: Model[], defaultModel: string | null, options: { verbose?: boolean } = {}): void {
  if (options.verbose) {
    stdout.write(JSON.stringify({ models, default: defaultModel }, null, 2) + "\n");
    return;
  }
  if (models.length === 0) {
    stdout.write("No models are available to this key.\n");
    return;
  }

  const idWidth = Math.max(...models.map((model) => model.id.length), 12);
  const nameWidth = Math.min(30, Math.max(...models.map((model) => model.name.length), 8));

  stdout.write(`${"MODEL".padEnd(idWidth)}  ${"NAME".padEnd(nameWidth)}  BILLED TO\n`);
  stdout.write(`${"-".repeat(idWidth)}  ${"-".repeat(nameWidth)}  ${"-".repeat(20)}\n`);
  for (const model of models) {
    const isDefault = model.id === defaultModel;
    const name = model.name.length > nameWidth ? `${model.name.slice(0, nameWidth - 1)}…` : model.name;
    const billed = model.route === "capy" ? "Capy credits" : model.billing;
    stdout.write(
      `${model.id.padEnd(idWidth)}  ${name.padEnd(nameWidth)}  ${billed}${isDefault ? "  (default)" : ""}\n`,
    );
  }
  stdout.write(`\n${models.length} models. Billing follows the connection that serves each one.\n`);
}

async function run(args: string[]): Promise<number> {
  const parsed = parseArgs(args, ["--model", "--cwd"]);
  const prompt = parsed.positional.join(" ").trim();
  if (!prompt) {
    stderr.write('capy: give a prompt, for example: capy run "add a README badge"\n');
    return 2;
  }
  const config = resolveConfig();
  if (!config.apiKey) {
    stderr.write("capy: no API key. Run `capy login` first.\n");
    return 1;
  }
  const cwd = parsed.flags["--cwd"] ?? process.cwd();
  const model = parsed.flags["--model"];
  return runOnce(config, prompt, { cwd, ...(model ? { model } : {}) });
}

/** Splits argv into positional words and the values of known flags. */
function parseArgs(args: string[], known: string[]): { positional: string[]; flags: Record<string, string> } {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (known.includes(arg)) {
      const value = args[i + 1];
      if (value !== undefined) flags[arg] = value;
      i++;
      continue;
    }
    if (arg.startsWith("--")) continue;
    positional.push(arg);
  }
  return { positional, flags };
}

async function doctor(): Promise<number> {
  const config = resolveConfig();
  const source = process.env.CAPY_API_KEY ? "CAPY_API_KEY" : readStoredConfig().apiKey ? "config file" : "none";
  stdout.write(`config:   ${configPath()}\n`);
  stdout.write(`api key:  ${config.apiKey ? `present (${source})` : "MISSING"}\n`);
  stdout.write(`base url: ${config.baseUrl}\n`);
  stdout.write(`project:  ${config.projectId ?? "(none — new threads clone no repositories)"}\n`);
  stdout.write(`device:   ${config.deviceId ?? "(none — threads run in the cloud)"}\n`);
  if (!config.apiKey) {
    stdout.write("\nRun `capy login` to store a key.\n");
    return 1;
  }

  const client = new CapyClient(config);
  try {
    const models = await client.listModels();
    stdout.write(`models:   ${models.items.length} available, default ${models.default?.modelId ?? "?"}\n`);
  } catch (error) {
    stderr.write(`models:   failed — ${(error as Error).message}\n`);
    return 1;
  }
  try {
    const projects = await client.listProjects();
    stdout.write(`projects: ${projects.items.length}${projects.items.length > 0 ? ` — ${projects.items.map((p) => p.code).join(", ")}` : ""}\n`);
  } catch (error) {
    stderr.write(`projects: failed — ${(error as Error).message}\n`);
  }
  stdout.write("\nReady. Run `capy run \"say hello\"` to try a prompt.\n");
  return 0;
}

function printConfig(): number {
  const snippet = {
    agent_servers: {
      Capy: {
        type: "custom",
        command: "npx",
        args: ["-y", "capy-acp-adapter"],
        env: {
          CAPY_API_KEY: "capy_...",
        },
      },
    },
  };
  stdout.write("Paste this into your editor's ACP agent settings (Zed: ~/.config/zed/settings.json):\n\n");
  stdout.write(JSON.stringify(snippet, null, 2) + "\n");
  return 0;
}

function valueOf(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  return args[index + 1];
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code !== 0) process.exitCode = code;
  },
  (error) => {
    stderr.write(`capy: ${(error as Error).message}\n`);
    process.exitCode = 1;
  },
);
