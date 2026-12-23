import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { ProviderSessionSummary } from "@getpaseo/plugin/server/provider";
import type { EpiPersistenceData } from "./types.js";

const MAX_STAT_FILES = 4_000;
const MAX_HEADER_READS = 400;
const HEADER_READ_BYTES = 16_384;

export function resolveEpiAgentDir(env?: Readonly<Record<string, string>>): string {
  const configured = env?.PI_CODING_AGENT_DIR ?? process.env.PI_CODING_AGENT_DIR;
  if (configured?.trim()) return resolve(configured.trim());
  return join(homedir(), ".pi", "agent");
}

export function resolveEpiSessionsRoot(env?: Readonly<Record<string, string>>): string {
  const configured = env?.PI_CODING_AGENT_SESSION_DIR ?? process.env.PI_CODING_AGENT_SESSION_DIR;
  if (configured?.trim()) return resolve(configured.trim());
  return join(resolveEpiAgentDir(env), "sessions");
}

function normalizePath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

interface ParsedSessionMeta {
  sessionId?: string;
  cwd?: string;
  title?: string;
  firstPrompt?: string;
}

/** Read only the first HEADER_READ_BYTES bytes of a JSONL session file without loading the full file. */
function readFilePrefix(filePath: string, maxBytes: number): string {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

function parseSessionPreview(filePath: string): ParsedSessionMeta | null {
  try {
    const raw = readFilePrefix(filePath, HEADER_READ_BYTES);
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length === 0) return null;

    let sessionId: string | undefined;
    let cwd: string | undefined;
    let title: string | undefined;
    let firstPrompt: string | undefined;

    for (const line of lines) {
      let row: Record<string, unknown>;
      try {
        row = JSON.parse(line) as Record<string, unknown>;
      } catch {
        // Last line may be truncated at HEADER_READ_BYTES; ignore cleanly.
        continue;
      }
      if (row.type === "session") {
        if (typeof row.id === "string") sessionId = row.id;
        if (typeof row.cwd === "string") cwd = row.cwd;
      } else if (row.type === "session_info" && typeof row.name === "string" && row.name.trim()) {
        title = row.name.trim();
      } else if (
        !firstPrompt &&
        row.type === "message" &&
        row.message &&
        typeof row.message === "object" &&
        (row.message as Record<string, unknown>).role === "user"
      ) {
        const content = (row.message as Record<string, unknown>).content;
        if (typeof content === "string" && content.trim()) {
          firstPrompt = content.trim().slice(0, 120);
        } else if (Array.isArray(content)) {
          const text = content
            .filter((b): b is { type: "text"; text: string } =>
              Boolean(
                b &&
                  typeof b === "object" &&
                  (b as Record<string, unknown>).type === "text" &&
                  typeof (b as Record<string, unknown>).text === "string",
              ),
            )
            .map((b) => b.text)
            .join(" ")
            .trim();
          if (text) firstPrompt = text.slice(0, 120);
        }
      }
    }

    return { sessionId, cwd, title, firstPrompt };
  } catch {
    return null;
  }
}

export function listImportableEpiSessions(options: {
  cwd?: string;
  query?: string;
  limit?: number;
  env?: Readonly<Record<string, string>>;
}): ProviderSessionSummary[] {
  const root = resolveEpiSessionsRoot(options.env);
  if (!existsSync(root)) return [];

  const targetCwd = options.cwd ? normalizePath(options.cwd) : undefined;
  const query = options.query?.trim().toLowerCase();
  const limit = Math.max(1, Math.min(options.limit ?? 50, 200));

  const files: Array<{ path: string; mtimeMs: number }> = [];
  const stack: string[] = [root];
  while (stack.length > 0 && files.length < MAX_STAT_FILES) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (files.length >= MAX_STAT_FILES) break;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        try {
          const st = statSync(full);
          files.push({ path: full, mtimeMs: st.mtimeMs });
        } catch {
          // Skip unreadable file.
        }
      }
    }
  }

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const results: ProviderSessionSummary[] = [];
  let reads = 0;
  for (const file of files) {
    if (results.length >= limit || reads >= MAX_HEADER_READS) break;
    reads += 1;
    const meta = parseSessionPreview(file.path);
    if (!meta?.cwd) continue;
    if (targetCwd && normalizePath(meta.cwd) !== targetCwd) continue;

    const title = meta.title ?? meta.firstPrompt ?? basename(file.path, ".jsonl");
    if (query) {
      const haystack = `${title} ${meta.firstPrompt ?? ""} ${meta.cwd} ${meta.sessionId ?? ""}`.toLowerCase();
      if (!haystack.includes(query)) continue;
    }

    const data: EpiPersistenceData = {
      sessionFile: file.path,
      ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
      cwd: meta.cwd,
    };

    results.push({
      persistence: { version: 1, data: data as Record<string, string> },
      cwd: meta.cwd,
      title,
      ...(meta.firstPrompt && meta.firstPrompt !== title ? { description: meta.firstPrompt } : {}),
      updatedAt: new Date(file.mtimeMs).toISOString(),
    });
  }

  return results;
}

function encodeCwdDirName(cwd: string): string {
  const safePath = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return safePath;
}

/**
 * When resuming a session in a different working directory (e.g. a new worktree), copy the `.jsonl`
 * with a rewritten session header `cwd` into EPI's durable sessions directory so all subsequent
 * prompts, rewinds, and reopens remain permanently persisted.
 */
export function copySessionFileForCwd(
  sourceFile: string,
  targetCwd: string,
  env?: Readonly<Record<string, string>>,
): { filePath: string } {
  const content = readFileSync(sourceFile, "utf8");
  const firstNewline = content.indexOf("\n");
  const headerLine = firstNewline === -1 ? content : content.slice(0, firstNewline);
  const rest = firstNewline === -1 ? "" : content.slice(firstNewline);

  let rewritten = content;
  try {
    const header = JSON.parse(headerLine) as Record<string, unknown>;
    if (header.type === "session") {
      header.cwd = targetCwd;
      rewritten = `${JSON.stringify(header)}${rest}`;
    }
  } catch {
    // Keep original if header is unexpected.
  }

  const sessionsRoot = resolveEpiSessionsRoot(env);
  const targetDir = join(sessionsRoot, encodeCwdDirName(targetCwd));
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const stem = basename(sourceFile, ".jsonl");
  const filePath = join(targetDir, `${stem}-cwd-${randomUUID().slice(0, 8)}.jsonl`);
  writeFileSync(filePath, rewritten, { mode: 0o600 });

  return { filePath };
}
