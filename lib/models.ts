/**
 * agy model discovery. Effort variants are presented as one Pi model while
 * retaining the launch constraints agy requires for the normalized base id.
 */

import type { ThinkingLevelMap } from "@earendil-works/pi-ai";
import type { AgyEffort } from "./agy-client.ts";

export interface AgyModelInfo {
  id: string;
  name: string;
  supportedEfforts: AgyEffort[];
  defaultEffort?: AgyEffort;
}

/**
 * Custom Planner / Executor model overrides for Antigravity's `Orchestrator`
 * two-phase Plan & Execute mode (matching `agy`'s `"orchestrator"` setting in
 * `settings.json` and `--settings`). Each value is an effort-qualified agy
 * model slug, e.g. `"gemini-4-neon-xhigh"` or `"claude-sonnet-5-5-high"`.
 */
export interface AgyOrchestratorConfig {
  planner?: string;
  executor?: string;
}

/** Official `agy 1.5.18` `orchestrator-model-roles` eligible families. */
export const ORCHESTRATOR_PLANNER_BASES = [
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-4-argon",
  "claude-opus-5-5",
] as const;

export const ORCHESTRATOR_EXECUTOR_BASES = [
  "gemini-helium",
  "gemini-4-hydrogen",
  "claude-sonnet-5-5",
] as const;

export function isAgyOrchestratorModel(modelId: string | undefined): boolean {
  return typeof modelId === "string" && /^gemini-pro-orchestrator(?:$|[-@])/i.test(modelId.trim());
}

const DISPLAY_MODEL_NAME_SLUGS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^gemini(?:\s+4)?\s+neon$/i, "gemini-4-neon"],
  [/^gemini(?:\s+4)?\s+carbon$/i, "gemini-4-carbon"],
  [/^gemini(?:\s+4)?\s+argon$/i, "gemini-4-argon"],
  [/^gemini(?:\s+4)?\s+hydrogen$/i, "gemini-4-hydrogen"],
  [/^gemini(?:\s+4)?\s+helium$/i, "gemini-helium"],
  [/^gemini\s+3\.8\s+flash$/i, "gemini-3.8-flash"],
  [/^gemini\s+3\.7\s+flash$/i, "gemini-3.7-flash"],
  [/^gemini\s+3\.6\s+flash$/i, "gemini-3.6-flash"],
  [/^gemini\s+3\.5\s+flash$/i, "gemini-3.5-flash"],
  [/^gemini\s+3\.1\s+pro$/i, "gemini-3.1-pro"],
  [/^claude\s+opus\s+5\.5$/i, "claude-opus-5-5"],
  [/^claude\s+sonnet\s+5\.5$/i, "claude-sonnet-5-5"],
  [/^claude\s+opus\s+4\.6$/i, "claude-opus-4-6"],
  [/^claude\s+sonnet\s+4\.6$/i, "claude-sonnet-4-6"],
  [/^orchestrator\s*\(\s*neon\s*\)$/i, "gemini-pro-orchestrator-neon"],
  [/^orchestrator\s*\(\s*carbon\s*\)$/i, "gemini-pro-orchestrator"],
  [/^orchestrator\s*\(\s*argon\s*\)$/i, "gemini-pro-orchestrator-argon"],
];

const DISPLAY_EFFORT_SUFFIX = /\s*\((low|medium|high|xhigh|extra|max)\)\s*$/i;

/**
 * Convert native `agy` display labels (e.g. `"Gemini Carbon (High)"`,
 * `"Gemini Neon (Extra)"`, `"Claude Opus 5.5 (High)"` stored in
 * `~/.gemini/antigravity-cli/settings.json`) into canonical effort-qualified
 * model slugs. Existing slugs and unrecognized labels are returned trimmed.
 */
export function canonicalizeAgyModelIdentifier(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!/\s/.test(trimmed)) return trimmed;

  let baseName = trimmed;
  let effort: AgyEffort | undefined;
  const effortMatch = baseName.match(DISPLAY_EFFORT_SUFFIX);
  if (effortMatch) {
    effort = parseConsultEffortToken(effortMatch[1]);
    baseName = baseName.slice(0, effortMatch.index).trim();
  }
  const collapsed = baseName.replace(/\s+/g, " ");
  for (const [pattern, slug] of DISPLAY_MODEL_NAME_SLUGS) {
    if (pattern.test(collapsed)) {
      return effort ? `${slug}-${effort}` : slug;
    }
  }
  return trimmed;
}

export function normalizeAgyOrchestratorConfig(raw: unknown): AgyOrchestratorConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const planner =
    typeof rec.planner === "string" ? canonicalizeAgyModelIdentifier(rec.planner) : undefined;
  const executor =
    typeof rec.executor === "string" ? canonicalizeAgyModelIdentifier(rec.executor) : undefined;
  if (!planner && !executor) return undefined;
  return {
    ...(planner ? { planner } : {}),
    ...(executor ? { executor } : {}),
  };
}

export function getOrchestratorRoleCatalog(
  role: "planner" | "executor",
  models: readonly AgyModelInfo[] = ALL_FALLBACK_MODELS,
): AgyModelInfo[] {
  const bases: readonly string[] =
    role === "planner" ? ORCHESTRATOR_PLANNER_BASES : ORCHESTRATOR_EXECUTOR_BASES;
  const pool = mergeAgyModels([...models, ...ALL_FALLBACK_MODELS]);
  const out: AgyModelInfo[] = [];
  for (const baseId of bases) {
    const found = pool.find((m) => m.id.toLowerCase() === baseId);
    if (found) out.push(found);
  }
  return out;
}

/**
 * Resolve a Planner or Executor model spec (e.g. `neon4`, `opus3`, `hydrogen2`,
 * `sonnet:high`, or `gemini-4-neon-xhigh`) into an effort-qualified agy model
 * slug restricted to the role's eligible model families.
 */
export function resolveOrchestratorRoleModel(
  role: "planner" | "executor",
  spec: string,
  models: readonly AgyModelInfo[] = ALL_FALLBACK_MODELS,
): string | undefined {
  const trimmed = canonicalizeAgyModelIdentifier(spec) ?? "";
  if (!trimmed) return undefined;
  const eligible = getOrchestratorRoleCatalog(role, models);
  if (eligible.length === 0) return undefined;

  let modelToken = trimmed;
  let explicitEffort = effortFromId(trimmed);
  if (explicitEffort) {
    modelToken = trimmed.replace(EFFORT_SUFFIX, "");
  } else {
    const aliasMatch = trimmed.match(
      /^(opus|sonnet|neon|helium|argon|carbon|hydrogen|flash)(?:[-:]?(1|2|3|4|low|mid|medium|high|xhigh|extra|max))?$/i,
    );
    if (aliasMatch) {
      modelToken = aliasMatch[1]!;
      explicitEffort = parseConsultEffortToken(aliasMatch[2]);
    } else {
      const colonMatch = trimmed.match(
        /^([a-z0-9][a-z0-9._-]*?):(1|2|3|4|low|mid|medium|high|xhigh|extra|max)$/i,
      );
      if (colonMatch) {
        modelToken = colonMatch[1]!;
        explicitEffort = parseConsultEffortToken(colonMatch[2]);
      }
    }
  }

  const key = modelToken.trim().toLowerCase();
  const canonicalId = CONSULT_MODEL_ALIASES[key];
  const matched =
    (canonicalId ? eligible.find((m) => m.id.toLowerCase() === canonicalId) : undefined) ??
    eligible.find((m) => m.id.toLowerCase() === key) ??
    eligible.find((m) => m.id.toLowerCase().startsWith(key)) ??
    eligible.find((m) => m.name.toLowerCase() === key);
  if (!matched) return undefined;

  // Match agy 1.5.17 default: prefer `high` when no effort is explicitly given.
  const desiredEffort = explicitEffort ?? (matched.supportedEfforts.includes("high") ? "high" : matched.defaultEffort);
  const resolvedEffort = resolveAgyModelEffort(matched, desiredEffort);
  return resolvedEffort ? `${matched.id}-${resolvedEffort}` : matched.id;
}

const SHORT_MODEL_PREFIXES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^gemini-4-neon$/i, "neon"],
  [/^gemini-helium$/i, "helium"],
  [/^gemini-4-carbon$/i, "carbon"],
  [/^gemini-4-argon$/i, "argon"],
  [/^gemini-4-hydrogen$/i, "hydrogen"],
  [/^gemini-3\.8-flash$/i, "flash"],
  [/^claude-opus-5-5$/i, "opus"],
  [/^claude-sonnet-5-5$/i, "sonnet"],
];

export function formatAgyOrchestratorModelShort(modelId: string | undefined): string | undefined {
  const trimmed = canonicalizeAgyModelIdentifier(modelId);
  if (!trimmed) return undefined;
  const effort = effortFromId(trimmed);
  const base = effort ? trimmed.replace(EFFORT_SUFFIX, "") : trimmed;
  let shortBase = base;
  for (const [pattern, label] of SHORT_MODEL_PREFIXES) {
    if (pattern.test(base)) {
      shortBase = label;
      break;
    }
  }
  if (!effort) return shortBase;
  const shortEffort = effort === "medium" ? "med" : effort;
  return `${shortBase}-${shortEffort}`;
}

export function formatAgyOrchestratorBadge(
  config: AgyOrchestratorConfig | undefined,
): string | undefined {
  const normalized = normalizeAgyOrchestratorConfig(config);
  if (!normalized) return undefined;
  const p = formatAgyOrchestratorModelShort(normalized.planner);
  const e = formatAgyOrchestratorModelShort(normalized.executor);
  if (p && e) return `${p} → ${e}`;
  if (p) return `plan:${p}`;
  if (e) return `exec:${e}`;
  return undefined;
}

/**
 * Build Pi's `thinkingLevelMap` from a model's discovered `agy` effort variants
 * so `/thinking` and thinking-level cycling only expose levels `agy` actually
 * supports for that model (e.g. `low`, `medium`, `high`, and `xhigh` when
 * advertised — never `off` or `minimal`).
 */
export function thinkingLevelMapForModel(
  model: Pick<AgyModelInfo, "supportedEfforts"> | undefined,
): ThinkingLevelMap | undefined {
  if (!model || model.supportedEfforts.length === 0) return undefined;
  const supported = new Set(model.supportedEfforts);
  return {
    off: null,
    minimal: null,
    low: supported.has("low") ? "low" : null,
    medium: supported.has("medium") ? "medium" : null,
    high: supported.has("high") ? "high" : null,
    xhigh: supported.has("xhigh") ? "xhigh" : null,
    max: supported.has("max") ? "max" : null,
  };
}

const VALID_AGY_EFFORTS = new Set<AgyEffort>(["low", "medium", "high", "xhigh", "max"]);

export function asAgyEffort(raw: string | undefined): AgyEffort | undefined {
  const normalized = raw?.trim().toLowerCase() as AgyEffort | undefined;
  return normalized && VALID_AGY_EFFORTS.has(normalized) ? normalized : undefined;
}

const EFFORT_SUFFIX = /-(low|medium|high|xhigh|max)$/i;
const EFFORT_NAME_SUFFIX = /\s*\((?:low|medium|high|xhigh|extra|max)\)$/i;

function effortFromId(id: string): AgyEffort | undefined {
  const match = id.match(EFFORT_SUFFIX);
  return asAgyEffort(match?.[1]);
}

/** Collapse one effort variant while retaining its discovered effort. */
export function normalizeAgyModelId(id: string, name: string): AgyModelInfo {
  const effort = effortFromId(id);
  const baseId = effort ? id.replace(EFFORT_SUFFIX, "") : id;
  const baseName = effort ? name.replace(EFFORT_NAME_SUFFIX, "").trim() : name.trim();
  return {
    id: baseId || id,
    name: baseName || name,
    supportedEfforts: effort ? [effort] : [],
    defaultEffort: effort,
  };
}

/** Default patterns for models hidden from Pi's picker and listings. */
export const DEFAULT_HIDDEN_MODEL_PATTERNS: readonly RegExp[] = [
  /^gemini-3\.6(?:-|$)/i,
  /^gemini-3\.7(?:-|$)/i,
  /^gp[ts]-oss(?:-|$)/i,
];

/**
 * Check if a model should be hidden.
 * Honors PI_ANTIGRAVITY_HIDDEN_MODELS if set (comma/space-separated list of IDs or prefixes),
 * otherwise defaults to hiding gemini-3.6 and gemini-3.7.
 */
export function isAgyModelHidden(
  id: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const configured = env.PI_ANTIGRAVITY_HIDDEN_MODELS;
  if (configured !== undefined) {
    const patterns = configured
      .split(/[,;\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (patterns.length === 0) return false;
    return patterns.some((p) => {
      const escaped = p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`^${escaped}(?:-|$)|${escaped}$`, "i").test(id);
    });
  }
  return DEFAULT_HIDDEN_MODEL_PATTERNS.some((pattern) => pattern.test(id));
}

/** Merge normalized/cache records without losing effort variants or discovery order. */
export function mergeAgyModels(models: readonly AgyModelInfo[]): AgyModelInfo[] {
  const merged: AgyModelInfo[] = [];
  for (const raw of models) {
    if (isAgyModelHidden(raw.id)) continue;
    const normalized = normalizeAgyModelId(raw.id, raw.name);
    const efforts = raw.supportedEfforts?.length
      ? raw.supportedEfforts
          .map((effort) => asAgyEffort(effort))
          .filter((effort): effort is AgyEffort => effort !== undefined)
      : normalized.supportedEfforts;
    const existing = merged.find((model) => model.id === normalized.id);
    if (!existing) {
      merged.push({
        id: normalized.id,
        name: normalized.name,
        supportedEfforts: [...new Set(efforts)],
        defaultEffort: raw.defaultEffort ?? normalized.defaultEffort ?? efforts[0],
      });
      continue;
    }
    for (const effort of efforts) {
      if (!existing.supportedEfforts.includes(effort)) existing.supportedEfforts.push(effort);
    }
    existing.defaultEffort ??= raw.defaultEffort ?? normalized.defaultEffort ?? efforts[0];
  }
  return merged;
}

/** Parse `agy models` output: header/noise lines without a tab are ignored. */
export function parseAgyModels(text: string): AgyModelInfo[] {
  const rows: AgyModelInfo[] = [];
  for (const line of text.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const rawId = line.slice(0, tab).trim();
    const rawName = line.slice(tab + 1).trim();
    if (!rawId || !rawName) continue;
    if (!/^[a-z0-9][a-z0-9.-]*$/i.test(rawId)) continue;
    if (isAgyModelHidden(rawId)) continue;
    rows.push(normalizeAgyModelId(rawId, rawName));
  }
  return mergeAgyModels(rows);
}

/** Resolve a valid effort for a normalized agy model. */
export function resolveAgyModelEffort(
  model: AgyModelInfo | undefined,
  requested: AgyEffort | undefined,
): AgyEffort | undefined {
  if (!model || model.supportedEfforts.length === 0) return undefined;
  if (requested && model.supportedEfforts.includes(requested)) return requested;
  // Clamp down one step at a time when a higher level (e.g. xhigh) is requested on a 3-tier model.
  if (requested === "max" && model.supportedEfforts.includes("xhigh")) return "xhigh";
  if ((requested === "max" || requested === "xhigh") && model.supportedEfforts.includes("high")) {
    return "high";
  }
  return model.defaultEffort ?? model.supportedEfforts[0];
}

/** Complete fallback catalog from `agy models`, including effort constraints. */
export const ALL_FALLBACK_MODELS: AgyModelInfo[] = [
  {
    id: "gemini-4-neon",
    name: "Gemini 4 Neon",
    supportedEfforts: ["high", "xhigh", "medium", "low"],
    defaultEffort: "high",
  },
  {
    id: "gemini-4-argon",
    name: "Gemini 4 Argon",
    supportedEfforts: ["medium", "high", "low"],
    defaultEffort: "medium",
  },
  {
    id: "gemini-4-carbon",
    name: "Gemini 4 Carbon",
    supportedEfforts: ["medium", "high", "low"],
    defaultEffort: "medium",
  },
  {
    id: "gemini-helium",
    name: "Gemini Helium",
    supportedEfforts: ["high", "xhigh", "medium", "low"],
    defaultEffort: "high",
  },
  {
    id: "gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen",
    supportedEfforts: ["high", "xhigh", "medium", "low"],
    defaultEffort: "high",
  },
  {
    id: "gemini-pro-orchestrator-neon",
    name: "Orchestrator (Neon)",
    supportedEfforts: [],
  },
  {
    id: "gemini-pro-orchestrator",
    name: "Orchestrator (Carbon)",
    supportedEfforts: [],
  },
  {
    id: "gemini-pro-orchestrator-argon",
    name: "Orchestrator (Argon)",
    supportedEfforts: [],
  },
  {
    id: "gemini-3.8-flash",
    name: "Gemini 3.8 Flash",
    supportedEfforts: ["high", "medium", "low"],
    defaultEffort: "high",
  },
  {
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    supportedEfforts: ["low", "medium", "high"],
    defaultEffort: "low",
  },
  {
    id: "claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    supportedEfforts: ["low", "medium", "high"],
    defaultEffort: "low",
  },
];

/** Visible fallback snapshot with hidden models filtered out. */
export const FALLBACK_MODELS: AgyModelInfo[] = ALL_FALLBACK_MODELS.filter(
  (model) => !isAgyModelHidden(model.id),
);

export interface ModelCapabilities {
  contextWindow: number;
  maxTokens: number;
}

/** USD per million tokens. */
export interface ModelPricing {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

const ZERO_PRICING: ModelPricing = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
};

/**
 * Public API list prices, used only as a display estimate because agy itself
 * is subscription-billed. Unknown models deliberately stay at zero rather
 * than inheriting an unrelated vendor's rate.
 */
export function pricingForModel(modelId: string): ModelPricing {
  const baseId = modelId.replace(EFFORT_SUFFIX, "");
  if (/^gemini-(?:4-hydrogen|helium)$/i.test(baseId)) {
    return { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 };
  }
  if (/^gemini-4-(?:argon|carbon|neon)$|^gemini-pro-orchestrator(?:$|[-@])/i.test(baseId)) {
    return { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 };
  }
  if (/^gemini-3\.(?:8|7|6)-flash$/i.test(baseId)) {
    return { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0.75 };
  }
  if (/^gemini-3\.5-flash$/i.test(baseId)) {
    return { input: 1.5, output: 9, cacheRead: 0.15, cacheWrite: 1.5 };
  }
  if (/^gemini-3\.1-pro/i.test(baseId)) {
    return { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2 };
  }
  if (/^claude-sonnet-5-5/i.test(baseId)) {
    return { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };
  }
  if (/^claude-opus-5-5/i.test(baseId)) {
    return { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };
  }
  if (/^claude-sonnet-4-6/i.test(baseId)) {
    return { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
  }
  if (/^claude-opus-4-6/i.test(baseId)) {
    return { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 };
  }
  return { ...ZERO_PRICING };
}

/**
 * Pi scheduling window, deliberately larger than agy's private ~185k working
 * window. agy owns and persists its native context compaction.
 */
/**
 * Standard multimodal request & image auto-resize metadata matching Pi 1.9.0's
 * native Gemini / Claude providers so `read` and toolResult image normalization
 * downscale oversized images cleanly before ACP/base64 transport.
 */
export const AGY_MODEL_INPUT_LIMITS = {
  maxRequestBytes: 104_857_600,
  images: {
    maxPerRequest: 3600,
    resize: {
      maxWidth: 2000,
      maxHeight: 2000,
      maxBytes: 4_718_592,
      jpegQuality: 80,
    },
  },
} as const;

export const AGY_PI_SCHEDULING_CONTEXT_WINDOW = 1_000_000;

export function capabilitiesForModel(modelId: string): ModelCapabilities {
  let maxTokens: number;
  if (/^gpt-oss-120b/i.test(modelId)) {
    maxTokens = 131_072;
  } else if (/^claude-(?:opus-(?:4-6|5-5)|sonnet-5-5)/i.test(modelId)) {
    maxTokens = 128_000;
  } else if (/^claude-sonnet-4-6/i.test(modelId)) {
    maxTokens = 64_000;
  } else if (/^gemini-/i.test(modelId)) {
    maxTokens = 65_536;
  } else {
    maxTokens = 32_768;
  }
  return { contextWindow: AGY_PI_SCHEDULING_CONTEXT_WINDOW, maxTokens };
}

export const LIVE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const FALLBACK_CACHE_TTL_MS = 5 * 60 * 1000;

export function modelCacheTtlMs(source: "live" | "fallback" | undefined): number {
  return source === "fallback" ? FALLBACK_CACHE_TTL_MS : LIVE_CACHE_TTL_MS;
}

/** Whether a cached model list is still usable without a fresh `agy models` probe. */
export function modelCacheIsFresh(
  cache: { fetchedAt?: number; source?: "live" | "fallback" },
  now = Date.now(),
): boolean {
  return Boolean(cache.fetchedAt && now - cache.fetchedAt < modelCacheTtlMs(cache.source));
}

export const CONSULT_MODEL_ALIASES: Readonly<Record<string, string>> = {
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  neon: "gemini-4-neon",
  helium: "gemini-helium",
  argon: "gemini-4-argon",
  carbon: "gemini-4-carbon",
  hydrogen: "gemini-4-hydrogen",
  orch: "gemini-pro-orchestrator-neon",
  orchestrator: "gemini-pro-orchestrator-neon",
  flash: "gemini-3.8-flash",
};

export function parseConsultEffortToken(token: string | undefined): AgyEffort | undefined {
  if (!token) return undefined;
  switch (token.trim().toLowerCase()) {
    case "1":
    case "low":
      return "low";
    case "2":
    case "mid":
    case "medium":
      return "medium";
    case "3":
    case "high":
      return "high";
    case "4":
    case "xhigh":
    case "extra":
      return "xhigh";
    case "max":
      return "max";
    default:
      return undefined;
  }
}

export function findAgyConsultModel(
  token: string,
  models: readonly AgyModelInfo[] = ALL_FALLBACK_MODELS,
  options: { allowFallback?: boolean } = {},
): AgyModelInfo | undefined {
  const key = token.trim().toLowerCase();
  if (!key) return undefined;
  const catalog: AgyModelInfo[] = [...models];
  if (options.allowFallback !== false) {
    for (const fallback of ALL_FALLBACK_MODELS) {
      if (!catalog.some((m) => m.id === fallback.id)) {
        catalog.push(fallback);
      }
    }
  }
  const canonicalId = CONSULT_MODEL_ALIASES[key];
  if (canonicalId) {
    return (
      catalog.find((m) => m.id.toLowerCase() === canonicalId) ??
      catalog.find((m) => m.id.toLowerCase().includes(key))
    );
  }
  return (
    catalog.find((m) => m.id.toLowerCase() === key) ??
    catalog.find((m) => m.id.toLowerCase().startsWith(key)) ??
    catalog.find(
      (m) => m.id.toLowerCase().includes(key) || m.name.toLowerCase().includes(key),
    )
  );
}

export type ResolvedAgyConsultSpec =
  | {
      ok: true;
      model: AgyModelInfo;
      /** Explicit effort override (`1`=low, `2`=medium, `3`=high), or `undefined` to inherit session thinking. */
      effort?: AgyEffort;
      prompt: string;
    }
  | {
      ok: false;
      error: string;
    };

export const CONSULT_USAGE_MESSAGE =
  'Usage: /m <opus|sonnet|neon|helium|carbon|hydrogen|orch>[1|2|3|4] [prompt] (thinking: 1=low, 2=mid, 3=high, 4=xhigh, omit=session current)';

export const CONSULT_COMPLETION_ALIASES = [
  "neon",
  "helium",
  "hydrogen",
  "carbon",
  "argon",
  "orch",
  "opus",
  "sonnet",
  "flash",
] as const;

/**
 * Parse `/m <spec> [prompt]` arguments.
 * Supports:
 * - `/m neon <prompt>` (uses session's current thinking level)
 * - `/m helium4 <prompt>`, `/m hydrogen4 <prompt>`, `/m opus2 <prompt>`, `/m sonnet1 <prompt>`
 * - `/m neon 3 <prompt>`, `/m opus:2 <prompt>`, `/m helium-1 <prompt>`
 * - `/m helium3`, `/m neon4` (when `allowEmptyPrompt: true`, switches session model/thinking)
 * - Full/partial model IDs (`gemini-4-neon`, `gemini-helium`, `gemini-4-hydrogen`, `claude-opus-5-5`, etc.)
 */
export function resolveAgyConsultSpec(
  args: string,
  models: readonly AgyModelInfo[] = ALL_FALLBACK_MODELS,
  options: { allowEmptyPrompt?: boolean; strictCatalog?: boolean } = {},
): ResolvedAgyConsultSpec {
  const trimmed = args.trim();
  if (!trimmed) {
    return { ok: false, error: CONSULT_USAGE_MESSAGE };
  }
  const firstMatch = trimmed.match(/^(\S+)(?:\s+([\s\S]*))?$/);
  if (!firstMatch) {
    return { ok: false, error: CONSULT_USAGE_MESSAGE };
  }
  const rawSpec = firstMatch[1]!;
  let rest = (firstMatch[2] ?? "").trim();

  let modelToken = rawSpec;
  let explicitEffort: AgyEffort | undefined;

  const aliasMatch = rawSpec.match(
    /^(opus|sonnet|neon|helium|argon|carbon|hydrogen|orch|orchestrator|flash)(?:[-:]?(1|2|3|4|low|mid|medium|high|xhigh|extra|max))?$/i,
  );
  if (aliasMatch) {
    modelToken = aliasMatch[1]!;
    explicitEffort = parseConsultEffortToken(aliasMatch[2]);
  } else {
    const colonMatch = rawSpec.match(
      /^([a-z0-9][a-z0-9._-]*?):(1|2|3|4|low|mid|medium|high|xhigh|extra|max)$/i,
    );
    if (colonMatch) {
      modelToken = colonMatch[1]!;
      explicitEffort = parseConsultEffortToken(colonMatch[2]);
    }
  }

  const model = findAgyConsultModel(modelToken, models, {
    allowFallback: !options.strictCatalog,
  });
  if (!model) {
    const availableAliases = CONSULT_COMPLETION_ALIASES.filter((alias) =>
      Boolean(findAgyConsultModel(alias, models, { allowFallback: false })),
    );
    const aliasList =
      availableAliases.length > 0
        ? availableAliases.join(", ")
        : "opus, sonnet, neon, helium, carbon, hydrogen, orch";
    if (options.strictCatalog) {
      const retiredMatch = findAgyConsultModel(modelToken, ALL_FALLBACK_MODELS, {
        allowFallback: true,
      });
      if (retiredMatch) {
        return {
          ok: false,
          error: `Model "${retiredMatch.id}" is not currently available in your agy catalog. Available aliases: ${aliasList}.`,
        };
      }
    }
    return {
      ok: false,
      error: `Unknown model "${rawSpec}". Supported aliases: ${aliasList} (with optional 1=low, 2=mid, 3=high, 4=xhigh).`,
    };
  }

  if (explicitEffort === undefined && rest) {
    const secondMatch = rest.match(/^(1|2|3|4|low|mid|medium|high|xhigh|extra|max)(?:\s+([\s\S]*))?$/i);
    if (secondMatch) {
      explicitEffort = parseConsultEffortToken(secondMatch[1]);
      rest = (secondMatch[2] ?? "").trim();
    }
  }

  if (!rest && !options.allowEmptyPrompt) {
    return { ok: false, error: `Missing prompt for ${model.id}. ${CONSULT_USAGE_MESSAGE}` };
  }

  const effort =
    explicitEffort !== undefined ? resolveAgyModelEffort(model, explicitEffort) : undefined;

  return {
    ok: true,
    model,
    effort,
    prompt: rest,
  };
}

export function getAgyConsultCompletions(
  argumentPrefix: string,
  models: readonly AgyModelInfo[] = ALL_FALLBACK_MODELS,
  currentModelId?: string,
  currentEffort?: AgyEffort,
): Array<{ value: string; label: string; description: string }> | null {
  if (argumentPrefix.includes(" ")) return null;
  const prefix = argumentPrefix.trim().toLowerCase();
  const activeId = currentModelId?.trim().toLowerCase();
  const items: Array<{ value: string; label: string; description: string }> = [];

  for (const alias of CONSULT_COMPLETION_ALIASES) {
    const model = findAgyConsultModel(alias, models, { allowFallback: false });
    if (!model) continue;
    const isCurrentModel = Boolean(activeId && model.id.toLowerCase() === activeId);
    const hasEfforts = model.supportedEfforts.length > 0;
    if (isCurrentModel && (!currentEffort || !hasEfforts)) continue;
    const modelLabel = `${model.name} (${model.id})`;
    if (!isCurrentModel) {
      items.push({
        value: `${alias} `,
        label: alias,
        description: hasEfforts ? `${modelLabel} · session thinking` : `${modelLabel} · plan & execute`,
      });
    }
    if (!hasEfforts) continue;
    const levels: Array<readonly [string, string, AgyEffort]> = [
      ["1", "low", "low"],
      ["2", "mid", "medium"],
      ["3", "high", "high"],
    ];
    if (model?.supportedEfforts.includes("xhigh")) {
      levels.push(["4", "xhigh", "xhigh"]);
    }
    for (const [digit, level, effortValue] of levels) {
      if (isCurrentModel && currentEffort === effortValue) continue;
      items.push({
        value: `${alias}${digit} `,
        label: `${alias}${digit}`,
        description: `${modelLabel} · thinking ${level}`,
      });
    }
    if (model?.supportedEfforts.includes("max") && !(isCurrentModel && currentEffort === "max")) {
      items.push({
        value: `${alias}:max `,
        label: `${alias}:max`,
        description: `${modelLabel} · thinking max`,
      });
    }
  }

  const filtered = prefix
    ? items.filter(
        (item) =>
          item.label.toLowerCase().startsWith(prefix) ||
          item.description.toLowerCase().includes(prefix),
      )
    : items;
  return filtered.length > 0 ? filtered : null;
}

export function formatAgyConsultLabel(
  model: Pick<AgyModelInfo, "id" | "name">,
  effort?: AgyEffort,
): string {
  const modelLabel = model.name || model.id;
  const effortPart = effort ? ` (${effort})` : "";
  return `Consulted ${modelLabel}${effortPart}`;
}

const PI_COMPACTION_RESERVE_TOKENS = 16_384;

function formatCompactTokenCount(tokens: number): string {
  return tokens >= 1_000 ? `${Math.round(tokens / 1_000)}k` : `${tokens}`;
}

/**
 * Format a short warning suffix for `/m` autocomplete when switching to a
 * Pi-managed model whose context window would trigger immediate compaction.
 */
export function formatConsultCompactionWarning(
  contextTokens: number | null | undefined,
  targetContextWindow: number | null | undefined,
  reserveTokens = PI_COMPACTION_RESERVE_TOKENS,
): string {
  if (
    typeof contextTokens !== "number" ||
    !Number.isFinite(contextTokens) ||
    contextTokens <= 0 ||
    typeof targetContextWindow !== "number" ||
    !Number.isFinite(targetContextWindow) ||
    targetContextWindow <= 0
  ) {
    return "";
  }
  if (contextTokens <= targetContextWindow - reserveTokens) return "";
  return ` · ⚠ will compact (${formatCompactTokenCount(contextTokens)}/${formatCompactTokenCount(targetContextWindow)})`;
}

export type PiConsultThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface OtherPiModelLike {
  provider: string;
  id: string;
  name?: string;
}

export interface ResolvedOtherPiModelConsult<T extends OtherPiModelLike = OtherPiModelLike> {
  model: T;
  thinkingLevel?: PiConsultThinkingLevel;
  prompt: string;
}

function parsePiConsultThinkingSuffix(token: string | undefined): PiConsultThinkingLevel | undefined {
  switch (token?.trim().toLowerCase()) {
    case "off":
      return "off";
    case "minimal":
      return "minimal";
    case "1":
    case "low":
      return "low";
    case "2":
    case "mid":
    case "medium":
      return "medium";
    case "3":
    case "high":
      return "high";
    case "4":
    case "xhigh":
    case "extra":
      return "xhigh";
    case "max":
      return "max";
    default:
      return undefined;
  }
}

/**
 * Resolve `/m <provider>/<model>[:effort] [prompt]` or non-colliding bare
 * `/m <model>[:effort] [prompt]` against non-antigravity Pi models.
 *
 * Bare model IDs that also exist on `antigravity` (e.g. `gemini-4-neon`,
 * `gemini-4-hydrogen`, `gemini-4-carbon`, which `google-ai-ultra` shares)
 * intentionally return `undefined` so `antigravity` stays the default unless
 * the caller qualifies the provider (`google-ai-ultra/gemini-4-neon`).
 */
export function resolveOtherPiModelConsult<T extends OtherPiModelLike>(
  args: string,
  agyModels: readonly AgyModelInfo[],
  otherModels: readonly T[],
): ResolvedOtherPiModelConsult<T> | undefined {
  const trimmed = args.trim();
  if (!trimmed) return undefined;
  const spaceAt = trimmed.search(/\s/);
  const rawToken = spaceAt < 0 ? trimmed : trimmed.slice(0, spaceAt);
  const prompt = spaceAt < 0 ? "" : trimmed.slice(spaceAt).trim();

  const lowerRaw = rawToken.toLowerCase();
  let modelToken = rawToken;
  let thinkingLevel: PiConsultThinkingLevel | undefined;

  const colonIdx = rawToken.lastIndexOf(":");
  if (colonIdx > 0) {
    const parsedLevel = parsePiConsultThinkingSuffix(rawToken.slice(colonIdx + 1));
    if (parsedLevel) {
      modelToken = rawToken.slice(0, colonIdx);
      thinkingLevel = parsedLevel;
    }
  }

  const lowerModel = modelToken.toLowerCase();
  if (lowerRaw.includes("/")) {
    if (lowerRaw.startsWith("antigravity/")) return undefined;
    const exactRaw = otherModels.find(
      (m) => `${m.provider}/${m.id}`.toLowerCase() === lowerRaw,
    );
    if (exactRaw) return { model: exactRaw, prompt };
    if (thinkingLevel) {
      const exactStripped = otherModels.find(
        (m) => `${m.provider}/${m.id}`.toLowerCase() === lowerModel,
      );
      if (exactStripped) return { model: exactStripped, thinkingLevel, prompt };
    }
    return undefined;
  }

  // Bare token: never hijack IDs or aliases owned by antigravity.
  if (
    CONSULT_MODEL_ALIASES[lowerModel] !== undefined ||
    agyModels.some((m) => m.id.toLowerCase() === lowerModel)
  ) {
    return undefined;
  }

  const exactBare = otherModels.find((m) => m.id.toLowerCase() === lowerRaw);
  if (exactBare) return { model: exactBare, prompt };
  if (thinkingLevel) {
    const bareStripped = otherModels.find((m) => m.id.toLowerCase() === lowerModel);
    if (bareStripped) return { model: bareStripped, thinkingLevel, prompt };
  }
  return undefined;
}

export function extractAgyConsultFooter(
  text: string,
  models: readonly AgyModelInfo[] = ALL_FALLBACK_MODELS,
): { prompt: string; model?: AgyModelInfo; effort?: AgyEffort } {
  const match = text.match(
    /^([\s\S]+?)\nConsulted ([^\n]+?)(?: \((low|medium|high|xhigh|max)\))?$/,
  );
  if (!match) return { prompt: text };
  const prompt = match[1]!;
  const rawLabel = match[2]!.trim().toLowerCase();
  const rawEffort = match[3]?.toLowerCase() as AgyEffort | undefined;
  const pool = [...models, ...ALL_FALLBACK_MODELS];
  const model = pool.find(
    (m) => m.name.toLowerCase() === rawLabel || m.id.toLowerCase() === rawLabel,
  );
  const effort = model && rawEffort ? resolveAgyModelEffort(model, rawEffort) : rawEffort;
  return { prompt, model, effort };
}


