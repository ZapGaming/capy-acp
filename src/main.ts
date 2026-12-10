#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { stdin, stdout, stderr } from "node:process";
import { CapyAgent } from "./agent.js";
import { Connection } from "./acp/rpc.js";
import { configPath, readStoredConfig, resolveConfig, writeStoredConfig } from "./config.js";
import { SessionIndex } from "./sessions.js";
import { VERSION } from "./version.js";

const HELP = `capy-acp — run Capy threads from any ACP client

Usage:
  capy-acp                 Speak ACP over stdio (what a harness launches)
  capy-acp serve           Same as above
  capy-acp login           Store a Capy API key in the config file
  capy-acp logout          Remove the stored key
  capy-acp doctor          Check the key, the models and the config
  capy-acp print-config    Print a Zed settings snippet
  capy-acp --version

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

  switch (command) {
    case "serve":
    case "acp":
      return serve();
    case "login":
      return login(argv.slice(1));
    case "logout":
      return logout();
    case "doctor":
      return doctor();
    case "print-config":
    case "config":
      return printConfig();
    case "--version":
    case "-v":
    case "version":
      process.stdout.write(`${VERSION}\n`);
      return 0;
    case "--help":
    case "-h":
    case "help":
      process.stdout.write(HELP);
      return 0;
    default:
      stderr.write(`capy-acp: unknown command "${command}"\n\n${HELP}`);
      return 2;
  }
}

function serve(): number {
  const config = resolveConfig();
  if (!config.apiKey) {
    stderr.write(
      "capy-acp: no Capy API key found. Set CAPY_API_KEY, or run `npx capy-acp-adapter login`.\n" +
        "The agent still starts so the client can show its authentication prompt.\n",
    );
  }
  if (!config.deviceId) {
    stderr.write(
      "capy-acp: no CAPY_DEVICE_ID set, so new threads run on a cloud machine without your folder.\n" +
        "Set CAPY_DEVICE_ID to run threads on this computer instead.\n",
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
  const fromFlag = valueOf(args, "--key") ?? valueOf(args, "-k");
  let apiKey = fromFlag ?? process.env.CAPY_API_KEY ?? "";

  if (!apiKey) {
    const rl = createInterface({ input: stdin, output: stdout });
    try {
      apiKey = (await rl.question("Capy API key (Settings → API in the Capy app): ")).trim();
    } finally {
      rl.close();
    }
  }

  if (!apiKey) {
    stderr.write("capy-acp: no key entered; nothing was saved.\n");
    return 1;
  }
  if (!apiKey.startsWith("capy_")) {
    stderr.write("capy-acp: warning: Capy API keys start with `capy_`; saving anyway.\n");
  }

  const projectId = valueOf(args, "--project") ?? process.env.CAPY_PROJECT_ID;
  const deviceId = valueOf(args, "--device") ?? process.env.CAPY_DEVICE_ID;
  const path = writeStoredConfig({ apiKey, projectId, deviceId });
  stdout.write(`Saved ${path}\n`);
  return 0;
}

function logout(): number {
  const path = writeStoredConfig({ apiKey: "" });
  stdout.write(`Cleared the stored key in ${path}\n`);
  return 0;
}

async function doctor(): Promise<number> {
  const config = resolveConfig();
  const source = process.env.CAPY_API_KEY ? "CAPY_API_KEY" : readStoredConfig().apiKey ? "config file" : "none";
  stdout.write(`config:   ${configPath()}\n`);
  stdout.write(`api key:  ${config.apiKey ? `present (${source})` : "MISSING"}\n`);
  stdout.write(`base url: ${config.baseUrl}\n`);
  stdout.write(`project:  ${config.projectId ?? "(none — new threads clone no repositories)"}\n`);
  stdout.write(`device:   ${config.deviceId ?? "(none — threads run in the cloud)"}\n`);
  if (!config.apiKey) return 1;

  const { CapyClient } = await import("./capy/client.js");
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
    stdout.write(`projects: ${projects.items.length}\n`);
  } catch (error) {
    stderr.write(`projects: failed — ${(error as Error).message}\n`);
  }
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
    stderr.write(`capy-acp: ${(error as Error).message}\n`);
    process.exitCode = 1;
  },
);
