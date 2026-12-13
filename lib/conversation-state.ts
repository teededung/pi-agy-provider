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
  /** Latest step-keyed ACP messageId (`agy >= 1.5.28`) for per-turn mid-branch `session/fork`. */
  lastMessageId?: string;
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
  if (record.lastMessageId !== undefined && !isBoundedString(record.lastMessageId, 256)) {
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
    ...(record.lastMessageId ? { lastMessageId: record.lastMessageId as string } : {}),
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

function findCompatibleTipConversationWithIndex(
  branch: readonly SessionEntry[],
  cwd: string,
  toolMode: AgyToolMode,
  bridgeServer: string | undefined,
  sessionIdCheck: (markerSessionId: string) => boolean,
): { state: PersistedAgyConversation; markerIndex: number } | undefined {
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
    return { state, markerIndex: index };
  }
  return undefined;
}

function findCompatibleTipConversation(
  branch: readonly SessionEntry[],
  cwd: string,
  toolMode: AgyToolMode,
  bridgeServer: string | undefined,
  sessionIdCheck: (markerSessionId: string) => boolean,
): PersistedAgyConversation | undefined {
  return findCompatibleTipConversationWithIndex(
    branch,
    cwd,
    toolMode,
    bridgeServer,
    sessionIdCheck,
  )?.state;
}

export interface TreeNavigationPreparationLike {
  readonly targetId: string;
  readonly oldLeafId: string | null;
  readonly commonAncestorId: string | null;
  readonly entriesToSummarize: readonly SessionEntry[];
  readonly userWantsSummary: boolean;
  readonly label?: string;
}

function isHiddenAgyMetadataEntry(entry: SessionEntry): boolean {
  return (
    entry.type === "custom" &&
    (entry.customType.startsWith("pi-agy-") || entry.customType.startsWith("pi-antigravity-"))
  );
}

/**
 * Detect when `/tree` selects the last visible node of the active branch
 * (e.g. clicking the latest assistant message to cancel out of `/tree`), where
 * the only entries between `targetId` and `oldLeafId` are hidden
 * non-context-changing metadata including at least one `pi-agy-*` entry.
 */
export function isSameBranchTipTreeNavigation(
  preparation: TreeNavigationPreparationLike,
  targetEntry: SessionEntry | undefined,
): boolean {
  if (!preparation.oldLeafId || preparation.targetId === preparation.oldLeafId) return false;
  if (preparation.commonAncestorId !== preparation.targetId) return false;
  if (preparation.userWantsSummary || Boolean(preparation.label?.trim())) return false;
  if (!targetEntry) return false;
  if (
    targetEntry.type === "custom_message" ||
    (targetEntry.type === "message" &&
      (targetEntry as { message?: { role?: unknown } }).message?.role === "user")
  ) {
    return false;
  }
  const trailing = preparation.entriesToSummarize;
  if (trailing.length === 0) return false;
  if (trailing.some(isContextChangingEntry)) return false;
  return trailing.some(isHiddenAgyMetadataEntry);
}

export interface RestorableTreeAgyConversation {
  readonly state: PersistedAgyConversation;
  /** True when the matched marker sits below `branch` as hidden metadata or behind restorable aborted turns. */
  readonly needsReanchor: boolean;
}

function getEntryId(entry: SessionEntry): string | undefined {
  const id = (entry as { id?: unknown }).id;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

function getEntryParentId(entry: SessionEntry): string | undefined {
  const parentId = (entry as { parentId?: unknown }).parentId;
  return typeof parentId === "string" && parentId.length > 0 ? parentId : undefined;
}

/**
 * Find a restorable `agy` conversation after `/tree` navigation when the
 * selected branch is still at an un-diverged tip of that conversation.
 *
 * Unlike `restorableAgyConversation`, this inspects the full session tree
 * (`allEntries`) to:
 * 1. Find hidden `pi-agy-conversation-state` markers directly below the last
 *    visible message of a branch (hidden by `/tree`'s default filter).
 * 2. Reject stale rewinds whenever the conversation continued on another branch
 *    or has context-changing descendants outside the selected branch.
 */
export function restorableTreeAgyConversation(
  allEntries: readonly SessionEntry[],
  branch: readonly SessionEntry[],
  sessionId: string,
  cwd: string,
  toolMode: AgyToolMode = "native",
  bridgeServer?: string,
): RestorableTreeAgyConversation | undefined {
  if (branch.length === 0) return undefined;
  const byId = new Map<string, SessionEntry>();
  const childrenByParent = new Map<string, SessionEntry[]>();
  for (const entry of allEntries) {
    const id = getEntryId(entry);
    if (id) byId.set(id, entry);
    const parentId = getEntryParentId(entry);
    if (parentId) {
      let children = childrenByParent.get(parentId);
      if (!children) {
        children = [];
        childrenByParent.set(parentId, children);
      }
      children.push(entry);
    }
  }

  const lastContextEntryIdFor = (startId: string | undefined): string | null => {
    const visited = new Set<string>();
    let currentId = startId;
    while (currentId && !visited.has(currentId)) {
      visited.add(currentId);
      const entry = byId.get(currentId);
      if (!entry) break;
      if (isContextChangingEntry(entry)) return currentId;
      currentId = getEntryParentId(entry);
    }
    return null;
  };

  const isUndiverged = (
    extendedBranch: readonly SessionEntry[],
    markerId: string,
    cid: string,
  ): boolean => {
    const branchIds = new Set<string>();
    let anchorId: string | null = null;
    for (const entry of extendedBranch) {
      const id = getEntryId(entry);
      if (!id) continue;
      branchIds.add(id);
      if (isContextChangingEntry(entry)) anchorId = id;
    }

    const inBranchStack: string[] = [];
    const visitedInBranch = new Set<string>();
    if (anchorId) {
      inBranchStack.push(anchorId);
      visitedInBranch.add(anchorId);
    }
    if (!visitedInBranch.has(markerId)) {
      inBranchStack.push(markerId);
      visitedInBranch.add(markerId);
    }

    const outsideStack: SessionEntry[] = [];
    const visitedOutside = new Set<string>();
    while (inBranchStack.length > 0) {
      const currentId = inBranchStack.pop()!;
      for (const child of childrenByParent.get(currentId) ?? []) {
        const childId = getEntryId(child);
        if (childId && branchIds.has(childId)) {
          if (!visitedInBranch.has(childId)) {
            visitedInBranch.add(childId);
            inBranchStack.push(childId);
          }
          continue;
        }
        if (childId) {
          if (visitedOutside.has(childId)) continue;
          visitedOutside.add(childId);
        }
        outsideStack.push(child);
      }
    }

    while (outsideStack.length > 0) {
      const node = outsideStack.pop()!;
      if (isConversationStateEntry(node)) {
        const parsed = parsePersistedAgyState(node.data);
        if (!parsed || parsed.kind === "reset") continue;
        if (parsed.conversationId !== cid) continue;
        const nodeId = getEntryId(node);
        if (lastContextEntryIdFor(nodeId) !== anchorId) return false;
      } else if (isContextChangingEntry(node)) {
        return false;
      }
      const nodeId = getEntryId(node);
      if (!nodeId) continue;
      for (const child of childrenByParent.get(nodeId) ?? []) {
        const childId = getEntryId(child);
        if (childId) {
          if (branchIds.has(childId) || visitedOutside.has(childId)) continue;
          visitedOutside.add(childId);
        }
        outsideStack.push(child);
      }
    }

    for (const entry of allEntries) {
      const entryId = getEntryId(entry);
      if (entryId && branchIds.has(entryId)) continue;
      if (!isConversationStateEntry(entry)) continue;
      const parsed = parsePersistedAgyState(entry.data);
      if (parsed?.kind === "conversation" && parsed.conversationId === cid) {
        if (lastContextEntryIdFor(entryId) !== anchorId) return false;
      }
    }

    return true;
  };

  // Location A: compatible conversation state marker already lies on `branch`.
  const direct = findCompatibleTipConversationWithIndex(
    branch,
    cwd,
    toolMode,
    bridgeServer,
    (markerSessionId) => markerSessionId === sessionId,
  );
  if (direct) {
    const markerId = getEntryId(branch[direct.markerIndex]);
    if (markerId && isUndiverged(branch, markerId, direct.state.conversationId)) {
      return {
        state: direct.state,
        needsReanchor: needsAgyStateReanchor(branch, direct.state.conversationId),
      };
    }
    return undefined;
  }

  // Location B: hidden conversation state marker sits below the last context-changing
  // entry of `branch` (typical when clicking the last visible assistant message in `/tree`).
  let anchorIndex = -1;
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index];
    if (isContextChangingEntry(entry)) {
      anchorIndex = index;
      break;
    }
    // Never walk past an explicit reset or incompatible conversation state marker.
    if (isConversationStateEntry(entry)) return undefined;
  }
  if (anchorIndex < 0) return undefined;
  const anchorId = getEntryId(branch[anchorIndex]);
  if (!anchorId) return undefined;

  const prefix = branch.slice(0, anchorIndex + 1);
  const candidates: Array<{ path: SessionEntry[]; markerId: string }> = [];
  const stack: Array<{ id: string; tail: SessionEntry[] }> = [{ id: anchorId, tail: [] }];
  const visited = new Set<string>([anchorId]);
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const child of childrenByParent.get(current.id) ?? []) {
      const childId = getEntryId(child);
      if (!childId || visited.has(childId)) continue;
      visited.add(childId);
      if (isContextChangingEntry(child)) continue;
      if (isConversationStateEntry(child)) {
        const parsed = parsePersistedAgyState(child.data);
        if (!parsed || parsed.kind === "reset") continue;
        candidates.push({ path: [...prefix, ...current.tail, child], markerId: childId });
        stack.push({ id: childId, tail: [...current.tail, child] });
        continue;
      }
      stack.push({ id: childId, tail: [...current.tail, child] });
    }
  }

  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const candidate = candidates[i];
    const matched = findCompatibleTipConversationWithIndex(
      candidate.path,
      cwd,
      toolMode,
      bridgeServer,
      (markerSessionId) => markerSessionId === sessionId,
    );
    if (!matched) continue;
    if (isUndiverged(candidate.path, candidate.markerId, matched.state.conversationId)) {
      return { state: matched.state, needsReanchor: true };
    }
  }

  return undefined;
}

/**
 * Find a mid-branch `agy` conversation fork point after `/tree` rewinds away
 * from the active tip (when `restorableTreeAgyConversation` returns `undefined`
 * because later turns exist on sibling or child branches).
 *
 * Requires `lastMessageId` (recorded by `agy >= 1.5.28` ACP updates) so the
 * caller can fork natively right after the target turn via `session/fork`
 * `_meta.jetbrains.air.fork.messageId`.
 */
export function forkableTreeAgyConversation(
  allEntries: readonly SessionEntry[],
  branch: readonly SessionEntry[],
  sessionId: string,
  cwd: string,
  toolMode: AgyToolMode = "native",
  bridgeServer?: string,
): (PersistedAgyConversation & { lastMessageId: string }) | undefined {
  if (branch.length === 0) return undefined;

  // Location A: compatible conversation state marker already lies at the tip of `branch`.
  const direct = findCompatibleTipConversationWithIndex(
    branch,
    cwd,
    toolMode,
    bridgeServer,
    (markerSessionId) => markerSessionId === sessionId,
  );
  if (direct?.state.lastMessageId) {
    return { ...direct.state, lastMessageId: direct.state.lastMessageId };
  }

  // Location B: hidden `pi-agy-conversation-state` marker sits directly below the last
  // context-changing entry of `branch` (typical when clicking a visible assistant message in `/tree`).
  let anchorIndex = -1;
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index];
    if (isContextChangingEntry(entry)) {
      anchorIndex = index;
      break;
    }
    if (isConversationStateEntry(entry)) return undefined;
  }
  if (anchorIndex < 0) return undefined;
  const anchorId = getEntryId(branch[anchorIndex]);
  if (!anchorId) return undefined;

  const childrenByParent = new Map<string, SessionEntry[]>();
  for (const entry of allEntries) {
    const parentId = getEntryParentId(entry);
    if (!parentId) continue;
    let children = childrenByParent.get(parentId);
    if (!children) {
      children = [];
      childrenByParent.set(parentId, children);
    }
    children.push(entry);
  }

  const prefix = branch.slice(0, anchorIndex + 1);
  const candidates: SessionEntry[][] = [];
  const stack: Array<{ id: string; tail: SessionEntry[] }> = [{ id: anchorId, tail: [] }];
  const visited = new Set<string>([anchorId]);
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const child of childrenByParent.get(current.id) ?? []) {
      const childId = getEntryId(child);
      if (!childId || visited.has(childId)) continue;
      visited.add(childId);
      if (isContextChangingEntry(child)) continue;
      if (isConversationStateEntry(child)) {
        const parsed = parsePersistedAgyState(child.data);
        if (!parsed || parsed.kind === "reset") continue;
        candidates.push([...prefix, ...current.tail, child]);
        stack.push({ id: childId, tail: [...current.tail, child] });
        continue;
      }
      stack.push({ id: childId, tail: [...current.tail, child] });
    }
  }

  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const matched = findCompatibleTipConversationWithIndex(
      candidates[i]!,
      cwd,
      toolMode,
      bridgeServer,
      (markerSessionId) => markerSessionId === sessionId,
    );
    if (matched?.state.lastMessageId) {
      return { ...matched.state, lastMessageId: matched.state.lastMessageId };
    }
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
