/**
 * The pi-transcript-search config: `transcript-search.json` in pi's agent dir
 * (config.example.json documents every key), read fresh on every tool call so an edit needs no
 * restart. Every key is optional and falls back per key; a malformed file is the defaults.
 *
 * The point of `extraStores`: the DEFAULT locations cover a stock pi install, but an operator whose
 * sessions write transcripts somewhere else (an orchestrator's per-session store, a custom
 * --session-dir, a second harness root) points the tool at those paths without forking it. That is what makes the
 * package adoptable by the community AND usable with custom transcript paths.
 */
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { getAgentDir } from "@earendil-works/pi-coding-agent";

export const CONFIG_FILE_NAME = "transcript-search.json";

export const configPath = (agentDir: string = getAgentDir()): string => path.join(agentDir, CONFIG_FILE_NAME);

/** One additional transcript location: a directory (searched recursively) plus the harness that owns it. */
export interface ExtraStore {
  /** Directory to scan for transcripts (absolute, or ~/...; ~ is expanded). */
  path: string;
  /** Which harness's format these transcripts use. Defaults to "pi" when omitted. */
  harness?: "pi" | "claude" | "codex" | "agy";
  /** Optional label for the project these transcripts belong to (overrides git-repo identity). */
  project?: string;
}

export interface SearchConfig {
  /** Additional transcript locations to index, on top of the four default stores. */
  extraStores: ExtraStore[];
  /** Override/exclusion map text (lesson-projects pattern): "repo-or-dir -> project" lines, "#" comments. */
  overrides: string;
}

export const DEFAULT_CONFIG: SearchConfig = { extraStores: [], overrides: "" };

function expandHome(p: string): string {
  // HOME is a POSIX name; Windows carries the same thing in USERPROFILE, which os.homedir() reads.
  const home = process.env.HOME ?? os.homedir();
  if (p === "~") return home;
  if (p.startsWith("~/")) return path.join(home, p.slice(2));
  return p;
}

/** Read the config file; a missing or malformed file is the defaults (per-key fallback). */
export function readConfig(file?: string): SearchConfig {
  const target = file ?? configPath();
  let raw: string;
  try {
    raw = readFileSync(target, "utf8");
  } catch {
    return { ...DEFAULT_CONFIG };
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return { ...DEFAULT_CONFIG };
  }
  const extraStores: ExtraStore[] = [];
  if (Array.isArray(parsed.extraStores)) {
    for (const entry of parsed.extraStores) {
      if (!entry || typeof entry !== "object") continue;
      const e = entry as Record<string, unknown>;
      if (typeof e.path !== "string" || !e.path.trim()) continue;
      const harness = e.harness === "claude" || e.harness === "codex" || e.harness === "agy" || e.harness === "pi" ? e.harness : "pi";
      const store: ExtraStore = { path: expandHome(e.path.trim()), harness };
      if (typeof e.project === "string" && e.project.trim()) store.project = e.project.trim();
      extraStores.push(store);
    }
  }
  const overrides = typeof parsed.overrides === "string" ? parsed.overrides : "";
  return { extraStores, overrides };
}
