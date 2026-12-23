import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import {
  negotiateProviderCapabilities,
  type ProviderLaunch,
  type ProviderRegistration,
  type ProviderStatus,
} from "@getpaseo/plugin/server/provider";
import { createEpiConnection } from "./connection.js";

const SUPPORTED_CAPABILITIES = [
  "prompt.message",
  "prompt.command",
  "prompt.image",
  "prompt.steer",
  "session.can_stop_runtime",
  "session.configure",
  "session.launch_wrap",
  "session.list",
  "session.metrics",
  "session.persistence",
  "session.revert.conversation",
  "session.subsession",
  "permission",
  "request.cancel",
] as const;

const VOLATILE_ENV_KEYS = new Set([
  "PWD",
  "OLDPWD",
  "SHLVL",
  "TERM",
  "TERM_PROGRAM",
  "_",
]);

function normalizeEnvEntries(env: Readonly<Record<string, string>> | undefined): Array<[string, string]> {
  if (!env) return [];
  return Object.entries(env)
    .filter(([k, v]) => v !== undefined && !VOLATILE_ENV_KEYS.has(k))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

async function readVersion(launch: ProviderLaunch, signal?: AbortSignal): Promise<string | null> {
  const { stdout } = await execCommand(launch.command, [...launch.args, "--version"], {
    env: launch.env,
    timeout: 5_000,
    maxBuffer: 8192,
    signal,
  });
  const line = stdout.trim().split(/\r?\n/)[0]?.trim();
  return line || null;
}

async function checkStatus(launch: ProviderLaunch | undefined): Promise<ProviderStatus> {
  if (!launch) {
    return { available: false, diagnostic: "Configure EPI executable or ensure `pi` is on PATH." };
  }
  try {
    const version = await readVersion(launch);
    if (!version) {
      return { available: false, diagnostic: "EPI command returned empty --version output." };
    }
    return { available: true };
  } catch (err) {
    return {
      available: false,
      diagnostic: err instanceof Error ? err.message : String(err),
    };
  }
}

export function createEpiProvider(): ProviderRegistration {
  return {
    id: "epi",
    label: "EPI",
    description: "EPI coding agent with native subagents, background tasks, codemode, and web search.",
    icon: "icon.svg",
    command: ["pi"],
    launchWrap: true,
    catalogRefresh: "on_demand",
    docsUrl: "https://github.com/Epresin/pi",
    installation: {
      installUrl: "https://github.com/Epresin/pi#getting-started",
      updateUrl: "https://github.com/Epresin/pi/releases/latest",
      async inspect({ launch, signal }) {
        if (!launch?.resolved) return { status: "not_installed" };
        try {
          const version = await readVersion(launch, signal);
          return version ? { status: "installed", version } : { status: "installed" };
        } catch {
          return { status: "not_installed" };
        }
      },
    },
    async getCatalogCacheKey(options) {
      if (!options.launch) return undefined;
      // Hash launch material so credentials/tokens in launch.env are never persisted plaintext
      // in Paseo's provider-catalogs.json cache file.
      const raw = JSON.stringify([
        options.launch.command,
        options.launch.args,
        options.scope,
        options.scope === "workspace" ? resolve(options.cwd) : "",
        normalizeEnvEntries(options.launch.env),
      ]);
      return `epi:${createHash("sha256").update(raw).digest("hex")}`;
    },
    async status({ launch }) {
      return checkStatus(launch);
    },
    async connect(request) {
      if (!request.versions.includes(1)) {
        throw new Error("Provider protocol version 1 is required");
      }
      if (!request.launch) {
        throw new Error("EPI provider requires a resolved executable launch");
      }
      const negotiated = negotiateProviderCapabilities(request.capabilities, SUPPORTED_CAPABILITIES);
      return createEpiConnection(request.launch, negotiated);
    },
  };
}
