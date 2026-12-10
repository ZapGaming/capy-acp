import { existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface Config {
  apiKey: string;
  baseUrl: string;
  projectId?: string;
  deviceId?: string;
  machineSize?: string;
}

const DEFAULT_BASE_URL = "https://api.capy.ai/api/v1";

export function configPath(): string {
  if (process.env.CAPY_ACP_CONFIG) return process.env.CAPY_ACP_CONFIG;
  const platform = process.platform;
  if (platform === "win32") {
    const appData = process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
    return join(appData, "capy-acp", "config.json");
  }
  if (platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "capy-acp", "config.json");
  }
  const xdg = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  return join(xdg, "capy-acp", "config.json");
}

interface StoredConfig {
  apiKey?: string;
  baseUrl?: string;
  projectId?: string;
  deviceId?: string;
  machineSize?: string;
}

export function readStoredConfig(): StoredConfig {
  const path = configPath();
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as StoredConfig;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function writeStoredConfig(patch: StoredConfig): string {
  const path = configPath();
  const next = { ...readStoredConfig(), ...stripUndefined(patch) };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // Windows ignores POSIX modes; the file still lands under the user profile.
  }
  return path;
}

/**
 * Resolution order: explicit environment, then the stored config file.
 * A harness passes `CAPY_API_KEY` when it launches the agent, so the
 * environment always wins.
 */
export function resolveConfig(overrides: Partial<Config> = {}): Config {
  const stored = readStoredConfig();
  const apiKey = overrides.apiKey ?? process.env.CAPY_API_KEY ?? stored.apiKey ?? "";
  const baseUrl = overrides.baseUrl ?? process.env.CAPY_API_BASE_URL ?? stored.baseUrl ?? DEFAULT_BASE_URL;
  const projectId = overrides.projectId ?? process.env.CAPY_PROJECT_ID ?? stored.projectId;
  const deviceId = overrides.deviceId ?? process.env.CAPY_DEVICE_ID ?? stored.deviceId;
  const machineSize = overrides.machineSize ?? process.env.CAPY_MACHINE_SIZE ?? stored.machineSize;

  const config: Config = { apiKey, baseUrl };
  if (projectId) config.projectId = projectId;
  if (deviceId) config.deviceId = deviceId;
  if (machineSize) config.machineSize = machineSize;
  return config;
}

function stripUndefined<T extends object>(value: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) (out as Record<string, unknown>)[key] = item;
  }
  return out;
}
