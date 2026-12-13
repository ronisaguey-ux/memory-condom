/**
 * memory-condom-queue.ts — OpenCode V2 plugin: apply queued memory changes at compaction.
 *
 * Uses the documented V2 server API (https://opencode.ai/v2/docs/build/plugins/server):
 *   - ctx.session.hook("compaction", cb)  runs for every checkpoint summary; the queue is
 *     applied there, so the summary and the turn that follows it read updated memory.
 *   - ctx.event.subscribe({ types, signal }) is an AsyncIterable; "session.compacted" is the
 *     backstop in case a compaction path skips the session hook.
 *   - ctx.tool.hook("execute.before", cb) refuses raw writes to AGENTS.md / AGENTS.jsonl so a
 *     change can only travel through the queue.
 *
 * Owner (2026-11-19): there is no turn window any more. Queue a fact whenever you learn it
 * (write_memory / queue_memory), correct or drop an existing one (queue_edit / queue_delete),
 * and the whole queue lands exactly once at the next compaction.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { homedir } from "node:os";

// The repo is not always checked out under $HOME/<workspace>/memory-condom: the
// workspace directory name is configurable and MEMCONDOM_MCP wins outright.
const WORKSPACE_DIR = process.env.MEMCONDOM_WORKSPACE || "Roni_workspace";
const MCP =
  process.env.MEMCONDOM_MCP ||
  path.join(homedir(), WORKSPACE_DIR, "memory-condom", "dist", "memcondom-mcp.js");
// OpenCode's own runtime is not a plain node binary: spawning through process.execPath would
// hand the applier's flags to the CLI. Use the real node that the compactor config already uses.
const NODE = process.env.MEMCONDOM_NODE || process.execPath;
const LOG = join(homedir(), ".local/state/opencode/memory-queue.log");

const QUEUE_HINT =
  "MEMORY_QUEUED_ONLY: injected memory changes only through the queue. " +
  "write_memory / queue_memory add a fact, queue_edit corrects one, queue_delete removes one — " +
  "they apply once at the next compaction. Use write_artifact for anything long.";

interface PluginCtx {
  location?: { directory?: string };
  session?: { hook?: (name: string, cb: (event: any) => unknown) => Promise<unknown>; get?: (input: any) => Promise<any> };
  event?: { subscribe?: (options?: { types?: string[]; signal?: AbortSignal }) => AsyncIterable<any> };
  tool?: { hook?: (name: string, cb: (event: any) => unknown) => Promise<unknown> };
}

function log(line: string): void {
  try {
    mkdirSync(dirname(LOG), { recursive: true });
    appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`);
  } catch {}
}

function storeDir(candidate?: string): string {
  if (candidate && existsSync(join(candidate, "AGENTS.jsonl"))) return candidate;
  return join(homedir(), ".config/opencode");
}

/** Run the applier once. It is idempotent: applied entries are frozen. */
/**
 * Cheap gate before spawning the applier: the compacted event fires for every session in
 * every workspace, so spawning a node process per event filled 180k lines of log and burned
 * CPU for nothing. Read the queue first; only shell out when this session has work.
 */
function hasPending(dir: string, session?: string): boolean {
  const file = join(dir, "state", "future_memories.json");
  if (!existsSync(file)) return false;
  try {
    const entries = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(entries)) return false;
    return entries.some(
      (entry: any) => entry && entry.applied_at == null && Boolean(session) && entry.session === session,
    );
  } catch {
    return false;
  }
}

function applyQueue(workspace: string | undefined, reason: string, session?: string): void {
  const dir = storeDir(workspace);
  if (!hasPending(dir, session)) return;
  try {
    // The session id scopes the queue: another session compacting in the same store must
    // not consume changes this one queued.
    const args = [MCP, "--apply-queued", dir];
    if (session) args.push("--session", session);
    const child = spawn(NODE, args, {
      detached: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk).slice(0, 400);
    });
    child.on("exit", (code) => log(`apply(${reason}) dir=${dir} code=${code}${stderr ? ` err=${stderr.trim()}` : ""}`));
    child.unref();
  } catch (error) {
    log(`apply(${reason}) failed: ${(error as Error).message}`);
  }
}

/**
 * Install the queued system prompt. Only ever called from the post-compaction path,
 * so the replacement lands after a compaction and never mid-turn.
 */
function installNextPrompt(reason: string): void {
  // Installs the queued prompt AND restarts the OpenCode service, because a running
  // session reads its prompt from configuration: without the restart the swap is invisible.
  const installer = join(homedir(), ".local/bin/after-compaction-swap");
  if (!existsSync(installer)) return;
  try {
    const child = spawn(installer, ["--after-compaction"], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout?.on("data", (chunk) => {
      out += String(chunk).slice(0, 400);
    });
    child.stderr?.on("data", (chunk) => {
      out += String(chunk).slice(0, 200);
    });
    child.on("exit", (code) => log(`prompt(${reason}) code=${code} ${out.trim()}`));
    child.unref();
  } catch (error) {
    log(`prompt(${reason}) failed: ${(error as Error).message}`);
  }
}

function isMemoryFile(filePath: string): boolean {
  if (!filePath || typeof filePath !== "string") return false;
  const norm = filePath.replace(/\\/g, "/");
  return norm.endsWith("/AGENTS.md") || norm.endsWith("/AGENTS.jsonl") ||
    norm === "AGENTS.md" || norm === "AGENTS.jsonl";
}

function shellTouchesMemory(command: string): boolean {
  if (!command) return false;
  if (!/AGENTS\.(md|jsonl)/.test(command)) return false;
  return /(^|[^>])>{1,2}\s*[^\s|&;]*AGENTS\.(md|jsonl)|tee\s+[^\s|&;]*AGENTS\.(md|jsonl)|sed\s+-i|python3?\s+-c|perl\s+-i|\bcp\b|\bmv\b|\brsync\b/.test(
    command
  );
}

async function registerPlugin(ctx: PluginCtx): Promise<() => void> {
  const home = ctx.location?.directory;
  const cleanups: Array<() => void> = [];

  // Primary trigger: OpenCode's own compaction hook.
  try {
    if (ctx.session?.hook) {
      await ctx.session.hook("compaction", (event: any) => {
        const sid = event?.sessionID;
        const dir = event?.directory || home;
        log(`compaction hook session=${sid || "?"} workspace=${dir || "?"}`);
        applyQueue(dir, "compaction-hook", sid);
      });
    }
  } catch (error) {
    log(`session hook failed: ${(error as Error).message}`);
  }

  // Backstop: the compacted event, consumed as the async iterable V2 documents.
  try {
    if (ctx.event?.subscribe) {
      const controller = new AbortController();
      cleanups.push(() => controller.abort());
      void (async () => {
        try {
          for await (const event of ctx.event!.subscribe!({ types: ["session.compacted"], signal: controller.signal })) {
            const sid = event?.data?.sessionID || event?.sessionID;
            let dir = event?.data?.directory || event?.directory;
            if (!dir && sid && ctx.session?.get) {
              try {
                const info = await ctx.session.get({ sessionID: sid });
                dir = info?.directory;
              } catch {}
            }
            log(`compacted event session=${sid || "?"} workspace=${dir || home || "?"}`);
            applyQueue(dir || home, "compacted-event", sid);
            installNextPrompt("compacted-event");
          }
        } catch (error) {
          log(`event stream ended: ${(error as Error).message}`);
        }
      })();
    }
  } catch (error) {
    log(`subscribe failed: ${(error as Error).message}`);
  }

  // Writes go through the queue, never straight into the injected file.
  try {
    if (ctx.tool?.hook) {
      await ctx.tool.hook("execute.before", (event: any) => {
        const tool = String(event?.tool || "");
        const input = event?.input || {};
        if (isMemoryFile(String(input.filePath || input.path || input.file || ""))) throw new Error(QUEUE_HINT);
        if (["bash", "sh", "shell", "exec", "terminal"].includes(tool)) {
          if (shellTouchesMemory(String(input.command || input.cmd || ""))) throw new Error(QUEUE_HINT);
        }
      });
    }
  } catch (error) {
    log(`tool hook failed: ${(error as Error).message}`);
  }

  return () => {
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch {}
    }
  };
}

export default {
  id: "memory-condom-queue",
  setup: registerPlugin,
};
