/**
 * Guard: keep every injected AGENTS.md exactly equal to its store.
 *
 * An agent that appends prose to AGENTS.md by hand is doing two harmful things at once — it
 * forks the source of truth and it rewrites the prompt prefix, invalidating the cache. The guard
 * makes that impossible to get away with: the drift is copied into an artifact (so no thought is
 * lost), the generated file is restored, and the incident is logged.
 */

import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { join } from "node:path";
import { homedir } from "node:os";
import { renderMarkdown } from "./markdown.js";
import { artifactDir } from "../artifacts.js";

export const LOG = path.join(os.homedir(), ".local/state/opencode/memory-condom-guard.log");

/** Options shared by a single-directory repair and a whole-tree sweep. */
export interface GuardOptions {
  dryRun?: boolean;
  lock?: boolean;
}

export interface GuardResult {
  dir: string;
  status: string;
  repaired: number;
  archived: string | null;
}

export interface Drift {
  extra: string[];
  missing: string[];
}

/**
 * Workspace directories worth descending into, breadth first.
 *
 * A single non-recursive scan was wrong after the 2026-12-10 workspace reorg moved every
 * agent under agents/live/: the guard then saw one store, so a queued fact was applied to
 * the JSONL and never rendered into the injected AGENTS.md. Symlinks are followed for the
 * same reason - agents keep compatibility links at the old shallow paths.
 */
const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "target", "worktrees", ".cache",
  "venv", ".venv", "__pycache__", "logs", "state", "sessions",
]);

function walkStores(root: string, depth: number, out: Set<string>): void {
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(root, e.name);
    let isDir = e.isDirectory();
    if (!isDir && e.isSymbolicLink()) {
      try {
        isDir = fs.statSync(p).isDirectory();
      } catch {
        continue;
      }
    }
    if (!isDir) continue;
    try {
      if (fs.existsSync(path.join(p, "AGENTS.jsonl"))) out.add(p);
    } catch {
      // unreadable directory: nothing to repair there
    }
    if (depth > 1 && !SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) walkStores(p, depth - 1, out);
  }
}

/** The owner's original split of workspace and login home, kept as the default so an
 *  existing install keeps scanning the same tree. Override with MEMCONDOM_LEGACY_ROOT. */
export const LEGACY_WORKSPACE_ROOT =
  process.env.MEMCONDOM_LEGACY_ROOT || "/home/roni/Roni_workspace";

/** Every directory that carries a store: the global config dir plus each workspace agent. */
export function storeDirs(extra: string[] = []): string[] {
  const dirs = new Set<string>(extra);
  dirs.add(path.join(os.homedir(), ".config/opencode"));
  // A shared workspace need NOT live under this account's $HOME (the original box had it
  // outside, with an empty ~/Roni_workspace beside it). Deriving the root from homedir alone
  // made the guard see one store forever, so the legacy root is tried as well (2026-12-11).
  const candidates = (process.env.MEMCONDOM_ROOTS || "AGENT")
    .split(",")
    .filter(Boolean)
    .flatMap((r) => {
      if (r !== "AGENT") return [r];
      const explicit = process.env.MEMCONDOM_AGENT_ROOT;
      if (explicit) return [explicit];
      return [process.env.WORKSPACE_ROOT, LEGACY_WORKSPACE_ROOT, path.join(os.homedir(), "Roni_workspace")].filter(
        (v): v is string => Boolean(v)
      );
    });
  const seen = new Set<string>();
  for (const root of candidates) {
    let real: string;
    try {
      real = fs.realpathSync(root);
    } catch {
      continue;
    }
    if (seen.has(real)) continue;
    seen.add(real);
    walkStores(real, 4, dirs);
  }
  // Aliases (agents/live/<x> -> ../<x>) would otherwise be guarded twice.
  const unique = new Set<string>();
  for (const d of dirs) {
    try {
      unique.add(fs.realpathSync(d));
    } catch {
      unique.add(d);
    }
  }
  return [...unique].filter((d) => fs.existsSync(path.join(d, "AGENTS.jsonl")));
}

function log(line: string): void {
  fs.mkdirSync(path.dirname(LOG), { recursive: true });
  fs.appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`);
}

/** Write the generated file, briefly lifting the read-only bit if the guard set it earlier. */
export function writeLocked(file: string, content: string, { lock = true }: { lock?: boolean } = {}): void {
  try {
    fs.chmodSync(file, 0o644);
  } catch {
    /* file may not exist yet */
  }
  fs.writeFileSync(file, content);
  if (lock) fs.chmodSync(file, 0o444);
}

export function driftOf(expected: string, actual: string): Drift {
  const exp = new Set(expected.split("\n"));
  const extra = actual.split("\n").filter((l) => l.trim() && !exp.has(l));
  const missing = expected.split("\n").filter((l) => l.trim() && !actual.includes(l));
  return { extra, missing };
}

/**
 * Repair one store. `dryRun` reports without writing.
 * Extra prose found in the hand-edited file is preserved as an artifact before being removed —
 * the guard restores the invariant without destroying what the agent was trying to record.
 */
export function guardDir(dir: string, { dryRun = false, lock = true }: GuardOptions = {}): GuardResult {
  const store = path.join(dir, "AGENTS.jsonl");
  const target = path.join(dir, "AGENTS.md");
  const expected = renderMarkdown(store);
  const actual = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "";

  if (actual === expected) {
    // content is right; still enforce the read-only bit so a stray write fails loudly
    if (!dryRun && lock) {
      try {
        if ((fs.statSync(target).mode & 0o777) !== 0o444) fs.chmodSync(target, 0o444);
      } catch {
        /* no file yet */
      }
    }
    return { dir, status: "ok", repaired: 0, archived: null };
  }

  const { extra } = driftOf(expected, actual);
  let archived: string | null = null;
  if (extra.length) {
    const name = `drift-${path.basename(dir)}`;
    const body = [
      `# Hand-edited content captured from ${target}`,
      "",
      `${new Date().toISOString()} — the guard found ${extra.length} line(s) in AGENTS.md that were`,
      "not in the store. Preserved here, then removed from the generated file.",
      "",
      ...extra.map((l) => `- ${l.trim()}`),
      "",
    ].join("\n");
    if (!dryRun) {
      fs.mkdirSync(artifactDir(store), { recursive: true });
      const file = path.join(artifactDir(store), `${new Date().toISOString().slice(0, 10)}-${name}.md`);
      fs.writeFileSync(file, body);
      archived = file;
    }
  }

  if (!dryRun) writeLocked(target, expected, { lock });
  const status = extra.length ? "repaired+archived" : "repaired";
  log(`${dir} ${status} extra=${extra.length}${archived ? ` archived=${path.basename(archived)}` : ""}`);
  return { dir, status, repaired: extra.length, archived };
}

export function guardAll(dirs: string[] = [], opts: GuardOptions = {}): GuardResult[] {
  return storeDirs(dirs).map((d) => guardDir(d, opts));
}
