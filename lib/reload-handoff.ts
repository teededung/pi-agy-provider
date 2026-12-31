import { statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgyAuthSignalTracker } from "./auth-watch.ts";
import type { AgyPiBridge } from "./bridge.ts";
import type { BridgeLifecycleManager } from "./bridge-lifecycle.ts";
import type { SessionTitleSyncSnapshot } from "./conversation-metadata.ts";
import type { AgyDriverMode } from "./agy-driver.ts";
import type { createPrivateMcpConfig } from "./mcp-config.ts";
import type { createPiToolsAgent } from "./pi-tools-agent.ts";
import type { AgyActivity } from "./reducer.ts";
import type { AgyToolMode } from "./tool-mode.ts";
import type { AntigravityRuntimeShape, createAntigravityRuntime } from "../src/runtime.ts";

const RELOAD_HANDOFF_SYMBOL = Symbol.for("pi-agy.reload-handoff");
export const DEFAULT_RELOAD_HANDOFF_TTL_MS = 15_000;

const FINGERPRINT_REL_FILES = [
  "../index.ts",
  "../src/runtime.ts",
  "./agy-acp-driver.ts",
  "./agy-acp-client.ts",
  "./agy-driver.ts",
  "./auth-watch.ts",
  "./bridge.ts",
  "./bridge-lifecycle.ts",
  "./conversation-metadata.ts",
  "./mcp-config.ts",
  "./pi-tools-agent.ts",
  "./pi-tools-sweep.mjs",
  "./reload-handoff.ts",
  "./sweep-worker.mjs",
] as const;

export interface AgyReloadHandoffPayload {
  fingerprint: string;
  runtime: ReturnType<typeof createAntigravityRuntime>;
  service: AntigravityRuntimeShape;
  bridge: AgyPiBridge;
  bridgeToken: string;
  bridgeManager: BridgeLifecycleManager;
  mcpConfig: ReturnType<typeof createPrivateMcpConfig>;
  piToolsAgent: ReturnType<typeof createPiToolsAgent>;
  authSignalTracker: AgyAuthSignalTracker;
  toolMode: AgyToolMode;
  driverMode: AgyDriverMode;
  bridgeEnabled: boolean;
  trackedConversationId?: string;
  observedNativeSteps?: number;
  titleSyncSnapshot?: SessionTitleSyncSnapshot;
  liveActivitySink: { current: (activity: AgyActivity) => void };
  notifyWarningSink: { current: (message: string) => void };
  /** Synchronous process-exit cleanup while resources are owned by the handoff slot. */
  syncExitCleanup: () => void;
  /** Full async teardown when handoff expires, mismatches, or is cleared. */
  dispose: () => Promise<void>;
}

interface StoredReloadHandoff {
  payload: AgyReloadHandoffPayload;
  timer: ReturnType<typeof setTimeout>;
  onProcessExit: () => void;
}

function getSlot(): StoredReloadHandoff | undefined {
  return (globalThis as Record<symbol, StoredReloadHandoff | undefined>)[RELOAD_HANDOFF_SYMBOL];
}

function setSlot(entry: StoredReloadHandoff | undefined): void {
  (globalThis as Record<symbol, StoredReloadHandoff | undefined>)[RELOAD_HANDOFF_SYMBOL] = entry;
}

function detachStoredEntry(entry: StoredReloadHandoff): void {
  clearTimeout(entry.timer);
  process.removeListener("exit", entry.onProcessExit);
  if (getSlot() === entry) {
    setSlot(undefined);
  }
}

/**
 * Compute a fast synchronous mtime+size fingerprint across core `pi-agy-provider`
 * files so `/reload` adopts warm state on normal reloads (skills, prompts, other
 * extensions) but cleanly disposes and respawns if `pi-agy-provider` itself was
 * modified on disk.
 */
export function computeReloadHandoffFingerprint(
  files: readonly string[] = FINGERPRINT_REL_FILES,
): string {
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  return files
    .map((rel) => {
      const full = path.isAbsolute(rel) ? rel : path.resolve(baseDir, rel);
      try {
        const st = statSync(full);
        return `${rel}:${st.mtimeMs}:${st.size}`;
      } catch {
        return `${rel}:missing`;
      }
    })
    .join("|");
}

/**
 * Stash warm ACP runtime & HTTP bridge across a Pi `/reload` boundary.
 * Holds both an unref'd TTL timer AND a synchronous `process.once("exit")`
 * handler until the next extension instance commits ownership via
 * `commitAgyReloadHandoff`, so exiting or throwing mid-reload never leaks
 * bridge configs or agent directories.
 */
export function stashAgyReloadHandoff(
  payload: AgyReloadHandoffPayload,
  options?: { ttlMs?: number },
): void {
  const existing = getSlot();
  if (existing) {
    detachStoredEntry(existing);
    void existing.payload.dispose().catch(() => {});
  }
  const ttlMs = Math.max(10, Math.trunc(options?.ttlMs ?? DEFAULT_RELOAD_HANDOFF_TTL_MS));
  const onProcessExit = () => {
    const current = getSlot();
    if (current?.payload !== payload) return;
    detachStoredEntry(current);
    try {
      payload.syncExitCleanup();
    } catch {
      // Best-effort process-exit cleanup
    }
  };
  const timer = setTimeout(() => {
    const current = getSlot();
    if (current?.payload !== payload) return;
    detachStoredEntry(current);
    void payload.dispose().catch(() => {});
  }, ttlMs);
  timer.unref?.();
  process.once("exit", onProcessExit);
  setSlot({ payload, timer, onProcessExit });
}

/**
 * Inspect a stashed warm reload handoff without transferring ownership yet.
 * - On matching fingerprint: returns `{ adopted }` while keeping TTL + exit
 *   safety active until `commitAgyReloadHandoff(adopted)` succeeds at the end
 *   of the new extension factory.
 * - On mismatch: detaches the stale entry, starts non-blocking async disposal,
 *   and returns `{ staleDispose }`.
 */
export function peekAgyReloadHandoff(expectedFingerprint: string): {
  adopted?: AgyReloadHandoffPayload;
  staleDispose?: Promise<void>;
} {
  const existing = getSlot();
  if (!existing) return {};
  if (existing.payload.fingerprint === expectedFingerprint) {
    return { adopted: existing.payload };
  }
  detachStoredEntry(existing);
  const staleDispose = existing.payload.dispose().catch(() => {});
  return { staleDispose };
}

/**
 * Complete ownership transfer once the new extension instance has finished
 * initializing and registered its own `process.once("exit")` cleanup.
 */
export function commitAgyReloadHandoff(payload: AgyReloadHandoffPayload): boolean {
  const existing = getSlot();
  if (!existing || existing.payload !== payload) return false;
  detachStoredEntry(existing);
  return true;
}

/** Dispose any pending stashed reload handoff (for clean non-reload exit & tests). */
export async function clearAgyReloadHandoff(): Promise<void> {
  const existing = getSlot();
  if (!existing) return;
  detachStoredEntry(existing);
  await existing.payload.dispose().catch(() => {});
}
