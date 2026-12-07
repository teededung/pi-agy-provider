/**
 * Zero-token-read external auth change detection & idle warm-driver release config.
 *
 * Account Safety guarantee: this module NEVER calls `readFile` or parses any
 * credential, OAuth token, JWT, or storage payload. It observes `fs.stat`
 * metadata (`ino`, `size`, `mtimeMs`) and parent-directory `fs.watch` filename
 * events only, allowing Pi to recycle an idle warm `agy` child process when
 * on-disk auth state changes externally.
 */

import { watch as fsWatch, type FSWatcher } from "node:fs";
import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** Default idle release window (10 minutes) for warm `agy` processes; `0` disables. */
export const DEFAULT_AGY_IDLE_RELEASE_MS = 10 * 60 * 1_000;

export function resolveAgyIdleReleaseMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PI_ANTIGRAVITY_IDLE_RELEASE_MS?.trim();
  if (!raw) return DEFAULT_AGY_IDLE_RELEASE_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.floor(parsed);
}

export function defaultAgyAppStoragePath(
  homeDir = os.homedir(),
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const joiner = platform === "win32" ? path.win32 : path.posix;
  if (platform === "darwin") {
    return joiner.join(homeDir, "Library", "Application Support", "Antigravity", "app_storage.json");
  }
  if (platform === "win32") {
    const appData = env.APPDATA?.trim() || joiner.join(homeDir, "AppData", "Roaming");
    return joiner.join(appData, "Antigravity", "app_storage.json");
  }
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || joiner.join(homeDir, ".config");
  return joiner.join(xdgConfig, "Antigravity", "app_storage.json");
}

export function defaultAgyAuthSignalPaths(
  homeDir = os.homedir(),
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const joiner = platform === "win32" ? path.win32 : path.posix;
  return [
    joiner.join(homeDir, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
    joiner.join(homeDir, ".gemini", "jetski-standalone-oauth-token"),
    joiner.join(homeDir, ".gemini", "google_accounts.json"),
    defaultAgyAppStoragePath(homeDir, platform, env),
  ];
}

/**
 * Compute an opaque metadata-only signature across auth signal paths using `fs.stat`.
 * Never opens or reads any file contents.
 */
export async function statAgyAuthSignals(
  paths: readonly string[] = defaultAgyAuthSignalPaths(),
): Promise<string> {
  const parts = await Promise.all(
    paths.map(async (target) => {
      try {
        const info = await stat(target);
        return `${target}:${info.ino}:${info.size}:${Math.trunc(info.mtimeMs)}`;
      } catch {
        return `${target}:missing`;
      }
    }),
  );
  return parts.join("\n");
}

export class AgyAuthSignalTracker {
  readonly #paths: readonly string[];
  #baseline: string | undefined;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(paths: readonly string[] = defaultAgyAuthSignalPaths()) {
    this.#paths = [...paths];
  }

  #serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(fn, fn);
    this.#queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** Capture current file-stat baseline without reporting a change. */
  syncBaseline(): Promise<string> {
    return this.#serialize(async () => {
      const sig = await statAgyAuthSignals(this.#paths);
      this.#baseline = sig;
      return sig;
    });
  }

  /**
   * Compare current `fs.stat` metadata against the recorded baseline.
   * First observation initializes the baseline and returns `false`.
   */
  detectExternalChange(): Promise<boolean> {
    return this.#serialize(async () => {
      const sig = await statAgyAuthSignals(this.#paths);
      if (this.#baseline === undefined) {
        this.#baseline = sig;
        return false;
      }
      if (sig === this.#baseline) return false;
      this.#baseline = sig;
      return true;
    });
  }
}

export function watchAgyAuthSignals(
  onChange: () => void,
  options?: {
    paths?: readonly string[];
    debounceMs?: number;
  },
): () => void {
  const signalPaths = options?.paths ?? defaultAgyAuthSignalPaths();
  const debounceMs = options?.debounceMs ?? 400;
  const watchedFiles = new Set<string>(signalPaths.map((p) => path.resolve(p)));
  const dirs = new Set<string>(Array.from(watchedFiles, (p) => path.dirname(p)));
  const watchers: FSWatcher[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      onChange();
    }, debounceMs);
    timer.unref?.();
  };

  for (const dir of dirs) {
    try {
      const w = fsWatch(dir, { persistent: false }, (_eventType, filename) => {
        if (!filename) {
          schedule();
          return;
        }
        const full = path.resolve(dir, filename.toString());
        if (watchedFiles.has(full)) schedule();
      });
      w.on("error", () => {
        // Best-effort watcher: ignore missing/removed directory errors.
      });
      watchers.push(w);
    } catch {
      // Directory may not exist on fresh systems; before_agent_start/idle timer still cover it.
    }
  }

  return () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    for (const w of watchers) {
      try {
        w.close();
      } catch {
        // Ignore already-closed watcher.
      }
    }
  };
}
