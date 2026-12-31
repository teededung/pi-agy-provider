// antigravity — use Google Antigravity (agy) models inside the pi coding
// agent via the agy stream-json RPC. pi stays the UI: model picker, portable
// sessions, and rendering; agy owns native context and runs the selected model with
// --dangerously-skip-permissions always enabled (headless agy turns
// auto-deny tools that would need a permission prompt otherwise).
//
// Commands:
//   /m              one-shot model consult: /m <opus|sonnet|neon|helium|carbon|hydrogen|orch>[1|2|3|4] <prompt>
//   /boost          toggle Boost multi-agent mode or run a task with orchestration
//   /teamwork       toggle Teamwork two-phase multi-agent mode or start a project
//   /grill-me       stress-test a plan or design via frontier-round interviews
//   /agy            show agy conversation and persistent-driver status
//   /agy-tools      toggle Pi tools on/off or show the current mode
//   /agy-config     configure pi-agy settings (driver mode, custom footer)
//   /agy-reset      drop the current agy conversation (next turn starts fresh)
//   /agy-models     re-discover models from `agy models` and re-register
//   /agy-login      authenticate Antigravity via ACP (`oauth-personal`, `oauth-business`, `gemini-api-key`, `agent-platform`)
//   /agy-agents     list configured custom agents
//   /agy-doctor     diagnose binary, models, driver, bridge, and local state
//   /agy-subagents  list subagent activity observed on the agy stream
//   /agy-usage      show Antigravity model quotas (weekly and 5-hour limits)
//   /agy-boost      alias for /boost
//   /agy-teamwork   alias for /teamwork
//   /grill          alias for /grill-me (also /agy-grill)
//   /consult        alias for /m
//   /clear          clear agy conversation and start a new Pi session
//   /rename         alias for /name (set session display name and sync to agy)

import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionUIContext,
  ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";
import {
  CompactionSummaryMessageComponent,
  getDocsPath,
  getExamplesPath,
  getReadmePath,
  keyText,
  ModelSelectorComponent,
  SessionSelectorComponent,
} from "@earendil-works/pi-coding-agent";
import {
  Box,
  Container,
  Marked,
  Spacer,
  stripTerminalSequences,
  Text,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { piConfigDir, readJson, writeJson } from "./lib/config.ts";
import {
  getAgyChildrenRegistry,
  installAgyDeathHooks,
  killAllAgyTrees,
  signalAgyTree,
  signalVerifiedAgyOrphans,
} from "./lib/agy-children.ts";
import {
  checkAgyBinary,
  checkAgyLoginStatus,
  formatAgyDoctorReport,
  isBelowRecommendedAgy,
  MIN_AGY_VERSION,
  RECOMMENDED_AGY_VERSION,
  runAgyCommand,
  runAgyLogoutCommand,
  supportsAgyUpdateSteps,
  type AgyDoctorRow,
  type AgyDoctorSection,
} from "./lib/agy-diagnostics.ts";
import {
  normalizeAgyDriverMode,
  resolveAgyDriverMode,
  type AgyDriverMode,
} from "./lib/agy-driver.ts";
import { parseAgyAgents, readAgyProcessProfile } from "./lib/agy-profile.ts";
import { createPiToolsAgent } from "./lib/pi-tools-agent.ts";
import { readAgyToolMode, resolveAgyToolModeCommand, type AgyToolMode } from "./lib/tool-mode.ts";
import {
  loadEffectiveAgyOrchestratorConfig,
  loadSavedAgyFooterMode,
  loadSavedAgyToolMode,
  saveAgyDriverMode,
  saveAgyFooterMode,
  saveAgyOrchestratorConfig,
  saveAgyToolMode,
} from "./lib/tool-mode-settings.ts";
import { removeMcpCacheEntry } from "./lib/mcp-cache.ts";
import { createPrivateMcpConfig } from "./lib/mcp-config.ts";
import { AgyPiBridge, selectBridgedTools, type PiToolInfo } from "./lib/bridge.ts";
import { createBridgeLifecycleManager } from "./lib/bridge-lifecycle.ts";
import {
  ACTIVATE_SKILL_TOOL_NAME,
  activateSkillDescription,
  activateSkillParameters,
  handleActivateSkill,
  piPrivateSkills,
  usableSkillCatalog,
  type SkillLite,
} from "./lib/skills.ts";
import {
  AGY_MODEL_INPUT_LIMITS,
  AGY_PI_SCHEDULING_CONTEXT_WINDOW,
  ALL_FALLBACK_MODELS,
  capabilitiesForModel,
  FALLBACK_MODELS,
  formatAgyConsultLabel,
  formatAgyOrchestratorBadge,
  formatConsultCompactionWarning,
  getAgyConsultCompletions,
  getOrchestratorRoleCatalog,
  isAgyModelHidden,
  isAgyOrchestratorModel,
  mergeAgyModels,
  modelCacheIsFresh,
  normalizeAgyOrchestratorConfig,
  parseAgyModels,
  pricingForModel,
  resolveAgyConsultSpec,
  resolveAgyModelEffort,
  resolveOrchestratorRoleModel,
  resolveOtherPiModelConsult,
  thinkingLevelMapForModel,
  type AgyModelInfo,
  type AgyOrchestratorConfig,
} from "./lib/models.ts";
import type { AgyActivity } from "./lib/reducer.ts";
import {
  formatAgyLiveRetryLine,
  type AgyRetryCountdownState,
} from "./lib/agy-thoughts.ts";
import {
  AGY_COMPACTION_ENTRY,
  AGY_STALL_ENTRY,
  agyContextTokens,
  detectAgyCompaction,
  formatAgyContextTokens,
  scopeCompactionPreparationToAgyCheckpoint,
  type AgyCompactionMarker,
  type AgyStallMarker,
} from "./lib/agy-compaction.ts";
import {
  createFooterContextMemo,
  readAgyFooterMode,
  renderFooterLines,
  resolveAgyFooterModeCommand,
  resolveBranchContextFootprint,
  type AgyFooterMode,
} from "./lib/footer.ts";
import {
  AGY_CONVERSATION_STATE_ENTRY,
  AGY_GOAL_STATE_ENTRY,
  agyConversationExists,
  forkableAgyConversation,
  forkableTreeAgyConversation,
  isSameBranchTipTreeNavigation,
  needsAgyStateReanchor,
  restorableAgyConversation,
  restorableAgyGoalState,
  restorableTreeAgyConversation,
  type PersistedAgyConversation,
  type PersistedAgyGoalState,
  type PersistedAgyReset,
} from "./lib/conversation-state.ts";
import {
  SessionTitleSyncGate,
  deleteAgyConversationsForSessionFile,
  deleteDisposableAgyConversation,
  deriveFallbackAgyConversationTitle,
  detachAgyConversationBridgeMetadata,
  formatAgyConversationTitle,
  readAgyConversationMetadata,
  readAgyConversationStepCount,
  renameAgyConversationsForSessionFile,
  resolveAgyConversationSequence,
  scheduleBackgroundPiToolsSweep,
  shouldApplyFallbackAgyTitle,
  syncAgyConversationTitle,
} from "./lib/conversation-metadata.ts";
import {
  clearAgyReloadHandoff,
  commitAgyReloadHandoff,
  computeReloadHandoffFingerprint,
  peekAgyReloadHandoff,
  stashAgyReloadHandoff,
} from "./lib/reload-handoff.ts";
import {
  formatAgyStorageHealthLines,
  formatAgyStorageOptimizeReport,
  inspectAgyStorageHealth,
  optimizeAgyStorage,
} from "./lib/storage-hygiene.ts";
import { AgyReplayStore, type RecordedAgyTool } from "./lib/replay.ts";
import {
  agyGroupLeadingDescendants,
  agyGroupSurvivors,
  agyTaskStopPids,
  findAgyTask,
  listAgyTasks,
  stopAgyTask,
  type AgyTask,
} from "./lib/tasks.ts";
import {
  AGY_BTW_INTERCEPT_EVENT,
  formatAgySubagents,
  formatAgySubagentsLivePreviewLines,
  isAgySubagentTool,
  reconcileAgySubagentRosterWithSwarm,
  shouldInterceptSubagentSteerInput,
  summarizeAgySubagentsWidget,
  syncAgySubagentRoster,
  trackAgySubagent,
  type AgyBtwInterceptPayload,
  type AgySubagentEntry,
} from "./lib/subagents.ts";
import { findAgyArtifact, listAgyArtifacts } from "./lib/artifacts.ts";
import {
  AgyAuthSignalTracker,
  resolveAgyIdleReleaseMs,
  touchAgyAuthEpoch,
  watchAgyAuthSignals,
} from "./lib/auth-watch.ts";
import { fetchAgyUsage, prewarmAgyUsage } from "./lib/usage.ts";
import {
  buildAgyRelayedInstructions,
  buildGoalContinuationPrompt,
  decideGoalSettlement,
  formatGoalElapsed,
  inspectGrillResponseMarker,
  MAX_GOAL_CONTINUATIONS,
  WRAPPER_TOOL_DESCRIPTION,
  WRAPPER_TOOL_NAME,
} from "./lib/prompt.ts";
import { wrapperToolActiveAfterModelSwitch } from "./lib/wrapper-activation.ts";
import { openAgyTasksPicker } from "./src/tasks-ui.ts";
import { openArtifact, openAgyArtifactsPicker } from "./src/artifacts-ui.ts";
import { openAgySubagentsPicker } from "./src/subagents-ui.ts";
import { openAgySwarmBoard } from "./src/swarm-ui.ts";
import { openAgyUsagePicker } from "./src/usage-ui.ts";
import {
  buildSwarmCoordinatorWakePrompt,
  findPendingSwarmCoordinatorWake,
  formatSwarmTextSummary,
  formatSwarmWidgetHint,
  readAgySwarmSnapshot,
  type AgySwarmSnapshot,
} from "./lib/swarm.ts";
import {
  agyToolLabel,
  cleanToolOutputLines,
  formatAgyCall,
  formatAgyStepsChecklistLines,
  hasOpenAgySteps,
  parseAgyStepsArg,
  summarizeAgyResult,
  type AgyStepItem,
} from "./lib/render.ts";
import {
  AGY_TOOL_SUMMARIES_ENTRY,
  ToolSummaryTracker,
  createSummaryToolRendererResolver,
} from "./lib/tool-summary.ts";
import { computeAgyToolDiff, isAgyEditTool, safeRenderDiff } from "./lib/diff.ts";
import {
  mapThinkingToEffort,
  streamAntigravity,
  type AgySettledTurnOutcome,
  type OneShotConsultOverride,
} from "./src/provider.ts";
import {
  AntigravityRuntime,
  createAntigravityRuntime,
  runAntigravity,
  type AntigravityRuntimeShape,
  type AntigravityStateSnapshot,
} from "./src/runtime.ts";

/** Compute dynamically so Pi 1.7.0+ `--agent-dir` / `PI_CODING_AGENT_DIR` always takes effect. */
export function modelCacheFile(): string {
  return path.join(piConfigDir("antigravity"), "model-list.json");
}
const DISCOVERY_TIMEOUT_MS = 15_000;

function statusOneLine(value: string, maxLength = 160): string {
  return stripTerminalSequences(value)
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

// --- Pi-tool bridge ---------------------------------------------------------

const BRIDGE_ENABLED = process.env.PI_ANTIGRAVITY_PI_TOOL_BRIDGE !== "0";

async function execAgy(args: string[], timeoutMs = DISCOVERY_TIMEOUT_MS): Promise<string> {
  return (await runAgyCommand(args, { timeoutMs })).stdout;
}

interface ModelCache {
  fetchedAt?: number;
  source?: "live" | "fallback";
  models: AgyModelInfo[];
}

/** Pi 1.9.0+ adds optional `label`, `rank`, and `inputLimits` on ProviderModelConfig. */
export type AgyProviderModelConfig = ProviderModelConfig & {
  label?: string;
  rank?: number;
};

/**
 * Determine whether the active Pi model is authenticated via a subscription
 * plan (e.g. `google-ai-ultra`, `openai-codex`, `anthropic` OAuth, `kimi-coding`),
 * mirroring Pi's built-in footer `(sub)` badge detection.
 */
export function isModelUsingSubscription(
  model: { provider: string } | undefined,
  modelRegistry: { isUsingOAuth?: (model: any) => boolean } | undefined,
): boolean {
  if (!model) return false;
  if (model.provider === "kimi-coding") return true;
  try {
    return Boolean(modelRegistry?.isUsingOAuth?.(model));
  } catch {
    return false;
  }
}

/**
 * Default rates (USD per Mtok) feed pi's native cost calculation. Per-model
 * overrides belong in pi's own ~/.pi/agent/models.json under
 * providers.antigravity.modelOverrides — pi applies them over registered models.
 */
export function toProviderModel(model: AgyModelInfo): AgyProviderModelConfig {
  const capabilities = capabilitiesForModel(model.id);
  const thinkingLevelMap = thinkingLevelMapForModel(model);
  const orchestrator = isAgyOrchestratorModel(model.id);
  const reasoning = !orchestrator || model.supportedEfforts.length > 0;
  return {
    id: model.id,
    name: model.name,
    // Keep direct models at default rank (0) so cross-provider search never penalizes them;
    // label and rank orchestrator variants (1) so fuzzy `--model neon` / `--model gemini` prefers direct models.
    ...(orchestrator ? { label: "orchestrator", rank: 1 } : {}),
    reasoning,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    input: ["text", "image"],
    inputLimits: AGY_MODEL_INPUT_LIMITS,
    cost: pricingForModel(model.id),
    contextWindow: capabilities.contextWindow,
    maxTokens: capabilities.maxTokens,
  };
}

/** Collapse effort variants, dedupe, and filter hidden models (also heals pre-0.2.0 caches). */
function normalizeModels(models: AgyModelInfo[]): AgyModelInfo[] {
  return mergeAgyModels(models)
    .filter((model) => !isAgyModelHidden(model.id))
    .map((model) => {
      if (model.supportedEfforts.length > 0) return model;
      const fallback = ALL_FALLBACK_MODELS.find((candidate) => candidate.id === model.id);
      return fallback?.supportedEfforts.length
        ? {
            ...model,
            supportedEfforts: [...fallback.supportedEfforts],
            defaultEffort: fallback.defaultEffort,
          }
        : model;
    });
}

async function listAgyModels(): Promise<AgyModelInfo[]> {
  try {
    return parseAgyModels(await execAgy(["models"]));
  } catch {
    return [];
  }
}

function getInitialModelCache(): ModelCache {
  const cached = readJson<ModelCache | null>(modelCacheFile(), null);
  if (cached?.models?.length && modelCacheIsFresh(cached)) {
    return { ...cached, models: normalizeModels(cached.models) };
  }
  // An expired or missing cache may have been written by an older extension
  // (e.g. a fallback catalog that predates newer models), so never register
  // stale disk state at startup: use the catalog baked into this build and
  // let the startup refresh pull the live list.
  return {
    fetchedAt: 0,
    source: "fallback",
    models: FALLBACK_MODELS,
  };
}

async function discoverModels(
  refresh = false,
  acpFallbackModels?: AgyModelInfo[],
): Promise<ModelCache> {
  const cacheFile = modelCacheFile();
  if (!refresh) {
    const cached = readJson<ModelCache | null>(cacheFile, null);
    if (cached?.models?.length && modelCacheIsFresh(cached)) {
      return { ...cached, models: normalizeModels(cached.models) };
    }
  }
  const live = await listAgyModels();
  const combinedLive =
    live.length > 0 && acpFallbackModels?.length
      ? mergeAgyModels([
          ...live,
          ...acpFallbackModels.filter(
            (model) =>
              !live.some((entry) => entry.id === model.id && entry.supportedEfforts.length > 0),
          ),
        ])
      : live.length > 0
        ? live
        : (acpFallbackModels ?? []);
  const cache: ModelCache = combinedLive.length
    ? { fetchedAt: Date.now(), source: "live", models: normalizeModels(combinedLive) }
    : { fetchedAt: Date.now(), source: "fallback", models: FALLBACK_MODELS };
  try {
    writeJson(cacheFile, cache);
  } catch {
    // Cache is best-effort; discovery still returns.
  }
  return cache;
}

const MARKED_BR_PATCH_SYMBOL = Symbol.for("pi-agy.marked-br-patch");

/**
 * Normalize inline `<br>`, `<br/>`, and `<br />` HTML tags into Marked `br`
 * tokens on the shared `@earendil-works/pi-tui` Marked Tokenizer prototype so
 * multi-line Markdown table cells render as real line breaks.
 */
function installMarkedBrTagPatch(): void {
  try {
    const marked = new Marked({ gfm: true }) as unknown as {
      Tokenizer?: { prototype?: { tag?: (src: string) => any; [MARKED_BR_PATCH_SYMBOL]?: boolean } };
    };
    const proto = marked.Tokenizer?.prototype;
    if (!proto || typeof proto.tag !== "function" || proto[MARKED_BR_PATCH_SYMBOL]) return;
    const origTag = proto.tag;
    proto.tag = function patchedTag(this: unknown, src: string) {
      const tok = origTag.call(this, src);
      if (tok && tok.type === "html" && typeof tok.raw === "string" && /^<br\s*\/?>$/i.test(tok.raw.trim())) {
        return { type: "br", raw: tok.raw };
      }
      return tok;
    };
    proto[MARKED_BR_PATCH_SYMBOL] = true;
  } catch {
    // Best-effort patch for pi-tui Marked inline tokenizer.
  }
}

installMarkedBrTagPatch();

const SESSION_SELECTOR_DELETE_PATCH_SYMBOL = Symbol.for("pi-agy.session-selector-delete-patch");
const SESSION_SELECTOR_RENAME_PATCH_SYMBOL = Symbol.for("pi-agy.session-selector-rename-patch");
const sessionSelectorRenameListeners = new Set<
  (sessionPath: string, nextName: string) => Promise<void> | void
>();

/**
 * Patch Pi's interactive `/resume` (`SessionSelectorComponent`) so:
 * - pressing `Ctrl+D` to delete a Pi session `.jsonl` file also deletes all
 *   linked Antigravity (`agy`) conversations before the `.jsonl` is moved to
 *   trash or unlinked (matching `/nix quit` and `/session-cleanup`), and
 * - pressing `Ctrl+R` to rename a Pi session `.jsonl` file also syncs the new
 *   title to all linked Antigravity (`agy`) conversations immediately.
 */
export function installSessionSelectorDeletePatch(
  SelectorClass: unknown = SessionSelectorComponent,
  cleanupSessionFile: (sessionPath: string) => Promise<unknown> = deleteAgyConversationsForSessionFile,
  renameSessionFile: (
    sessionPath: string,
    nextName: string,
  ) => Promise<unknown> = async (sessionPath, nextName) => {
    await renameAgyConversationsForSessionFile(sessionPath, nextName);
    for (const listener of sessionSelectorRenameListeners) {
      try {
        await listener(sessionPath, nextName);
      } catch {
        // Best-effort active session sync.
      }
    }
  },
): void {
  try {
    const proto = (SelectorClass as { prototype?: Record<string | symbol, unknown> })?.prototype;
    if (!proto || proto[SESSION_SELECTOR_DELETE_PATCH_SYMBOL]) return;
    const origCancelLoads = proto.cancelLoads;
    const origHandleInput = proto.handleInput;
    if (typeof origCancelLoads !== "function" && typeof origHandleInput !== "function") return;

    const wrapSessionSelectorInstance = (instance: unknown): void => {
      const selector = instance as {
        sessionList?: Record<string | symbol, unknown>;
        renameSession?: (sessionPath: string, nextName: string) => Promise<unknown>;
        [SESSION_SELECTOR_RENAME_PATCH_SYMBOL]?: boolean;
      };
      const list = selector?.sessionList;
      if (list && !list[SESSION_SELECTOR_DELETE_PATCH_SYMBOL]) {
        const origOnDelete = list.onDeleteSession;
        if (typeof origOnDelete === "function") {
          list.onDeleteSession = async (sessionPath: string) => {
            try {
              await cleanupSessionFile(sessionPath);
            } catch {
              // Best-effort cleanup before Pi removes the session file.
            }
            return await (origOnDelete as (p: string) => Promise<unknown>).call(list, sessionPath);
          };
          list[SESSION_SELECTOR_DELETE_PATCH_SYMBOL] = true;
        }
      }
      if (
        selector &&
        !selector[SESSION_SELECTOR_RENAME_PATCH_SYMBOL] &&
        typeof selector.renameSession === "function"
      ) {
        const origRename = selector.renameSession;
        selector.renameSession = async (sessionPath: string, nextName: string) => {
          const result = await origRename.call(selector, sessionPath, nextName);
          try {
            await renameSessionFile(sessionPath, nextName);
          } catch {
            // Best-effort title sync after Pi renames the session file.
          }
          return result;
        };
        selector[SESSION_SELECTOR_RENAME_PATCH_SYMBOL] = true;
      }
    };

    if (typeof origCancelLoads === "function") {
      proto.cancelLoads = function patchedCancelLoads(this: unknown, ...args: unknown[]) {
        wrapSessionSelectorInstance(this);
        return origCancelLoads.apply(this, args);
      };
    }
    if (typeof origHandleInput === "function") {
      proto.handleInput = function patchedHandleInput(this: unknown, ...args: unknown[]) {
        wrapSessionSelectorInstance(this);
        return origHandleInput.apply(this, args);
      };
    }
    proto[SESSION_SELECTOR_DELETE_PATCH_SYMBOL] = true;
  } catch {
    // Best-effort patch for interactive `/resume` selector.
  }
}

installSessionSelectorDeletePatch();

const MODEL_SELECTOR_PATCH_SYMBOL = Symbol.for("pi-agy.model-selector-selection-patch");
const MODEL_SELECTOR_INITIAL_LOAD_SYMBOL = Symbol.for("pi-agy.model-selector-initial-load");
const MODEL_SELECTOR_PENDING_SELECTION_SYMBOL = Symbol.for(
  "pi-agy.model-selector-pending-selection",
);

/**
 * Patch Pi's interactive `/model` (`ModelSelectorComponent`) on older Pi versions
 * (< 1.5.1, where `filterModels(query)` had no `preferredModel` parameter) so
 * background `refreshModels()` preserves the user's highlighted item.
 * Pi 1.5.1+ / 1.6.0+ handles this natively via `filterModels(query, preferredModel)`.
 */
export function installModelSelectorSelectionPatch(
  SelectorClass: unknown = ModelSelectorComponent,
): void {
  try {
    const proto = (SelectorClass as { prototype?: Record<string | symbol, unknown> })?.prototype;
    if (!proto || proto[MODEL_SELECTOR_PATCH_SYMBOL]) return;
    const origLoadModelsFromSnapshot = proto.loadModelsFromSnapshot;
    const origFilterModels = proto.filterModels;
    if (typeof origLoadModelsFromSnapshot !== "function" || typeof origFilterModels !== "function") {
      return;
    }
    // Pi 1.5.1+ passes `preferredModel` to `filterModels(query, preferredModel)` and preserves
    // selection natively (and in Pi 1.6.0 #12245 resets to top match if the model disappears
    // under a search query). Skip patching so we do not double-render or override Pi's logic.
    if (origFilterModels.length >= 2) {
      proto[MODEL_SELECTOR_PATCH_SYMBOL] = true;
      return;
    }

    type SelectorInstance = {
      filteredModels?: Array<{ provider?: string; id?: string }>;
      selectedIndex?: number;
      updateList?: () => void;
      [MODEL_SELECTOR_INITIAL_LOAD_SYMBOL]?: boolean;
      [MODEL_SELECTOR_PENDING_SELECTION_SYMBOL]?: {
        index: number;
        provider?: string;
        id?: string;
      };
    };

    proto.loadModelsFromSnapshot = function patchedLoadModelsFromSnapshot(
      this: SelectorInstance,
      ...args: unknown[]
    ) {
      if (this[MODEL_SELECTOR_INITIAL_LOAD_SYMBOL]) {
        const index = typeof this.selectedIndex === "number" ? this.selectedIndex : 0;
        const currentItem = Array.isArray(this.filteredModels)
          ? this.filteredModels[index]
          : undefined;
        this[MODEL_SELECTOR_PENDING_SELECTION_SYMBOL] = {
          index,
          provider: currentItem?.provider,
          id: currentItem?.id,
        };
      } else {
        this[MODEL_SELECTOR_INITIAL_LOAD_SYMBOL] = true;
      }
      return origLoadModelsFromSnapshot.apply(this, args);
    };

    proto.filterModels = function patchedFilterModels(
      this: SelectorInstance,
      ...args: unknown[]
    ) {
      const result = origFilterModels.apply(this, args);
      const pending = this[MODEL_SELECTOR_PENDING_SELECTION_SYMBOL];
      if (pending) {
        delete this[MODEL_SELECTOR_PENDING_SELECTION_SYMBOL];
        const list = Array.isArray(this.filteredModels) ? this.filteredModels : [];
        if (list.length > 0) {
          const matchedIndex =
            pending.provider && pending.id
              ? list.findIndex(
                  (item) => item.provider === pending.provider && item.id === pending.id,
                )
              : -1;
          this.selectedIndex =
            matchedIndex >= 0
              ? matchedIndex
              : Math.min(Math.max(0, pending.index), list.length - 1);
          this.updateList?.();
        }
      }
      return result;
    };

    proto[MODEL_SELECTOR_PATCH_SYMBOL] = true;
  } catch {
    // Best-effort patch for interactive `/model` selector.
  }
}

installModelSelectorSelectionPatch();

/**
 * Top-level constructors for long-lived resources preserved across `/reload`.
 * Keeping these factories outside `antigravityExtension(pi)` prevents V8's
 * shared closure context from pinning the first extension instance's `pi`
 * handle in memory across reloads.
 */
function createReloadableRuntime(liveActivitySink: { current: (activity: AgyActivity) => void }) {
  return createAntigravityRuntime(undefined, {
    onLiveActivity: (activity) => liveActivitySink.current(activity),
  });
}

function createReloadableBridgeManager(
  bridge: AgyPiBridge,
  bridgeToken: string,
  enabled: boolean,
  mcpConfig: ReturnType<typeof createPrivateMcpConfig>,
  notifyWarningSink: { current: (message: string) => void },
) {
  return createBridgeLifecycleManager({
    bridge,
    bridgeToken,
    enabled,
    writeMcpConfig: async (_serverName, url, token) => mcpConfig.write(url, token),
    removeMcpConfig: async () => mcpConfig.remove(),
    evictMcpCache: removeMcpCacheEntry,
    notifyWarning: (message) => notifyWarningSink.current(message),
  });
}

function createHandoffSyncExitCleanup(
  mcpConfig: ReturnType<typeof createPrivateMcpConfig>,
  piToolsAgent: ReturnType<typeof createPiToolsAgent>,
  conversationId: string | undefined,
): () => void {
  return () => {
    if (conversationId) {
      detachAgyConversationBridgeMetadata(conversationId, undefined, { busyTimeoutMs: 150 });
    }
    piToolsAgent.removeSync();
    mcpConfig.removeSync();
  };
}

function createHandoffDispose(
  runtime: ReturnType<typeof createAntigravityRuntime>,
  service: AntigravityRuntimeShape,
  bridgeManager: ReturnType<typeof createBridgeLifecycleManager>,
  piToolsAgent: ReturnType<typeof createPiToolsAgent>,
  conversationId: string | undefined,
): () => Promise<void> {
  return async () => {
    try {
      await runAntigravity(runtime, service.close);
    } catch {
      // Already closed.
    }
    if (conversationId) {
      detachAgyConversationBridgeMetadata(conversationId, undefined, { busyTimeoutMs: 250 });
    }
    try {
      await bridgeManager.teardown();
    } catch {
      // Best-effort bridge teardown
    } finally {
      await piToolsAgent.remove().catch(() => {});
    }
    try {
      await runtime.dispose();
    } catch {
      // Disposed gracefully
    }
  };
}

export default function antigravityExtension(pi: ExtensionAPI): void {
  pi.registerFlag("agy-tools", {
    description: "Antigravity tool mode: native or pi (execute work through Pi tools)",
    type: "string",
  });
  pi.registerFlag("agy-footer", {
    description: "Antigravity 2-row custom footer: on or off (default: on)",
    type: "string",
  });
  // Flags are not populated while the extension factory runs.
  let toolMode: AgyToolMode | undefined;
  const getToolMode = () =>
    (toolMode ??= readAgyToolMode(pi.getFlag("agy-tools"), process.env, loadSavedAgyToolMode()));
  let switchingToolMode = false;
  let footerMode: AgyFooterMode | undefined;
  const getFooterMode = (): AgyFooterMode => {
    if (footerMode) return footerMode;
    try {
      footerMode = readAgyFooterMode(
        pi.getFlag("agy-footer"),
        process.env,
        loadSavedAgyFooterMode(),
      );
    } catch {
      footerMode = "on";
    }
    return footerMode;
  };

  installMarkedBrTagPatch();
  installSessionSelectorDeletePatch();
  installModelSelectorSelectionPatch();
  installAgyDeathHooks();
  // Do NOT call getToolMode() here: Pi populates CLI flags (`--agy-tools`)
  // after the extension factory runs. Tool/driver/auth compatibility of any
  // warm reload handoff is validated in `session_start`.
  const reloadFingerprint = computeReloadHandoffFingerprint();
  const { adopted: adoptedReload } = peekAgyReloadHandoff(reloadFingerprint);
  let pendingReloadCompatibility = adoptedReload
    ? {
        toolMode: adoptedReload.toolMode,
        driverMode: adoptedReload.driverMode,
        bridgeEnabled: adoptedReload.bridgeEnabled,
      }
    : undefined;

  const toolSummaries = new ToolSummaryTracker();
  const persistToolSummaries = (): void => {
    const dirty = toolSummaries.flushDirty();
    if (!dirty) return;
    try {
      pi.appendEntry(AGY_TOOL_SUMMARIES_ENTRY, { version: 1, summaries: dirty });
    } catch {
      // Session may be stale or read-only.
    }
  };
  const mcpConfig = adoptedReload?.mcpConfig ?? createPrivateMcpConfig();
  const bridge = adoptedReload?.bridge ?? new AgyPiBridge(mcpConfig.serverName);
  const bridgeToken = adoptedReload?.bridgeToken ?? randomUUID();
  const piToolsAgent =
    adoptedReload?.piToolsAgent ??
    createPiToolsAgent(
      path.join(mcpConfig.directory, ".agents", "agents"),
      path.join(mcpConfig.directory, "acp-agent", ".agents", "agents"),
    );
  const liveActivitySink = adoptedReload?.liveActivitySink ?? {
    current: (_activity: AgyActivity) => {},
  };
  liveActivitySink.current = (activity: AgyActivity) => {
    noteObservedStepFromActivity(activity);
    if (activity.type === "tool_start" || activity.type === "tool_summary") {
      toolSummaries.recordToolStart(activity, mcpConfig.serverName);
      persistToolSummaries();
    }
  };
  const notifyWarningSink = adoptedReload?.notifyWarningSink ?? {
    current: (_message: string) => {},
  };
  const runtime = adoptedReload?.runtime ?? createReloadableRuntime(liveActivitySink);
  const service = adoptedReload?.service ?? runtime.runSync(AntigravityRuntime);
  const replay = new AgyReplayStore();
  let currentCache = getInitialModelCache();
  let observedContextTokens: number | undefined;
  let observedNativeSteps: number | undefined = adoptedReload?.observedNativeSteps;
  let persistedConversationKey: string | undefined;

  function refreshObservedNativeSteps(conversationId: string | undefined): void {
    observedNativeSteps = conversationId ? readAgyConversationStepCount(conversationId) : undefined;
  }

  function noteObservedStepFromActivity(activity: AgyActivity): void {
    if (
      activity.type !== "tool_start" &&
      activity.type !== "tool_summary" &&
      activity.type !== "tool_done" &&
      activity.type !== "tool_error"
    ) {
      return;
    }
    if (typeof activity.stepId !== "number" || !Number.isSafeInteger(activity.stepId) || activity.stepId < 0) {
      return;
    }
    if ("conversationId" in activity && activity.conversationId && trackedConversationId && activity.conversationId !== trackedConversationId) {
      return;
    }
    const nextSteps = activity.stepId + 1;
    if (nextSteps > (observedNativeSteps ?? 0)) {
      observedNativeSteps = nextSteps;
      requestFooterRender?.();
    }
  }
  // Live subagent roster, folded from stream activities since the last
  // conversation reset/restore. In-memory only: agy's own conversation
  // database remains the durable record.
  const subagentRoster = new Map<string, AgySubagentEntry>();
  let selectedModelKey: string | undefined;
  let sessionBoostMode = false;
  let oneShotBoost = false;
  let sessionTeamworkMode = false;
  let oneShotTeamwork = false;
  let sessionGrillMode = false;
  let oneShotGrill = false;
  let sessionSwarmMode = false;
  let oneShotSwarm = false;
  const lastSwarmWakeSeqBySwarm = new Map<string, number>();
  let teamworkLaunchedThisTurn = false;
  let subagentSpawnedThisTurn = false;
  let lastSettledSpawnedSubagent = false;
  let lastSettledOutcome: AgySettledTurnOutcome | undefined;
  let agyWorkingUiMode: "idle" | "compacting" | "retrying" = "idle";
  let activeRetryCountdown: AgyRetryCountdownState | undefined;
  let retryCountdownTimer: NodeJS.Timeout | undefined;
  let lastRenderedRetryWorkingMsg: string | undefined;

  interface ActiveGoalState {
    request: string;
    startedAt: number;
    continuations: number;
    boost?: boolean;
    paused?: boolean;
  }
  let activeGoal: ActiveGoalState | undefined;
  let persistedGoalKey: string | undefined;

  const persistGoalState = (ctx?: ExtensionContext): void => {
    const targetCtx = ctx ?? activeSessionCtx;
    if (!targetCtx) return;
    const probe = probeCtx(() => targetCtx.sessionManager.getSessionId());
    if (probe.stale || !probe.value) return;
    const payload: PersistedAgyGoalState = activeGoal
      ? {
          version: 1,
          kind: "active",
          sessionId: probe.value,
          request: activeGoal.request,
          startedAt: activeGoal.startedAt,
          continuations: activeGoal.continuations,
          ...(activeGoal.boost ? { boost: true } : {}),
          ...(activeGoal.paused ? { paused: true } : {}),
        }
      : {
          version: 1,
          kind: "inactive",
          sessionId: probe.value,
        };
    const nextKey = JSON.stringify(payload);
    if (nextKey === persistedGoalKey) return;
    if (!activeGoal && persistedGoalKey === undefined) return;
    try {
      pi.appendEntry(AGY_GOAL_STATE_ENTRY, payload);
      persistedGoalKey = nextKey;
    } catch {
      // Session may be stale or read-only.
    }
  };

  interface ActiveOneShotConsult extends OneShotConsultOverride {
    restoreModel?: NonNullable<ExtensionContext["model"]>;
    restoreThinkingLevel?: ReturnType<ExtensionAPI["getThinkingLevel"]>;
  }
  let oneShotConsult: ActiveOneShotConsult | undefined;
  let lastConsultUsed: OneShotConsultOverride | undefined;

  const AGY_CONSULT_ENTRY = "antigravity-consult";
  interface AgyConsultMarker {
    version: 1;
    modelId: string;
    modelName?: string;
    effort?: OneShotConsultOverride["effort"];
    completedAt: string;
  }

  const isBoostActive = (): boolean =>
    sessionBoostMode || oneShotBoost || Boolean(activeGoal?.boost);
  const isTeamworkActive = (): boolean => sessionTeamworkMode || oneShotTeamwork;
  const isGrillActive = (): boolean => sessionGrillMode || oneShotGrill;
  const isSwarmActive = (): boolean => sessionSwarmMode || oneShotSwarm;
  const isGoalActive = (): boolean => Boolean(activeGoal);
  const getOneShotConsult = (): OneShotConsultOverride | undefined => oneShotConsult;

  const updateOrchestrationStatus = (ui?: ExtensionContext["ui"]): void => {
    if (!ui) return;
    try {
      const providerProbe = activeSessionCtx
        ? probeCtx(() => activeSessionCtx?.model?.provider)
        : undefined;
      const showAgyBadges =
        !providerProbe || (!providerProbe.stale && providerProbe.value === "antigravity");
      if (!showAgyBadges) {
        ui.setStatus("agy-boost", undefined);
        ui.setStatus("agy-teamwork", undefined);
        ui.setStatus("agy-grill", undefined);
        ui.setStatus("agy-swarm", undefined);
        ui.setStatus("agy-goal", undefined);
        return;
      }
      ui.setStatus(
        "agy-boost",
        isBoostActive() ? ui.theme.fg("accent", "[boost]\u00A0") : undefined,
      );
      ui.setStatus(
        "agy-teamwork",
        isTeamworkActive() ? ui.theme.fg("accent", "[teamwork]\u00A0") : undefined,
      );
      ui.setStatus(
        "agy-grill",
        isGrillActive() ? ui.theme.fg("accent", "[grill]\u00A0") : undefined,
      );
      ui.setStatus(
        "agy-swarm",
        isSwarmActive() ? ui.theme.fg("accent", "[swarm]\u00A0") : undefined,
      );
      const goalBadge = activeGoal
        ? activeGoal.paused
          ? activeGoal.continuations > 0
            ? `[goal #${activeGoal.continuations} · paused]\u00A0`
            : "[goal · paused]\u00A0"
          : activeGoal.continuations > 0
            ? `[goal #${activeGoal.continuations}]\u00A0`
            : "[goal]\u00A0"
        : undefined;
      ui.setStatus(
        "agy-goal",
        goalBadge ? ui.theme.fg("accent", goalBadge) : undefined,
      );
    } catch {
      // UI may be unavailable (e.g. non-interactive modes).
    }
  };

  const updateConsultStatus = (ui?: ExtensionContext["ui"]): void => {
    if (!ui) return;
    try {
      const activeConsult = oneShotConsult ?? lastConsultUsed;
      if (activeConsult) {
        const effortSuffix = activeConsult.effort ? ` · ${activeConsult.effort}` : "";
        ui.setStatus(
          "agy-consult",
          ui.theme.fg("accent", `[consult: ${activeConsult.modelId}${effortSuffix}]\u00A0`),
        );
      } else {
        ui.setStatus("agy-consult", undefined);
      }
    } catch {
      // UI may be unavailable (e.g. non-interactive modes).
    }
  };

  pi.registerEntryRenderer(AGY_COMPACTION_ENTRY, (entry, options, theme) => {
    const marker = entry.data as AgyCompactionMarker | undefined;
    if (!marker) return undefined;
    const beforeTokens =
      typeof marker.beforeTokens === "number" && Number.isFinite(marker.beforeTokens)
        ? Math.max(0, Math.round(marker.beforeTokens))
        : 0;
    if (typeof marker.summary === "string" && marker.summary.trim().length > 0) {
      const comp = new CompactionSummaryMessageComponent({
        role: "compactionSummary",
        summary: marker.summary,
        tokensBefore: beforeTokens,
        timestamp: Date.parse(marker.detectedAt) || Date.now(),
      });
      comp.setExpanded(options.expanded);
      return comp;
    }
    const afterTokens =
      typeof marker.afterTokens === "number" &&
      Number.isFinite(marker.afterTokens) &&
      marker.afterTokens > 0
        ? Math.round(marker.afterTokens)
        : undefined;
    const detail =
      beforeTokens > 0 && afterTokens !== undefined
        ? `Compacted from ${beforeTokens.toLocaleString()} → ${afterTokens.toLocaleString()} tokens`
        : beforeTokens > 0
          ? `Compacted from ${beforeTokens.toLocaleString()} tokens`
          : "Compacted context";
    const box = new Box(1, 1, (t) => theme.bg("customMessageBg", t));
    const content = new Container();
    content.addChild(new Text(theme.fg("customMessageLabel", "\x1b[1m[compaction]\x1b[22m"), 0, 0));
    content.addChild(new Spacer(1));
    content.addChild(new Text(theme.fg("customMessageText", detail), 0, 0));
    box.addChild(content);
    return box;
  });

  pi.registerEntryRenderer(AGY_STALL_ENTRY, (entry, _options, theme) => {
    const marker = entry.data as AgyStallMarker | undefined;
    if (!marker?.summary) return undefined;
    return new Text(theme.italic(theme.fg("thinkingText", marker.summary)), 1, 0);
  });

  pi.registerEntryRenderer(AGY_CONSULT_ENTRY, (entry, _options, theme) => {
    const marker = entry.data as AgyConsultMarker | undefined;
    if (!marker?.modelId) return undefined;
    const modelLabel = marker.modelName || marker.modelId;
    const effortPart = marker.effort ? ` (${marker.effort})` : "";
    const label = `Consulted ${modelLabel}${effortPart}`;
    return new Text(theme.italic(theme.fg("thinkingText", label)), 1, 0);
  });

  pi.registerMarkdownTransformer((markdown, context) => {
    if (context.messageType !== "user") return markdown;
    return markdown.replace(/\n(Consulted [^\n]+)$/, (_match, label: string) => {
      const probedTheme = activeSessionCtx
        ? probeCtx(() => activeSessionCtx?.ui?.theme)
        : undefined;
      if (probedTheme && !probedTheme.stale && probedTheme.value) {
        return `\n\x1b[3m${probedTheme.value.fg("thinkingText", label)}\x1b[23m`;
      }
      return `\n\x1b[3m\x1b[90m${label}\x1b[39m\x1b[23m`;
    });
  });

  const conversationStateKey = (state: {
    conversationId: string;
    modelId: string;
    turns: number;
    lastMessageId?: string;
  }): string => `${state.conversationId}:${state.modelId}:${state.turns}:${state.lastMessageId ?? ""}`;

  /**
   * Every session-bound getter on a stale ctx throws once pi invalidates the
   * extension runner (dispose/newSession/fork/switchSession/reload), and
   * events dispatched around the swap — e.g. agent_settled landing after a
   * /new or a shutdown — still reach our handlers. Probe first; a dead session
   * has nothing to persist into and no widget to update.
   */
  function probeCtx<T>(read: () => T): { stale: true } | { stale: false; value: T } {
    try {
      return { stale: false, value: read() };
    } catch {
      return { stale: true };
    }
  }

  let activeSessionCtx: ExtensionContext | undefined;
  const titleSyncGate = new SessionTitleSyncGate();
  titleSyncGate.restore(adoptedReload?.titleSyncSnapshot);
  let trackedConversationId: string | undefined = adoptedReload?.trackedConversationId;
  let requestFooterRender: (() => void) | undefined;
  let invalidateFooter: (() => void) | undefined;
  let agyFooterInstalled = false;

  function uninstallAgyFooter(ctx: ExtensionContext): void {
    probeCtx(() => {
      if (!ctx.hasUI || typeof ctx.ui.setFooter !== "function") return;
      if (agyFooterInstalled) {
        ctx.ui.setFooter(undefined);
      }
      agyFooterInstalled = false;
      requestFooterRender = undefined;
      invalidateFooter = undefined;
    });
  }

  const footerContextMemo = createFooterContextMemo();

  function installAgyFooter(ctx: ExtensionContext): void {
    if (getFooterMode() === "off") return;
    probeCtx(() => {
      if (!ctx.hasUI || typeof ctx.ui.setFooter !== "function") return;

      ctx.ui.setFooter((tui, theme, footerData) => {
        agyFooterInstalled = true;
        requestFooterRender = () => tui.requestRender();
        invalidateFooter = () => {
          footerContextMemo.invalidate();
        };
        const unsubBranch = footerData.onBranchChange(() => {
          footerContextMemo.invalidate();
          tui.requestRender();
        });
        return {
          dispose() {
            unsubBranch();
            agyFooterInstalled = false;
            if (requestFooterRender) requestFooterRender = undefined;
            if (invalidateFooter) invalidateFooter = undefined;
          },
          invalidate() {
            footerContextMemo.invalidate();
          },
          render(width: number): string[] {
            const state = probeCtx(() => {
              const liveCtx = activeSessionCtx ?? ctx;
              const sm = liveCtx.sessionManager as {
                getSessionId(): string;
                getLeafId?(): string | null;
                getEntryCount?(): number;
                getEntries?(): unknown[];
                getBranch(): unknown[];
                getCwd?(): string;
                getSessionName?(): string | undefined;
              };
              const model = liveCtx.model ?? ctx.model;
              const usingSubscription = isModelUsingSubscription(
                model,
                liveCtx.modelRegistry ?? ctx.modelRegistry,
              );
              const memoized = footerContextMemo.read({
                sessionId: sm.getSessionId(),
                leafId: sm.getLeafId?.() ?? "",
                entryCount: sm.getEntryCount?.(),
                getBranch: () => sm.getBranch(),
                getEntries: sm.getEntries ? () => sm.getEntries!() : undefined,
                model,
                observedAgyContextTokens: observedContextTokens,
                getContextUsage: () => liveCtx.getContextUsage?.(),
              });
              return {
                cwd: sm.getCwd?.() ?? liveCtx.cwd,
                sessionName: readCachedSessionName(sm),
                model,
                usingSubscription,
                thinkingLevel: pi.getThinkingLevel?.() ?? "off",
                snapshot: memoized.snapshot,
                footprint: memoized.footprint,
                contextUsage: memoized.contextUsage,
              };
            });
            if (state.stale) return [];
            const {
              cwd,
              sessionName,
              model,
              usingSubscription,
              thinkingLevel,
              snapshot,
              footprint,
              contextUsage,
            } = state.value;
            const postCompactionEstimatedTokens =
              typeof contextUsage?.tokens === "number" &&
              Number.isFinite(contextUsage.tokens) &&
              contextUsage.tokens > 0
                ? contextUsage.tokens
                : undefined;
            const effectiveAgyTokens =
              model?.provider === "antigravity"
                ? (observedContextTokens ??
                  footprint.agyTokens ??
                  (footprint.awaitingPostCompactionTurn
                    ? postCompactionEstimatedTokens
                    : undefined))
                : footprint.nonAgyFallbackTokens;
            const orchState =
              model?.provider === "antigravity" && isAgyOrchestratorModel(model?.id)
                ? getOrchestratorState()
                : undefined;
            return renderFooterLines({
              width,
              cwd,
              gitBranch: footerData.getGitBranch(),
              sessionName,
              provider: model?.provider,
              modelId: model?.id,
              reasoning: model?.reasoning,
              thinkingLevel,
              orchestratorBadge: formatAgyOrchestratorBadge(orchState?.config),
              orchestratorPlannerModelId: orchState?.config?.planner,
              availableProviderCount: footerData.getAvailableProviderCount(),
              agySteps: model?.provider === "antigravity" ? observedNativeSteps : undefined,
              agyContextTokens: effectiveAgyTokens,
              modelContextWindow: model?.contextWindow,
              contextUsage,
              usageTotals: snapshot.usageTotals,
              latestCacheHitRate: snapshot.latestCacheHitRate,
              usingSubscription,
              extensionStatuses: footerData.getExtensionStatuses(),
              theme,
            });
          },
        };
      });
    });
  }

  async function captureActiveConversationId(): Promise<string | undefined> {
    let cid = trackedConversationId;
    try {
      const snap = await runAntigravity(runtime, service.snapshot);
      if (snap.conversationId) cid = snap.conversationId;
    } catch {
      // Runtime may already be closed.
    }
    return cid;
  }

  function detachConversationMetadata(
    conversationId: string | undefined,
    busyTimeoutMs?: number,
  ): void {
    if (!conversationId) return;
    if (trackedConversationId === conversationId) {
      trackedConversationId = undefined;
    }
    detachAgyConversationBridgeMetadata(
      conversationId,
      undefined,
      busyTimeoutMs !== undefined ? { busyTimeoutMs } : undefined,
    );
  }

  const detachOnProcessExit = () => {
    sessionSelectorRenameListeners.delete(onSessionSelectorRename);
    detachConversationMetadata(trackedConversationId, 150);
    piToolsAgent.removeSync();
    mcpConfig.removeSync();
  };
  process.once("exit", detachOnProcessExit);

  let cachedSessionNameEntry:
    | { sessionId: string; leafId: string; entryCount: number; name: string | undefined }
    | undefined;

  function readCachedSessionName(sm: {
    getSessionId(): string;
    getSessionName?(): string | undefined;
    getLeafId?(): string | null;
    getEntryCount?(): number;
  }): string | undefined {
    const sessionId = sm.getSessionId();
    const leafId = sm.getLeafId?.() ?? "";
    const entryCount = sm.getEntryCount?.();
    // Pi's getSessionName() reverse-scans all fileEntries when unnamed; since
    // appendSessionInfo() advances leafId + entryCount, caching by
    // (sessionId, leafId, entryCount) keeps both the 2s poll and footer renders O(1).
    if (
      entryCount !== undefined &&
      cachedSessionNameEntry &&
      cachedSessionNameEntry.sessionId === sessionId &&
      cachedSessionNameEntry.leafId === leafId &&
      cachedSessionNameEntry.entryCount === entryCount
    ) {
      return cachedSessionNameEntry.name;
    }
    const sessionName = sm.getSessionName?.()?.trim() || undefined;
    if (entryCount !== undefined) {
      cachedSessionNameEntry = { sessionId, leafId, entryCount, name: sessionName };
    }
    return sessionName;
  }

  function probeSessionTitleContext(ctx: ExtensionContext) {
    return probeCtx(() => {
      if (ctx.model?.provider !== "antigravity") return { isAgy: false as const };
      const sm = ctx.sessionManager as {
        getSessionId(): string;
        getSessionName?(): string | undefined;
        getLeafId?(): string | null;
        getEntryCount?(): number;
      };
      const sessionId = sm.getSessionId();
      const leafId = sm.getLeafId?.() ?? "";
      const entryCount = sm.getEntryCount?.();
      const sessionName = readCachedSessionName(sm);
      return {
        isAgy: true as const,
        sessionName,
        sessionId,
        leafId,
        entryCount,
      };
    });
  }

  async function syncSessionNameToAgy(
    ctx: ExtensionContext | undefined = activeSessionCtx,
    knownConversationId?: string,
    preloadedEntries?: readonly unknown[],
    options?: { skipDetach?: boolean },
  ): Promise<void> {
    if (!ctx) return;
    const fastProbe = probeSessionTitleContext(ctx);
    if (fastProbe.stale || !fastProbe.value.isAgy) return;
    const { sessionId, leafId, entryCount } = fastProbe.value;
    const explicitName = fastProbe.value.sessionName;
    let conversationId = knownConversationId ?? trackedConversationId;
    if (
      titleSyncGate.shouldSkip({
        sessionId,
        conversationId,
        explicitName,
        leafId,
        entryCount,
      })
    ) {
      return;
    }
    if (!conversationId) {
      conversationId = (await runAntigravity(runtime, service.snapshot)).conversationId;
      if (conversationId) {
        trackedConversationId = conversationId;
        if (
          titleSyncGate.shouldSkip({
            sessionId,
            conversationId,
            explicitName,
            leafId,
            entryCount,
          })
        ) {
          return;
        }
      }
    }
    if (!conversationId) return;

    let entries = preloadedEntries;
    if (!entries) {
      const entriesProbe = probeCtx(() => ctx.sessionManager.getEntries());
      if (entriesProbe.stale) return;
      entries = entriesProbe.value;
    }
    const baseTitle = explicitName ?? deriveFallbackAgyConversationTitle(entries);
    if (!baseTitle) {
      titleSyncGate.markNoTitle({ sessionId, leafId, entryCount });
      return;
    }
    const sequence = resolveAgyConversationSequence(entries, sessionId, conversationId);
    const effectiveTitle = formatAgyConversationTitle(baseTitle, sequence);
    if (!effectiveTitle) return;
    const titleKey = `${conversationId}:${explicitName ? "explicit" : "fallback"}:${effectiveTitle}`;
    if (titleKey === titleSyncGate.titleKey) {
      titleSyncGate.markSynced({ sessionId, conversationId, explicitName, titleKey });
      return;
    }
    if (!explicitName && !(await shouldApplyFallbackAgyTitle(conversationId))) {
      titleSyncGate.markSynced({ sessionId, conversationId, explicitName, titleKey });
      return;
    }
    if (await syncAgyConversationTitle(conversationId, effectiveTitle)) {
      titleSyncGate.markSynced({ sessionId, conversationId, explicitName, titleKey });
      if (!options?.skipDetach) {
        detachAgyConversationBridgeMetadata(conversationId, undefined, { busyTimeoutMs: 250 });
      }
    }
  }

  const onSessionSelectorRename = async (sessionPath: string, nextName: string): Promise<void> => {
    const trimmed = nextName.trim();
    if (!trimmed || !activeSessionCtx) return;
    cachedSessionNameEntry = undefined;
    const probe = probeCtx(() => ({
      sessionFile: activeSessionCtx?.sessionManager.getSessionFile(),
      currentName: activeSessionCtx?.sessionManager.getSessionName()?.trim(),
    }));
    if (probe.stale || !probe.value.sessionFile || probe.value.sessionFile !== sessionPath) return;
    if (probe.value.currentName !== trimmed) {
      pi.setSessionName(trimmed);
    }
    await syncSessionNameToAgy(activeSessionCtx);
  };
  sessionSelectorRenameListeners.add(onSessionSelectorRename);

  /** Compact footer status while this provider is selected. */
  function refreshToolModeStatus(ctx: ExtensionContext): void {
    probeCtx(() => {
      if (!ctx.hasUI) return;
      ctx.ui.setStatus(
        "antigravity",
        ctx.model?.provider === "antigravity"
          ? `pi-tools:${getToolMode() === "pi" ? "on" : "off"}`
          : undefined,
      );
    });
  }

  async function persistConversationState(ctx: ExtensionContext, force = false): Promise<void> {
    activeSessionCtx = ctx;
    // Read every session-bound field before the first await — the stale window
    // widens once this handler yields.
    const probe = probeCtx(() => ({
      provider: ctx.model?.provider,
      modelId: ctx.model?.id,
      sessionId: ctx.sessionManager.getSessionId(),
      cwd: ctx.cwd,
      branch: ctx.sessionManager.getBranch(),
    }));
    if (probe.stale || probe.value.provider !== "antigravity") return;
    const { modelId, sessionId, cwd, branch } = probe.value;
    const snapshot = await runAntigravity(runtime, service.snapshot);
    if (!snapshot.conversationId || !snapshot.model || snapshot.cwd !== cwd) return;
    trackedConversationId = snapshot.conversationId;
    refreshObservedNativeSteps(snapshot.conversationId);
    await syncSessionNameToAgy(ctx, snapshot.conversationId);
    const state: PersistedAgyConversation = {
      version: 1,
      kind: "conversation",
      sessionId,
      conversationId: snapshot.conversationId,
      cwd,
      modelId: modelId ?? snapshot.model,
      toolMode: getToolMode(),
      bridgeServer: BRIDGE_ENABLED ? mcpConfig.serverName : undefined,
      turns: snapshot.turns,
      usage: snapshot.conversationUsage,
      contextTokens: observedContextTokens,
      ...(snapshot.lastMessageId ? { lastMessageId: snapshot.lastMessageId } : {}),
    };
    const key = conversationStateKey(state);
    if (
      !force &&
      key === persistedConversationKey &&
      !needsAgyStateReanchor(branch, snapshot.conversationId)
    ) {
      return;
    }
    try {
      pi.appendEntry(AGY_CONVERSATION_STATE_ENTRY, state);
    } catch {
      return; // Session went stale mid-persist.
    }
    persistedConversationKey = key;
  }

  function appendConversationReset(ctx: ExtensionContext): void {
    const probe = probeCtx(() => ({
      sessionId: ctx.sessionManager.getSessionId(),
      cwd: ctx.cwd,
    }));
    if (probe.stale) return;
    const reset: PersistedAgyReset = {
      version: 1,
      kind: "reset",
      sessionId: probe.value.sessionId,
      cwd: probe.value.cwd,
    };
    try {
      pi.appendEntry(AGY_CONVERSATION_STATE_ENTRY, reset);
    } catch {
      return;
    }
    observedContextTokens = undefined;
    observedNativeSteps = undefined;
    persistedConversationKey = undefined;
  }

  // --- Pi-tool bridge setup -------------------------------------------------

  bridge.requireToken(bridgeToken);
  bridge.setOnCall((call) => {
    const cleanedArgs = toolSummaries.recordBridgeCall(
      call,
      bridge.getToolParameters(call.tool),
    );
    persistToolSummaries();
    return service.pushBridgeCall({ ...call, args: cleanedArgs });
  });

  // tasksUi is populated by the session_start handler; read it lazily via sink
  // so warm `/reload` handoff rebinds warnings to the newly loaded instance.
  notifyWarningSink.current = (message) => tasksUi?.notify(message, "warning");
  const bridgeManager =
    adoptedReload?.bridgeManager ??
    createReloadableBridgeManager(
      bridge,
      bridgeToken,
      BRIDGE_ENABLED,
      mcpConfig,
      notifyWarningSink,
    );

  /** Prepare private MCP discovery before agy scans its workspace at startup. */
  function validateToolMode(mode: AgyToolMode): void {
    if (mode === "pi") {
      if (!BRIDGE_ENABLED) {
        throw new Error("antigravity: Pi tool mode requires the Pi-tool bridge to be enabled.");
      }
      if (readAgyProcessProfile().agent) {
        throw new Error(
          "antigravity: Pi tool mode manages its own agent; unset PI_ANTIGRAVITY_AGENT.",
        );
      }
    }
  }

  async function ensureBridgeRegistered(ui?: ExtensionUIContext): Promise<void> {
    const mode = getToolMode();
    validateToolMode(mode);
    // Native mode supports built-in MCP only. Pi mode can execute any active Pi tool.
    const resources = probeCtx(() => [...pi.getAllTools(), ...pi.getCommands()]);
    if (mode === "native" && !resources.stale) {
      bridgeManager.warnMcpAdapterUnsupported(
        resources.value,
        ui ? (warning) => ui.notify(warning, "warning") : undefined,
      );
    }
    const wasRegistered = bridgeManager.isRegistered();
    const registered = await bridgeManager.ensureRegistered((warning) =>
      ui?.notify(warning, "warning"),
    );
    if (wasRegistered && registered) {
      await bridge.refreshEagerTools();
      bridge.refreshTools();
      if (bridge.url) {
        await mcpConfig.write(bridge.url, bridgeToken);
      }
    }
    if (mode === "pi") {
      const url = bridge.url;
      if (!registered || !url) {
        throw new Error("antigravity: Pi tool mode requires a registered Pi-tool bridge.");
      }
      if (!piToolsAgent.isPrepared()) {
        const binaryCheck = await checkAgyBinary().catch(() => undefined);
        const includeUpdateSteps = Boolean(
          binaryCheck?.ok && supportsAgyUpdateSteps(binaryCheck.version),
        );
        await piToolsAgent.prepare(
          { serverName: bridge.serverName, url, token: bridgeToken },
          { includeUpdateSteps },
        );
      } else {
        await piToolsAgent.prepare({ serverName: bridge.serverName, url, token: bridgeToken });
      }
    }
  }

  function getProcessProfile(isolated = false) {
    // Disposable turns (/btw, compaction) are not routed through the bridge,
    // so they keep agy's native tools and never see the private MCP config.
    if (isolated) return readAgyProcessProfile();
    if (switchingToolMode) {
      throw new Error("antigravity: tool mode is changing; retry when the switch finishes.");
    }
    const profile = {
      ...readAgyProcessProfile(),
      mcpDirectory: bridgeManager.isRegistered() ? mcpConfig.directory : undefined,
    };
    if (getToolMode() === "native") return profile;
    if (!bridgeManager.isRegistered() || !piToolsAgent.isPrepared()) {
      throw new Error("antigravity: Pi tool mode could not prepare its agent and bridge.");
    }
    return { ...profile, agent: piToolsAgent.name };
  }

  /**
   * Remove this instance's private discovery and descriptor cache.
   * Runs when the session leaves Antigravity models and on shutdown.
   */
  async function teardownBridge(skipDetach = false): Promise<void> {
    const cid = skipDetach ? undefined : await captureActiveConversationId();
    try {
      await bridgeManager.teardown();
    } finally {
      await piToolsAgent.remove();
      if (!skipDetach) {
        detachConversationMetadata(cid);
      }
    }
  }

  // --- Skill passing (Phase 2) ----------------------------------------------
  // pi's loaded skills, refreshed per turn via before_agent_start so /reload
  // is respected. Model-invocation-disabled skills are excluded.
  let loadedSkills: SkillLite[] = [];

  /** Native mode relays Pi docs; Pi tool mode uses the provider's current Pi snapshot. */
  const getSystemPromptRelay = () =>
    getToolMode() === "pi"
      ? undefined // The provider relays the current Pi instructions for its Pi tools.
      : buildAgyRelayedInstructions({
          readme: getReadmePath(),
          docs: getDocsPath(),
          examples: getExamplesPath(),
          cwd: activeSessionCtx?.cwd || tasksSessionCwd || process.cwd(),
        });

  function captureSkills(skills: unknown): void {
    if (!Array.isArray(skills)) return;
    loadedSkills = skills
      .map((skill) => skill as Partial<SkillLite> & { disableModelInvocation?: boolean })
      .filter(
        (skill) => skill.disableModelInvocation !== true && typeof skill.filePath === "string",
      )
      .map((skill) => ({
        name: String(skill.name),
        description: String(skill.description ?? ""),
        filePath: String(skill.filePath),
        baseDir: String(skill.baseDir ?? path.dirname(String(skill.filePath))),
      }));
  }

  const bridgedSkills = () => usableSkillCatalog(piPrivateSkills(loadedSkills, tasksSessionCwd));

  /**
   * Bridge mode keeps the catalog in activate_skill's schema (refreshed on
   * every agy spawn), so nothing is appended to the prompt. When the bridge
   * is off OR failed to register, pi-private skills are simply unavailable —
   * warn the user once instead of stuffing the catalog into the prompt.
   * The undefined return is intentional; the runtime's bootstrapSuffix
   * plumbing stays so a future direct-mode catalog needs no new wiring.
   */
  const getBootstrapSuffix = () => {
    bridgeManager.warnSkillsUnavailable(bridgedSkills());
    return undefined;
  };

  /** Publish one `pi__activate_skill` tool for global pi skills. */
  function refreshSkillTools(): void {
    if (!BRIDGE_ENABLED) return;
    if (getToolMode() === "pi") {
      // Pi instructions already carry the skill catalog and paths. Read skills
      // through Pi tools so their file access follows the Pi execution pipeline.
      bridge.setDynamicTools([]);
      return;
    }
    const skills = bridgedSkills();
    if (skills.length === 0) {
      bridge.setDynamicTools([]);
      return;
    }
    bridge.setDynamicTools([
      {
        name: ACTIVATE_SKILL_TOOL_NAME,
        description: activateSkillDescription(skills),
        parameters: activateSkillParameters(skills),
        handler: (args) => handleActivateSkill(skills, args),
      },
    ]);
  }

  bridge.setToolSource(() => {
    if (!BRIDGE_ENABLED) return [];
    let activeNames: string[] = [];
    let allTools: PiToolInfo[] = [];
    try {
      activeNames = pi.getActiveTools();
      allTools = pi.getAllTools() as PiToolInfo[];
    } catch {
      return []; // API unavailable (print/RPC edge) — expose nothing.
    }
    return selectBridgedTools(allTools, activeNames, getToolMode());
  });

  // Per-skill tools are gone; one activate_skill tool is published on every
  // skills capture via refreshSkillTools().

  // --- Status-bar hint for live agy background tasks, artifacts, subagents ---

  const AGY_STATUS_WIDGET_KEY = "agy-status";
  const AGY_TASKS_WIDGET_KEY = "agy-tasks";
  const AGY_ARTIFACTS_WIDGET_KEY = "agy-artifacts";
  let tasksUi: ExtensionUIContext | undefined;
  let tasksSessionCwd: string | undefined;
  let widgetLiveCount = -1;
  let widgetArtifactCount = -1;
  let latestSwarmSnapshot: AgySwarmSnapshot | undefined;
  let swarmFooterHidden = false;
  let liveSteps: AgyStepItem[] = [];
  let lastRenderedLive = -1;
  let lastRenderedArtifacts = -1;
  let lastRenderedSubagents = -1;
  let lastRenderedSubagentSummary = "";
  let lastRenderedSwarmKey = "";
  let lastRenderedStepsKey = "";
  let widgetScanInFlight = false;
  let widgetScanQueued = false;
  let agyAgentActive = false;
  const authSignalTracker = adoptedReload?.authSignalTracker ?? new AgyAuthSignalTracker();
  let authReconcileInFlight = false;
  let stopAuthWatcher: (() => void) | undefined;
  let idleReleaseTimer: ReturnType<typeof setTimeout> | undefined;
  let widgetPollTimer: ReturnType<typeof setInterval> | undefined;
  const WIDGET_POLL_MS = 2_000;

  function hasRunningSubagent(): boolean {
    for (const entry of subagentRoster.values()) {
      if (entry.status === "running") return true;
    }
    return false;
  }

  function clearIdleDriverReleaseTimer(): void {
    if (!idleReleaseTimer) return;
    clearTimeout(idleReleaseTimer);
    idleReleaseTimer = undefined;
  }

  function armIdleDriverReleaseTimer(): void {
    clearIdleDriverReleaseTimer();
    const idleMs = resolveAgyIdleReleaseMs();
    if (idleMs <= 0) return;
    idleReleaseTimer = setTimeout(() => {
      idleReleaseTimer = undefined;
      if (agyAgentActive || hasRunningSubagent()) {
        armIdleDriverReleaseTimer();
        return;
      }
      void runAntigravity(runtime, service.recycleIdle("idle")).catch(() => {});
    }, idleMs);
    idleReleaseTimer.unref?.();
  }

  async function reconcileExternalAuthSignal(ctx: ExtensionContext | undefined): Promise<boolean> {
    if (authReconcileInFlight || agyAgentActive || hasRunningSubagent()) return false;
    authReconcileInFlight = true;
    try {
      const changed = await authSignalTracker.detectExternalChange();
      if (!changed) return false;
      await runAntigravity(runtime, service.recycleIdle("auth-change")).catch(() => false);
      triggerUsagePrewarm(ctx, { staleMs: 0 });
      void discoverModels(true)
        .then((refreshed) => {
          currentCache = refreshed;
          registerAntigravityProvider(refreshed.models);
        })
        .catch(() => {});
      return true;
    } finally {
      authReconcileInFlight = false;
    }
  }

  function ensureAuthSignalWatcher(): void {
    if (stopAuthWatcher) return;
    stopAuthWatcher = watchAgyAuthSignals(() => {
      if (agyAgentActive || hasRunningSubagent()) return;
      void reconcileExternalAuthSignal(activeSessionCtx).catch(() => {});
    });
  }

  /** Active-tool snapshot for the provider's native re-execution fallback. */
  const isActiveTool = (name: string): boolean => {
    try {
      return pi.getActiveTools().includes(name);
    } catch {
      return false; // API unavailable (print/RPC edge) — stay on the wrapper.
    }
  };

  function joinHintItems(
    items: string[],
    maxWidth: number,
    theme: { fg(color: string, text: string): string },
  ): string {
    const sepStandard = theme.fg("dim", "  │  ");
    const sepCompact = theme.fg("dim", " │ ");
    const sepMinimal = "  ";

    for (const sep of [sepStandard, sepCompact, sepMinimal]) {
      const sepWidth = visibleWidth(sep);
      const totalWidth =
        items.reduce((acc, it) => acc + visibleWidth(it), 0) + sepWidth * (items.length - 1);
      if (totalWidth <= maxWidth) {
        return items.join(sep);
      }
    }
    return items.join(sepStandard);
  }

  function packHintItems(
    items: string[],
    width: number,
    theme: { fg(color: string, text: string): string },
  ): string[] {
    if (items.length === 0) return [];
    if (items.length === 1) return [truncateToWidth(items[0]!, width, "")];

    const singleLine = joinHintItems(items, width, theme);
    if (visibleWidth(singleLine) <= width) {
      return [singleLine];
    }

    const lines: string[] = [];
    let currentLineItems: string[] = [];

    for (const item of items) {
      const candidate = [...currentLineItems, item];
      const candidateJoined = joinHintItems(candidate, width, theme);
      if (currentLineItems.length === 0 || visibleWidth(candidateJoined) <= width) {
        currentLineItems = candidate;
      } else {
        lines.push(joinHintItems(currentLineItems, width, theme));
        currentLineItems = [item];
      }
    }
    if (currentLineItems.length > 0) {
      lines.push(joinHintItems(currentLineItems, width, theme));
    }

    return lines.map((line) => truncateToWidth(line, width, ""));
  }

  /** Slash commands shown in the status widget; clickable in fullscreen mode. */
  const AGY_WIDGET_COMMANDS = ["/agy-tasks", "/agy-artifacts", "/agy-subagents", "/swarm board"];

  function renderAgyStatusWidget(force = false): void {
    if (!tasksUi) return;
    const liveTasks = Math.max(0, widgetLiveCount);
    const artifacts = Math.max(0, widgetArtifactCount);
    const subagents = subagentRoster.size;
    const swarm = latestSwarmSnapshot;
    const showSwarmHint = Boolean(swarm && !swarmFooterHidden);
    const showSubagentsHint = subagents > 0 && !(swarmFooterHidden && !hasRunningSubagent());
    const now = Date.now();
    const liveSubSummary = summarizeAgySubagentsWidget(subagentRoster, now);
    const livePreviewPlain = formatAgySubagentsLivePreviewLines(
      subagentRoster,
      now,
      undefined,
      swarm,
    );
    const subagentSummary = showSubagentsHint
      ? [liveSubSummary ?? "", ...livePreviewPlain].join("\n")
      : "";
    const swarmKey = showSwarmHint && swarm
      ? `${swarm.swarmId}:${swarm.title}:${swarm.headSeq}:${swarm.workingCount}:${swarm.waitingCount}:${swarm.done}:${swarm.newestUpdateMs}`
      : swarmFooterHidden
        ? "hidden"
        : "";
    const openSteps = hasOpenAgySteps(liveSteps) ? liveSteps : [];
    const stepsKey = openSteps.map((s) => `${s.status}:${s.title}`).join("|");

    if (
      !force &&
      liveTasks === lastRenderedLive &&
      artifacts === lastRenderedArtifacts &&
      (showSubagentsHint ? subagents : 0) === lastRenderedSubagents &&
      subagentSummary === lastRenderedSubagentSummary &&
      swarmKey === lastRenderedSwarmKey &&
      stepsKey === lastRenderedStepsKey
    ) {
      return;
    }
    lastRenderedLive = liveTasks;
    lastRenderedArtifacts = artifacts;
    lastRenderedSubagents = showSubagentsHint ? subagents : 0;
    lastRenderedSubagentSummary = subagentSummary;
    lastRenderedSwarmKey = swarmKey;
    lastRenderedStepsKey = stepsKey;

    try {
      tasksUi.setWidget(AGY_TASKS_WIDGET_KEY, undefined);
      tasksUi.setWidget(AGY_ARTIFACTS_WIDGET_KEY, undefined);

      if (
        liveTasks === 0 &&
        artifacts === 0 &&
        !showSubagentsHint &&
        !showSwarmHint &&
        openSteps.length === 0
      ) {
        tasksUi.setWidget(AGY_STATUS_WIDGET_KEY, undefined);
        return;
      }

      // Freeze a snapshot of the roster so TUI redraws never observe mid-poll
      // mutations between syncAgySubagentRoster and reconcileAgySubagentRosterWithSwarm.
      const rosterSnapshot = new Map<string, AgySubagentEntry>(
        [...subagentRoster.entries()].map(([k, v]) => [
          k,
          v.workers ? { ...v, workers: v.workers.map((w) => ({ ...w })) } : { ...v },
        ]),
      );

      tasksUi.setWidget(AGY_STATUS_WIDGET_KEY, (tui, theme) => {
        // Click regions for the slash-command hints, rebuilt on every render.
        const regions: { x: number; y: number; width: number; command: string }[] = [];
        const widget = {
          render: (width: number) => {
            const stepLines = formatAgyStepsChecklistLines(openSteps, theme).map((line) =>
              truncateToWidth(line, width, ""),
            );
            const previewLines = showSubagentsHint
              ? formatAgySubagentsLivePreviewLines(
                  rosterSnapshot,
                  now,
                  theme,
                  swarm,
                ).map((line) => truncateToWidth(line, width, ""))
              : [];
            const items: string[] = [];
            if (showSwarmHint && swarm) {
              items.push(formatSwarmWidgetHint(swarm, theme));
            }
            if (liveTasks > 0) {
              items.push(
                theme.fg("warning", "■ ") +
                  theme.fg("text", `${liveTasks} agy background task${liveTasks === 1 ? "" : "s"}`) +
                  theme.fg("dim", " • ") +
                  theme.fg("accent", "/agy-tasks") +
                  theme.fg("dim", " to view"),
              );
            }
            if (artifacts > 0) {
              items.push(
                theme.fg("success", "◆ ") +
                  theme.fg("text", `${artifacts} agy artifact${artifacts === 1 ? "" : "s"}`) +
                  theme.fg("dim", " • ") +
                  theme.fg("accent", "/agy-artifacts") +
                  theme.fg("dim", " to view"),
              );
            }
            if (showSubagentsHint) {
              items.push(
                theme.fg("accent", "◆ ") +
                  theme.fg(
                    "text",
                    liveSubSummary
                      ? `agy subagent${subagents === 1 ? "" : "s"}: ${liveSubSummary}`
                      : `${subagents} agy subagent${subagents === 1 ? "" : "s"}`,
                  ) +
                  theme.fg("dim", " • ") +
                  theme.fg("accent", "/agy-subagents"),
              );
            }
            const hintLines = packHintItems(items, width, theme);
            const lines = [...stepLines, ...previewLines, ...hintLines];
            regions.length = 0;
            lines.forEach((line, y) => {
              const plain = stripTerminalSequences(line);
              for (const command of AGY_WIDGET_COMMANDS) {
                const index = plain.indexOf(command);
                if (index < 0) continue;
                regions.push({
                  x: visibleWidth(plain.slice(0, index)),
                  y,
                  width: visibleWidth(command),
                  command,
                });
              }
            });
            return lines;
          },
          invalidate: () => {},
        };
        // Mouse input only exists in fullscreen mode; typing the command stays
        // the keyboard path everywhere else.
        if ((tui as { mode?: string }).mode !== "fullscreen") return widget;
        let pressed: (typeof regions)[number] | undefined;
        const hitAt = (event: { x: number; y: number }) =>
          regions.find((r) => event.y === r.y && event.x >= r.x && event.x < r.x + r.width);
        return {
          ...widget,
          handleMouse(event: {
            type: string;
            button?: string;
            x: number;
            y: number;
            shift?: boolean;
            alt?: boolean;
            ctrl?: boolean;
          }) {
            if (event.button !== "left" || event.shift || event.alt || event.ctrl) return undefined;
            const hit = hitAt(event);
            if (event.type === "press" && hit) {
              pressed = hit;
              return { handled: true, capture: true, render: false };
            }
            if (event.type === "drag" && pressed) {
              if (hit?.command !== pressed.command) pressed = undefined;
              return { handled: true, render: false };
            }
            if (event.type === "release") {
              const started = pressed;
              pressed = undefined;
              if (!started) return undefined;
              if (hit?.command === started.command) {
                // expandPromptTemplates routes the text to the extension-command
                // handler instead of sending it to the model as a prompt.
                pi.sendUserMessage(started.command, { expandPromptTemplates: true });
              }
              return { handled: true, render: false };
            }
            return undefined;
          },
        };
      });
    } catch {
      // UI may be unavailable (print/RPC modes or teardown).
    }
  }

  function setAgyTasksWidget(live: number): void {
    if (live === widgetLiveCount) return;
    widgetLiveCount = live;
    renderAgyStatusWidget();
  }

  function setAgyArtifactsWidget(count: number): void {
    if (count === widgetArtifactCount) return;
    widgetArtifactCount = count;
    renderAgyStatusWidget();
  }

  function reconcileWidgetPolling(): void {
    const hasActiveSwarm = Boolean(latestSwarmSnapshot && !latestSwarmSnapshot.done);
    const shouldPoll = Boolean(
      tasksUi && (agyAgentActive || widgetLiveCount > 0 || hasRunningSubagent() || hasActiveSwarm),
    );
    if (shouldPoll && !widgetPollTimer) {
      widgetPollTimer = setInterval(updateAgyTasksWidget, WIDGET_POLL_MS);
      widgetPollTimer.unref?.();
    } else if (!shouldPoll && widgetPollTimer) {
      clearInterval(widgetPollTimer);
      widgetPollTimer = undefined;
    }
  }

  function maybeWakeSwarmCoordinator(swarm: AgySwarmSnapshot | undefined): void {
    if (!swarm || agyAgentActive || !isSwarmActive()) return;
    const ctx = activeSessionCtx;
    if (!ctx) return;
    const providerProbe = probeCtx(() => ctx.model?.provider);
    if (providerProbe.stale || providerProbe.value !== "antigravity") return;
    const idleProbe = probeCtx(() => ctx.isIdle());
    if (idleProbe.stale || !idleProbe.value) return;

    const lastWokenSeq = lastSwarmWakeSeqBySwarm.get(swarm.swarmId) ?? 0;
    const wake = findPendingSwarmCoordinatorWake(swarm, lastWokenSeq);
    if (!wake) return;

    lastSwarmWakeSeqBySwarm.set(swarm.swarmId, wake.maxSeq);
    try {
      pi.sendUserMessage(buildSwarmCoordinatorWakePrompt(swarm, wake));
    } catch {
      // Ignore if session tore down between idle check and dispatch.
    }
  }

  /** Rescan task state independently from agy's provider stream. */
  function updateAgyTasksWidget(): void {
    if (!tasksUi) return;
    if (widgetScanInFlight) {
      widgetScanQueued = true;
      return;
    }
    widgetScanInFlight = true;
    void (async () => {
      try {
        const snapshot = await runAntigravity(runtime, service.snapshot);
        if (!snapshot.conversationId) {
          latestSwarmSnapshot = undefined;
          setAgyTasksWidget(0);
          setAgyArtifactsWidget(0);
          return;
        }
        const [tasks, artifacts, _rosterUpdated, swarm] = await Promise.all([
          listAgyTasks(snapshot.conversationId, {
            sessionCwd: tasksSessionCwd,
            agyPids: [...getAgyChildrenRegistry().live],
          }),
          listAgyArtifacts(snapshot.conversationId),
          syncAgySubagentRoster(subagentRoster, snapshot.conversationId).catch(() => false),
          readAgySwarmSnapshot(snapshot.conversationId).catch(() => undefined),
        ]);
        latestSwarmSnapshot = swarm;
        reconcileAgySubagentRosterWithSwarm(subagentRoster, swarm);
        setAgyTasksWidget(
          tasks.filter(
            (task) => task.pids.length > 0 || task.orphans.length > 0 || task.ambiguous.length > 0,
          ).length,
        );
        setAgyArtifactsWidget(artifacts.length);
        if (subagentRoster.size > 0 || swarm || lastRenderedSwarmKey) {
          renderAgyStatusWidget();
        }
        maybeWakeSwarmCoordinator(swarm);
      } catch {
        // Runtime closed or scan failed; leave the widget as-is.
      } finally {
        widgetScanInFlight = false;
        if (widgetScanQueued) {
          widgetScanQueued = false;
          queueMicrotask(updateAgyTasksWidget);
        } else {
          reconcileWidgetPolling();
        }
      }
    })();
  }

  function resolveWorkingCancelHint(): string {
    try {
      return `(${keyText("app.interrupt")} to cancel)`;
    } catch {
      return "(esc to cancel)";
    }
  }

  function stopRetryCountdownTimer(): void {
    if (retryCountdownTimer !== undefined) {
      clearInterval(retryCountdownTimer);
      retryCountdownTimer = undefined;
    }
    activeRetryCountdown = undefined;
    lastRenderedRetryWorkingMsg = undefined;
  }

  function setAgyCompactingUi(active: boolean, beforeTokens?: number): void {
    const probedUi = activeSessionCtx ? probeCtx(() => activeSessionCtx?.ui) : undefined;
    const ui = tasksUi ?? (probedUi && !probedUi.stale ? probedUi.value : undefined);
    if (!active) {
      stopRetryCountdownTimer();
      if (agyWorkingUiMode === "idle") return;
      agyWorkingUiMode = "idle";
      try {
        ui?.setWorkingMessage(undefined);
      } catch {
        // UI may already be disposed.
      }
      return;
    }
    stopRetryCountdownTimer();
    if (!ui) return;
    const tokenHint =
      typeof beforeTokens === "number" && Number.isFinite(beforeTokens) && beforeTokens > 0
        ? ` (~${formatAgyContextTokens(beforeTokens)})`
        : "";
    try {
      ui.setWorkingMessage(`Auto-compacting${tokenHint}... ${resolveWorkingCancelHint()}`);
      agyWorkingUiMode = "compacting";
    } catch {
      // Non-interactive UI stub may not implement setWorkingMessage.
    }
  }

  function renderRetryCountdownTick(): void {
    if (agyWorkingUiMode !== "retrying" || !activeRetryCountdown) {
      stopRetryCountdownTimer();
      return;
    }
    const probedUi = activeSessionCtx ? probeCtx(() => activeSessionCtx?.ui) : undefined;
    const ui = tasksUi ?? (probedUi && !probedUi.stale ? probedUi.value : undefined);
    if (!ui) return;
    const { text, countingDown } = formatAgyLiveRetryLine(activeRetryCountdown, Date.now());
    const fullMessage = `${text} ${resolveWorkingCancelHint()}`;
    if (fullMessage !== lastRenderedRetryWorkingMsg) {
      lastRenderedRetryWorkingMsg = fullMessage;
      try {
        ui.setWorkingMessage(fullMessage);
      } catch {
        // Non-interactive UI stub may not implement setWorkingMessage.
      }
    }
    if (!countingDown && retryCountdownTimer !== undefined) {
      clearInterval(retryCountdownTimer);
      retryCountdownTimer = undefined;
    }
  }

  function setAgyRetryingUi(active: boolean, state?: AgyRetryCountdownState): void {
    const probedUi = activeSessionCtx ? probeCtx(() => activeSessionCtx?.ui) : undefined;
    const ui = tasksUi ?? (probedUi && !probedUi.stale ? probedUi.value : undefined);
    if (!active) {
      stopRetryCountdownTimer();
      if (agyWorkingUiMode !== "retrying") return;
      agyWorkingUiMode = "idle";
      try {
        ui?.setWorkingMessage(undefined);
      } catch {
        // UI may already be disposed.
      }
      return;
    }
    if (!ui || !state || agyWorkingUiMode === "compacting") return;
    stopRetryCountdownTimer();
    activeRetryCountdown = state;
    agyWorkingUiMode = "retrying";
    renderRetryCountdownTick();
    if (state.retryAtMs !== undefined && state.retryAtMs > Date.now()) {
      retryCountdownTimer = setInterval(renderRetryCountdownTick, 250);
      retryCountdownTimer.unref?.();
    }
  }

  function handleAgyActivity(activity: AgyActivity): void {
    noteObservedStepFromActivity(activity);
    if (activity.type === "tool_start" || activity.type === "tool_summary") {
      toolSummaries.recordToolStart(activity, mcpConfig.serverName);
      persistToolSummaries();
    }
    if (activity.type === "conversation_fallback") {
      setAgyCompactingUi(false);
      observedContextTokens = undefined;
      observedNativeSteps = undefined;
      persistedConversationKey = undefined;
      subagentRoster.clear();
      renderAgyStatusWidget(true);
      requestFooterRender?.();
      return;
    }
    if (activity.type === "compacting") {
      setAgyCompactingUi(activity.active, activity.beforeTokens ?? observedContextTokens);
      return;
    }
    if (activity.type === "retrying") {
      if (!activity.active) {
        setAgyRetryingUi(false);
        return;
      }
      const attempt = activity.attempt ?? 2;
      const maxAttempts = activity.maxAttempts ?? 10;
      const retryAtMs =
        activity.retryAtMs ??
        (activity.delaySeconds !== undefined ? Date.now() + activity.delaySeconds * 1_000 : undefined);
      setAgyRetryingUi(true, {
        label: activity.label ?? "Model unavailable",
        attempt,
        maxAttempts,
        retryAtMs,
        activeSuffix: "retrying...",
      });
      return;
    }
    if (activity.type === "stream_retry") {
      setAgyCompactingUi(false);
      setAgyRetryingUi(true, {
        label: "Stream interrupted upstream",
        attempt: 0,
        maxAttempts: 0,
        activeSuffix: "continuing...",
      });
      return;
    }
    if (activity.type === "stall") {
      setAgyCompactingUi(false);
      const attempt = activity.retry + 1;
      const maxAttempts = Math.max(attempt, activity.maxRetries + 1);
      const retryAtMs =
        activity.retryAtMs ??
        (activity.backoffMs !== undefined && activity.backoffMs > 0
          ? Date.now() + activity.backoffMs
          : undefined);
      setAgyRetryingUi(true, {
        label: "Stream stalled",
        attempt,
        maxAttempts,
        retryAtMs,
        activeSuffix: "restarting turn...",
      });
      return;
    }
    if (activity.type === "checkpoint") {
      setAgyCompactingUi(false);
      const beforeTokens = activity.beforeTokens ?? observedContextTokens ?? 0;
      const marker: AgyCompactionMarker = {
        version: 1,
        beforeTokens,
        ...(activity.summary ? { summary: activity.summary } : {}),
        ...(activity.stepId !== undefined ? { stepId: activity.stepId } : {}),
        ...(activity.durationSeconds !== undefined
          ? { durationSeconds: activity.durationSeconds }
          : {}),
        detectedAt: new Date().toISOString(),
      };
      try {
        pi.appendEntry(AGY_COMPACTION_ENTRY, marker);
      } catch {
        // Session replaced mid-activity; the marker is advisory only.
      }
      observedContextTokens = undefined;
      requestFooterRender?.();
      return;
    }
    if (
      agyWorkingUiMode !== "idle" &&
      (activity.type === "thinking_delta" ||
        activity.type === "text" ||
        activity.type === "tool_start" ||
        activity.type === "bridge_call" ||
        activity.type === "result")
    ) {
      setAgyCompactingUi(false);
    }
    trackAgySubagent(subagentRoster, activity);
    if (
      (activity.type === "tool_start" ||
        activity.type === "tool_done" ||
        activity.type === "tool_error") &&
      isAgySubagentTool(activity.name)
    ) {
      if (activity.type === "tool_start") {
        subagentSpawnedThisTurn = true;
        if (JSON.stringify(activity.args ?? {}).includes("teamwork_preview")) {
          teamworkLaunchedThisTurn = true;
        }
      }
      renderAgyStatusWidget();
      updateAgyTasksWidget();
    }
    if (
      (activity.type === "tool_start" || activity.type === "tool_done") &&
      activity.name === "update_steps"
    ) {
      const parsedSteps = parseAgyStepsArg(activity.args);
      if (parsedSteps) {
        liveSteps = hasOpenAgySteps(parsedSteps) ? parsedSteps : [];
        renderAgyStatusWidget();
      }
    }
    if (activity.type === "usage") {
      const nextContextTokens = agyContextTokens(activity.usage);
      const compaction = detectAgyCompaction(observedContextTokens, nextContextTokens);
      if (compaction) {
        const marker: AgyCompactionMarker = {
          version: 1,
          ...compaction,
          detectedAt: new Date().toISOString(),
        };
        try {
          pi.appendEntry(AGY_COMPACTION_ENTRY, marker);
        } catch {
          // Session replaced mid-activity; the marker is advisory only.
        }
      }
      observedContextTokens = nextContextTokens;
      requestFooterRender?.();
      return;
    }
    if (
      (activity.type === "tool_start" ||
        activity.type === "tool_done" ||
        activity.type === "tool_error") &&
      (activity.name === "run_command" || activity.name === "schedule")
    ) {
      // ACTIVE arrives before a sleeping command completes. Start the
      // independent filesystem scan now instead of waiting for onSettled,
      // then retry once in case the task log and holder fd are still racing.
      updateAgyTasksWidget();
      if (activity.type === "tool_start") {
        const retry = setTimeout(updateAgyTasksWidget, 500);
        retry.unref?.();
      }
    }
  }

  pi.registerTool({
    name: WRAPPER_TOOL_NAME,
    label: "antigravity",
    description: WRAPPER_TOOL_DESCRIPTION,
    parameters: Type.Object({
      tool: Type.String(),
      input: Type.Unknown(),
    }),
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      const recorded = replay.take(toolCallId);
      if (!recorded) {
        throw new Error(`No recorded antigravity result for "${params.tool}".`);
      }
      if (!recorded.diff && isAgyEditTool(params.tool)) {
        try {
          recorded.diff = await computeAgyToolDiff(
            params.tool,
            params.input,
            ctx?.cwd,
            recorded.conversationId,
            recorded.stepId,
            recorded.output,
          );
        } catch {
          // Diff computation is best-effort and must not fail the tool execution
        }
      }
      const isError = recorded.isError === true || Boolean(recorded.error);
      const rawBody = recorded.error ?? recorded.output ?? "";
      const body = rawBody.replace(/\r/g, "");
      return {
        content: [{ type: "text", text: body ? body.slice(0, 16_000) : "(no output)" }],
        details: recorded,
        isError,
      };
    },
    renderCall(args, theme) {
      return new Text(formatAgyCall(args.tool, args.input, theme, { includeSummary: false }), 0, 0);
    },
    renderResult(result, { expanded }, theme, context) {
      const rawBody = result.content[0]?.type === "text" ? result.content[0].text : "";
      const body = rawBody.replace(/\r/g, "");
      const details = result.details as RecordedAgyTool | undefined;
      const tool = details?.agyTool ?? "tool";
      const isError = context.isError || details?.isError === true || Boolean(details?.error);

      if (details?.diff) {
        const rendered = safeRenderDiff(details.diff, theme);
        return new Text(`\n${rendered}`, 0, 0);
      }

      const secs =
        typeof details?.durationSeconds === "number"
          ? theme.fg("muted", `(${details.durationSeconds.toFixed(2)}s)`)
          : "";
      const { counts } = summarizeAgyResult(tool, details?.output);

      const icon = isError ? theme.fg("error", "✗") : theme.fg("success", "✓");
      const hasExitInBody = /(?:The\s+)?command\s+exited\s+with\s+code/i.test(body);
      const exitSuffix =
        isError && details?.exitCode !== undefined && !hasExitInBody
          ? theme.fg("error", `Command exited with code ${details.exitCode}`)
          : "";

      const parts = [
        icon,
        counts ? theme.fg("muted", counts) : "",
        exitSuffix,
        secs,
      ].filter(Boolean);

      let text = parts.join(" ");

      const outputLines = cleanToolOutputLines(body);
      if (outputLines.length > 0 && body !== "(no output)") {
        const maxLines = 5;
        const shown = expanded ? outputLines : outputLines.slice(0, maxLines);
        text += `\n${shown.map((line) => theme.fg("toolOutput", line)).join("\n")}`;
        if (!expanded && outputLines.length > maxLines) {
          const expandHint =
            typeof (context as { keyHint?: unknown }).keyHint === "function"
              ? (context as { keyHint: (id: string, desc: string) => string }).keyHint(
                  "app.tools.expand",
                  "to expand",
                )
              : "";
          text += theme.fg(
            "muted",
            `\n… +${outputLines.length - maxLines} lines (${expandHint || "ctrl+o to expand"})`,
          );
        }
      } else if (isError && !exitSuffix) {
        text += `\n${theme.fg("error", "failed")}`;
      }

      return new Text(text, 0, 0);
    },
  });

  pi.registerToolRenderer?.(createSummaryToolRendererResolver(toolSummaries));

  const registerAntigravityProvider = (models: AgyModelInfo[]) => {
    const visibleModels = models.filter((model) => !isAgyModelHidden(model.id));
    pi.registerProvider("antigravity", {
      name: "Google Antigravity (agy)",
      baseUrl: "agy://local-stream-json",
      apiKey: "agy-local-session",
      api: "antigravity-stream-json",
      models: visibleModels.map(toProviderModel),
      streamSimple: streamAntigravity(
        runtime,
        service,
        replay,
        bridge,
        (outcome) => {
          setAgyCompactingUi(false);
          lastSettledOutcome = outcome;
          lastSettledSpawnedSubagent = subagentSpawnedThisTurn;
          subagentSpawnedThisTurn = false;
          const hadOneShotBoost = oneShotBoost;
          oneShotBoost = false;
          const grillCompleted =
            isGrillActive() && inspectGrillResponseMarker(outcome?.responseText ?? "");
          if (hadOneShotBoost || teamworkLaunchedThisTurn || grillCompleted) {
            if (teamworkLaunchedThisTurn) {
              teamworkLaunchedThisTurn = false;
              oneShotTeamwork = false;
              sessionTeamworkMode = false;
            }
            if (grillCompleted) {
              oneShotGrill = false;
              sessionGrillMode = false;
            }
            updateOrchestrationStatus(tasksUi);
          }
          updateAgyTasksWidget();
        },
        getBootstrapSuffix,
        isActiveTool,
        handleAgyActivity,
        createAntigravityRuntime,
        (modelId) =>
          currentCache.models.find((candidate) => candidate.id === modelId) ??
          ALL_FALLBACK_MODELS.find((candidate) => candidate.id === modelId),
        getProcessProfile,
        bridgeManager.processRevision,
        getSystemPromptRelay,
        isBoostActive,
        getOneShotConsult,
        () => currentCache.models,
        (consult) => {
          lastConsultUsed = consult;
          if (tasksUi) updateConsultStatus(tasksUi);
        },
        isTeamworkActive,
        () => {
          if (!activeSessionCtx) return undefined;
          const probedBranch = probeCtx(() => activeSessionCtx?.sessionManager.getBranch());
          return probedBranch.stale ? undefined : probedBranch.value;
        },
        isGoalActive,
        (request, options) => {
          sessionGrillMode = false;
          oneShotGrill = false;
          if (!activeGoal || activeGoal.request !== request) {
            activeGoal = {
              request,
              startedAt: Date.now(),
              continuations: 0,
              boost: options?.boost,
            };
          } else {
            activeGoal.paused = undefined;
            if (options?.boost) {
              activeGoal.boost = true;
            }
          }
          persistGoalState();
          updateOrchestrationStatus(tasksUi);
        },
        isGrillActive,
        isSwarmActive,
        () => refreshOrchestratorState().config,
        (modelId) => {
          if (!activeSessionCtx) return undefined;
          const probed = probeCtx(() =>
            activeSessionCtx!.modelRegistry
              .getAvailable()
              .filter((m) => m.provider === "google-ai-ultra"),
          );
          if (probed.stale || probed.value.length === 0) return undefined;
          const exact = probed.value.find((m) => m.id.toLowerCase() === modelId.toLowerCase());
          const fallback = exact ?? probed.value[0];
          return fallback ? `${fallback.provider}/${fallback.id}` : undefined;
        },
      ),
    });
  };

  registerAntigravityProvider(currentCache.models);

  async function getWarmAcpDiscoveredModels(): Promise<AgyModelInfo[] | undefined> {
    try {
      const snap = await runAntigravity(runtime, service.snapshot);
      return snap.executor.discoveredModels;
    } catch {
      return undefined;
    }
  }

  let modelRefreshInFlight: Promise<void> | undefined;
  let pendingLeaveAgyPromise: Promise<void> | undefined;

  async function refreshStaleModelsWhenSelected(): Promise<void> {
    if (modelCacheIsFresh(currentCache)) return;
    if (modelRefreshInFlight) return modelRefreshInFlight;
    modelRefreshInFlight = (async () => {
      const acpModels = await getWarmAcpDiscoveredModels();
      const fresh = await discoverModels(true, acpModels);
      currentCache = fresh;
      registerAntigravityProvider(fresh.models);
    })().finally(() => {
      modelRefreshInFlight = undefined;
    });
    return modelRefreshInFlight;
  }

  function triggerBackgroundModelRefresh(): void {
    if (modelCacheIsFresh(currentCache) || modelRefreshInFlight) return;
    void refreshStaleModelsWhenSelected().catch((error) => {
      console.error("pi-agy: background model refresh failed", error);
    });
  }

  // Startup registration must stay synchronous, and the picker needs a
  // correct list even when the default model is not from antigravity (the
  // session_start/model_select hooks only refresh once agy is selected): a
  // no-op for fresh caches, otherwise a background heal of the registration.
  triggerBackgroundModelRefresh();

  pi.on("before_agent_start", async (event, ctx) => {
    clearIdleDriverReleaseTimer();
    const provider = probeCtx(() => ctx.model?.provider);
    if (!provider.stale) {
      syncWrapperToolActivation(provider.value);
      if (provider.value === "antigravity") {
        if (pendingLeaveAgyPromise) {
          await pendingLeaveAgyPromise.catch(() => {});
        }
        await reconcileExternalAuthSignal(ctx);
      }
    }
    captureSkills(event.systemPromptOptions?.skills);
    refreshSkillTools();
  });

  // While a Boost, Teamwork, or subagent-bearing turn is streaming, pressing
  // Enter in the main editor normally queues a "steer" message that stalls
  // until every subagent finishes. Route it to the parallel /btw conversation
  // so the user can keep chatting immediately; Alt+Enter ("followUp") still
  // queues for the main session.
  pi.on("input", async (event, ctx) => {
    const probe = probeCtx(() => ctx.model?.provider);
    const intercepted = shouldInterceptSubagentSteerInput({
      source: event.source,
      streamingBehavior: event.streamingBehavior,
      text: event.text,
      hasImages: Boolean(event.images && event.images.length > 0),
      provider: probe.stale ? undefined : probe.value,
      agyAgentActive,
      isBoostActive: isBoostActive(),
      isTeamworkActive: isTeamworkActive(),
      isSwarmActive: isSwarmActive(),
      subagentSpawnedThisTurn,
    });
    if (!intercepted) {
      return;
    }
    const payload: AgyBtwInterceptPayload<ExtensionContext> = { text: intercepted, ctx };
    pi.events.emit(AGY_BTW_INTERCEPT_EVENT, payload);
    if (!payload.handled) {
      return;
    }
    await payload.promise;
    return { action: "handled" };
  });

  // The agy stream reports tool starts immediately, but its DONE event can be
  // delayed by a sleeping command. Poll the independent filesystem task
  // source while the agent or any discovered task is live, then stop when
  // both are idle. This keeps the widget current without a permanent timer.
  let sessionNamePollTimer: ReturnType<typeof setInterval> | undefined;

  function ensureSessionNamePolling(): void {
    if (sessionNamePollTimer) return;
    sessionNamePollTimer = setInterval(() => {
      void syncSessionNameToAgy().catch(() => {});
    }, 2_000);
    sessionNamePollTimer.unref?.();
  }

  pi.on("agent_start", (_event, ctx) => {
    activeSessionCtx = ctx;
    subagentSpawnedThisTurn = false;
    const probe = probeCtx(() => ctx.model?.provider);
    if (probe.stale || probe.value !== "antigravity") return;
    if (activeGoal?.paused) {
      activeGoal.paused = undefined;
      persistGoalState(ctx);
      updateOrchestrationStatus(ctx.ui);
    }
    agyAgentActive = true;
    void syncSessionNameToAgy(ctx).catch(() => {});
    updateAgyTasksWidget();
    reconcileWidgetPolling();
  });

  const collectLatestTurnAssistantInfo = (
    branch: readonly unknown[] | undefined,
  ): { stopReason?: string; errorMessage?: string; text: string } => {
    if (!Array.isArray(branch)) return { text: "" };
    const texts: string[] = [];
    let latestStopReason: string | undefined;
    let latestErrorMessage: string | undefined;
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i] as {
        type?: unknown;
        message?: {
          role?: unknown;
          stopReason?: unknown;
          errorMessage?: unknown;
          content?: unknown;
        };
      };
      if (!entry || typeof entry !== "object" || entry.type !== "message" || !entry.message) {
        continue;
      }
      if (entry.message.role === "user") {
        break;
      }
      if (entry.message.role === "assistant") {
        if (!latestStopReason && typeof entry.message.stopReason === "string") {
          latestStopReason = entry.message.stopReason;
        }
        if (!latestErrorMessage && typeof entry.message.errorMessage === "string") {
          latestErrorMessage = entry.message.errorMessage;
        }
        if (typeof entry.message.content === "string") {
          texts.push(entry.message.content);
        } else if (Array.isArray(entry.message.content)) {
          for (const part of entry.message.content) {
            if (
              part &&
              typeof part === "object" &&
              "type" in part &&
              (part as { type?: unknown }).type === "text" &&
              "text" in part &&
              typeof (part as { text?: unknown }).text === "string"
            ) {
              texts.push((part as { text: string }).text);
            }
          }
        }
      }
    }
    return { stopReason: latestStopReason, text: texts.join("\n") };
  };

  let usagePrewarmController: AbortController | undefined;
  let deferredStartupTimer: ReturnType<typeof setTimeout> | undefined;
  let deferredSweepTimer: ReturnType<typeof setTimeout> | undefined;
  const clearDeferredSessionTimers = () => {
    if (deferredStartupTimer) {
      clearTimeout(deferredStartupTimer);
      deferredStartupTimer = undefined;
    }
    if (deferredSweepTimer) {
      clearTimeout(deferredSweepTimer);
      deferredSweepTimer = undefined;
    }
  };
  const triggerUsagePrewarm = (
    ctx: ExtensionContext | undefined,
    options?: { staleMs?: number },
  ) => {
    if (!ctx?.hasUI) return;
    if (usagePrewarmController) {
      if (options?.staleMs === 0) {
        usagePrewarmController.abort();
        usagePrewarmController = undefined;
      } else {
        return;
      }
    }
    const controller = new AbortController();
    usagePrewarmController = controller;
    void prewarmAgyUsage({ signal: controller.signal, staleMs: options?.staleMs }).finally(() => {
      if (usagePrewarmController === controller) usagePrewarmController = undefined;
    });
  };

  pi.on("agent_settled", async (event, ctx: ExtensionContext) => {
    persistToolSummaries();
    toolSummaries.clearTransient();
    setAgyCompactingUi(false);
    const settledOutcome = lastSettledOutcome;
    lastSettledOutcome = undefined;
    if (ctx.model?.provider === "antigravity" || settledOutcome) {
      triggerUsagePrewarm(ctx);
    }
    const hadSubagentThisTurn = lastSettledSpawnedSubagent || subagentSpawnedThisTurn;
    lastSettledSpawnedSubagent = false;
    subagentSpawnedThisTurn = false;
    const hadOneShotBoost = oneShotBoost;
    oneShotBoost = false;
    let grillCompleted = false;
    if (isGrillActive()) {
      const branchProbe = probeCtx(() => ctx.sessionManager.getBranch());
      const branchInfo = collectLatestTurnAssistantInfo(
        branchProbe.stale ? undefined : branchProbe.value,
      );
      grillCompleted = inspectGrillResponseMarker(
        branchInfo.text || settledOutcome?.responseText || "",
      );
    }
    let swarmCompleted = false;
    if (oneShotSwarm && !sessionSwarmMode) {
      try {
        const snap = await runAntigravity(runtime, service.snapshot);
        if (snap.conversationId) {
          const swarm = await readAgySwarmSnapshot(snap.conversationId).catch(() => undefined);
          if (swarm) latestSwarmSnapshot = swarm;
          if (!swarm || swarm.done) swarmCompleted = true;
        } else {
          swarmCompleted = true;
        }
      } catch {
        // Ignore snapshot errors on turn settlement
      }
    }
    if (event.aborted && latestSwarmSnapshot) {
      const prev = lastSwarmWakeSeqBySwarm.get(latestSwarmSnapshot.swarmId) ?? 0;
      lastSwarmWakeSeqBySwarm.set(
        latestSwarmSnapshot.swarmId,
        Math.max(prev, latestSwarmSnapshot.headSeq),
      );
    }
    if (hadOneShotBoost || teamworkLaunchedThisTurn || grillCompleted || swarmCompleted) {
      if (teamworkLaunchedThisTurn) {
        teamworkLaunchedThisTurn = false;
        oneShotTeamwork = false;
        sessionTeamworkMode = false;
      }
      if (grillCompleted) {
        oneShotGrill = false;
        sessionGrillMode = false;
      }
      if (swarmCompleted) {
        oneShotSwarm = false;
      }
      const ui = probeCtx(() => ctx.ui);
      if (!ui.stale && ui.value) updateOrchestrationStatus(ui.value);
    }
    const consultRecord = lastConsultUsed ?? oneShotConsult;
    const finishedConsult = oneShotConsult;
    oneShotConsult = undefined;
    lastConsultUsed = undefined;
    if (consultRecord) {
      const ui = probeCtx(() => ctx.ui);
      if (!ui.stale && ui.value) updateConsultStatus(ui.value);
      if (finishedConsult?.restoreModel) {
        try {
          await pi.setModel(finishedConsult.restoreModel);
          if (finishedConsult.restoreThinkingLevel) {
            pi.setThinkingLevel(finishedConsult.restoreThinkingLevel);
          }
        } catch {
          // Best-effort restore
        }
      }
    }
    activeSessionCtx = ctx;
    const probe = probeCtx(() => ctx.model?.provider);
    if (!probe.stale && (probe.value === "antigravity" || agyAgentActive)) {
      agyAgentActive = false;
      updateAgyTasksWidget();
    }
    await persistConversationState(ctx);
    await reconcileExternalAuthSignal(ctx);
    armIdleDriverReleaseTimer();
    if (currentCache.source === "fallback") {
      const acpModels = await getWarmAcpDiscoveredModels();
      if (acpModels?.length) {
        currentCache = {
          fetchedAt: Date.now(),
          source: "live",
          models: normalizeModels(acpModels),
        };
        registerAntigravityProvider(currentCache.models);
        try {
          writeJson(modelCacheFile(), currentCache);
        } catch {}
      }
    }
    if (activeGoal) {
      const uiProbe = probeCtx(() => ctx.ui);
      const ui = !uiProbe.stale && uiProbe.value ? uiProbe.value : tasksUi;
      const branchProbe = probeCtx(() => ctx.sessionManager.getBranch());
      const branchInfo = collectLatestTurnAssistantInfo(
        branchProbe.stale ? undefined : branchProbe.value,
      );
      const decision = decideGoalSettlement({
        aborted: event.aborted,
        settled: Boolean(settledOutcome),
        stopReason: settledOutcome?.stopReason ?? branchInfo.stopReason,
        errorMessage: branchInfo.errorMessage,
        responseText: branchInfo.text || settledOutcome?.responseText || "",
        hadSubagentActivity: hadSubagentThisTurn || hasRunningSubagent(),
        continuations: activeGoal.continuations,
      });
      if (decision === "complete" || decision === "cancelled") {
        activeGoal = undefined;
        persistGoalState(ctx);
        updateOrchestrationStatus(ui);
        try {
          ui?.notify(
            decision === "complete" ? "Goal completed." : "Goal cancelled.",
            "info",
          );
        } catch {
          // Best-effort UI notification
        }
      } else if (decision === "aborted") {
        activeGoal = undefined;
        persistGoalState(ctx);
        updateOrchestrationStatus(ui);
      } else if (decision === "error") {
        activeGoal.paused = true;
        persistGoalState(ctx);
        updateOrchestrationStatus(ui);
        try {
          ui?.notify(
            'Goal paused after turn error — send a message (e.g. "continue") to resume, or "/goal off" to cancel.',
            "warning",
          );
        } catch {
          // Best-effort UI notification
        }
      } else if (decision === "max_continuations") {
        activeGoal = undefined;
        persistGoalState(ctx);
        updateOrchestrationStatus(ui);
        try {
          ui?.notify(
            `Goal stopped after reaching maximum continuations (${MAX_GOAL_CONTINUATIONS}).`,
            "warning",
          );
        } catch {
          // Best-effort UI notification
        }
      } else if (decision === "continue") {
        activeGoal.paused = undefined;
        activeGoal.continuations += 1;
        persistGoalState(ctx);
        updateOrchestrationStatus(ui);
        pi.sendUserMessage(
          buildGoalContinuationPrompt(
            activeGoal.request,
            Date.now() - activeGoal.startedAt,
            activeGoal.continuations,
          ),
        );
      }
    }
    invalidateFooter?.();
    requestFooterRender?.();
  });

  // The display-only `antigravity` wrapper tool only matters while an agy
  // model is active (the provider synthesizes its toolCalls from recorded
  // agy activity). Keep it out of every other model's tool payload: sync
  // active-tool state whenever the selected model changes, including the
  // session's initial restore.
  const syncWrapperToolActivation = (provider: string | undefined) => {
    try {
      const next = wrapperToolActiveAfterModelSwitch(
        pi.getActiveTools(),
        WRAPPER_TOOL_NAME,
        provider,
        "antigravity",
      );
      if (next) pi.setActiveTools([...next]);
    } catch {
      // Tool APIs unavailable (print/RPC edge) — leave the set untouched.
    }
  };

  pi.on("session_start", async (event, ctx: ExtensionContext) => {
    const isReload = (event as { reason?: string } | undefined)?.reason === "reload";
    const reloadMeta = pendingReloadCompatibility;
    pendingReloadCompatibility = undefined;
    let adoptedWarmReload = isReload && Boolean(reloadMeta);
    clearDeferredSessionTimers();
    cachedSessionNameEntry = undefined;
    activeSessionCtx = ctx;

    // Validate warm reload compatibility AFTER Pi has populated CLI flags (`--agy-tools`)
    // and loaded settings (`antigravity.driver`, auth state).
    if (adoptedWarmReload && reloadMeta) {
      const effectiveToolMode = getToolMode();
      const effectiveDriverMode = resolveAgyDriverMode();
      if (effectiveDriverMode !== reloadMeta.driverMode) {
        await runAntigravity(runtime, service.switchDriverMode(effectiveDriverMode)).catch(() => {});
      }
      if (
        effectiveToolMode !== reloadMeta.toolMode ||
        BRIDGE_ENABLED !== reloadMeta.bridgeEnabled
      ) {
        await teardownBridge(true).catch(() => {});
        adoptedWarmReload = false;
      } else if (
        ctx.model?.provider !== "antigravity" &&
        (bridgeManager.isRegistered() || bridgeManager.isRunning())
      ) {
        // Do not keep an idle Antigravity TCP bridge open on non-agy sessions.
        await teardownBridge(true).catch(() => {});
      }
      const authChanged = await authSignalTracker.detectExternalChange().catch(() => false);
      if (authChanged) {
        await runAntigravity(runtime, service.recycleIdle("auth-change")).catch(() => false);
        triggerUsagePrewarm(ctx, { staleMs: 0 });
        void discoverModels(true)
          .then((fresh) => {
            currentCache = fresh;
            registerAntigravityProvider(fresh.models);
          })
          .catch(() => {});
      }
    } else {
      await authSignalTracker.syncBaseline().catch(() => {});
    }
    ensureAuthSignalWatcher();
    armIdleDriverReleaseTimer();
    const sessionReadProbe = probeCtx(() => {
      const entries =
        typeof ctx.sessionManager.getEntries === "function"
          ? ctx.sessionManager.getEntries()
          : ctx.sessionManager.getBranch();
      const branch = ctx.sessionManager.getBranch();
      const sessionId = ctx.sessionManager.getSessionId();
      return { entries, branch, sessionId };
    });
    const sessionEntries = sessionReadProbe.stale ? [] : sessionReadProbe.value.entries;
    const sessionBranch = sessionReadProbe.stale ? [] : sessionReadProbe.value.branch;
    const sessionId = sessionReadProbe.stale ? "" : sessionReadProbe.value.sessionId;
    toolSummaries.restoreFromEntries(sessionEntries);
    setAgyCompactingUi(false);
    if (!adoptedWarmReload) {
      titleSyncGate.reset();
    }
    oneShotConsult = undefined;
    lastConsultUsed = undefined;
    oneShotBoost = false;
    oneShotTeamwork = false;
    oneShotGrill = false;
    oneShotSwarm = false;
    latestSwarmSnapshot = undefined;
    swarmFooterHidden = false;
    liveSteps = [];
    lastRenderedSwarmKey = "";
    lastRenderedStepsKey = "";
    lastSwarmWakeSeqBySwarm.clear();
    teamworkLaunchedThisTurn = false;
    persistedGoalKey = undefined;
    const restoredGoal =
      event.reason !== "new" && event.reason !== "fork"
        ? restorableAgyGoalState(sessionBranch, sessionId)
        : undefined;
    activeGoal = restoredGoal
      ? {
          request: restoredGoal.request,
          startedAt: restoredGoal.startedAt,
          continuations: restoredGoal.continuations,
          boost: restoredGoal.boost,
          paused: restoredGoal.paused,
        }
      : undefined;
    if (restoredGoal) {
      persistedGoalKey = JSON.stringify(restoredGoal);
    }
    lastSettledOutcome = undefined;
    lastSettledSpawnedSubagent = false;
    if (event.reason === "new") {
      sessionBoostMode = false;
      sessionTeamworkMode = false;
      sessionGrillMode = false;
      sessionSwarmMode = false;
    }
    ensureSessionNamePolling();
    syncWrapperToolActivation(ctx.model?.provider);
    refreshToolModeStatus(ctx);
    if (!isReload && ctx.model?.provider === "antigravity") {
      triggerUsagePrewarm(ctx);
    }
    selectedModelKey = ctx.model ? `${ctx.model.provider}:${ctx.model.id}` : undefined;
    const restored =
      event.reason !== "fork" && ctx.model?.provider === "antigravity"
        ? restorableAgyConversation(
            sessionBranch,
            sessionId,
            ctx.cwd,
            getToolMode(),
            BRIDGE_ENABLED ? mcpConfig.serverName : undefined,
          )
        : undefined;
    let compatibleRestore =
      restored &&
      (await agyConversationExists(restored.conversationId))
        ? restored
        : undefined;
    let nativeForkedState: PersistedAgyConversation | undefined;
    if (!compatibleRestore && event.reason === "fork" && ctx.model?.provider === "antigravity") {
      const forkable = forkableAgyConversation(
        sessionBranch,
        sessionId,
        ctx.cwd,
        getToolMode(),
        BRIDGE_ENABLED ? mcpConfig.serverName : undefined,
      );
      if (forkable && (await agyConversationExists(forkable.conversationId))) {
        const forkedConversationId = await runAntigravity(
          runtime,
          service.forkSession({
            conversationId: forkable.conversationId,
            cwd: ctx.cwd,
            ...(forkable.lastMessageId ? { forkMessageId: forkable.lastMessageId } : {}),
          }),
        ).catch(() => undefined);
        if (forkedConversationId) {
          nativeForkedState = {
            ...forkable,
            sessionId,
            conversationId: forkedConversationId,
          };
          compatibleRestore = nativeForkedState;
        }
      }
    }
    const previousConversationId = await captureActiveConversationId();
    // Rebuild from Pi history when no compatible conversation can be restored
    // (e.g. tool mode changed or context-changing entries followed the marker).
    await runAntigravity(
      runtime,
      service.setSession(ctx.cwd, undefined, !compatibleRestore && event.reason !== "new"),
    );
    if (previousConversationId && previousConversationId !== compatibleRestore?.conversationId) {
      detachConversationMetadata(previousConversationId, 250);
    }
    if (!isReload) {
      deferredSweepTimer = setTimeout(() => {
        deferredSweepTimer = undefined;
        void scheduleBackgroundPiToolsSweep();
      }, 1_500);
      deferredSweepTimer.unref?.();
    }
    if (compatibleRestore) {
      trackedConversationId = compatibleRestore.conversationId;
      await runAntigravity(
        runtime,
        service.restoreConversation({
          conversationId: compatibleRestore.conversationId,
          modelId: compatibleRestore.modelId,
          cwd: compatibleRestore.cwd,
          turns: compatibleRestore.turns,
          usage: compatibleRestore.usage,
          ...(compatibleRestore.lastMessageId
            ? { lastMessageId: compatibleRestore.lastMessageId }
            : {}),
        }),
      );
      observedContextTokens = compatibleRestore.contextTokens;
      if (
        !adoptedWarmReload ||
        observedNativeSteps === undefined ||
        previousConversationId !== compatibleRestore.conversationId
      ) {
        refreshObservedNativeSteps(compatibleRestore.conversationId);
      }
      persistedConversationKey = conversationStateKey(compatibleRestore);
      if (nativeForkedState) {
        pi.appendEntry(AGY_CONVERSATION_STATE_ENTRY, nativeForkedState);
      }
      await syncSessionNameToAgy(ctx, compatibleRestore.conversationId, sessionEntries);
    } else {
      observedContextTokens = undefined;
      observedNativeSteps = undefined;
      persistedConversationKey = undefined;
      subagentRoster.clear();
    }
    if (ctx.hasUI) tasksUi = ctx.ui;
    tasksSessionCwd = ctx.cwd;
    lastRenderedLive = -1;
    lastRenderedArtifacts = -1;
    lastRenderedSubagents = -1;
    if (!isReload) {
      updateAgyTasksWidget();
    }
    renderAgyStatusWidget(true);
    if (ctx.hasUI) {
      installAgyFooter(ctx);
      updateOrchestrationStatus(ctx.ui);
      updateConsultStatus(ctx.ui);
    }
    // The pi-tool bridge is only useful while an Antigravity model is
    // selected: register lazily here (session resumed on an agy model) and on
    // model_select; non-agy sessions never touch agy at all.
    if (ctx.model?.provider === "antigravity") {
      await ensureBridgeRegistered(ctx.ui);
      if (!isReload) {
        triggerBackgroundModelRefresh();
      }
    }
    if (isReload) {
      deferredStartupTimer = setTimeout(() => {
        deferredStartupTimer = undefined;
        updateAgyTasksWidget();
        if (activeSessionCtx?.model?.provider === "antigravity") {
          triggerUsagePrewarm(activeSessionCtx);
          triggerBackgroundModelRefresh();
        }
      }, 80);
      deferredStartupTimer.unref?.();
    }
  });

  pi.on("thinking_level_select", async () => {
    requestFooterRender?.();
  });

  pi.on("model_select", async (event, ctx) => {
    activeSessionCtx = ctx;
    syncWrapperToolActivation(event.model?.provider);
    refreshToolModeStatus(ctx);
    const nextModelKey = event.model ? `${event.model.provider}:${event.model.id}` : undefined;
    if (
      selectedModelKey?.startsWith("antigravity:") &&
      !nextModelKey?.startsWith("antigravity:")
    ) {
      // Another provider/model can add context that the mutable agy
      // conversation never saw. Force a branch bootstrap when agy is selected
      // again instead of silently resuming stale native history — run the
      // child-process recycle asynchronously so `/model` closes instantaneously.
      observedContextTokens = undefined;
      observedNativeSteps = undefined;
      persistedConversationKey = undefined;
      const cwd = probeCtx(() => ctx.cwd);
      if (!cwd.stale) {
        const targetCwd = cwd.value;
        const prev = pendingLeaveAgyPromise;
        const job = (async () => {
          await prev?.catch(() => {});
          const previousConversationId = await captureActiveConversationId();
          await runAntigravity(runtime, service.setSession(targetCwd, undefined, true));
          detachConversationMetadata(previousConversationId);
        })()
          .catch(() => {
            // Runtime may already be shut down if the session exited mid-switch.
          })
          .finally(() => {
            if (pendingLeaveAgyPromise === job) pendingLeaveAgyPromise = undefined;
          });
        pendingLeaveAgyPromise = job;
      }
    }
    selectedModelKey = nextModelKey;
    if (event.model?.provider === "antigravity") {
      const ui = probeCtx(() => ctx?.ui);
      await ensureBridgeRegistered(ui.stale ? undefined : ui.value);
      triggerBackgroundModelRefresh();
      if (!ui.stale && ui.value) {
        updateOrchestrationStatus(ui.value);
        updateConsultStatus(ui.value);
      }
    } else {
      setAgyCompactingUi(false);
      const ui = probeCtx(() => ctx?.ui);
      if (!ui.stale && ui.value) {
        try {
          ui.value.setStatus("agy-boost", undefined);
          ui.value.setStatus("agy-teamwork", undefined);
          ui.value.setStatus("agy-grill", undefined);
          ui.value.setStatus("agy-goal", undefined);
          ui.value.setStatus("agy-consult", undefined);
        } catch {
          // Best effort
        }
      }
    }
    requestFooterRender?.();
  });

  pi.on("session_before_tree", async (event, ctx: ExtensionContext) => {
    activeSessionCtx = ctx;
    const probe = probeCtx(() => ({
      provider: ctx.model?.provider,
      targetEntry: ctx.sessionManager.getEntry(event.preparation.targetId),
    }));
    if (probe.stale || probe.value.provider !== "antigravity") return undefined;
    if (isSameBranchTipTreeNavigation(event.preparation, probe.value.targetEntry)) {
      return { cancel: true };
    }
    return undefined;
  });

  pi.on("session_tree", async (event, ctx: ExtensionContext) => {
    // An agy conversation cannot be rewound mid-branch, so genuine rewinds or
    // summarized switches restart agy and bootstrap the selected branch.
    // Jumping to an un-diverged tip of a branch that already owns a live agy
    // conversation restores it in place and preserves its context bar.
    activeSessionCtx = ctx;
    setAgyCompactingUi(false);
    const probe = probeCtx(() => ({
      provider: ctx.model?.provider,
      cwd: ctx.cwd,
      sessionId: ctx.sessionManager.getSessionId(),
      branch: ctx.sessionManager.getBranch(),
      allEntries: ctx.sessionManager.getEntries(),
    }));
    if (probe.stale) return;
    const { provider, cwd, sessionId, branch, allEntries } = probe.value;
    syncWrapperToolActivation(provider);
    const previousConversationId = await captureActiveConversationId();
    const currentBridgeServer = BRIDGE_ENABLED ? mcpConfig.serverName : undefined;
    const treeCandidate =
      !event.summaryEntry && provider === "antigravity"
        ? restorableTreeAgyConversation(
            allEntries,
            branch,
            sessionId,
            cwd,
            getToolMode(),
            currentBridgeServer,
          )
        : undefined;
    let compatibleTreeRestore =
      treeCandidate && (await agyConversationExists(treeCandidate.state.conversationId))
        ? treeCandidate
        : undefined;

    if (!compatibleTreeRestore && !event.summaryEntry && provider === "antigravity") {
      // Mid-branch `/tree` rewind: when agy >= 1.5.28 recorded a step-keyed `lastMessageId`
      // on the target turn, fork natively at that exact turn via `_meta.jetbrains.air.fork`
      // so native tool traces and prompt cache up to that turn are preserved.
      const midForkCandidate = forkableTreeAgyConversation(
        allEntries,
        branch,
        sessionId,
        cwd,
        getToolMode(),
        currentBridgeServer,
      );
      if (midForkCandidate && (await agyConversationExists(midForkCandidate.conversationId))) {
        const forkedConversationId = await runAntigravity(
          runtime,
          service.forkSession({
            conversationId: midForkCandidate.conversationId,
            cwd,
            forkMessageId: midForkCandidate.lastMessageId,
          }),
        ).catch(() => undefined);
        if (forkedConversationId) {
          compatibleTreeRestore = {
            state: {
              ...midForkCandidate,
              sessionId,
              conversationId: forkedConversationId,
              bridgeServer: currentBridgeServer,
            },
            needsReanchor: true,
          };
        }
      }
    }

    if (compatibleTreeRestore) {
      const restoredState: PersistedAgyConversation = {
        ...compatibleTreeRestore.state,
        bridgeServer: currentBridgeServer,
      };
      const sameConversation =
        Boolean(previousConversationId) && previousConversationId === restoredState.conversationId;
      trackedConversationId = restoredState.conversationId;
      if (!sameConversation) {
        if (previousConversationId) detachConversationMetadata(previousConversationId);
        await runAntigravity(
          runtime,
          service.restoreConversation({
            conversationId: restoredState.conversationId,
            modelId: restoredState.modelId,
            cwd: restoredState.cwd,
            turns: restoredState.turns,
            usage: restoredState.usage,
            ...(restoredState.lastMessageId
              ? { lastMessageId: restoredState.lastMessageId }
              : {}),
          }),
        );
        observedContextTokens = restoredState.contextTokens;
        refreshObservedNativeSteps(restoredState.conversationId);
      } else {
        if (observedContextTokens === undefined) {
          observedContextTokens = restoredState.contextTokens;
        }
        if (observedNativeSteps === undefined) {
          refreshObservedNativeSteps(restoredState.conversationId);
        }
      }
      if (compatibleTreeRestore.needsReanchor) {
        try {
          pi.appendEntry(AGY_CONVERSATION_STATE_ENTRY, restoredState);
        } catch {
          // Session went stale mid-tree-restore.
        }
      }
      persistedConversationKey = conversationStateKey(restoredState);
      await syncSessionNameToAgy(ctx, restoredState.conversationId);
      if (!sameConversation) {
        subagentRoster.clear();
        setAgyTasksWidget(0);
        setAgyArtifactsWidget(0);
      }
    } else {
      await runAntigravity(runtime, service.setSession(cwd, undefined, true));
      detachConversationMetadata(previousConversationId);
      appendConversationReset(ctx);
      subagentRoster.clear();
      setAgyTasksWidget(0);
      setAgyArtifactsWidget(0);
    }

    persistedGoalKey = undefined;
    const restoredTreeGoal = restorableAgyGoalState(branch, sessionId);
    activeGoal = restoredTreeGoal
      ? {
          request: restoredTreeGoal.request,
          startedAt: restoredTreeGoal.startedAt,
          continuations: restoredTreeGoal.continuations,
          boost: restoredTreeGoal.boost,
          paused: restoredTreeGoal.paused,
        }
      : undefined;
    if (restoredTreeGoal) {
      persistedGoalKey = JSON.stringify(restoredTreeGoal);
    }
    const ui = probeCtx(() => ctx.ui);
    if (!ui.stale && ui.value) updateOrchestrationStatus(ui.value);
    renderAgyStatusWidget(true);
    invalidateFooter?.();
    requestFooterRender?.();
  });

  pi.on("session_before_compact", async (event, ctx: ExtensionContext) => {
    activeSessionCtx = ctx;
    const providerProbe = probeCtx(() => ctx.model?.provider);
    const isAgy = !providerProbe.stale && providerProbe.value === "antigravity";
    // Antigravity manages compaction natively inside `agy` (~300k for Gemini,
    // 1M for Claude). Cancel client-side post-turn threshold compaction AND
    // post-`stop` silent-overflow heuristics (`reason === "overflow" && !willRetry`),
    // which would needlessly destroy a healthy live `agy` conversation after a
    // completed turn. Real overflow errors (`willRetry === true`) and manual
    // `/compact` (`reason === "manual"`) remain active.
    if (
      isAgy &&
      (event.reason === "threshold" || (event.reason === "overflow" && !event.willRetry))
    ) {
      return { cancel: true };
    }
    const footprint = resolveBranchContextFootprint(event.branchEntries);
    const scoped = scopeCompactionPreparationToAgyCheckpoint(
      event.preparation,
      event.branchEntries,
      {
        isAntigravityProvider: isAgy,
        agyContextTokens: footprint.agyTokens ?? observedContextTokens,
      },
    );
    if (scoped.immediateCompaction) {
      return { compaction: scoped.immediateCompaction };
    }
    return undefined;
  });

  pi.on("session_compact", async (_event, ctx: ExtensionContext) => {
    // Pi manual/overflow compaction summarizes earlier history on the session
    // branch. Reset the agy conversation when relevant so the next agy turn
    // bootstraps from the compacted branch and clears pre-compaction tokens.
    activeSessionCtx = ctx;
    setAgyCompactingUi(false);
    const sessionProbe = probeCtx(() => ({
      cwd: ctx.cwd,
      provider: ctx.model?.provider,
      branch: ctx.sessionManager.getBranch(),
    }));
    if (sessionProbe.stale) return;
    const previousConversationId = await captureActiveConversationId();
    const hadAgyHistory =
      sessionProbe.value.provider === "antigravity" ||
      Boolean(previousConversationId) ||
      Boolean(trackedConversationId) ||
      sessionProbe.value.branch.some(
        (entry) =>
          entry.type === "custom" &&
          (entry.customType === AGY_CONVERSATION_STATE_ENTRY ||
            entry.customType === "pi-antigravity-conversation-state" ||
            entry.customType === AGY_COMPACTION_ENTRY ||
            entry.customType === AGY_STALL_ENTRY),
      );
    await runAntigravity(runtime, service.setSession(sessionProbe.value.cwd, undefined, true));
    detachConversationMetadata(previousConversationId);
    if (hadAgyHistory) {
      appendConversationReset(ctx);
    }
    subagentRoster.clear();
    setAgyTasksWidget(0);
    setAgyArtifactsWidget(0);
    renderAgyStatusWidget(true);
    invalidateFooter?.();
    requestFooterRender?.();
  });

  pi.on("session_shutdown", async (event) => {
    const isReload = (event as { reason?: string } | undefined)?.reason === "reload";
    clearDeferredSessionTimers();
    usagePrewarmController?.abort();
    usagePrewarmController = undefined;

    const snapshotAtShutdown = await runAntigravity(runtime, service.snapshot).catch(() => undefined);
    const shutdownConversationId = snapshotAtShutdown?.conversationId ?? trackedConversationId;

    const clearSessionUiState = () => {
      try {
        setAgyCompactingUi(false);
        tasksUi?.setStatus("antigravity", undefined);
        tasksUi?.setWidget(AGY_STATUS_WIDGET_KEY, undefined);
        tasksUi?.setWidget(AGY_TASKS_WIDGET_KEY, undefined);
        tasksUi?.setWidget(AGY_ARTIFACTS_WIDGET_KEY, undefined);
        tasksUi?.setStatus("agy-boost", undefined);
        tasksUi?.setStatus("agy-teamwork", undefined);
        tasksUi?.setStatus("agy-grill", undefined);
        tasksUi?.setStatus("agy-consult", undefined);
      } catch {
        // UI may already be gone.
      }
      tasksUi = undefined;
      widgetLiveCount = -1;
      widgetArtifactCount = -1;
      latestSwarmSnapshot = undefined;
      swarmFooterHidden = false;
      liveSteps = [];
      lastRenderedLive = -1;
      lastRenderedArtifacts = -1;
      lastRenderedSubagents = -1;
      lastRenderedSwarmKey = "";
      lastRenderedStepsKey = "";
      subagentRoster.clear();
      widgetScanInFlight = false;
    };

    if (sessionNamePollTimer) clearInterval(sessionNamePollTimer);
    sessionNamePollTimer = undefined;
    stopAuthWatcher?.();
    stopAuthWatcher = undefined;
    clearIdleDriverReleaseTimer();
    if (widgetPollTimer) clearInterval(widgetPollTimer);
    widgetPollTimer = undefined;
    widgetScanQueued = false;
    agyAgentActive = false;

    // Never hand off a runtime with an in-flight async lifecycle transition
    // (e.g. pendingLeaveAgyPromise from `/model`, switchingToolMode, or a live
    // turn) or when the session has already left Antigravity for another
    // provider — fall back to cold teardown so no old async switch mutates the
    // new instance and no idle TCP bridge lingers on non-agy sessions.
    const canWarmReload =
      isReload &&
      Boolean(selectedModelKey?.startsWith("antigravity:")) &&
      !pendingLeaveAgyPromise &&
      !switchingToolMode &&
      !snapshotAtShutdown?.hasLiveTurn;

    if (canWarmReload) {
      activeSessionCtx = undefined;
      sessionSelectorRenameListeners.delete(onSessionSelectorRename);
      clearSessionUiState();
      const stashedCid = shutdownConversationId;
      const liveExecutorMode = snapshotAtShutdown?.executor.mode;
      const stashedDriverMode: AgyDriverMode =
        liveExecutorMode === "persistent"
          ? "stream-json"
          : liveExecutorMode === "acp" || liveExecutorMode === "one-shot"
            ? liveExecutorMode
            : resolveAgyDriverMode();
      stashAgyReloadHandoff({
        fingerprint: reloadFingerprint,
        runtime,
        service,
        bridge,
        bridgeToken,
        bridgeManager,
        mcpConfig,
        piToolsAgent,
        authSignalTracker,
        toolMode: getToolMode(),
        driverMode: stashedDriverMode,
        bridgeEnabled: BRIDGE_ENABLED,
        trackedConversationId: stashedCid,
        observedNativeSteps,
        titleSyncSnapshot: titleSyncGate.snapshot(),
        liveActivitySink,
        notifyWarningSink,
        syncExitCleanup: createHandoffSyncExitCleanup(mcpConfig, piToolsAgent, stashedCid),
        dispose: createHandoffDispose(runtime, service, bridgeManager, piToolsAgent, stashedCid),
      });
      // Remove our own exit listener AFTER stashAgyReloadHandoff has attached
      // the slot's exit listener so there is zero gap without sync cleanup.
      process.removeListener("exit", detachOnProcessExit);
      return;
    }

    if (pendingLeaveAgyPromise) {
      await pendingLeaveAgyPromise.catch(() => {});
    }

    // Non-reload shutdown: skip syncSessionNameToAgy if the current title is already synced.
    if (!isReload && activeSessionCtx) {
      const titleProbe = probeSessionTitleContext(activeSessionCtx);
      const needsTitleSync =
        !titleProbe.stale &&
        titleProbe.value.isAgy &&
        !titleSyncGate.shouldSkip({
          sessionId: titleProbe.value.sessionId,
          conversationId: shutdownConversationId,
          explicitName: titleProbe.value.sessionName,
          leafId: titleProbe.value.leafId,
          entryCount: titleProbe.value.entryCount,
        });
      if (
        needsTitleSync &&
        (!shutdownConversationId || (await agyConversationExists(shutdownConversationId)))
      ) {
        await syncSessionNameToAgy(activeSessionCtx, shutdownConversationId, undefined, {
          skipDetach: true,
        }).catch(() => {});
      }
    }
    activeSessionCtx = undefined;
    await clearAgyReloadHandoff();

    // Group ids signalled at the top of shutdown; survivors get SIGKILL after
    // service.close has given SIGTERM its grace. Every target in this set was
    // verified by live ancestry or a current lsof hold moments earlier.
    const sweepTargets = new Set<number>();
    if (!isReload) {
      // Signal every process-group-leading child of our tracked agy processes.
      // agy >= 1.2.0 runs tasks in their own process groups, so killAllAgyTrees
      // (which only reaches agy's own group) leaves them running; ancestry is
      // proof of ownership here — no per-task attribution needed — while agy is
      // still alive to be their parent.
      try {
        const leaders = await agyGroupLeadingDescendants([...getAgyChildrenRegistry().live]);
        for (const pid of leaders) {
          sweepTargets.add(pid);
          signalAgyTree({ pid }, "SIGTERM");
        }
      } catch {
        // Process scan failed; service.close and killAllAgyTrees still run.
      }
      // Orphans recorded at earlier recycles are proven descendants of agy
      // processes this pi spawned — ours regardless of which conversation the
      // service snapshot currently names (or whether a /agy reset cleared it).
      // signalVerifiedAgyOrphans re-checks each record's identity first, so a
      // stale record can never signal a reused pid or a stranger's group.
      signalVerifiedAgyOrphans("SIGTERM");
      // Stop any live agy background tasks so closing pi leaves nothing
      // running silently. A task stop only ever signals proven log holders;
      // recorded orphans were covered above, and advisory matches are never
      // signalled.
      try {
        if (shutdownConversationId) {
          const tasks = await listAgyTasks(shutdownConversationId, {
            sessionCwd: tasksSessionCwd,
          });
          const live = tasks.filter((task) => task.pids.length > 0);
          const stopped = await Promise.all(live.map((task) => stopAgyTask(task)));
          for (const { pgids } of stopped) {
            for (const pgid of pgids) sweepTargets.add(pgid);
          }
        }
      } catch {
        // Runtime closed or scan failed; nothing to stop.
      }
    }
    // Close the runtime: aborts any in-flight agy child process, then tear
    // down the Effect runtime. Protect runtime.dispose / SIGKILL / orphan
    // cleanup via finally so a teardownBridge() failure cannot skip them.
    try {
      try {
        await runAntigravity(runtime, service.close);
      } catch {
        // Already closed.
      }
      process.removeListener("exit", detachOnProcessExit);
      sessionSelectorRenameListeners.delete(onSessionSelectorRename);
      // Exit detaches ONLY this instance's own conversation (never blocks on
      // other processes' locked DBs; stale orphans are swept off-thread).
      detachConversationMetadata(shutdownConversationId, 250);
      try {
        await teardownBridge(true);
      } catch {
        // Best-effort bridge teardown; always continue to runtime.dispose & SIGKILL.
      }
      clearSessionUiState();
    } finally {
      try {
        await runtime.dispose();
      } catch {
        // Disposed gracefully
      }
      if (!isReload) {
        // Escalate: any signalled group that still holds members ignored its
        // SIGTERM — force it now. -pgid addresses the group, so a dead leader's
        // pid can never be confused with a reused process. Recorded orphans go
        // through signalVerifiedAgyOrphans again — identity is re-checked, never
        // inherited from the earlier sweep.
        try {
          for (const pgid of await agyGroupSurvivors(sweepTargets)) {
            try {
              process.kill(-pgid, "SIGKILL");
            } catch {
              // Group already gone.
            }
          }
        } catch {
          // Escalation scan failed; killAllAgyTrees still runs.
        }
        signalVerifiedAgyOrphans("SIGKILL");
        // Sweep any remaining tracked agy process trees (including earlier turns
        // that finished logically while grandchildren held stdio open).
        killAllAgyTrees();
      }
      // Storage invariant: if `<cid>.db` was already deleted from disk before warm
      // `agy acp` exited, `agy acp`'s SIGTERM handler can flush an orphan summary
      // row into `conversation_summaries.db`. Purge any orphan index entry once the
      // daemon has terminated so `conversation_summaries.db` matches `conversations/*.db`.
      if (shutdownConversationId && !(await agyConversationExists(shutdownConversationId))) {
        await deleteDisposableAgyConversation(shutdownConversationId).catch(() => {});
      }
    }
  });

  pi.registerCommand("agy", {
    description:
      "Show agy status, or persistently toggle Pi tools / custom footer with tools|footer [on|off|status]",
    getArgumentCompletions: (prefix) =>
      [
        "tools",
        "tools on",
        "tools off",
        "tools status",
        "config",
        "config status",
        "config driver",
        "config driver acp",
        "config driver stream-json",
        "config driver one-shot",
        "config footer",
        "config footer on",
        "config footer off",
      ]
        .filter((value) => value.startsWith(prefix))
        .map((value) => ({ value, label: value })),
    handler: async (args, ctx) => {
      const [action, ...rest] = args.trim().split(/\s+/);
      if (action === "tools") return handleAgyToolsCommand(rest.join(" "), ctx);
      if (action === "config") return handleAgyConfigCommand(rest.join(" "), ctx);
      if (args.trim()) {
        ctx.ui.notify(
          'antigravity: use "/agy-tools", "/agy-config", "/m", "/boost", "/teamwork", "/grill-me", "/agy-reset", "/agy-models", "/agy-agents", "/agy-doctor", "/agy-subagents", "/agy-tasks", "/agy-artifacts", or "/agy-usage".',
          "error",
        );
        return;
      }
      const snapshot = await runAntigravity(runtime, service.snapshot);
      const id = snapshot.conversationId;
      if (id) await syncSessionNameToAgy(ctx, id);
      const piSessionName = probeCtx(() => ctx.sessionManager.getSessionName()?.trim());
      const metadata = id ? await readAgyConversationMetadata(id) : undefined;
      const metadataTitle =
        (!piSessionName.stale && piSessionName.value ? statusOneLine(piSessionName.value) : undefined) ??
        (metadata?.metadata?.title ? statusOneLine(metadata.metadata.title) : undefined);
      const title = metadataTitle || (id ? id.slice(0, 12) : "none — next turn starts fresh");
      const updated = metadata?.metadata?.updatedAt
        ? new Date(metadata.metadata.updatedAt).toLocaleString()
        : undefined;
      const details = [
        `model: ${snapshot.model ?? "unselected"}`,
        `turns: ${snapshot.turns}`,
        `driver: ${snapshot.executor.mode}/${snapshot.executor.state}${snapshot.executor.pid ? ` pid=${snapshot.executor.pid}` : ""}`,
        observedContextTokens === undefined
          ? undefined
          : `native context: ~${formatAgyContextTokens(observedContextTokens)}/${formatAgyContextTokens(AGY_PI_SCHEDULING_CONTEXT_WINDOW)}`,
        metadata?.metadata?.numSteps === undefined
          ? undefined
          : `native steps: ${metadata.metadata.numSteps}`,
        updated ? `updated: ${updated}` : undefined,
      ].filter((part): part is string => part !== undefined);
      let profile = "agent: none · mode: default";
      try {
        const configured = readAgyProcessProfile();
        const agent = getToolMode() === "pi" ? piToolsAgent.name : configured.agent;
        const boostState = ` · boost: ${sessionBoostMode ? "ON" : "OFF"} · teamwork: ${isTeamworkActive() ? "ON" : "OFF"} · grill: ${isGrillActive() ? "ON" : "OFF"} · swarm: ${isSwarmActive() ? "ON" : "OFF"}`;
        profile = `agent: ${agent ?? "none"} · mode: ${configured.mode ?? "default"} · tools: ${getToolMode()} · footer: ${getFooterMode()}${boostState}`;
      } catch (error) {
        profile = `profile error: ${error instanceof Error ? error.message : String(error)}`;
      }
      ctx.ui.notify(
        `antigravity: ${title}\nconversation: ${id ?? "none"}\n${details.join(" · ")}\n${profile}`,
        "info",
      );
    },
  });

  let cachedOrchestratorState: { config?: AgyOrchestratorConfig; source: "pi" | "agy" | "default" } =
    loadEffectiveAgyOrchestratorConfig();

  function refreshOrchestratorState(): {
    config?: AgyOrchestratorConfig;
    source: "pi" | "agy" | "default";
  } {
    cachedOrchestratorState = loadEffectiveAgyOrchestratorConfig();
    return cachedOrchestratorState;
  }

  function getOrchestratorState(): {
    config?: AgyOrchestratorConfig;
    source: "pi" | "agy" | "default";
  } {
    return cachedOrchestratorState;
  }

  function formatOrchestratorStatusLine(state = refreshOrchestratorState()): string {
    const badge = formatAgyOrchestratorBadge(state.config);
    if (!badge) return "preset default";
    const srcTag = state.source === "agy" ? " (from agy settings)" : "";
    return `${badge}${srcTag}`;
  }

  async function pickOrchestratorRoleInteractive(
    role: "planner" | "executor",
    currentValue: string | undefined,
    ctx: ExtensionCommandContext,
  ): Promise<string | null | undefined> {
    const roleLabel = role === "planner" ? "Planner" : "Executor";
    const catalog = getOrchestratorRoleCatalog(role, currentCache.models);
    const RESET_LABEL = "Preset default (clear override)";
    const modelOptions = [
      ...catalog.map((m) => `${m.name} (${m.id})`),
      RESET_LABEL,
    ];
    const pickedModel = await ctx.ui.select(
      `Select Orchestrator ${roleLabel} model (current: ${currentValue ?? "preset default"})`,
      modelOptions,
    );
    if (!pickedModel) return undefined;
    if (pickedModel === RESET_LABEL) return null;
    const chosen = catalog.find((m) => pickedModel.endsWith(`(${m.id})`));
    if (!chosen) return undefined;
    if (chosen.supportedEfforts.length === 0) return chosen.id;
    const effortOrder = ["low", "medium", "high", "xhigh", "max"] as const;
    const efforts = effortOrder.filter((e) => chosen.supportedEfforts.includes(e));
    const pickedEffort = await ctx.ui.select(
      `Select ${roleLabel} Effort for ${chosen.name}`,
      efforts,
    );
    if (!pickedEffort) return undefined;
    return `${chosen.id}-${pickedEffort}`;
  }

  async function persistOrchestratorConfig(
    nextConfig: AgyOrchestratorConfig | undefined,
    ctx: ExtensionCommandContext,
  ): Promise<void> {
    const normalized = normalizeAgyOrchestratorConfig(nextConfig);
    try {
      await saveAgyOrchestratorConfig(normalized);
      refreshOrchestratorState();
      invalidateFooter?.();
      requestFooterRender?.();
      const label = formatOrchestratorStatusLine(cachedOrchestratorState);
      ctx.ui.notify(
        normalized
          ? `antigravity: orchestrator set to ${label} (planner=${normalized.planner ?? "preset"}, executor=${normalized.executor ?? "preset"}).`
          : `antigravity: cleared Pi orchestrator override (effective: ${label}).`,
        "info",
      );
    } catch (error) {
      ctx.ui.notify(
        `antigravity: could not save orchestrator settings (${error instanceof Error ? error.message : String(error)}).`,
        "error",
      );
    }
  }

  async function handleAgyOrchestratorCommand(
    args: string,
    ctx: ExtensionCommandContext,
  ): Promise<void> {
    const trimmed = args.trim();
    const parts = trimmed ? trimmed.split(/\s+/) : [];
    const first = parts[0]?.toLowerCase() ?? "";

    const notifyStatus = () => {
      const state = refreshOrchestratorState();
      const planner = state.config?.planner ?? "preset default";
      const executor = state.config?.executor ?? "preset default";
      const sourceNote =
        state.source === "pi"
          ? "Pi settings (antigravity.orchestrator)"
          : state.source === "agy"
            ? "agy settings (~/.gemini/antigravity-cli/settings.json)"
            : "preset defaults";
      ctx.ui.notify(
        `antigravity orchestrator (${sourceNote}):\n- planner: ${planner}\n- executor: ${executor}\nUse /agy-orchestrator to configure interactively, or /agy-orchestrator <planner> <executor> (e.g. neon4 helium3, opus3 sonnet3).`,
        "info",
      );
    };

    if (!first) {
      if (ctx.hasUI && typeof ctx.ui.select === "function") {
        while (true) {
          const state = refreshOrchestratorState();
          const current = state.config ?? {};
          const DONE = "Done";
          const RESET = "Reset to preset defaults";
          const choice = await ctx.ui.select(
            `Orchestrator Planner / Executor (${formatOrchestratorStatusLine(state)})`,
            [
              `Planner  (current: ${current.planner ?? "preset default"})`,
              `Executor (current: ${current.executor ?? "preset default"})`,
              RESET,
              DONE,
            ],
          );
          if (!choice || choice === DONE) return;
          if (choice === RESET) {
            await persistOrchestratorConfig(undefined, ctx);
            return;
          }
          if (choice.startsWith("Planner")) {
            const picked = await pickOrchestratorRoleInteractive("planner", current.planner, ctx);
            if (picked === undefined) continue;
            await persistOrchestratorConfig(
              { ...current, planner: picked ?? undefined },
              ctx,
            );
            continue;
          }
          if (choice.startsWith("Executor")) {
            const picked = await pickOrchestratorRoleInteractive("executor", current.executor, ctx);
            if (picked === undefined) continue;
            await persistOrchestratorConfig(
              { ...current, executor: picked ?? undefined },
              ctx,
            );
          }
        }
      }
      notifyStatus();
      return;
    }

    if (first === "status" || first === "show") {
      notifyStatus();
      return;
    }

    if (first === "reset" || first === "default" || first === "clear" || first === "off") {
      await persistOrchestratorConfig(undefined, ctx);
      return;
    }

    if (first === "planner" || first === "executor") {
      const role = first;
      const valueSpec = parts.slice(1).join(" ").trim();
      const state = refreshOrchestratorState();
      const current = state.config ?? {};
      if (!valueSpec) {
        if (ctx.hasUI && typeof ctx.ui.select === "function") {
          const picked = await pickOrchestratorRoleInteractive(role, current[role], ctx);
          if (picked === undefined) return;
          await persistOrchestratorConfig({ ...current, [role]: picked ?? undefined }, ctx);
          return;
        }
        notifyStatus();
        return;
      }
      if (/^(?:default|reset|clear|none|off)$/i.test(valueSpec)) {
        await persistOrchestratorConfig({ ...current, [role]: undefined }, ctx);
        return;
      }
      const resolved = resolveOrchestratorRoleModel(role, valueSpec, currentCache.models);
      if (!resolved) {
        const eligible = getOrchestratorRoleCatalog(role, currentCache.models)
          .map((m) => m.id)
          .join(", ");
        ctx.ui.notify(
          `agy-orchestrator: invalid ${role} "${valueSpec}". Eligible ${role}s: ${eligible} (append 1..4 or :low/:medium/:high/:xhigh).`,
          "error",
        );
        return;
      }
      await persistOrchestratorConfig({ ...current, [role]: resolved }, ctx);
      return;
    }

    // Shorthand: `/agy-orchestrator <planner> <executor>` (e.g. `neon4 hydrogen2`)
    if (parts.length === 2) {
      const plannerSpec = parts[0]!;
      const executorSpec = parts[1]!;
      const planner = /^(?:default|none|-)$/i.test(plannerSpec)
        ? undefined
        : resolveOrchestratorRoleModel("planner", plannerSpec, currentCache.models);
      const executor = /^(?:default|none|-)$/i.test(executorSpec)
        ? undefined
        : resolveOrchestratorRoleModel("executor", executorSpec, currentCache.models);
      if (!/^(?:default|none|-)$/i.test(plannerSpec) && !planner) {
        const hasArgon = currentCache.models.some((m) => m.id === "gemini-4-argon");
        const plannerHint = hasArgon ? "neon, carbon, argon, opus" : "neon, carbon, opus";
        ctx.ui.notify(
          `agy-orchestrator: invalid planner "${plannerSpec}". Eligible planners: ${plannerHint} (e.g. neon4, opus3).`,
          "error",
        );
        return;
      }
      if (!/^(?:default|none|-)$/i.test(executorSpec) && !executor) {
        ctx.ui.notify(
          `agy-orchestrator: invalid executor "${executorSpec}". Eligible executors: helium, hydrogen, sonnet (e.g. helium3, hydrogen2, sonnet3).`,
          "error",
        );
        return;
      }
      await persistOrchestratorConfig({ planner, executor }, ctx);
      return;
    }

    ctx.ui.notify(
      'agy-orchestrator: usage "/agy-orchestrator [status | reset | planner <model> | executor <model> | <planner> <executor>]".',
      "error",
    );
  }

  pi.registerCommand("agy-orchestrator", {
    description: "Configure Orchestrator Planner & Executor models and thinking efforts",
    getArgumentCompletions: (prefix) => {
      const hasArgon = currentCache.models.some((m) => m.id === "gemini-4-argon");
      return [
        "status",
        "reset",
        "planner neon4",
        "planner neon3",
        "planner carbon3",
        ...(hasArgon ? ["planner argon3"] : []),
        "planner opus3",
        "executor helium4",
        "executor helium3",
        "executor helium2",
        "executor hydrogen4",
        "executor hydrogen3",
        "executor hydrogen2",
        "executor sonnet3",
        "neon4 helium3",
        "neon4 hydrogen3",
        "opus3 helium3",
        "opus3 hydrogen3",
        "opus3 sonnet3",
      ]
        .filter((value) => value.startsWith(prefix))
        .map((value) => ({ value, label: value }));
    },
    handler: handleAgyOrchestratorCommand,
  });

  pi.registerCommand("agy-config", {
    description: "Configure pi-agy settings (driver mode, custom footer, orchestrator)",
    getArgumentCompletions: (prefix) =>
      [
        "status",
        "driver",
        "driver acp",
        "driver stream-json",
        "driver one-shot",
        "driver status",
        "footer",
        "footer on",
        "footer off",
        "footer status",
        "orchestrator",
        "orchestrator status",
        "orchestrator reset",
      ]
        .filter((value) => value.startsWith(prefix))
        .map((value) => ({ value, label: value })),
    handler: handleAgyConfigCommand,
  });

  async function getActiveDriverMode(): Promise<AgyDriverMode> {
    try {
      const snap = await runAntigravity(runtime, service.snapshot);
      if (snap.executor.mode === "persistent") return "stream-json";
      if (snap.executor.mode === "one-shot") return "one-shot";
      return "acp";
    } catch {
      return resolveAgyDriverMode();
    }
  }

  async function applyDriverMode(
    nextMode: AgyDriverMode,
    ctx: ExtensionCommandContext,
  ): Promise<void> {
    await ctx.waitForIdle();
    const envOverride = process.env.PI_ANTIGRAVITY_DRIVER?.trim();
    await runAntigravity(runtime, service.switchDriverMode(nextMode));
    try {
      await saveAgyDriverMode(nextMode);
      const overrideNote = envOverride
        ? ` (Note: PI_ANTIGRAVITY_DRIVER=${envOverride} is set in env and will override saved setting on restart)`
        : "";
      ctx.ui.notify(`antigravity: driver set to ${nextMode}.${overrideNote}`, "info");
    } catch (error) {
      ctx.ui.notify(
        `antigravity: switched active driver to ${nextMode}, but could not save (${error instanceof Error ? error.message : String(error)}).`,
        "error",
      );
    }
  }

  async function handleAgyConfigCommand(
    args: string,
    ctx: ExtensionCommandContext,
  ): Promise<void> {
    const trimmed = args.trim();
    const [section, ...rest] = trimmed.split(/\s+/);
    const key = section?.toLowerCase() ?? "";
    const subArg = rest.join(" ").trim();

    const notifyAllStatus = async () => {
      const driver = await getActiveDriverMode();
      const footer = getFooterMode();
      const envDriver = process.env.PI_ANTIGRAVITY_DRIVER?.trim();
      const driverNote = envDriver ? ` (env: ${envDriver})` : "";
      const orch = formatOrchestratorStatusLine();
      ctx.ui.notify(
        `antigravity config:\n- driver: ${driver}${driverNote}\n- footer: ${footer.toUpperCase()}\n- orchestrator: ${orch}`,
        "info",
      );
    };

    if (!key) {
      if (ctx.hasUI && typeof ctx.ui.select === "function") {
        const driver = await getActiveDriverMode();
        const footer = getFooterMode();
        const orch = formatOrchestratorStatusLine();
        const choice = await ctx.ui.select("pi-agy configuration", [
          `Driver mode (current: ${driver})`,
          `Custom footer (current: ${footer.toUpperCase()})`,
          `Orchestrator Planner/Executor (current: ${orch})`,
        ]);
        if (!choice) return;
        if (choice.startsWith("Driver mode")) {
          const picked = await ctx.ui.select(`Select driver mode (current: ${driver})`, [
            "acp — Antigravity ACP server (default)",
            "stream-json — Legacy persistent stream-json driver",
            "one-shot — One-shot --print per turn",
          ]);
          if (!picked) return;
          const next = normalizeAgyDriverMode(picked.split(" ")[0]);
          if (next) await applyDriverMode(next, ctx);
          return;
        }
        if (choice.startsWith("Custom footer")) {
          const picked = await ctx.ui.select(
            `Select custom footer (current: ${footer.toUpperCase()})`,
            ["on", "off"],
          );
          if (!picked) return;
          await handleAgyFooterCommand(picked, ctx);
          return;
        }
        if (choice.startsWith("Orchestrator")) {
          await handleAgyOrchestratorCommand("", ctx);
          return;
        }
      }
      await notifyAllStatus();
      return;
    }

    if (key === "status" || key === "show") {
      await notifyAllStatus();
      return;
    }

    if (key === "driver") {
      if (!subArg || subArg.toLowerCase() === "status") {
        const driver = await getActiveDriverMode();
        const envDriver = process.env.PI_ANTIGRAVITY_DRIVER?.trim();
        ctx.ui.notify(
          `antigravity: driver is ${driver}${envDriver ? ` (env PI_ANTIGRAVITY_DRIVER=${envDriver})` : ""}.`,
          "info",
        );
        return;
      }
      const next = normalizeAgyDriverMode(subArg);
      if (!next) {
        ctx.ui.notify(
          'agy-config driver: usage "/agy-config driver [acp|stream-json|one-shot|status]" (aliases: persistent, legacy).',
          "error",
        );
        return;
      }
      await applyDriverMode(next, ctx);
      return;
    }

    if (key === "footer") {
      await handleAgyFooterCommand(subArg, ctx);
      return;
    }

    if (key === "orchestrator" || key === "orch") {
      await handleAgyOrchestratorCommand(subArg, ctx);
      return;
    }

    ctx.ui.notify(
      'agy-config: usage "/agy-config [status | driver [acp|stream-json|one-shot|status] | footer [on|off|status] | orchestrator [...]]".',
      "error",
    );
  }

  async function handleAgyFooterCommand(
    args: string,
    ctx: ExtensionCommandContext,
  ): Promise<void> {
    const current = getFooterMode();
    const action = resolveAgyFooterModeCommand(args, current);
    const notifyStatus = () => {
      ctx.ui.notify(
        `antigravity: custom footer ${getFooterMode().toUpperCase()}.`,
        "info",
      );
    };
    if (action === undefined) {
      ctx.ui.notify(
        'agy-config footer: usage "/agy-config footer [on|off|status]"; no argument toggles the footer.',
        "error",
      );
      return;
    }
    if (action === "status") {
      notifyStatus();
      return;
    }
    footerMode = action;
    if (action === "on") {
      installAgyFooter(ctx);
    } else {
      uninstallAgyFooter(ctx);
    }
    try {
      await saveAgyFooterMode(action);
      notifyStatus();
    } catch (error) {
      ctx.ui.notify(
        `antigravity: could not save footer mode (${error instanceof Error ? error.message : String(error)}).`,
        "error",
      );
    }
  }

  pi.registerCommand("agy-tools", {
    description: "Toggle and save Pi tools, or use on, off, or status",
    getArgumentCompletions: (prefix) =>
      ["on", "off", "status"]
        .filter((value) => value.startsWith(prefix))
        .map((value) => ({ value, label: value })),
    handler: handleAgyToolsCommand,
  });

  async function handleAgyToolsCommand(args: string, ctx: ExtensionCommandContext): Promise<void> {
    const action = resolveAgyToolModeCommand(args, getToolMode());
    const notifyStatus = () => {
      refreshToolModeStatus(ctx);
      ctx.ui.notify(
        `antigravity: Pi tools ${getToolMode() === "pi" ? "ON (pi)" : "OFF (native)"}.`,
        "info",
      );
    };
    if (action === undefined) {
      ctx.ui.notify(
        'agy-tools: usage "/agy-tools [on|off|status]"; no argument toggles the mode.',
        "error",
      );
      return;
    }
    if (action === "status") {
      notifyStatus();
      return;
    }
    await ctx.waitForIdle();
    const session = probeCtx(() => ({ cwd: ctx.cwd, provider: ctx.model?.provider }));
    if (session.stale) return;
    if (switchingToolMode) {
      ctx.ui.notify("antigravity: a tool-mode switch is already in progress.", "info");
      return;
    }
    const previous = getToolMode();
    const next = args.trim() ? action : previous === "pi" ? "native" : "pi";
    if (next === previous) {
      try {
        await saveAgyToolMode(next);
        notifyStatus();
      } catch (error) {
        ctx.ui.notify(
          `antigravity: could not save tool mode (${error instanceof Error ? error.message : String(error)}).`,
          "error",
        );
      }
      return;
    }
    try {
      validateToolMode(next);
    } catch (error) {
      ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      return;
    }
    switchingToolMode = true;
    try {
      const previousConversationId = await captureActiveConversationId();
      await runAntigravity(runtime, service.setSession(session.value.cwd, undefined, true));
      detachConversationMetadata(previousConversationId, 250);
      appendConversationReset(ctx);
      subagentRoster.clear();
      setAgyTasksWidget(0);
      setAgyArtifactsWidget(0);
      await teardownBridge(true);
      toolMode = next;
      refreshSkillTools();
      if (session.value.provider === "antigravity") await ensureBridgeRegistered(ctx.ui);
      bridge.refreshTools();
      await saveAgyToolMode(next);
      notifyStatus();
    } catch (error) {
      toolMode = previous;
      refreshSkillTools();
      let message = error instanceof Error ? error.message : String(error);
      try {
        await teardownBridge();
        if (session.value.provider === "antigravity") await ensureBridgeRegistered(ctx.ui);
        bridge.refreshTools();
      } catch (restoreError) {
        message += `; restoring ${previous} mode also failed: ${
          restoreError instanceof Error ? restoreError.message : String(restoreError)
        }`;
      }
      ctx.ui.notify(
        `antigravity: failed to switch tools; mode remains ${previous} (${message}).`,
        "error",
      );
    } finally {
      switchingToolMode = false;
      refreshToolModeStatus(ctx);
    }
  }

  pi.registerCommand("agy-reset", {
    description: "Drop the agy conversation and driver; next turn starts fresh",
    handler: async (args, ctx) => {
      if (args.trim()) {
        ctx.ui.notify('agy-reset: usage "/agy-reset".', "error");
        return;
      }
      const previousConversationId = await captureActiveConversationId();
      await runAntigravity(runtime, service.reset);
      detachConversationMetadata(previousConversationId);
      oneShotBoost = false;
      oneShotTeamwork = false;
      oneShotGrill = false;
      oneShotSwarm = false;
      latestSwarmSnapshot = undefined;
      swarmFooterHidden = false;
      lastSwarmWakeSeqBySwarm.clear();
      teamworkLaunchedThisTurn = false;
      sessionTeamworkMode = false;
      sessionGrillMode = false;
      sessionSwarmMode = false;
      activeGoal = undefined;
      persistGoalState(ctx);
      updateOrchestrationStatus(ctx.ui);
      subagentRoster.clear();
      liveSteps = [];
      setAgyTasksWidget(0);
      setAgyArtifactsWidget(0);
      renderAgyStatusWidget(true);
      appendConversationReset(ctx);
      ctx.ui.notify("antigravity: conversation reset; next turn starts fresh.", "info");
    },
  });

  pi.registerCommand("clear", {
    description: "Clear conversation and start a new one",
    handler: async (args, ctx) => {
      const previousConversationId = await captureActiveConversationId();
      await runAntigravity(runtime, service.reset);
      detachConversationMetadata(previousConversationId);
      oneShotBoost = false;
      oneShotTeamwork = false;
      oneShotGrill = false;
      oneShotSwarm = false;
      latestSwarmSnapshot = undefined;
      swarmFooterHidden = false;
      lastSwarmWakeSeqBySwarm.clear();
      teamworkLaunchedThisTurn = false;
      sessionTeamworkMode = false;
      sessionGrillMode = false;
      sessionSwarmMode = false;
      activeGoal = undefined;
      persistedGoalKey = undefined;
      updateOrchestrationStatus(ctx.ui);
      subagentRoster.clear();
      liveSteps = [];
      setAgyTasksWidget(0);
      setAgyArtifactsWidget(0);
      renderAgyStatusWidget(true);
      const result = await ctx.newSession();
      if (result.cancelled) return;
      const initialPrompt = args.trim();
      if (initialPrompt) {
        pi.sendUserMessage(initialPrompt);
      } else {
        ctx.ui.notify("✓ Cleared conversation and started a new session.", "info");
      }
    },
  });

  pi.registerCommand("rename", {
    description: "Set session display name (alias for /name)",
    handler: async (args, ctx) => {
      const name = args.trim();
      if (!name) {
        const currentName = pi.getSessionName()?.trim() ?? ctx.sessionManager.getSessionName()?.trim();
        if (currentName) {
          ctx.ui.notify(`Session name: ${currentName}`, "info");
        } else {
          ctx.ui.notify("Usage: /rename <name>", "warning");
        }
        return;
      }
      cachedSessionNameEntry = undefined;
      pi.setSessionName(name);
      const sessionName = pi.getSessionName() ?? ctx.sessionManager.getSessionName();
      if (sessionName && sessionName !== name) {
        ctx.ui.notify(
          `Session name was normalized from ${JSON.stringify(name)} to ${JSON.stringify(sessionName)}`,
          "warning",
        );
      }
      const sessionFile = probeCtx(() => ctx.sessionManager.getSessionFile());
      if (!sessionFile.stale && sessionFile.value) {
        await renameAgyConversationsForSessionFile(sessionFile.value, sessionName ?? name);
      }
      await syncSessionNameToAgy(ctx);
      ctx.ui.notify(`Session name set: ${sessionName ?? name}`, "info");
    },
  });

  pi.registerCommand("agy-models", {
    description: "Re-discover models from `agy models` and re-register the provider",
    handler: async (args, ctx) => {
      if (args.trim()) {
        ctx.ui.notify('agy-models: usage "/agy-models".', "error");
        return;
      }
      const acpModels = await getWarmAcpDiscoveredModels();
      const refreshed = await discoverModels(true, acpModels);
      currentCache = refreshed;
      registerAntigravityProvider(refreshed.models);
      ctx.ui.notify(
        `antigravity: ${refreshed.models.length} models registered (${refreshed.source}).`,
        "info",
      );
    },
  });

  const DEFAULT_ACP_AUTH_METHODS = [
    "oauth-personal",
    "oauth-business",
    "gemini-api-key",
    "agent-platform",
    "switch",
    "logout",
    "status",
  ] as const;

  async function resetSessionAfterAuthChange(ctx: ExtensionContext): Promise<void> {
    const previousConversationId = await captureActiveConversationId();
    await runAntigravity(runtime, service.setSession(ctx.cwd, undefined, true));
    detachConversationMetadata(previousConversationId);
    subagentRoster.clear();
    liveSteps = [];
    setAgyTasksWidget(0);
    setAgyArtifactsWidget(0);
    renderAgyStatusWidget(true);
    appendConversationReset(ctx);
    touchAgyAuthEpoch();
    await authSignalTracker.syncBaseline();
  }

  pi.registerCommand("agy-login", {
    description:
      "Authenticate or switch Antigravity account via ACP (/agy-login [oauth-personal|oauth-business|gemini-api-key|agent-platform|switch|logout|status])",
    getArgumentCompletions: (prefix) =>
      DEFAULT_ACP_AUTH_METHODS.filter((m) => m.startsWith(prefix.trim().toLowerCase())).map(
        (m) => ({ value: m, label: m }),
      ),
    handler: async (args, ctx) => {
      const tokens = args.trim().split(/\s+/).filter(Boolean);
      const first = tokens[0]?.toLowerCase();
      if (first === "status") {
        const [snap, loginStatus] = await Promise.all([
          runAntigravity(runtime, service.snapshot),
          checkAgyLoginStatus(),
        ]);
        const methods = snap.executor.authMethods;
        const lines: string[] = [];
        if (loginStatus) {
          lines.push(
            loginStatus.signedIn
              ? `account: ${loginStatus.email ?? loginStatus.raw}${loginStatus.method ? ` (${loginStatus.method})` : ""}`
              : `account: ${loginStatus.raw}`,
          );
        }
        if (methods?.length) {
          lines.push(
            `antigravity ACP auth methods:\n${methods
              .map((m) => `• ${m.id}: ${m.name}${m.description ? ` (${m.description})` : ""}`)
              .join("\n")}`,
          );
        } else {
          lines.push(
            `antigravity: ACP auth methods (${DEFAULT_ACP_AUTH_METHODS.filter((m) => m !== "status" && m !== "logout" && m !== "switch").join(", ")}). Run "/agy-login [method|switch|logout]" to authenticate.`,
          );
        }
        ctx.ui.notify(lines.join("\n"), "info");
        return;
      }
      if (first === "logout") {
        try {
          const out = await runAntigravity(runtime, service.logout({ cwd: ctx.cwd }));
          await resetSessionAfterAuthChange(ctx);
          ctx.ui.notify(
            out.alreadyLoggedOut
              ? "antigravity: no active account session was signed in."
              : "antigravity: logged out via ACP; warm driver reset cleanly.",
            "info",
          );
        } catch (error) {
          const cliLogout = await runAgyLogoutCommand();
          if (cliLogout.ok) {
            await resetSessionAfterAuthChange(ctx);
            ctx.ui.notify(
              cliLogout.output
                ? `antigravity: ${cliLogout.output}`
                : "antigravity: logged out via `agy logout`; session reset cleanly.",
              "info",
            );
            return;
          }
          ctx.ui.notify(
            `antigravity: logout failed (${
              error instanceof Error ? error.message : String(error)
            }).`,
            "error",
          );
        }
        return;
      }

      const isSwitch = first === "switch";
      const methodId = (isSwitch ? tokens[1] : tokens[0]) || undefined;
      ctx.ui.notify(
        `antigravity: starting ACP ${isSwitch ? "account switch" : "authentication"} (${methodId ?? "oauth-personal"})...`,
        "info",
      );
      try {
        if (isSwitch) {
          await runAntigravity(runtime, service.logout({ cwd: ctx.cwd }));
        }
        const result = await runAntigravity(
          runtime,
          service.authenticate({ methodId, cwd: ctx.cwd }),
        );
        await resetSessionAfterAuthChange(ctx);
        triggerUsagePrewarm(ctx, { staleMs: 0 });
        const acpModels = await getWarmAcpDiscoveredModels();
        const refreshed = await discoverModels(true, acpModels);
        currentCache = refreshed;
        registerAntigravityProvider(refreshed.models);
        ctx.ui.notify(
          `antigravity: authenticated via ${result.methodId}${
            result.methodName ? ` (${result.methodName})` : ""
          }; ${refreshed.models.length} models registered.`,
          "info",
        );
      } catch (error) {
        ctx.ui.notify(
          `antigravity: ACP authentication failed (${
            error instanceof Error ? error.message : String(error)
          }).`,
          "error",
        );
      }
    },
  });

  pi.registerCommand("agy-agents", {
    description: "List configured custom agy agents",
    handler: async (args, ctx) => {
      if (args.trim()) {
        ctx.ui.notify('agy-agents: usage "/agy-agents".', "error");
        return;
      }
      try {
        const agents = parseAgyAgents(await execAgy(["agents"]));
        ctx.ui.notify(
          agents.length > 0
            ? `antigravity custom agents:\n${agents.map((agent) => `• ${agent}`).join("\n")}`
            : "antigravity: no custom agents configured.",
          "info",
        );
      } catch (error) {
        ctx.ui.notify(
          `antigravity: failed to list agents (${error instanceof Error ? error.message : String(error)}).`,
          "error",
        );
      }
    },
  });

  pi.registerCommand("agy-doctor", {
    description: "Diagnose binary, models, driver, bridge, and conversation state",
    handler: async (args, ctx) => {
      if (args.trim()) {
        ctx.ui.notify('agy-doctor: usage "/agy-doctor".', "error");
        return;
      }

      const cliRows: AgyDoctorRow[] = [];
      const modelRows: AgyDoctorRow[] = [];
      const driverRows: AgyDoctorRow[] = [];
      const bridgeSessionRows: AgyDoctorRow[] = [];
      const storageRows: AgyDoctorRow[] = [];

      const binary = await checkAgyBinary({ refresh: true });
      if (binary.ok) {
        cliRows.push({
          label: "binary",
          value: `${binary.binary} (${binary.version} · ${binary.source} · min ${MIN_AGY_VERSION})`,
        });
        if (binary.candidates && binary.candidates.length > 1) {
          cliRows.push({
            label: "selection",
            value: binary.selectionReason ?? "compatible candidate",
          });
        }
        if (isBelowRecommendedAgy(binary.version)) {
          cliRows.push({
            label: "WARN",
            value: `agy ${binary.version} < recommended ${RECOMMENDED_AGY_VERSION} (headless usage/models, HEIC/HEIF images, ACP error-step/logout fixes, 16x parallel tools, multimodal read_file, HTTP MCP); run \`agy update\`.`,
          });
        }
        const loginStatus = await checkAgyLoginStatus({ binary: binary.binary });
        if (loginStatus) {
          cliRows.push({
            label: "auth",
            value: loginStatus.signedIn
              ? `${loginStatus.email ?? loginStatus.raw}${loginStatus.method ? ` (${loginStatus.method})` : ""}`
              : loginStatus.raw,
          });
        }
      } else {
        cliRows.push(
          { label: "ERROR", value: `[${binary.category}] ${binary.message}` },
          { label: "minimum", value: MIN_AGY_VERSION },
        );
      }
      const candidates = binary.candidates ?? [];
      if (candidates.length > 1 || !binary.ok || candidates.some((c) => !c.ok)) {
        for (const candidate of candidates) {
          const selectedTag = binary.ok && candidate.binary === binary.binary ? "selected" : "candidate";
          cliRows.push({
            label: selectedTag,
            value: `${candidate.source} ${candidate.binary} · ${
              candidate.ok
                ? candidate.development
                  ? (candidate.version ?? "development")
                  : (candidate.version ?? "unknown")
                : `ERROR [${candidate.category ?? "unknown"}]`
            }`,
          });
        }
      }

      let liveModelIds: string[] | undefined;
      try {
        const discovered = normalizeModels(parseAgyModels((await runAgyCommand(["models"])).stdout));
        if (discovered.length === 0) throw new Error("no valid model rows returned");
        currentCache = { fetchedAt: Date.now(), source: "live", models: discovered };
        registerAntigravityProvider(discovered);
        liveModelIds = discovered.map((m) => m.id);
        modelRows.push({
          label: "live",
          value: `${discovered.length} ${discovered.length === 1 ? "model" : "models"} (${liveModelIds.join(", ")})`,
        });
        const optionalLegacyFallbackIds = new Set(["gemini-4-argon", "gemini-3.8-flash"]);
        const hasModernGemini4 = discovered.some((d) =>
          /^gemini-(?:4-(?:neon|carbon|hydrogen)|helium)$/i.test(d.id),
        );
        const missing = FALLBACK_MODELS.filter(
          (f) =>
            !discovered.some((d) => d.id === f.id) &&
            !(hasModernGemini4 && optionalLegacyFallbackIds.has(f.id)),
        );
        if (missing.length > 0) {
          const hasAnyGemini = discovered.some((d) => /^gemini-/i.test(d.id));
          const hint = !hasAnyGemini
            ? " (Gemini models may need OAuth or GEMINI_API_KEY sign-in)"
            : "";
          modelRows.push({
            label: "WARN",
            value: `not in live list: ${missing.map((m) => m.id).join(", ")}${hint}`,
          });
        }
      } catch (error) {
        modelRows.push({
          label: "ERROR",
          value: `${error instanceof Error ? error.message : String(error)}; ${currentCache.models.length} cached (${currentCache.source})`,
        });
      }

      const selectedModel = currentCache.models.find((model) => model.id === ctx.model?.id);
      let profileMode = "default";
      let profileAgent: string | undefined;
      try {
        const configured = readAgyProcessProfile();
        profileMode = configured.mode ?? "default";
        profileAgent = getToolMode() === "pi" ? piToolsAgent.name : configured.agent;
        modelRows.unshift({
          label: "selected",
          value: `${ctx.model?.id ?? "none"} · effort ${
            resolveAgyModelEffort(
              selectedModel,
              ctx.thinkingLevel === "off"
                ? undefined
                : mapThinkingToEffort(
                    ctx.thinkingLevel as Exclude<typeof ctx.thinkingLevel, "off">,
                  ),
            ) ?? "none"
          }`,
        });
      } catch (error) {
        driverRows.push({
          label: "ERROR",
          value: `profile: ${error instanceof Error ? error.message : String(error)}`,
        });
      }

      let snapshot: AntigravityStateSnapshot | undefined;
      try {
        snapshot = await runAntigravity(runtime, service.snapshot);
        const executor = snapshot.executor;
        const config = executor.config;
        driverRows.push({
          label: "status",
          value: `${executor.mode} · ${executor.state}${executor.pid ? ` · pid ${executor.pid}` : ""}`,
        });
        if (
          config?.binary &&
          (!binary.ok || config.binary !== binary.binary || config.binaryVersion !== binary.version)
        ) {
          driverRows.push({
            label: "binary",
            value: `${config.binary}${config.binaryVersion ? ` · ${config.binaryVersion}` : ""}`,
          });
        }
        driverRows.push({
          label: "config",
          value: `model=${config?.model ?? "none"} · effort=${config?.effort ?? "none"} · mode=${config?.mode ?? profileMode} · tools=${getToolMode()}`,
        });
        const activeAgent = config?.agent ?? profileAgent;
        if (activeAgent) {
          driverRows.push({ label: "agent", value: activeAgent });
        }
        if (executor.stats) {
          const stats = executor.stats;
          const reasons = Object.entries(stats.recycleReasons)
            .map(([reason, count]) => `${reason}=${count}`)
            .join(", ");
          driverRows.push({
            label: "stats",
            value:
              executor.mode === "persistent" || executor.mode === "acp"
                ? `spawns=${stats.spawnCount} respawns=${Math.max(0, stats.spawnCount - 1)} turns=${stats.submittedTurns} reused=${stats.reusedTurns} recycles=${stats.recycleCount} current=${stats.currentProcessTurns}`
                : `one-shot launches=${stats.spawnCount} turns=${stats.submittedTurns}`,
          });
          if (reasons) {
            driverRows.push({ label: "recycles", value: reasons });
          }
        }
        if (executor.acpQuota) {
          const q = executor.acpQuota;
          const quotaParts = [
            q.remaining !== undefined ? `remaining=${q.remaining}` : undefined,
            q.limit !== undefined ? `limit=${q.limit}` : undefined,
            q.resetTime ? `resets=${q.resetTime}` : undefined,
          ].filter(Boolean);
          if (quotaParts.length > 0) {
            driverRows.push({ label: "quota", value: quotaParts.join(" ") });
          }
        }
        if (executor.discoveredModels?.length) {
          const sessionIds = executor.discoveredModels.map((m) => m.id);
          const sameAsLive =
            liveModelIds !== undefined &&
            liveModelIds.length === sessionIds.length &&
            liveModelIds.every((id, idx) => id === sessionIds[idx]);
          if (!sameAsLive) {
            driverRows.push({
              label: "acp models",
              value: `${sessionIds.length} (${sessionIds.join(", ")})`,
            });
          }
        }
        if (executor.acpCapabilities) {
          const capList = [
            executor.acpCapabilities.httpMcp ? "http-mcp" : undefined,
            executor.acpCapabilities.autoReview ? "auto-review" : undefined,
            executor.acpCapabilities.sessionFork ? "fork" : undefined,
            executor.acpCapabilities.logout ? "logout" : undefined,
            executor.acpCapabilities.turnUsage ? "turn-usage" : undefined,
          ].filter(Boolean);
          driverRows.push({ label: "acp caps", value: capList.join(", ") || "none" });
        }
        if (executor.authMethods?.length) {
          driverRows.push({
            label: "auth modes",
            value: executor.authMethods.map((m) => m.id).join(", "),
          });
        }
      } catch (error) {
        driverRows.push({
          label: "ERROR",
          value: error instanceof Error ? error.message : String(error),
        });
      }

      bridgeSessionRows.push(
        {
          label: "bridge",
          value: `enabled=${BRIDGE_ENABLED} · running=${bridgeManager.isRunning()} · prepared=${bridgeManager.isRegistered()} · rev ${bridgeManager.processRevision()}`,
        },
        {
          label: "discovery",
          value: bridgeManager.isRegistered() ? mcpConfig.directory : "none",
        },
      );

      const conversationId = snapshot?.conversationId;
      if (conversationId) {
        const [exists, metadata] = await Promise.all([
          agyConversationExists(conversationId),
          readAgyConversationMetadata(conversationId),
        ]);
        bridgeSessionRows.push({
          label: "conv",
          value: `${conversationId} · db ${exists ? "readable" : "missing/unreadable"} · metadata ${metadata.status}`,
        });
      } else {
        bridgeSessionRows.push({ label: "conv", value: "none" });
      }

      const rawStorageLines = formatAgyStorageHealthLines(inspectAgyStorageHealth(), {
        agyVersion: binary.ok ? binary.version : undefined,
      });
      for (const rawLine of rawStorageLines) {
        const stripped = rawLine.replace(/^storage:\s*/i, "");
        if (/^WARN\b/i.test(stripped)) {
          storageRows.push({
            label: "WARN",
            value: stripped.replace(/^WARN\s+/i, ""),
          });
        } else {
          const segments = stripped.split(" · ");
          const dbSegs = segments.filter(
            (s) => s.startsWith("conversations=") || s.startsWith("wal="),
          );
          const metaSegs = segments.filter(
            (s) => !s.startsWith("conversations=") && !s.startsWith("wal="),
          );
          if (dbSegs.length > 0 && metaSegs.length > 0) {
            storageRows.push(
              { label: "db", value: dbSegs.join(" · ") },
              { label: "index", value: metaSegs.join(" · ") },
            );
          } else {
            storageRows.push({ label: "db", value: stripped });
          }
        }
      }

      const sections: AgyDoctorSection[] = [
        { title: "CLI & Auth", rows: cliRows },
        { title: "Models & Selection", rows: modelRows },
        { title: "Driver & ACP", rows: driverRows },
        { title: "Bridge & Session", rows: bridgeSessionRows },
        { title: "Storage", rows: storageRows },
      ];
      ctx.ui.notify(formatAgyDoctorReport(sections), binary.ok ? "info" : "error");
    },
  });

  pi.registerCommand("agy-conversations", {
    description:
      "Manage saved agy conversations (`list`, `optimize [--dry-run|--yes]`, `compact`, `clean`)",
    getArgumentCompletions: (prefix) =>
      [
        "list",
        "optimize --dry-run",
        "optimize --yes",
        "compact --dry-run",
        "compact --yes",
        "compact --undo",
        "compact --delete-backups --yes",
        "clean --dry-run --older-than 30d",
        "clean --dry-run --min-size 50MB",
      ]
        .filter((value) => value.startsWith(prefix))
        .map((value) => ({ value, label: value })),
    handler: async (args, ctx) => {
      const tokens = args.trim() ? args.trim().split(/\s+/) : ["list"];
      const sub = tokens[0]!.toLowerCase();
      if (sub !== "list" && sub !== "compact" && sub !== "clean" && sub !== "optimize") {
        ctx.ui.notify(
          'agy-conversations: usage "/agy-conversations [list | optimize [--dry-run|--yes] | compact [--dry-run|--yes|--undo|--delete-backups] | clean [--dry-run|--older-than 30d|--min-size 50MB|--yes]]".',
          "error",
        );
        return;
      }
      const rest = tokens.slice(1);
      const hasFlag = (names: readonly string[]) =>
        rest.some((tok) => names.some((n) => tok === n || tok.startsWith(`${n}=`)));

      if (sub === "optimize") {
        const apply = hasFlag(["--yes", "-y"]) && !hasFlag(["--dry-run"]);
        const activeCid = await captureActiveConversationId();
        const protectIds = activeCid ? new Set([activeCid]) : undefined;
        const result = optimizeAgyStorage(undefined, {
          dryRun: !apply,
          protectIds,
        });
        const hint = !apply
          ? "\n(Ran with --dry-run for safety; pass --yes to apply changes.)"
          : "";
        ctx.ui.notify(formatAgyStorageOptimizeReport(result) + hint, "info");
        return;
      }

      // Prevent interactive TTY confirmation hangs in headless subprocesses:
      // default mutating subcommands (`compact`, `clean`) to `--dry-run` unless
      // `--yes`/`-y` or `--dry-run` is explicitly passed.
      const effectiveArgs = ["conversations", sub, ...rest];
      let autoDryRun = false;
      if (
        (sub === "compact" || sub === "clean") &&
        !hasFlag(["--dry-run", "--yes", "-y", "-h", "--help"])
      ) {
        effectiveArgs.push("--dry-run");
        autoDryRun = true;
      }

      if (sub === "clean") {
        const activeCid = await captureActiveConversationId();
        if (activeCid && rest.some((tok) => tok.toLowerCase() === activeCid.toLowerCase())) {
          ctx.ui.notify(
            `agy-conversations: refusing to clean the currently active conversation (${activeCid}).`,
            "error",
          );
          return;
        }
      }

      try {
        const res = await runAgyCommand(effectiveArgs, { timeoutMs: 120_000 });
        const output = (res.stdout || res.stderr).trim();
        const hint = autoDryRun
          ? `\n(Ran with --dry-run for safety; pass --yes to apply changes.)`
          : "";
        ctx.ui.notify((output || `agy ${effectiveArgs.join(" ")}: done.`) + hint, "info");
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(
          `agy-conversations: ${detail} (requires agy >= 1.5.19 for list/clean, >= 1.5.20 for compact)`,
          "error",
        );
      }
    },
  });

  pi.registerCommand("agy-tasks", {
    description: "List agy background tasks; `stop <task-id>|stop all` to terminate",
    handler: async (args, ctx) => {
      const arg = args.trim().toLowerCase();
      const snapshot = await runAntigravity(runtime, service.snapshot);
      const conversationId = snapshot.conversationId;

      // No arguments: interactive dashboard overlay (x stops, r rescans).
      if (!arg) {
        if (!conversationId) {
          ctx.ui.notify("agy-tasks: no agy conversation in this session yet.", "error");
          return;
        }
        const rescan = () =>
          listAgyTasks(conversationId, {
            sessionCwd: ctx.cwd,
            agyPids: [...getAgyChildrenRegistry().live],
          });
        await openAgyTasksPicker(ctx, rescan);
        updateAgyTasksWidget();
        return;
      }

      const stopMatch = arg.match(/^stop\s+(.+)$/);
      if (!stopMatch) {
        ctx.ui.notify('agy-tasks: usage "/agy-tasks" or "/agy-tasks stop <task-id>|all".', "error");
        return;
      }
      const target = stopMatch[1].trim();
      // `stop all` reaps recorded groups whose agy parent has exited — scoped
      // to the identity-verified registry, not to the task list, so missing
      // or deleted task logs never block it. With no live conversation (a
      // /agy reset cleared the snapshot, not the registry) the sweep runs
      // unscoped: every recorded group is this pi's own work either way.
      // protectAttached keeps still-attached groups safe in both cases —
      // they may be a foreground command under a running driver. Per-task
      // stops can never do this: nothing binds a recorded process to a task.
      const orphanGroups =
        target === "all"
          ? signalVerifiedAgyOrphans("SIGTERM", {
              conversationId,
              protectAttached: true,
            })
          : 0;
      if (!conversationId) {
        ctx.ui.notify(
          orphanGroups > 0
            ? `agy-tasks: reaped ${orphanGroups} recorded orphan group(s).`
            : "agy-tasks: no agy conversation in this session yet.",
          orphanGroups > 0 ? "info" : "error",
        );
        if (orphanGroups > 0) updateAgyTasksWidget();
        return;
      }
      // The task listing is best-effort — a log disappearing mid-scan or a
      // failed `ps` must not block the verified orphan sweep above.
      let tasks: AgyTask[] = [];
      try {
        tasks = await listAgyTasks(conversationId, {
          sessionCwd: ctx.cwd,
          agyPids: [...getAgyChildrenRegistry().live],
        });
      } catch (error) {
        ctx.ui.notify(
          `agy-tasks: task scan failed (${error instanceof Error ? error.message : String(error)}).`,
          "warning",
        );
      }
      const selected =
        target === "all"
          ? tasks.filter(
              (task) =>
                task.pids.length > 0 || task.orphans.length > 0 || task.ambiguous.length > 0,
            )
          : [findAgyTask(tasks, target)].filter(
              (task): task is NonNullable<typeof task> => task !== undefined,
            );
      if (selected.length === 0) {
        ctx.ui.notify(
          orphanGroups > 0
            ? `agy-tasks: no running task "${target}" in this conversation; reaped ${orphanGroups} recorded orphan group(s).`
            : `agy-tasks: no running task "${target}" in this conversation.`,
          orphanGroups > 0 ? "info" : "error",
        );
        if (orphanGroups > 0) updateAgyTasksWidget();
        return;
      }
      const stoppable = selected.filter((task) => agyTaskStopPids(task).length > 0);
      if (stoppable.length === 0 && orphanGroups === 0) {
        ctx.ui.notify(
          `agy-tasks: ${selected.map((task) => task.id).join(", ")} has no provably-owned process (unclear); nothing signalled. Check the process manually before killing.`,
          "warning",
        );
        return;
      }
      const results = await Promise.all(stoppable.map((task) => stopAgyTask(task)));
      const stopped = stoppable.map((task) => task.id).join(", ");
      const skipped = selected.length - stoppable.length;
      const signalled = results.reduce((sum, result) => sum + result.signaled, 0) + orphanGroups;
      ctx.ui.notify(
        `agy-tasks: sent SIGTERM to ${signalled} process(es)${stopped ? ` via ${stopped}` : ""}${orphanGroups > 0 ? `, incl. ${orphanGroups} recorded orphan group(s)` : ""}${skipped > 0 ? `; ${skipped} skipped as unclear` : ""}.`,
        "info",
      );
      updateAgyTasksWidget();
    },
  });

  pi.registerCommand("agy-artifacts", {
    description: "List the agy conversation's artifacts (agent-created files, uploads)",
    handler: async (args, ctx) => {
      const snapshot = await runAntigravity(runtime, service.snapshot);
      const conversationId = snapshot.conversationId;
      if (!conversationId) {
        ctx.ui.notify("agy-artifacts: no agy conversation in this session yet.", "error");
        return;
      }
      const rescan = () => listAgyArtifacts(conversationId);
      const arg = args.trim();

      // `open <name>`: non-interactive open by exact name or unique prefix.
      const openMatch = arg.match(/^open\s+(.+)$/);
      if (openMatch) {
        const artifacts = await rescan();
        const artifact = findAgyArtifact(artifacts, openMatch[1]);
        if (!artifact) {
          ctx.ui.notify(`agy-artifacts: no artifact matching "${openMatch[1]}".`, "error");
          return;
        }
        try {
          await openArtifact(artifact.absolutePath);
          ctx.ui.notify(`agy-artifacts: opened ${artifact.name}`, "info");
        } catch (error) {
          ctx.ui.notify(
            `agy-artifacts: failed to open ${artifact.name} (${error instanceof Error ? error.message : error}).`,
            "error",
          );
        }
        return;
      }
      if (arg) {
        ctx.ui.notify(
          'agy-artifacts: usage "/agy-artifacts" or "/agy-artifacts open <name>".',
          "error",
        );
        return;
      }

      await openAgyArtifactsPicker(ctx, rescan);
    },
  });

  pi.registerCommand("agy-subagents", {
    description: "Interactive dashboard of agy subagents & Boost workers (`list` for text summary)",
    handler: async (args, ctx) => {
      const arg = args.trim().toLowerCase();
      if (arg && arg !== "list" && arg !== "text") {
        ctx.ui.notify('agy-subagents: usage "/agy-subagents" or "/agy-subagents list".', "error");
        return;
      }
      const rescan = async () => {
        try {
          const snapshot = await runAntigravity(runtime, service.snapshot);
          if (snapshot.conversationId) {
            await syncAgySubagentRoster(subagentRoster, snapshot.conversationId);
            reconcileAgySubagentRosterWithSwarm(subagentRoster, latestSwarmSnapshot);
            renderAgyStatusWidget();
          }
        } catch {
          // Best-effort sync
        }
        return [...subagentRoster.values()];
      };
      if (arg === "list" || arg === "text" || !ctx.hasUI) {
        await rescan();
        const report = formatAgySubagents(subagentRoster);
        ctx.ui.notify(
          report ??
            "antigravity: no subagent activity observed this session. Subagents appear here as agy streams invoke_subagent/send_message steps.",
          "info",
        );
        return;
      }
      await openAgySubagentsPicker(ctx, rescan);
      renderAgyStatusWidget();
    },
  });

  pi.registerCommand("agy-usage", {
    description: "Show Antigravity model quotas (weekly and 5-hour limits)",
    handler: async (args, ctx) => {
      if (args.trim()) {
        ctx.ui.notify('agy-usage: usage "/agy-usage".', "error");
        return;
      }
      await openAgyUsagePicker(ctx, (signal) => fetchAgyUsage({ signal }));
    },
  });

  const toggleCommandCompletions = (prefix: string) =>
    ["on", "off", "status"]
      .filter((value) => value.startsWith(prefix))
      .map((value) => ({ value, label: value }));

  const handleOrchestrationCommand = (
    mode: "boost" | "teamwork",
    args: string,
    ctx: ExtensionCommandContext,
  ): void => {
    const trimmed = args.trim();
    const isBoost = mode === "boost";
    const label = isBoost ? "Boost" : "Teamwork";
    const enabledMessage = isBoost
      ? "Boost mode enabled (multi-agent orchestration)."
      : "Teamwork mode enabled (two-phase prompt crafting + teamwork_preview orchestration).";
    const getActive = () => (isBoost ? isBoostActive() : isTeamworkActive());
    const setActive = (next: boolean) => {
      if (isBoost) {
        sessionBoostMode = next;
        if (!next) {
          oneShotBoost = false;
          if (activeGoal) activeGoal.boost = false;
        }
        if (next) {
          sessionTeamworkMode = false;
          oneShotTeamwork = false;
          sessionGrillMode = false;
          oneShotGrill = false;
          sessionSwarmMode = false;
          oneShotSwarm = false;
        }
      } else {
        sessionTeamworkMode = next;
        if (!next) oneShotTeamwork = false;
        if (next) {
          sessionBoostMode = false;
          oneShotBoost = false;
          sessionGrillMode = false;
          oneShotGrill = false;
          sessionSwarmMode = false;
          oneShotSwarm = false;
          if (activeGoal) activeGoal.boost = false;
        }
      }
      updateOrchestrationStatus(ctx.ui);
    };

    if (!trimmed) {
      const next = !getActive();
      setActive(next);
      ctx.ui.notify(next ? enabledMessage : `${label} mode disabled.`, "info");
      return;
    }
    if (/^(on|enable|true)$/i.test(trimmed)) {
      setActive(true);
      ctx.ui.notify(enabledMessage, "info");
      return;
    }
    if (/^(off|disable|false)$/i.test(trimmed)) {
      setActive(false);
      ctx.ui.notify(`${label} mode disabled.`, "info");
      return;
    }
    if (/^status$/i.test(trimmed)) {
      ctx.ui.notify(`${label} mode is currently ${getActive() ? "ON" : "OFF"}.`, "info");
      return;
    }

    if (isBoost) {
      oneShotBoost = true;
      sessionTeamworkMode = false;
      oneShotTeamwork = false;
      sessionGrillMode = false;
      oneShotGrill = false;
      sessionSwarmMode = false;
      oneShotSwarm = false;
      updateOrchestrationStatus(ctx.ui);
      if (ctx.isIdle()) {
        pi.sendUserMessage(`/boost ${trimmed}`);
      } else {
        pi.sendUserMessage(`/boost ${trimmed}`, { deliverAs: "followUp" });
        ctx.ui.notify("Boost task queued as follow-up.", "info");
      }
      return;
    }

    // Teamwork project run: keep oneShotTeamwork active across Phase 1 Q&A turns
    // until Phase 2 invokes `teamwork_preview` and settles.
    oneShotTeamwork = true;
    sessionBoostMode = false;
    oneShotBoost = false;
    sessionGrillMode = false;
    oneShotGrill = false;
    sessionSwarmMode = false;
    oneShotSwarm = false;
    updateOrchestrationStatus(ctx.ui);
    if (ctx.isIdle()) {
      pi.sendUserMessage(`/teamwork ${trimmed}`);
    } else {
      pi.sendUserMessage(`/teamwork ${trimmed}`, { deliverAs: "followUp" });
      ctx.ui.notify("Teamwork project queued as follow-up.", "info");
    }
  };

  const handleBoostCommand = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
    handleOrchestrationCommand("boost", args, ctx);
  };
  const handleTeamworkCommand = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
    handleOrchestrationCommand("teamwork", args, ctx);
  };

  const handleGrillCommand = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
    const trimmed = args.trim();
    const enabledMessage =
      "Grill mode enabled — share a plan or idea to start frontier-round design interviewing (/grill-me off to exit).";
    const setActive = (next: boolean) => {
      sessionGrillMode = next;
      if (!next) oneShotGrill = false;
      if (next) {
        sessionBoostMode = false;
        oneShotBoost = false;
        sessionTeamworkMode = false;
        oneShotTeamwork = false;
        sessionSwarmMode = false;
        oneShotSwarm = false;
        if (activeGoal) activeGoal.boost = false;
      }
      updateOrchestrationStatus(ctx.ui);
    };

    if (!trimmed) {
      const next = !isGrillActive();
      setActive(next);
      ctx.ui.notify(next ? enabledMessage : "Grill mode disabled.", "info");
      return;
    }
    if (/^(on|enable|true)$/i.test(trimmed)) {
      setActive(true);
      ctx.ui.notify(enabledMessage, "info");
      return;
    }
    if (/^(off|disable|false)$/i.test(trimmed)) {
      setActive(false);
      ctx.ui.notify("Grill mode disabled.", "info");
      return;
    }
    if (/^status$/i.test(trimmed)) {
      ctx.ui.notify(`Grill mode is currently ${isGrillActive() ? "ON" : "OFF"}.`, "info");
      return;
    }

    // Keep oneShotGrill active across frontier Q&A rounds until <!-- GRILL_COMPLETE --> settles.
    oneShotGrill = true;
    sessionBoostMode = false;
    oneShotBoost = false;
    sessionTeamworkMode = false;
    oneShotTeamwork = false;
    sessionSwarmMode = false;
    oneShotSwarm = false;
    updateOrchestrationStatus(ctx.ui);
    if (ctx.isIdle()) {
      pi.sendUserMessage(`/grill-me ${trimmed}`);
    } else {
      pi.sendUserMessage(`/grill-me ${trimmed}`, { deliverAs: "followUp" });
      ctx.ui.notify("Grill interview queued as follow-up.", "info");
    }
  };

  pi.registerCommand("boost", {
    description: "Toggle Boost multi-agent mode or execute a task with subagent orchestration",
    getArgumentCompletions: toggleCommandCompletions,
    handler: handleBoostCommand,
  });

  pi.registerCommand("agy-boost", {
    description: "Toggle Boost multi-agent mode or execute a task with subagent orchestration (alias for /boost)",
    getArgumentCompletions: toggleCommandCompletions,
    handler: handleBoostCommand,
  });

  pi.registerCommand("teamwork", {
    description:
      "Toggle Teamwork two-phase multi-agent mode or start a project with teamwork_preview orchestration",
    getArgumentCompletions: toggleCommandCompletions,
    handler: handleTeamworkCommand,
  });

  pi.registerCommand("agy-teamwork", {
    description:
      "Toggle Teamwork two-phase multi-agent mode or start a project with teamwork_preview orchestration (alias for /teamwork)",
    getArgumentCompletions: toggleCommandCompletions,
    handler: handleTeamworkCommand,
  });

  pi.registerCommand("grill-me", {
    description:
      "Stress-test a plan or design through dependency-ordered frontier interview rounds (/grill-me [plan|on|off|status])",
    getArgumentCompletions: toggleCommandCompletions,
    handler: handleGrillCommand,
  });

  pi.registerCommand("grill", {
    description:
      "Stress-test a plan or design through dependency-ordered frontier interview rounds (alias for /grill-me)",
    getArgumentCompletions: toggleCommandCompletions,
    handler: handleGrillCommand,
  });

  pi.registerCommand("agy-grill", {
    description:
      "Stress-test a plan or design through dependency-ordered frontier interview rounds (alias for /grill-me)",
    getArgumentCompletions: toggleCommandCompletions,
    handler: handleGrillCommand,
  });

  const openSwarmBoardForCtx = async (ctx: ExtensionCommandContext, textMode = false): Promise<void> => {
    const snapshot = await runAntigravity(runtime, service.snapshot);
    const swarm = snapshot.conversationId
      ? await readAgySwarmSnapshot(snapshot.conversationId, { scanParentSwarms: true }).catch(
          () => undefined,
        )
      : undefined;
    if (!swarm) {
      ctx.ui.notify('No swarm in this conversation yet. Start one with "/swarm <task>".', "info");
      return;
    }
    latestSwarmSnapshot = swarm;
    renderAgyStatusWidget();
    if (textMode || !ctx.hasUI) {
      ctx.ui.notify(formatSwarmTextSummary(swarm), "info");
      return;
    }
    const rescan = async () => {
      const snap = await runAntigravity(runtime, service.snapshot).catch(() => undefined);
      if (!snap?.conversationId) return undefined;
      const next = await readAgySwarmSnapshot(snap.conversationId, {
        scanParentSwarms: true,
      }).catch(() => undefined);
      if (next) {
        latestSwarmSnapshot = next;
        renderAgyStatusWidget();
      }
      return next;
    };
    await openAgySwarmBoard(ctx, swarm, rescan);
    renderAgyStatusWidget();
  };

  const swarmCommandCompletions = (prefix: string) =>
    ["board", "show", "hide", "on", "off", "status"]
      .filter((value) => value.startsWith(prefix))
      .map((value) => ({ value, label: value }));

  const handleSwarmCommand = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
    const trimmed = args.trim();
    if (/^hide$/i.test(trimmed)) {
      swarmFooterHidden = true;
      renderAgyStatusWidget(true);
      ctx.ui.notify(
        "Swarm footer hidden (/swarm show to restore; /swarm board still works).",
        "info",
      );
      return;
    }
    if (/^show$/i.test(trimmed)) {
      swarmFooterHidden = false;
      renderAgyStatusWidget(true);
      updateAgyTasksWidget();
      ctx.ui.notify("Swarm footer shown.", "info");
      return;
    }
    if (/^board(?:\s+(?:text|list))?$/i.test(trimmed)) {
      const textMode = /\b(?:text|list)$/i.test(trimmed);
      await openSwarmBoardForCtx(ctx, textMode);
      return;
    }
    if (!trimmed) {
      const snap = await runAntigravity(runtime, service.snapshot).catch(() => undefined);
      const existing = snap?.conversationId
        ? await readAgySwarmSnapshot(snap.conversationId, { scanParentSwarms: true }).catch(
            () => undefined,
          )
        : undefined;
      if (existing) {
        await openSwarmBoardForCtx(ctx);
        return;
      }
      const next = !isSwarmActive();
      sessionSwarmMode = next;
      if (!next) oneShotSwarm = false;
      if (next) {
        sessionBoostMode = false;
        oneShotBoost = false;
        sessionTeamworkMode = false;
        oneShotTeamwork = false;
        sessionGrillMode = false;
        oneShotGrill = false;
        if (activeGoal) activeGoal.boost = false;
      }
      updateOrchestrationStatus(ctx.ui);
      ctx.ui.notify(
        next
          ? "Swarm mode enabled — share a task to launch parallel swarm workers (/swarm board to view, /swarm off to exit)."
          : "Swarm mode disabled.",
        "info",
      );
      return;
    }
    if (/^(on|enable|true)$/i.test(trimmed)) {
      sessionSwarmMode = true;
      swarmFooterHidden = false;
      sessionBoostMode = false;
      oneShotBoost = false;
      sessionTeamworkMode = false;
      oneShotTeamwork = false;
      sessionGrillMode = false;
      oneShotGrill = false;
      if (activeGoal) activeGoal.boost = false;
      updateOrchestrationStatus(ctx.ui);
      ctx.ui.notify("Swarm mode enabled (/swarm <task> to start, /swarm board to view).", "info");
      return;
    }
    if (/^(off|disable|false)$/i.test(trimmed)) {
      sessionSwarmMode = false;
      oneShotSwarm = false;
      updateOrchestrationStatus(ctx.ui);
      ctx.ui.notify("Swarm mode disabled.", "info");
      return;
    }
    if (/^status$/i.test(trimmed)) {
      const snap = await runAntigravity(runtime, service.snapshot).catch(() => undefined);
      const swarm = snap?.conversationId
        ? await readAgySwarmSnapshot(snap.conversationId, { scanParentSwarms: true }).catch(
            () => undefined,
          )
        : undefined;
      if (swarm) {
        ctx.ui.notify(formatSwarmTextSummary(swarm), "info");
      } else {
        ctx.ui.notify(`Swarm mode is currently ${isSwarmActive() ? "ON" : "OFF"}.`, "info");
      }
      return;
    }

    oneShotSwarm = true;
    swarmFooterHidden = false;
    sessionBoostMode = false;
    oneShotBoost = false;
    sessionTeamworkMode = false;
    oneShotTeamwork = false;
    sessionGrillMode = false;
    oneShotGrill = false;
    updateOrchestrationStatus(ctx.ui);
    if (ctx.isIdle()) {
      pi.sendUserMessage(`/swarm ${trimmed}`);
    } else {
      pi.sendUserMessage(`/swarm ${trimmed}`, { deliverAs: "followUp" });
      ctx.ui.notify("Swarm task queued as follow-up.", "info");
    }
  };

  pi.registerCommand("swarm", {
    description:
      "(Preview & Quota Heavy) Run a native multi-agent swarm on a shared board (/swarm <task>, /swarm board, /swarm show|hide, /swarm on|off|status)",
    getArgumentCompletions: swarmCommandCompletions,
    handler: handleSwarmCommand,
  });

  pi.registerCommand("agy-swarm", {
    description:
      "(Preview & Quota Heavy) Run a native multi-agent swarm on a shared board (alias for /swarm)",
    getArgumentCompletions: swarmCommandCompletions,
    handler: handleSwarmCommand,
  });

  pi.registerCommand("swarm-board", {
    description: "Open the interactive live /swarm board for the current conversation",
    handler: async (args, ctx) => {
      await openSwarmBoardForCtx(ctx, /\b(?:text|list)\b/i.test(args));
    },
  });

  pi.registerShortcut("alt+s", {
    description: "Open the live Antigravity /swarm board",
    handler: async (ctx) => {
      await openSwarmBoardForCtx(ctx as unknown as ExtensionCommandContext);
    },
  });

  const goalCommandCompletions = (prefix: string) =>
    ["off", "status"]
      .filter((value) => value.startsWith(prefix))
      .map((value) => ({ value, label: value }));

  const handleGoalCommand = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
    const trimmed = args.trim();
    if (!trimmed || /^status$/i.test(trimmed)) {
      if (activeGoal) {
        const elapsed = formatGoalElapsed(Date.now() - activeGoal.startedAt);
        ctx.ui.notify(
          `Goal mode is ON (#${activeGoal.continuations}, ${elapsed}): ${activeGoal.request}`,
          "info",
        );
      } else {
        ctx.ui.notify('Goal mode is OFF. Usage: "/goal <task>" or "/goal off".', "info");
      }
      return;
    }
    if (/^(off|stop|cancel|disable|clear|false)$/i.test(trimmed)) {
      if (activeGoal) {
        activeGoal = undefined;
        persistGoalState(ctx);
        updateOrchestrationStatus(ctx.ui);
        ctx.ui.notify("Goal mode cancelled.", "info");
      } else {
        ctx.ui.notify("Goal mode is already OFF.", "info");
      }
      return;
    }
    if (ctx.model?.provider !== "antigravity") {
      ctx.ui.notify(
        'Goal mode requires an Antigravity (agy) model. Switch to an antigravity model first, or use "/goal off".',
        "warning",
      );
      return;
    }
    const wantsBoost = /^\/(?:agy-)?boost\b/i.test(trimmed);
    const cleanRequest = trimmed.replace(/^\/(?:agy-)?boost\s*/i, "").trim() || trimmed;
    if (ctx.isIdle()) {
      sessionGrillMode = false;
      oneShotGrill = false;
      activeGoal = {
        request: cleanRequest,
        startedAt: Date.now(),
        continuations: 0,
        boost: wantsBoost || undefined,
      };
      persistGoalState(ctx);
      updateOrchestrationStatus(ctx.ui);
      pi.sendUserMessage(`/goal ${trimmed}`);
    } else {
      pi.sendUserMessage(`/goal ${trimmed}`, { deliverAs: "followUp" });
      ctx.ui.notify("Goal task queued as follow-up.", "info");
    }
  };

  pi.registerCommand("goal", {
    description:
      "Run a long-horizon task with autonomous audit-and-continuation until <!-- GOAL_COMPLETE --> (or /goal off to cancel)",
    getArgumentCompletions: goalCommandCompletions,
    handler: handleGoalCommand,
  });

  pi.registerCommand("agy-goal", {
    description:
      "Run a long-horizon task with autonomous audit-and-continuation until <!-- GOAL_COMPLETE --> (alias for /goal)",
    getArgumentCompletions: goalCommandCompletions,
    handler: handleGoalCommand,
  });

  const listOtherPiModels = (registry: ExtensionContext["modelRegistry"]) => {
    try {
      return registry.getAvailable().filter((m) => m.provider !== "antigravity");
    } catch {
      return [];
    }
  };

  const handleOtherPiModelConsult = async (
    args: string,
    ctx: ExtensionCommandContext,
  ): Promise<boolean> => {
    const resolved = resolveOtherPiModelConsult(
      args,
      currentCache.models,
      listOtherPiModels(ctx.modelRegistry),
    );
    if (!resolved) return false;
    const { model: match, thinkingLevel: targetThinking, prompt } = resolved;

    if (!prompt) {
      const sameModel = ctx.model?.provider === match.provider && ctx.model?.id === match.id;
      if (sameModel && (!targetThinking || pi.getThinkingLevel() === targetThinking)) {
        ctx.ui.notify(
          `Already using ${match.provider}/${match.id}${targetThinking ? ` (${targetThinking})` : ""}.`,
          "info",
        );
        return true;
      }
      try {
        if (!sameModel) {
          await pi.setModel(match);
        }
        if (targetThinking) {
          pi.setThinkingLevel(targetThinking);
        }
        ctx.ui.notify(
          `Switched model to ${match.provider}/${match.id}${targetThinking ? ` (${targetThinking})` : ""}.`,
          "info",
        );
      } catch {
        ctx.ui.notify(`Cannot switch to ${match.provider}/${match.id}.`, "error");
      }
      return true;
    }

    if (
      ctx.model?.provider === match.provider &&
      ctx.model?.id === match.id &&
      (!targetThinking || pi.getThinkingLevel() === targetThinking)
    ) {
      if (ctx.isIdle()) {
        pi.sendUserMessage(prompt);
      } else {
        pi.sendUserMessage(prompt, { deliverAs: "followUp" });
      }
      return true;
    }

    const label = `Consulted ${match.name || match.id}${targetThinking ? ` (${targetThinking})` : ""}`;
    const message = `${prompt}\n${label}`;
    if (!ctx.isIdle()) {
      ctx.ui.notify("Wait for the current turn to finish before consulting another pi model.", "warning");
      return true;
    }
    const restoreModel = ctx.model;
    const restoreThinkingLevel = pi.getThinkingLevel();
    try {
      await pi.setModel(match);
      if (targetThinking) {
        pi.setThinkingLevel(targetThinking);
      }
    } catch {
      ctx.ui.notify(`Cannot switch to ${match.provider}/${match.id}.`, "error");
      return true;
    }
    oneShotConsult = {
      modelId: match.id,
      effort:
        targetThinking && targetThinking !== "off" && targetThinking !== "minimal"
          ? targetThinking
          : undefined,
      restoreModel,
      restoreThinkingLevel,
    };
    if (ctx.hasUI) updateConsultStatus(ctx.ui);
    pi.sendUserMessage(message);
    return true;
  };

  const handleConsultCommand = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
    if (await handleOtherPiModelConsult(args, ctx)) return;
    const parsed = resolveAgyConsultSpec(args, currentCache.models, {
      allowEmptyPrompt: true,
      strictCatalog: currentCache.source === "live",
    });
    if (!parsed.ok) {
      ctx.ui.notify(parsed.error, "error");
      return;
    }

    const sessionThinking = pi.getThinkingLevel();
    const sessionEffort =
      sessionThinking === "off"
        ? undefined
        : mapThinkingToEffort(sessionThinking as Exclude<typeof sessionThinking, "off">);
    const effectiveEffort =
      parsed.effort ?? resolveAgyModelEffort(parsed.model, sessionEffort);

    if (!parsed.prompt) {
      const agyModel = ctx.modelRegistry.find("antigravity", parsed.model.id);
      if (!agyModel) {
        ctx.ui.notify(`Model antigravity/${parsed.model.id} is not registered.`, "error");
        return;
      }
      try {
        if (ctx.model?.provider !== "antigravity" || ctx.model.id !== parsed.model.id) {
          await pi.setModel(agyModel);
        }
        const targetThinking = parsed.effort ?? effectiveEffort;
        if (targetThinking) {
          pi.setThinkingLevel(targetThinking);
        } else if (parsed.model.supportedEfforts.length === 0) {
          pi.setThinkingLevel("off");
        }
        ctx.ui.notify(
          `Switched to ${parsed.model.name || parsed.model.id}${targetThinking ? ` (${targetThinking})` : ""}.`,
          "info",
        );
      } catch {
        ctx.ui.notify(`Cannot switch to antigravity/${parsed.model.id}.`, "error");
      }
      return;
    }

    const currentEffectiveEffort =
      ctx.model?.provider === "antigravity" && ctx.model.id === parsed.model.id
        ? resolveAgyModelEffort(parsed.model, sessionEffort)
        : undefined;
    const isSameActiveModelAndEffort =
      ctx.model?.provider === "antigravity" &&
      ctx.model.id === parsed.model.id &&
      effectiveEffort === currentEffectiveEffort;

    if (isSameActiveModelAndEffort) {
      if (ctx.isIdle()) {
        pi.sendUserMessage(parsed.prompt);
      } else {
        pi.sendUserMessage(parsed.prompt, { deliverAs: "followUp" });
      }
      return;
    }

    const consultLabel = formatAgyConsultLabel(parsed.model, effectiveEffort);
    const userMessageWithConsult = `${parsed.prompt}\n${consultLabel}`;

    if (ctx.isIdle()) {
      let restoreModel: NonNullable<ExtensionContext["model"]> | undefined;
      let restoreThinkingLevel: ReturnType<ExtensionAPI["getThinkingLevel"]> | undefined;
      if (ctx.model?.provider !== "antigravity") {
        const agyModel = ctx.modelRegistry.find("antigravity", parsed.model.id);
        if (agyModel) {
          restoreModel = ctx.model;
          restoreThinkingLevel = sessionThinking;
          try {
            await pi.setModel(agyModel);
          } catch {
            // Fall through; provider override still applies if antigravity is selected.
          }
        }
      }
      oneShotConsult = {
        modelId: parsed.model.id,
        effort: effectiveEffort,
        restoreModel,
        restoreThinkingLevel,
      };
      if (ctx.hasUI) updateConsultStatus(ctx.ui);
      pi.sendUserMessage(userMessageWithConsult);
    } else {
      pi.sendUserMessage(userMessageWithConsult, { deliverAs: "followUp" });
      ctx.ui.notify(
        `Consult (${parsed.model.id}${effectiveEffort ? ` · ${effectiveEffort}` : ""}) queued as follow-up.`,
        "info",
      );
    }
  };

  const consultCommandOptions = {
    description:
      "Switch or one-shot consult model: /m <opus|sonnet|neon|helium|carbon|hydrogen|orch>[1|2|3|4] [prompt] (omit prompt to switch; with prompt, consults for 1 turn)",
    getArgumentCompletions: (argumentPrefix: string) => {
      const probedModelId = activeSessionCtx
        ? probeCtx(() =>
            activeSessionCtx?.model?.provider === "antigravity"
              ? activeSessionCtx.model.id
              : undefined,
          )
        : undefined;
      const currentModelId =
        (probedModelId && !probedModelId.stale ? probedModelId.value : undefined) ??
        (selectedModelKey?.startsWith("antigravity:")
          ? selectedModelKey.slice("antigravity:".length)
          : undefined);
      const sessionThinking = pi.getThinkingLevel();
      const sessionEffort =
        sessionThinking === "off"
          ? undefined
          : mapThinkingToEffort(sessionThinking as Exclude<typeof sessionThinking, "off">);
      const currentModelInfo = currentModelId
        ? (currentCache.models.find((m) => m.id === currentModelId) ??
          ALL_FALLBACK_MODELS.find((m) => m.id === currentModelId))
        : undefined;
      const currentEffort = currentModelInfo
        ? resolveAgyModelEffort(currentModelInfo, sessionEffort)
        : sessionEffort;
      const agyItems =
        getAgyConsultCompletions(
          argumentPrefix,
          currentCache.models,
          currentModelId,
          currentEffort,
        ) ?? [];
      const prefix = argumentPrefix.trim().toLowerCase();
      const probedOtherState = activeSessionCtx
        ? probeCtx(() => {
            const sm = activeSessionCtx!.sessionManager as {
              getSessionId(): string;
              getLeafId?(): string | null;
              getEntryCount?(): number;
              getEntries?(): unknown[];
              getBranch(): unknown[];
            };
            return {
              models: listOtherPiModels(activeSessionCtx!.modelRegistry),
              contextTokens: footerContextMemo.readContextTokens({
                sessionId: sm.getSessionId(),
                leafId: sm.getLeafId?.() ?? "",
                entryCount: sm.getEntryCount?.(),
                getBranch: () => sm.getBranch(),
                getEntries: sm.getEntries ? () => sm.getEntries!() : undefined,
                model: activeSessionCtx!.model,
                observedAgyContextTokens: observedContextTokens,
                getContextUsage: () => activeSessionCtx!.getContextUsage?.(),
              }),
            };
          })
        : undefined;
      const otherState =
        probedOtherState && !probedOtherState.stale
          ? probedOtherState.value
          : { models: [], contextTokens: undefined };
      const otherItems = otherState.models
        .map((m) => {
          const warning = formatConsultCompactionWarning(
            otherState.contextTokens,
            m.contextWindow,
          );
          return {
            value: `${m.provider}/${m.id} `,
            label: `${m.provider}/${m.id}`,
            description: `${m.name || m.id} · pi model${warning}`,
          };
        })
        .filter(
          (item) =>
            !prefix ||
            item.label.toLowerCase().includes(prefix) ||
            item.description.toLowerCase().includes(prefix),
        );
      if (argumentPrefix.includes(" ")) return null;
      const all = [...agyItems, ...otherItems];
      return all.length > 0 ? all : null;
    },
    handler: handleConsultCommand,
  };

  pi.registerCommand("m", consultCommandOptions);
  pi.registerCommand("consult", {
    ...consultCommandOptions,
    description: `${consultCommandOptions.description} (alias for /m)`,
  });
  pi.registerCommand("agy-consult", {
    ...consultCommandOptions,
    description: `${consultCommandOptions.description} (alias for /m)`,
  });

  // Commit warm reload handoff ownership ONLY after the new extension factory
  // has initialized completely without throwing.
  if (adoptedReload) {
    commitAgyReloadHandoff(adoptedReload);
  }
}
