import { isAbsolute, relative, resolve, sep } from "node:path";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { AGY_COMPACTION_ENTRY } from "./agy-compaction.ts";
import { AGY_CONVERSATION_STATE_ENTRY } from "./conversation-state.ts";
import { canonicalizeAgyModelIdentifier } from "./models.ts";

/**
 * Effective native compaction ceiling in agy (~300k tokens for Gemini 3.x models;
 * ~512k tokens for Gemini 4 models after Antigravity doubled their context window;
 * 1M total context window for Claude Sonnet/Opus 4.6 & 5.5 models).
 * Pi's model registry receives 1M (`AGY_PI_SCHEDULING_CONTEXT_WINDOW`) so
 * Pi never triggers client-side compaction ahead of agy's own native compaction.
 */
export const AGY_EFFECTIVE_CONTEXT_LIMIT = 300_000;
export const AGY_GEMINI4_CONTEXT_LIMIT = 512_000;
export const AGY_CLAUDE_CONTEXT_LIMIT = 1_000_000;
export const DEFAULT_CONTEXT_BAR_WIDTH = 16;
export const MIN_CONTEXT_BAR_WIDTH = 6;
export const FOOTER_BRANCH_MAX_WIDTH = 28;
export const FOOTER_SESSION_NAME_MAX_WIDTH = 28;

const AGY_1M_CLAUDE_MODEL_RE = /^claude-(?:opus|sonnet)-(?:4-6|4-8|5-5)(?:$|[-@])/i;
const AGY_GEMINI4_MODEL_RE = /^gemini-(?:4|helium|pro-orchestrator)(?:$|[-@.])/i;
const AUTO_COMPACT_OVERRIDE_RE = /^(\d+(?:\.\d+)?)\s*(%|k|m)?$/i;

/**
 * Parse `AGY_CLI_AUTO_COMPACT_OVERRIDE` (`agy 1.5.15+`): accepts an integer
 * token count (`700000`), a `K`/`M` shorthand (`800K`, `0.5M`), or a percentage
 * (`80%`) of the model's context window, clamped to `[1_000, maxWindow]`.
 */
export function parseAgyAutoCompactOverride(
  raw: string | undefined,
  maxWindow: number,
): number | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const match = AUTO_COMPACT_OVERRIDE_RE.exec(trimmed);
  if (!match) return undefined;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return undefined;
  const unit = match[2]?.toLowerCase();
  let tokens: number;
  if (unit === "%") {
    if (value > 100) return undefined;
    tokens = Math.round(maxWindow * (value / 100));
  } else if (unit === "k") {
    tokens = Math.round(value * 1_000);
  } else if (unit === "m") {
    tokens = Math.round(value * 1_000_000);
  } else {
    tokens = Math.round(value);
  }
  if (!Number.isFinite(tokens) || tokens < 1_000) return undefined;
  return Math.min(tokens, maxWindow);
}

function knownModelContextLimits(
  modelId: string | undefined,
): { defaultLimit: number; maxWindow: number } | undefined {
  const canonical = canonicalizeAgyModelIdentifier(modelId);
  if (!canonical) return undefined;
  if (AGY_1M_CLAUDE_MODEL_RE.test(canonical)) {
    return { defaultLimit: AGY_CLAUDE_CONTEXT_LIMIT, maxWindow: AGY_CLAUDE_CONTEXT_LIMIT };
  }
  if (AGY_GEMINI4_MODEL_RE.test(canonical)) {
    return { defaultLimit: AGY_GEMINI4_CONTEXT_LIMIT, maxWindow: AGY_CLAUDE_CONTEXT_LIMIT };
  }
  return undefined;
}

export function resolveAgyEffectiveContextLimit(
  modelId?: string,
  env: NodeJS.ProcessEnv = process.env,
  orchestrator?: { planner?: string },
): number {
  const canonicalModel = canonicalizeAgyModelIdentifier(modelId) ?? "";
  const plannerLimits =
    /^gemini-pro-orchestrator(?:$|[-@])/i.test(canonicalModel) && orchestrator?.planner
      ? knownModelContextLimits(orchestrator.planner)
      : undefined;
  const resolved = plannerLimits ?? knownModelContextLimits(canonicalModel) ?? {
    defaultLimit: AGY_EFFECTIVE_CONTEXT_LIMIT,
    maxWindow: AGY_EFFECTIVE_CONTEXT_LIMIT,
  };
  const override = parseAgyAutoCompactOverride(env.AGY_CLI_AUTO_COMPACT_OVERRIDE, resolved.maxWindow);
  return override ?? resolved.defaultLimit;
}

export type AgyFooterMode = "on" | "off";

/** No argument toggles; explicit on/off commands are idempotent. */
export function resolveAgyFooterModeCommand(
  args: string,
  current: AgyFooterMode,
): AgyFooterMode | "status" | undefined {
  switch (args.trim().toLowerCase()) {
    case "":
      return current === "on" ? "off" : "on";
    case "on":
      return "on";
    case "off":
      return "off";
    case "status":
      return "status";
    default:
      return undefined;
  }
}

function parseFooterModeValue(raw: unknown): AgyFooterMode | undefined {
  if (typeof raw === "boolean") return raw ? "on" : "off";
  if (typeof raw !== "string") return undefined;
  switch (raw.trim().toLowerCase()) {
    case "on":
    case "1":
    case "true":
      return "on";
    case "off":
    case "0":
    case "false":
      return "off";
    default:
      return undefined;
  }
}

/** CLI and environment overrides take precedence over the saved user preference (default: "on"). */
export function readAgyFooterMode(
  flag: unknown = undefined,
  env: NodeJS.ProcessEnv = process.env,
  savedMode: AgyFooterMode | undefined = undefined,
): AgyFooterMode {
  const raw =
    flag ??
    env.PI_ANTIGRAVITY_FOOTER ??
    env.PI_ANTIGRAVITY_CUSTOM_FOOTER ??
    savedMode ??
    "on";
  const parsed = parseFooterModeValue(raw);
  if (!parsed) {
    throw new Error('--agy-footer / PI_ANTIGRAVITY_FOOTER must be "on" or "off".');
  }
  return parsed;
}

export interface FooterThemeLike {
  fg(color: string, text: string): string;
}

export interface FooterUsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

export interface FooterRenderInput {
  width: number;
  cwd: string;
  home?: string;
  gitBranch?: string | null;
  sessionName?: string;
  provider?: string;
  modelId?: string;
  reasoning?: boolean;
  thinkingLevel?: string;
  /** Compact Planner -> Executor badge shown next to Orchestrator models on Row 1. */
  orchestratorBadge?: string;
  /** Effective Planner model ID used to resolve the Orchestrator context window ceiling. */
  orchestratorPlannerModelId?: string;
  routedModel?: { id: string; thinkingLevel?: string };
  availableProviderCount?: number;
  /** Live or branch-derived agy context tokens (uncached input + cacheRead). */
  /** Native Antigravity conversation step count (same metric shown in `agy /resume`). */
  agySteps?: number;
  agyContextTokens?: number;
  /** Active model's context window (fallback when contextUsage is unavailable or stale). */
  modelContextWindow?: number;
  /** Standard Pi context usage for non-antigravity providers. */
  contextUsage?: {
    tokens: number | null;
    contextWindow: number;
    percent: number | null;
  };
  usageTotals: FooterUsageTotals;
  latestCacheHitRate?: number;
  usingSubscription?: boolean;
  extensionStatuses?: ReadonlyMap<string, string>;
  theme: FooterThemeLike;
}

export function sanitizeFooterStatusText(text: string): string {
  return text
    .replace(/[\r\n\t]/g, " ")
    .replace(/ +/g, " ")
    .trim();
}

export function formatFooterTokens(count: number): string {
  if (!Number.isFinite(count) || count < 0) return "0";
  if (count < 1_000) return Math.round(count).toString();
  if (count < 10_000) return `${(count / 1_000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1_000)}k`;
  if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  return `${Math.round(count / 1_000_000)}M`;
}

export function formatFooterCwd(cwd: string, home = process.env.HOME || process.env.USERPROFILE): string {
  if (!home) return cwd;
  const resolvedCwd = resolve(cwd);
  const resolvedHome = resolve(home);
  const relativeToHome = relative(resolvedHome, resolvedCwd);
  const isInsideHome =
    relativeToHome === "" ||
    (relativeToHome !== ".." && !relativeToHome.startsWith(`..${sep}`) && !isAbsolute(relativeToHome));
  if (!isInsideHome) return cwd;
  return relativeToHome === "" ? "~" : `~${sep}${relativeToHome}`;
}

/**
 * Derive the latest known agy context footprint from the active Pi branch when
 * no live in-memory `observedContextTokens` sample is present yet.
 */
export interface BranchContextFootprint {
  /** Latest Antigravity context token footprint on the active branch. */
  agyTokens?: number;
  /** Fallback context tokens when a non-agy provider is active right after an agy turn/consult. */
  nonAgyFallbackTokens?: number;
  /** True when the branch was compacted and no post-compaction assistant turn has completed yet. */
  awaitingPostCompactionTurn?: boolean;
}

/**
 * Single-pass scan of the active Pi branch for Antigravity context tokens and
 * cross-provider switch/consult fallback tokens.
 */
export function resolveBranchContextFootprint(branch: readonly unknown[]): BranchContextFootprint {
  let agyTokens: number | undefined;
  let nonAgyTokens: number | undefined;
  let latestIsAgy = false;
  let awaitingPostCompactionTurn = false;

  for (const raw of branch) {
    const entry = raw as {
      type?: string;
      customType?: string;
      data?: Record<string, unknown>;
      message?: {
        role?: string;
        provider?: string;
        stopReason?: string;
        usage?: {
          input?: number;
          output?: number;
          cacheRead?: number;
          cacheWrite?: number;
          totalTokens?: number;
        };
      };
    };
    if (entry.type === "compaction" || entry.type === "branch_summary") {
      agyTokens = undefined;
      nonAgyTokens = undefined;
      latestIsAgy = false;
      awaitingPostCompactionTurn = true;
      continue;
    }
    if (entry.type === "custom") {
      if (entry.customType === AGY_CONVERSATION_STATE_ENTRY && entry.data) {
        if (entry.data.kind === "reset") {
          agyTokens = undefined;
          latestIsAgy = false;
        } else if (
          !awaitingPostCompactionTurn &&
          entry.data.kind === "conversation" &&
          typeof entry.data.contextTokens === "number" &&
          Number.isFinite(entry.data.contextTokens) &&
          entry.data.contextTokens > 0
        ) {
          agyTokens = entry.data.contextTokens;
          latestIsAgy = true;
        }
      } else if (entry.customType === AGY_COMPACTION_ENTRY && entry.data) {
        if (
          typeof entry.data.afterTokens === "number" &&
          Number.isFinite(entry.data.afterTokens) &&
          entry.data.afterTokens > 0
        ) {
          agyTokens = entry.data.afterTokens;
          latestIsAgy = true;
          awaitingPostCompactionTurn = false;
        } else {
          // Checkpoint just landed mid-turn before post-compaction usage arrived:
          // clear the stale pre-compaction context count until the next step reports usage.
          agyTokens = undefined;
          latestIsAgy = false;
        }
      }
      continue;
    }
    if (entry.type === "message" && entry.message?.role === "assistant") {
      if (entry.message.stopReason === "aborted" || entry.message.stopReason === "error") {
        continue;
      }
      awaitingPostCompactionTurn = false;
      const u = entry.message.usage;
      if (entry.message.provider === "antigravity") {
        const input = u?.input ?? 0;
        const cacheRead = u?.cacheRead ?? 0;
        const total = input + cacheRead;
        if (!Number.isFinite(total) || total <= 0) continue;
        latestIsAgy = true;
        // Final step of a multi-step turn has its cumulative cacheRead subtracted by
        // claimUsage(); ignore a synthetic cacheRead=0 drop when a fuller step was just seen.
        if (cacheRead === 0 && agyTokens !== undefined && agyTokens >= 50_000 && total < agyTokens * 0.2) {
          continue;
        }
        agyTokens = total;
      } else {
        const total =
          (typeof u?.totalTokens === "number" && u.totalTokens > 0 ? u.totalTokens : 0) ||
          (u?.input ?? 0) + (u?.output ?? 0) + (u?.cacheRead ?? 0) + (u?.cacheWrite ?? 0);
        if (Number.isFinite(total) && total > 0) {
          nonAgyTokens = total;
          latestIsAgy = false;
        }
      }
    }
  }

  const maxFallback = Math.max(agyTokens ?? 0, nonAgyTokens ?? 0);
  return {
    agyTokens,
    nonAgyFallbackTokens: latestIsAgy && maxFallback > 0 ? maxFallback : undefined,
    ...(awaitingPostCompactionTurn ? { awaitingPostCompactionTurn: true } : {}),
  };
}

/**
 * Derive the latest known agy context footprint from the active Pi branch when
 * no live in-memory `observedContextTokens` sample is present yet.
 */
export function resolveAgyBranchContextTokens(branch: readonly unknown[]): number | undefined {
  return resolveBranchContextFootprint(branch).agyTokens;
}

export interface FooterContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export interface FooterContextMemoReadInput {
  sessionId: string;
  leafId: string;
  entryCount?: number;
  getBranch: () => readonly unknown[];
  getEntries?: () => readonly unknown[];
  model?: {
    provider?: string;
    id?: string;
    contextWindow?: number;
  };
  observedAgyContextTokens?: number;
  getContextUsage?: () => FooterContextUsage | undefined;
}

export interface FooterContextMemoResult {
  snapshot: SessionUsageSnapshot;
  footprint: BranchContextFootprint;
  contextUsage?: FooterContextUsage;
}

function isMetadataOnlyTailAdvance(
  entries: readonly unknown[],
  prevCount: number,
  prevLeafId: string,
  nextLeafId: string,
): boolean {
  if (!prevLeafId || !nextLeafId || entries.length <= prevCount) return false;
  let expectedParent = prevLeafId;
  for (let i = prevCount; i < entries.length; i += 1) {
    const item = entries[i] as {
      id?: string;
      parentId?: string | null;
      type?: string;
    } | null;
    if (!item || typeof item !== "object") return false;
    if (item.type !== "model_change" && item.type !== "thinking_level_change") {
      return false;
    }
    if (item.parentId !== undefined && item.parentId !== expectedParent) {
      return false;
    }
    if (typeof item.id === "string" && item.id) {
      expectedParent = item.id;
    }
  }
  return expectedParent === nextLeafId;
}

/**
 * Memoizes transcript usage totals, Antigravity branch context footprint, and
 * Pi's `getContextUsage()` across TUI render frames and `/model` switches.
 */
export function createFooterContextMemo() {
  let cachedSessionId = "";
  let cachedLeafId = "";
  let cachedEntryCount = -1;
  let transcriptRevision = 0;
  let cachedSnapshot: SessionUsageSnapshot = {
    usageTotals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
  };
  let cachedFootprint: BranchContextFootprint = {};
  let cachedContextKey = "";
  let cachedContextUsage: FooterContextUsage | undefined;

  return {
    invalidate(): void {
      cachedSessionId = "";
      cachedLeafId = "";
      cachedEntryCount = -1;
      cachedContextKey = "";
      cachedContextUsage = undefined;
    },
    /** Return cached or freshly computed Pi context tokens without walking transcripts repeatedly. */
    readContextTokens(input: Omit<FooterContextMemoReadInput, "model"> & {
      model?: { provider?: string; id?: string; contextWindow?: number };
    }): number | undefined {
      const res = this.read({
        ...input,
        // Force standard context estimation when querying cross-provider compaction warnings
        model:
          input.model?.provider === "antigravity"
            ? { provider: "__pi_estimate__", id: input.model.id, contextWindow: input.model.contextWindow }
            : input.model,
      });
      const tok = res.contextUsage?.tokens;
      return typeof tok === "number" && Number.isFinite(tok) ? tok : undefined;
    },
    read(input: FooterContextMemoReadInput): FooterContextMemoResult {
      const { sessionId, leafId } = input;
      const fastCount = input.entryCount;

      const exactTranscriptHit =
        sessionId === cachedSessionId &&
        leafId === cachedLeafId &&
        fastCount !== undefined &&
        fastCount === cachedEntryCount;

      if (!exactTranscriptHit) {
        let metadataOnlyAdvance = false;
        let entries: readonly unknown[] | undefined;
        if (
          sessionId === cachedSessionId &&
          cachedEntryCount >= 0 &&
          fastCount !== undefined &&
          fastCount > cachedEntryCount &&
          input.getEntries
        ) {
          entries = input.getEntries();
          if (
            entries.length === fastCount &&
            isMetadataOnlyTailAdvance(entries, cachedEntryCount, cachedLeafId, leafId)
          ) {
            metadataOnlyAdvance = true;
            cachedLeafId = leafId;
            cachedEntryCount = fastCount;
          }
        }

        if (!metadataOnlyAdvance) {
          const branch = input.getBranch();
          const resolvedEntries = entries ?? (input.getEntries ? input.getEntries() : branch);
          const resolvedCount = fastCount ?? resolvedEntries.length;
          if (
            sessionId !== cachedSessionId ||
            leafId !== cachedLeafId ||
            resolvedCount !== cachedEntryCount
          ) {
            cachedSessionId = sessionId;
            cachedLeafId = leafId;
            cachedEntryCount = resolvedCount;
            transcriptRevision += 1;
            cachedSnapshot = computeSessionUsageSnapshot(resolvedEntries);
            cachedFootprint = resolveBranchContextFootprint(branch);
          }
        }
      }

      const isAgy = input.model?.provider === "antigravity";
      const needsCompactedEstimate =
        isAgy &&
        input.observedAgyContextTokens === undefined &&
        cachedFootprint.agyTokens === undefined &&
        cachedFootprint.awaitingPostCompactionTurn === true;

      if (isAgy && !needsCompactedEstimate) {
        return {
          snapshot: cachedSnapshot,
          footprint: cachedFootprint,
          contextUsage: undefined,
        };
      }

      const nextContextKey = `${transcriptRevision}:${input.model?.provider ?? ""}:${input.model?.id ?? ""}:${input.model?.contextWindow ?? 0}:${needsCompactedEstimate ? "1" : "0"}`;
      if (nextContextKey !== cachedContextKey) {
        cachedContextKey = nextContextKey;
        cachedContextUsage = input.getContextUsage?.();
      }

      return {
        snapshot: cachedSnapshot,
        footprint: cachedFootprint,
        contextUsage: cachedContextUsage,
      };
    },
  };
}

export interface SessionUsageSnapshot {
  usageTotals: FooterUsageTotals;
  latestCacheHitRate?: number;
}

/** Accumulate token and cost totals across session entries (same semantics as Pi's built-in footer). */
export function computeSessionUsageSnapshot(entries: readonly unknown[]): SessionUsageSnapshot {
  const usageTotals: FooterUsageTotals = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
  };
  let latestCacheHitRate: number | undefined;

  const addUsage = (u: Record<string, unknown> | undefined) => {
    if (!u) return;
    usageTotals.input += typeof u.input === "number" ? u.input : 0;
    usageTotals.output += typeof u.output === "number" ? u.output : 0;
    usageTotals.cacheRead += typeof u.cacheRead === "number" ? u.cacheRead : 0;
    usageTotals.cacheWrite += typeof u.cacheWrite === "number" ? u.cacheWrite : 0;
    const costObj = u.cost as { total?: number } | number | undefined;
    if (typeof costObj === "number") {
      usageTotals.cost += costObj;
    } else if (costObj && typeof costObj.total === "number") {
      usageTotals.cost += costObj.total;
    }
  };

  for (const raw of entries) {
    const entry = raw as {
      type?: string;
      usage?: Record<string, unknown>;
      message?: { role?: string; usage?: Record<string, unknown> };
    };
    if (entry.type === "usage") {
      addUsage(entry.usage);
    } else if (entry.type === "message" && entry.message?.role === "assistant") {
      const u = entry.message.usage;
      addUsage(u);
      if (u) {
        const input = typeof u.input === "number" ? u.input : 0;
        const cacheRead = typeof u.cacheRead === "number" ? u.cacheRead : 0;
        const cacheWrite = typeof u.cacheWrite === "number" ? u.cacheWrite : 0;
        const promptTokens = input + cacheRead + cacheWrite;
        latestCacheHitRate = promptTokens > 0 ? (cacheRead / promptTokens) * 100 : undefined;
      }
    } else if (entry.type === "message" && entry.message?.role === "toolResult" && entry.message.usage) {
      addUsage(entry.message.usage);
    } else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
      addUsage(entry.usage);
    }
  }

  return { usageTotals, latestCacheHitRate };
}

export function clipFooterLabel(text: string, maxWidth: number): string {
  const clean = sanitizeFooterStatusText(text);
  if (!clean || maxWidth <= 0) return "";
  if (visibleWidth(clean) <= maxWidth) return clean;
  // Strip truncateToWidth's \x1b[0m wrapper around the ellipsis so outer theme.fg() keeps coloring "…".
  return truncateToWidth(clean, maxWidth, "…").replace(/\x1b\[0m/g, "");
}

function joinLeftRight(left: string, right: string, width: number, minPadding = 2): string {
  const leftW = visibleWidth(left);
  if (!right) {
    return leftW > width ? truncateToWidth(left, width, "...") : left;
  }
  const rightW = visibleWidth(right);
  if (leftW + minPadding + rightW <= width) {
    return left + " ".repeat(width - leftW - rightW) + right;
  }
  const availableForRight = width - leftW - minPadding;
  if (availableForRight > 4) {
    const truncatedRight = truncateToWidth(right, availableForRight, "...");
    const truncatedRightW = visibleWidth(truncatedRight);
    return left + " ".repeat(Math.max(0, width - leftW - truncatedRightW)) + truncatedRight;
  }
  return leftW > width ? truncateToWidth(left, width, "...") : left;
}

/** Row 1 prioritizes keeping Model + Thinking intact on the right, truncating location on the left when tight. */
function joinRow1LeftRight(left: string, right: string, width: number, minPadding = 2): string {
  if (!right) {
    return visibleWidth(left) > width ? truncateToWidth(left, width, "…") : left;
  }
  const leftW = visibleWidth(left);
  const rightW = visibleWidth(right);
  if (leftW + minPadding + rightW <= width) {
    return left + " ".repeat(width - leftW - rightW) + right;
  }
  const availableForLeft = width - rightW - minPadding;
  if (availableForLeft > 4) {
    const truncatedLeft = truncateToWidth(left, availableForLeft, "…");
    const truncatedLeftW = visibleWidth(truncatedLeft);
    return truncatedLeft + " ".repeat(Math.max(0, width - truncatedLeftW - rightW)) + right;
  }
  return joinLeftRight(left, right, width, minPadding);
}

/**
 * Render the 2-row footer:
 * Row 1: Path + Git branch + Session name (left)  ───  Provider/Model + Thinking level (right)
 * Row 2: Context bar + Token/Cost stats (left)    ───  Extension statuses (right)
 */
export function renderFooterLines(input: FooterRenderInput): string[] {
  const { width, theme } = input;
  const minPadding = 2;

  // --- Row 1: Path + Branch + Session (left) & Model + Thinking (right) ---
  const pwd = formatFooterCwd(input.cwd, input.home);
  const branchLabel = input.gitBranch ? clipFooterLabel(input.gitBranch, FOOTER_BRANCH_MAX_WIDTH) : "";
  const sessionLabel = input.sessionName ? clipFooterLabel(input.sessionName, FOOTER_SESSION_NAME_MAX_WIDTH) : "";
  let row1Left = theme.fg("dim", pwd);
  if (branchLabel) {
    row1Left +=
      theme.fg("dim", " (") + theme.fg("mdLink", `⎇ ${branchLabel}`) + theme.fg("dim", ")");
  }
  if (sessionLabel) {
    row1Left += theme.fg("dim", " • ") + theme.fg("muted", sessionLabel);
  }
  if (
    input.provider === "antigravity" &&
    typeof input.agySteps === "number" &&
    Number.isFinite(input.agySteps) &&
    input.agySteps > 0
  ) {
    const stepCount = Math.floor(input.agySteps);
    row1Left += theme.fg("dim", ` • ${stepCount} ${stepCount === 1 ? "step" : "steps"}`);
  }

  const modelName = input.modelId || "no-model";
  let rightWithoutProvider = theme.fg("accent", modelName);
  if (input.reasoning) {
    const level = input.thinkingLevel || "off";
    rightWithoutProvider +=
      theme.fg("dim", " • ") +
      theme.fg("muted", level === "off" ? "thinking off" : level);
  } else if (input.orchestratorBadge) {
    rightWithoutProvider +=
      theme.fg("dim", " • ") + theme.fg("muted", input.orchestratorBadge);
  }
  if (input.routedModel) {
    const routedLevel = input.routedModel.thinkingLevel
      ? ` • ${input.routedModel.thinkingLevel}`
      : "";
    rightWithoutProvider += theme.fg("dim", ` → ${input.routedModel.id}${routedLevel}`);
  }

  let row1Right = rightWithoutProvider;
  if ((input.availableProviderCount ?? 0) > 1 && input.provider) {
    const withProvider = theme.fg("dim", `(${input.provider}) `) + rightWithoutProvider;
    if (visibleWidth(row1Left) + minPadding + visibleWidth(withProvider) <= width) {
      row1Right = withProvider;
    }
  }
  const row1 = joinRow1LeftRight(row1Left, row1Right, width, minPadding);

  // --- Row 2: Context Bar + Stats (left) & Extension Statuses (right) ---
  const isAntigravity = input.provider === "antigravity";
  const contextTokens =
    typeof input.contextUsage?.tokens === "number" && Number.isFinite(input.contextUsage.tokens)
      ? input.contextUsage.tokens
      : undefined;
  const usedTokens = isAntigravity
    ? input.agyContextTokens
    : contextTokens !== undefined && input.agyContextTokens !== undefined
      ? Math.max(contextTokens, input.agyContextTokens)
      : (contextTokens ?? input.agyContextTokens);
  const limitTokens = isAntigravity
    ? resolveAgyEffectiveContextLimit(
        input.routedModel?.id ?? input.modelId,
        process.env,
        input.orchestratorPlannerModelId
          ? { planner: input.orchestratorPlannerModelId }
          : undefined,
      )
    : (input.contextUsage?.contextWindow || input.modelContextWindow || 0);

  const hasUsed = typeof usedTokens === "number" && Number.isFinite(usedTokens) && usedTokens >= 0;
  const rawPct =
    hasUsed && limitTokens > 0
      ? (usedTokens / limitTokens) * 100
      : !isAntigravity && typeof input.contextUsage?.percent === "number"
        ? input.contextUsage.percent
        : 0;
  const pctUsed = Math.min(100, Math.max(0, rawPct));
  const barColor = !hasUsed
    ? "dim"
    : pctUsed >= 80
      ? "error"
      : pctUsed >= 50
        ? "warning"
        : "success";

  const renderContextSegment = (barSize: number): string => {
    const filled = hasUsed ? Math.min(barSize, Math.round((pctUsed / 100) * barSize)) : 0;
    const bar =
      theme.fg(barColor, "█".repeat(filled)) +
      theme.fg("dim", "░".repeat(Math.max(0, barSize - filled)));
    const prefix = isAntigravity && hasUsed ? "~" : "";
    const label =
      hasUsed && limitTokens > 0
        ? theme.fg("mdCode", `${prefix}${formatFooterTokens(usedTokens)}/${formatFooterTokens(limitTokens)}`) +
          theme.fg(barColor, ` (${pctUsed.toFixed(0)}%)`)
        : limitTokens > 0
          ? theme.fg("dim", `—/${formatFooterTokens(limitTokens)}`)
          : theme.fg("dim", "—");
    return theme.fg("muted", "[") + bar + theme.fg("muted", "] ") + label;
  };

  const { usageTotals, latestCacheHitRate, usingSubscription } = input;
  const formatStat = (prefixColor: string, prefix: string, value: string): string =>
    theme.fg(prefixColor, prefix) + theme.fg("muted", value);
  const tokenStatParts: string[] = [];
  if (usageTotals.input > 0) {
    tokenStatParts.push(formatStat("mdLink", "↑", formatFooterTokens(usageTotals.input)));
  }
  if (usageTotals.output > 0) {
    tokenStatParts.push(formatStat("warning", "↓", formatFooterTokens(usageTotals.output)));
  }
  if (usageTotals.cacheRead > 0) {
    tokenStatParts.push(formatStat("syntaxVariable", "R", formatFooterTokens(usageTotals.cacheRead)));
  }
  if (usageTotals.cacheWrite > 0) {
    tokenStatParts.push(formatStat("warning", "W", formatFooterTokens(usageTotals.cacheWrite)));
  }

  const cacheHitPart =
    (usageTotals.cacheRead > 0 || usageTotals.cacheWrite > 0) && latestCacheHitRate !== undefined
      ? formatStat("accent", "CH", `${latestCacheHitRate.toFixed(1)}%`)
      : undefined;

  const costPart =
    usageTotals.cost > 0 || usingSubscription
      ? theme.fg(
          "success",
          `$${usageTotals.cost >= 10 ? usageTotals.cost.toFixed(2) : usageTotals.cost.toFixed(3)}`,
        ) + (usingSubscription ? theme.fg("dim", " (sub)") : "")
      : undefined;

  const buildStatsSegment = (tier: "full" | "compact" | "cost-only" | "none"): string => {
    if (tier === "none") return "";
    const parts: string[] = [];
    if (tier === "full" && tokenStatParts.length > 0) {
      parts.push(tokenStatParts.join(" "));
    }
    if ((tier === "full" || tier === "compact") && cacheHitPart) {
      parts.push(cacheHitPart);
    }
    if (costPart) {
      parts.push(costPart);
    }
    return parts.join(" ");
  };

  const sep = theme.fg("dim", " │ ");
  const buildRow2Left = (barSize: number, tier: "full" | "compact" | "cost-only" | "none"): string => {
    const ctxSeg = renderContextSegment(barSize);
    const statsSeg = buildStatsSegment(tier);
    return statsSeg ? `${ctxSeg}${sep}${statsSeg}` : ctxSeg;
  };

  const statusEntries = input.extensionStatuses
    ? Array.from(input.extensionStatuses.entries())
        .filter(([key]) => key !== "agy-context")
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, text]) => sanitizeFooterStatusText(text))
        .filter(Boolean)
    : [];
  const row2Right = statusEntries.join(" ");
  const rightBudget = row2Right ? minPadding + visibleWidth(row2Right) : 0;

  // 1) Shrink bar from DEFAULT_CONTEXT_BAR_WIDTH down to MIN_CONTEXT_BAR_WIDTH first.
  const fullDefaultWidth = visibleWidth(buildRow2Left(DEFAULT_CONTEXT_BAR_WIDTH, "full")) + rightBudget;
  const overflow = Math.max(0, fullDefaultWidth - width);
  const barSize = Math.max(MIN_CONTEXT_BAR_WIDTH, DEFAULT_CONTEXT_BAR_WIDTH - overflow);

  // 2) If still wider than terminal at MIN_CONTEXT_BAR_WIDTH, step down stats tier gracefully.
  let chosenLeft = buildRow2Left(barSize, "full");
  for (const tier of ["full", "compact", "cost-only", "none"] as const) {
    const candidate = buildRow2Left(barSize, tier);
    chosenLeft = candidate;
    if (visibleWidth(candidate) + rightBudget <= width) {
      break;
    }
  }

  const row2 = joinLeftRight(chosenLeft, row2Right, width, minPadding);
  return [row1, row2];
}
