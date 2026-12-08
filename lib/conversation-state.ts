import { constants as fsConstants, promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { AgyUsage } from "./events.ts";
import type { AgyToolMode } from "./tool-mode.ts";

export const AGY_CONVERSATION_STATE_ENTRY = "pi-agy-conversation-state";
export const AGY_GOAL_STATE_ENTRY = "pi-agy-goal-state";

export interface PersistedAgyGoalActive {
  version: 1;
  kind: "active";
  sessionId: string;
  request: string;
  startedAt: number;
  continuations: number;
  boost?: boolean;
  paused?: boolean;
}

export interface PersistedAgyGoalInactive {
  version: 1;
  kind: "inactive";
  sessionId: string;
}

export type PersistedAgyGoalState = PersistedAgyGoalActive | PersistedAgyGoalInactive;

export interface PersistedAgyConversation {
  version: 1;
  kind: "conversation";
  sessionId: string;
  conversationId: string;
  cwd: string;
  modelId: string;
  toolMode?: AgyToolMode;
  /** Bridge discovery belongs to one extension instance. */
  bridgeServer?: string;
  turns: number;
  usage: AgyUsage;
  /** Most recent observed model context footprint (input + cache read). */
  contextTokens?: number;
}

export interface PersistedAgyReset {
  version: 1;
  kind: "reset";
  sessionId: string;
  cwd: string;
}

export type PersistedAgyState = PersistedAgyConversation | PersistedAgyReset;

export function agyConversationDatabasePath(
  conversationId: string,
  homeDirectory = os.homedir(),
): string {
  return path.join(
    homeDirectory,
    ".gemini",
    "antigravity-cli",
    "conversations",
    `${conversationId}.db`,
  );
}

export async function agyConversationExists(
  conversationId: string,
  homeDirectory?: string,
): Promise<boolean> {
  try {
    await fs.access(agyConversationDatabasePath(conversationId, homeDirectory), fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function isContextChangingEntry(candidate: SessionEntry): boolean {
  if (candidate.type === "message") {
    const role = (candidate as { message?: { role?: string } }).message?.role;
    // System messages carry system prompt sections and tool declarations (e.g. MCP updates).
    // They are configuration/inventory updates, not conversation turns, and do not invalidate the native agy conversation.
    return role !== "system";
  }
  if (candidate.type === "model_change") {
    // Switching models within the `antigravity` provider (e.g. Carbon -> Neon)
    // stays on the same mutable agy conversation (`configureSession` / `--model`).
    // Only switches to another provider (or unknown provider) invalidate the tip.
    const provider = (candidate as { provider?: unknown }).provider;
    return provider !== "antigravity";
  }
  return (
    candidate.type === "compaction" ||
    candidate.type === "branch_summary" ||
    candidate.type === "custom_message" ||
    candidate.type === "context_edit"
  );
}

function isBoundedString(value: unknown, maxLength = 4_096): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength;
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function parseUsage(value: unknown): AgyUsage | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const usage: AgyUsage = {};
  for (const key of [
    "input_tokens",
    "output_tokens",
    "thinking_tokens",
    "cache_read_tokens",
    "total_tokens",
  ] as const) {
    const field = record[key];
    if (field === undefined) continue;
    if (!isNonNegativeNumber(field)) return undefined;
    usage[key] = field;
  }
  return usage;
}

export function parsePersistedAgyState(value: unknown): PersistedAgyState | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.version !== 1 || !isBoundedString(record.sessionId, 256)) return undefined;
  if (!isBoundedString(record.cwd)) return undefined;
  if (record.kind === "reset") {
    return {
      version: 1,
      kind: "reset",
      sessionId: record.sessionId,
      cwd: record.cwd,
    };
  }
  if (record.kind !== "conversation") return undefined;
  if (!isBoundedString(record.conversationId, 256)) return undefined;
  if (!isBoundedString(record.modelId, 256)) return undefined;
  if (record.toolMode !== undefined && record.toolMode !== "native" && record.toolMode !== "pi") {
    return undefined;
  }
  if (!Number.isSafeInteger(record.turns) || (record.turns as number) < 0) return undefined;
  if (record.bridgeServer !== undefined && !isBoundedString(record.bridgeServer, 64)) {
    return undefined;
  }
  const usage = parseUsage(record.usage);
  if (!usage) return undefined;
  if (record.contextTokens !== undefined && !isNonNegativeNumber(record.contextTokens)) {
    return undefined;
  }
  return {
    version: 1,
    kind: "conversation",
    sessionId: record.sessionId,
    conversationId: record.conversationId,
    cwd: record.cwd,
    modelId: record.modelId,
    ...(record.toolMode ? { toolMode: record.toolMode } : {}),
    ...(record.bridgeServer ? { bridgeServer: record.bridgeServer as string } : {}),
    turns: record.turns as number,
    usage,
    contextTokens: record.contextTokens as number | undefined,
  };
}

function isConversationStateEntry(
  entry: SessionEntry,
): entry is Extract<SessionEntry, { type: "custom" }> {
  return (
    entry.type === "custom" &&
    (entry.customType === AGY_CONVERSATION_STATE_ENTRY ||
      entry.customType === "pi-antigravity-conversation-state")
  );
}

/**
 * Check whether entries appended after the latest `pi-agy-conversation-state`
 * marker still leave the native `agy` conversation restorable.
 *
 * Normally no context-changing entry follows the tip marker. When an in-flight
 * `antigravity` turn is aborted (`Esc`) or errors (e.g. `503 No capacity`),
 * `snapshot.turns` and usage stay unchanged, so older logs or interrupted
 * settlements can leave `[user, ..., assistant(aborted|error)]` after the
 * marker while the native `agy` conversation itself remains valid.
 */
function hasOnlyRestorableTrailingEntries(trailing: readonly SessionEntry[]): boolean {
  if (!trailing.some(isContextChangingEntry)) return true;
  let pendingUserMessage = false;
  let sawAgyToolUseInTurn = false;
  let sawAbortedOrErroredAgyTurn = false;
  for (const entry of trailing) {
    if (!isContextChangingEntry(entry)) continue;
    if (entry.type !== "message") return false;
    const message = (
      entry as { message?: { role?: unknown; provider?: unknown; stopReason?: unknown } }
    ).message;
    if (message?.role === "user") {
      pendingUserMessage = true;
      continue;
    }
    if (message?.role === "toolResult") {
      if (!sawAgyToolUseInTurn) return false;
      continue;
    }
    if (message?.role === "assistant") {
      if (message.provider !== "antigravity") return false;
      if (message.stopReason === "toolUse") {
        sawAgyToolUseInTurn = true;
        continue;
      }
      if (message.stopReason === "aborted" || message.stopReason === "error") {
        pendingUserMessage = false;
        sawAgyToolUseInTurn = false;
        sawAbortedOrErroredAgyTurn = true;
        continue;
      }
      return false;
    }
    return false;
  }
  return !pendingUserMessage && !sawAgyToolUseInTurn && sawAbortedOrErroredAgyTurn;
}

/**
 * Report whether the latest `pi-agy-conversation-state` marker is behind one or
 * more restorable aborted/errored `antigravity` turns so `persistConversationState`
 * should re-anchor it at the branch tip even when `turns` and `usage` did not change.
 */
export function needsAgyStateReanchor(
  branch: readonly SessionEntry[],
  conversationId?: string,
): boolean {
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index];
    if (!isConversationStateEntry(entry)) continue;
    const state = parsePersistedAgyState(entry.data);
    if (!state || state.kind !== "conversation") return false;
    if (conversationId !== undefined && state.conversationId !== conversationId) return false;
    const trailing = branch.slice(index + 1);
    return trailing.some(isContextChangingEntry) && hasOnlyRestorableTrailingEntries(trailing);
  }
  return false;
}

function findCompatibleTipConversation(
  branch: readonly SessionEntry[],
  cwd: string,
  toolMode: AgyToolMode,
  bridgeServer: string | undefined,
  sessionIdCheck: (markerSessionId: string) => boolean,
): PersistedAgyConversation | undefined {
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index];
    if (!isConversationStateEntry(entry)) {
      continue;
    }
    const state = parsePersistedAgyState(entry.data);
    // The newest state marker is authoritative. A reset or malformed marker
    // must not accidentally resurrect an older conversation.
    if (!state || state.kind === "reset") return undefined;
    if ((state.toolMode ?? "native") !== toolMode) return undefined;
    if (!sessionIdCheck(state.sessionId) || state.cwd !== cwd) return undefined;
    // In Pi tool mode, prepareAgyConversationBridgeMetadata rebinds
    // trajectory_metadata_blob to the current instance's pi-tools-* agent and
    // bridge workspace before spawning, so server rotation across /reload or
    // session resume stays compatible as long as the bridge remains enabled.
    if (
      toolMode === "pi"
        ? Boolean(state.bridgeServer) !== Boolean(bridgeServer)
        : state.bridgeServer !== bridgeServer
    ) {
      return undefined;
    }
    if (!hasOnlyRestorableTrailingEntries(branch.slice(index + 1))) {
      return undefined;
    }
    // Reject state markers re-anchored after /compact without a post-compaction
    // turn, or reusing a pre-compaction conversationId.
    let sawMessageSinceCompaction = false;
    let sawCompactionBeforeMarker = false;
    for (let prior = index - 1; prior >= 0; prior -= 1) {
      const priorEntry = branch[prior];
      if (!sawCompactionBeforeMarker && priorEntry.type === "message") {
        sawMessageSinceCompaction = true;
      }
      if (priorEntry.type === "compaction" || priorEntry.type === "branch_summary") {
        if (!sawMessageSinceCompaction) return undefined;
        sawCompactionBeforeMarker = true;
        continue;
      }
      if (sawCompactionBeforeMarker && isConversationStateEntry(priorEntry)) {
        const priorState = parsePersistedAgyState(priorEntry.data);
        if (
          priorState?.kind === "conversation" &&
          priorState.conversationId === state.conversationId
        ) {
          return undefined;
        }
      }
    }
    return state;
  }
  return undefined;
}

/**
 * Find a conversation that exactly owns the active Pi session branch.
 *
 * Forked session files inherit custom entries but receive a new session id, so
 * they cannot resume the same mutable agy conversation. Likewise, any Pi
 * context-changing entry after the state marker makes it stale. Harmless
 * labels, UI-only custom entries, and session metadata may follow it.
 */
export function restorableAgyConversation(
  branch: readonly SessionEntry[],
  sessionId: string,
  cwd: string,
  toolMode: AgyToolMode = "native",
  bridgeServer?: string,
): PersistedAgyConversation | undefined {
  return findCompatibleTipConversation(
    branch,
    cwd,
    toolMode,
    bridgeServer,
    (markerSessionId) => markerSessionId === sessionId,
  );
}

/**
 * Find a parent conversation at the exact tip of a newly forked Pi session branch
 * (`markerSessionId !== forkedSessionId`, with no trailing context-changing entries)
 * that can be cloned natively via ACP `session/fork` (`agy >= 1.5.23`) instead of
 * replaying text history.
 */
export function forkableAgyConversation(
  branch: readonly SessionEntry[],
  forkedSessionId: string,
  cwd: string,
  toolMode: AgyToolMode = "native",
  bridgeServer?: string,
): PersistedAgyConversation | undefined {
  return findCompatibleTipConversation(
    branch,
    cwd,
    toolMode,
    bridgeServer,
    (markerSessionId) => markerSessionId !== forkedSessionId,
  );
}

export function parsePersistedAgyGoalState(value: unknown): PersistedAgyGoalState | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.version !== 1 || !isBoundedString(record.sessionId, 256)) return undefined;
  if (record.kind === "inactive") {
    return {
      version: 1,
      kind: "inactive",
      sessionId: record.sessionId,
    };
  }
  if (record.kind !== "active") return undefined;
  if (!isBoundedString(record.request, 65_536)) return undefined;
  if (!isNonNegativeNumber(record.startedAt)) return undefined;
  if (!Number.isSafeInteger(record.continuations) || (record.continuations as number) < 0) {
    return undefined;
  }
  if (record.boost !== undefined && typeof record.boost !== "boolean") return undefined;
  if (record.paused !== undefined && typeof record.paused !== "boolean") return undefined;
  return {
    version: 1,
    kind: "active",
    sessionId: record.sessionId,
    request: record.request,
    startedAt: record.startedAt,
    continuations: record.continuations as number,
    ...(record.boost ? { boost: true } : {}),
    ...(record.paused ? { paused: true } : {}),
  };
}

/**
 * Restore the active `/goal` state from the current session branch.
 *
 * When `sessionId` is supplied, forked sessions with a different sessionId do
 * not automatically resume an autonomous continuation loop unless re-started;
 * when omitted (e.g. prompt history bootstrap), any active branch goal is returned.
 */
export function restorableAgyGoalState(
  branch: readonly unknown[] | undefined,
  sessionId?: string,
): PersistedAgyGoalActive | undefined {
  if (!Array.isArray(branch)) return undefined;
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index] as { type?: unknown; customType?: unknown; data?: unknown };
    if (
      !entry ||
      typeof entry !== "object" ||
      entry.type !== "custom" ||
      entry.customType !== AGY_GOAL_STATE_ENTRY
    ) {
      continue;
    }
    const state = parsePersistedAgyGoalState(entry.data);
    if (!state || state.kind === "inactive") return undefined;
    if (sessionId !== undefined && state.sessionId !== sessionId) return undefined;
    return state;
  }
  return undefined;
}
