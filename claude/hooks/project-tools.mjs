// Shared helpers for the hooks that keep per-session state (delegation-state.mjs, delegation-guard.mjs).
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

function sanitize(value) {
  return String(value).replace(/[^A-Za-z0-9_-]/g, "_");
}

// Subagent hooks carry agent_id; ids may or may not have an `agent-` prefix.
export function agentKeyOf(input) {
  if (typeof input.agent_id !== "string") {
    return "main";
  }
  const key = sanitize(input.agent_id.replace(/^agent-/, ""));
  return key === "" ? "main" : key;
}

export function defaultStateDir() {
  return process.env.CLAUDE_HOOKS_STATE_DIR ?? join(tmpdir(), "claude-hooks");
}

// State shared by every agent of a session (main conversation and subagents carry the same session_id):
// <stateDir>/<session_id>/<name>.
export function sessionStatePath(input, name, stateDir = defaultStateDir()) {
  return join(stateDir, sanitize(input.session_id ?? "unknown") || "unknown", name);
}

// One JSON object per line. Appending a single short line is atomic enough for parallel hooks,
// so callers never read-modify-write the file.
export function appendJsonl(path, record) {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(record)}\n`);
}

// Records in append order; a missing file or a malformed line yields nothing for that part.
export function readJsonl(path) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }

  const records = [];
  for (const line of text.split("\n")) {
    if (line === "") {
      continue;
    }
    try {
      records.push(JSON.parse(line));
    } catch {
      // Skip a partially written or corrupted line.
    }
  }
  return records;
}

// Repository root for normalizing relative paths: the nearest directory from `cwd` upward that
// contains `.git`, or `cwd` itself when there is none.
export function findRepoRoot(cwd) {
  const start = resolve(cwd);
  let current = start;
  for (;;) {
    if (existsSync(join(current, ".git"))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      return start;
    }
    current = parent;
  }
}
