/**
 * Zero-dependency ACP v1 JSON-RPC 2.0 stdio client and protocol mappers for
 * `agy acp` (Antigravity CLI 1.5.0+).
 */

import type { JsonObject } from "@earendil-works/pi-ai";
import { execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { splitAgyModelEffort, type AgyEffort } from "./agy-client.ts";
import { supportsAgyHttpMcp, supportsAgySystemProxy } from "./agy-diagnostics.ts";
import type { AgyExecutionMode } from "./agy-profile.ts";
import { asAgyEffort, mergeAgyModels, type AgyModelInfo } from "./models.ts";
import {
  sanitizeAgentResponseDelta,
  stripHallucinatedTurnSuffix,
  type AgyActivity,
  type AgyTurnOutcome,
  type AgyUsage,
} from "./reducer.ts";

export const ACP_PROTOCOL_VERSION = 1;
export const ACP_AUTH_REQUIRED_CODE = -32000;
export const ACP_INVALID_PARAMS_CODE = -32602;
const DEFAULT_STDIO_MAX_LINE_BYTES = 8 * 1024 * 1024;
const DEFAULT_INIT_TIMEOUT_MS = 30_000;
const DEFAULT_RPC_TIMEOUT_MS = 60_000;
const DEFAULT_AUTH_TIMEOUT_MS = 180_000;
const LOOPBACK_NO_PROXY_HOSTS = ["localhost", "127.0.0.1", "::1"] as const;

export type AcpChildProcess = ChildProcess & {
  stdin: NonNullable<ChildProcess["stdin"]>;
  stdout: NonNullable<ChildProcess["stdout"]>;
  stderr: NonNullable<ChildProcess["stderr"]>;
};

export interface AcpPromptImageBlock {
  type: "image";
  data: string;
  mimeType: string;
}

export interface AcpPromptAudioBlock {
  type: "audio";
  data: string;
  mimeType: string;
}

export interface AcpPromptResourceBlock {
  type: "resource";
  resource: {
    uri: string;
    mimeType: string;
    blob: string;
  };
}

export interface AcpPromptTextBlock {
  type: "text";
  text: string;
}

export type AcpPromptBlock =
  | AcpPromptTextBlock
  | AcpPromptImageBlock
  | AcpPromptAudioBlock
  | AcpPromptResourceBlock;

export interface AcpAuthMethod {
  id: string;
  name: string;
  description?: string;
}

export interface AcpMcpHttpServer {
  type: "http";
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

export interface AcpQuotaSnapshot {
  remaining?: number;
  limit?: number;
  resetTime?: string;
}

export interface AcpInitializeResponse {
  protocolVersion: number;
  agentInfo?: { name?: string; version?: string };
  authMethods?: AcpAuthMethod[];
  agentCapabilities?: {
    auth?: {
      logout?: Record<string, unknown> | null;
    };
    loadSession?: boolean;
    load_session?: boolean;
    promptCapabilities?: {
      image?: boolean;
      audio?: boolean;
      embeddedContext?: boolean;
    };
    sessionCapabilities?: {
      resume?: Record<string, unknown>;
      close?: Record<string, unknown>;
      load?: Record<string, unknown>;
      fork?: Record<string, unknown>;
      additionalDirectories?: Record<string, unknown>;
    };
    session_capabilities?: {
      resume?: Record<string, unknown>;
      close?: Record<string, unknown>;
      load?: Record<string, unknown>;
      fork?: Record<string, unknown>;
      additionalDirectories?: Record<string, unknown>;
    };
    mcpCapabilities?: {
      http?: boolean;
    };
    mcp_capabilities?: {
      http?: boolean;
    };
    _meta?: {
      antigravity?: {
        tier?: boolean;
        systemPrompt?: { append?: boolean };
        autoReview?: boolean;
        turnUsage?: boolean;
      };
    };
  };
}

export interface AcpConfigSelectOption {
  value: string;
  name: string;
  description?: string;
}

export interface AcpConfigOptionGroup {
  group: string;
  name: string;
  options: AcpConfigSelectOption[];
}

export type AcpSessionConfigOption =
  | {
      id: string;
      name: string;
      category?: string | null;
      type: "select";
      currentValue: string;
      options: Array<AcpConfigSelectOption | AcpConfigOptionGroup>;
    }
  | {
      id: string;
      name: string;
      category?: string | null;
      type: "boolean";
      currentValue: boolean;
    };

export interface AcpSessionModeState {
  currentModeId: string;
  availableModes: Array<{ id: string; name: string; description?: string }>;
}

export interface AcpSessionModelState {
  currentModelId: string;
  availableModels: Array<{ modelId: string; name: string }>;
}

export interface AcpSessionState {
  modes?: AcpSessionModeState;
  models?: AcpSessionModelState;
  configOptions?: AcpSessionConfigOption[];
}

export interface AcpNewSessionResponse extends AcpSessionState {
  sessionId: string;
}

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind?: "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;
}

export interface AcpPermissionRequest {
  sessionId: string;
  toolCall?: {
    toolCallId?: string;
    name?: string;
    title?: string;
    kind?: string;
    rawInput?: unknown;
  };
  options?: AcpPermissionOption[];
}

export type AcpPermissionResponse = {
  outcome:
    | { outcome: "selected"; optionId: string }
    | { outcome: "cancelled" };
};

export interface AcpSessionNotification {
  sessionId: string;
  update: Record<string, unknown> & { sessionUpdate: string };
}

export interface AcpPromptResponse {
  stopReason: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cachedReadTokens?: number;
    cachedWriteTokens?: number;
    thoughtTokens?: number;
    totalTokens?: number;
  };
  error?: { message?: string } | string;
  _meta?: Record<string, unknown>;
}

export class AgyAcpTimeoutError extends Error {
  readonly method: string;
  readonly timeoutMs: number;

  constructor(method: string, timeoutMs: number, message: string) {
    super(message);
    this.name = "AgyAcpTimeoutError";
    this.method = method;
    this.timeoutMs = timeoutMs;
  }
}

export class AgyAcpRpcError extends Error {
  readonly method: string;
  readonly code: number;
  readonly data?: unknown;
  readonly isAuthRequired: boolean;

  constructor(method: string, code: number, message: string, data?: unknown) {
    const detail = extractRpcErrorDetail(data);
    const fullMessage = detail ? `${message}: ${detail}` : message;
    const isAuthRequired =
      code === ACP_AUTH_REQUIRED_CODE ||
      /authentication required|not authenticated|login required/i.test(fullMessage);
    const suffix =
      isAuthRequired && !/\/agy-login|agy login/i.test(fullMessage)
        ? " (run `/agy-login` in Pi or `agy login` in a terminal)"
        : "";
    super(`ACP ${method} error (${code}): ${fullMessage}${suffix}`);
    this.name = "AgyAcpRpcError";
    this.method = method;
    this.code = code;
    this.data = data;
    this.isAuthRequired = isAuthRequired;
  }
}

function extractRpcErrorDetail(data: unknown): string | undefined {
  if (typeof data === "string" && data.trim()) return data.trim();
  if (!data || typeof data !== "object") return undefined;
  const record = data as Record<string, unknown>;
  for (const key of ["details", "detail", "message", "reason"]) {
    const val = record[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function safeNonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined;
}

/**
 * Build CLI arguments for `agy acp`.
 *
 * Notice we intentionally omit `--dangerously-skip-permissions`: in ACP mode,
 * `agy acp` delegates permission checks over JSON-RPC (`session/request_permission`),
 * allowing a single warm `agy acp` process to auto-approve normal turns and
 * strictly reject mutating actions during `readOnlyPermissions` turns without
 * respawning!
 */
/**
 * Resolve the `--add-dir` / `additionalDirectories` root for `pi-tools-*` custom
 * agents on `agy >= 1.5.26` (`mcpCapabilities.http: true`). When the isolated
 * `<mcpDirectory>/acp-agent/.agents/agents/<agent>/agent.md` exists (no
 * `mcpServers` frontmatter and no `.agents/mcp_config.json`), prefer it so the
 * bridge is registered exclusively via ACP `mcpServers` (synchronously preloaded
 * on `session/new` and `session/resume` with zero duplicate/renamed servers).
 */
export function resolveAcpPiToolsDiscoveryDirectory(
  mcpDirectory?: string,
  agent?: string,
): string | undefined {
  if (!mcpDirectory) return undefined;
  if (agent) {
    const acpAgentRoot = path.join(mcpDirectory, "acp-agent");
    if (existsSync(path.join(acpAgentRoot, ".agents", "agents", agent, "agent.md"))) {
      return acpAgentRoot;
    }
  }
  return mcpDirectory;
}

export function buildAcpAgyArgs(options: {
  cwd?: string;
  mcpDirectory?: string;
  agent?: string;
  binaryVersion?: string;
}): string[] {
  const args = ["acp"];
  if (options.cwd) {
    args.push("--add-dir", options.cwd);
  }
  // On agy >= 1.5.26 (single-process `mcpCapabilities.http`):
  // - Native mode delivers the Pi bridge purely via ACP `mcpServers` without
  //   `--add-dir` `.agents/mcp_config.json`.
  // - Custom agents (`pi-tools-*`) still need `--add-dir` to discover `agent.md`,
  //   using the isolated `acp-agent/` subdir when available so `.agents/mcp_config.json`
  //   is not also discovered and duplicated alongside ACP `mcpServers`.
  const httpMcp = supportsAgyHttpMcp(options.binaryVersion);
  const skipNativeMcpDir = !options.agent && httpMcp;
  const discoveryDir =
    httpMcp && options.agent
      ? resolveAcpPiToolsDiscoveryDirectory(options.mcpDirectory, options.agent)
      : options.mcpDirectory;
  if (!skipNativeMcpDir && discoveryDir && discoveryDir !== options.cwd) {
    args.push("--add-dir", discoveryDir);
  }
  if (options.agent) {
    args.push("--agent", options.agent);
  }
  return args;
}

/**
 * Read `<mcpDirectory>/.agents/mcp_config.json` (created by `createPrivateMcpConfig`)
 * and convert any HTTP MCP servers into ACP `McpServerHttp` descriptors for
 * `session/new` and `session/resume`.
 */
export function readAcpMcpServersFromDirectory(mcpDirectory?: string): AcpMcpHttpServer[] {
  if (!mcpDirectory) return [];
  const configPath = path.join(mcpDirectory, ".agents", "mcp_config.json");
  if (!existsSync(configPath)) return [];
  try {
    const parsed = asRecord(JSON.parse(readFileSync(configPath, "utf8")));
    const rawServers = asRecord(parsed?.mcpServers);
    if (!rawServers) return [];
    const servers: AcpMcpHttpServer[] = [];
    for (const [name, rawCfg] of Object.entries(rawServers)) {
      const cfg = asRecord(rawCfg);
      if (!cfg || !name.trim()) continue;
      const url =
        typeof cfg.url === "string" && cfg.url.trim()
          ? cfg.url.trim()
          : typeof cfg.serverUrl === "string" && cfg.serverUrl.trim()
            ? cfg.serverUrl.trim()
            : "";
      if (!url) continue;
      const rawHeaders = asRecord(cfg.headers);
      const headers: Array<{ name: string; value: string }> = [];
      if (rawHeaders) {
        for (const [headerName, headerValue] of Object.entries(rawHeaders)) {
          if (headerName.trim() && headerValue !== undefined && headerValue !== null) {
            headers.push({ name: headerName.trim(), value: String(headerValue) });
          }
        }
      }
      servers.push({ type: "http", name: name.trim(), url, headers });
    }
    return servers;
  } catch {
    return [];
  }
}

function validateHttpProxyUrl(raw: string, source: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid ${source}: expected an http:// or https:// proxy URL.`);
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    throw new Error(`Invalid ${source}: expected an http:// or https:// proxy URL.`);
  }
  return raw;
}

function mergeLoopbackNoProxy(existing: string | undefined): string {
  const items = (existing ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const seen = new Set(items.map((entry) => entry.toLowerCase()));
  for (const host of LOOPBACK_NO_PROXY_HOSTS) {
    if (!seen.has(host)) {
      items.push(host);
      seen.add(host);
    }
  }
  return items.join(",");
}

function parseScutilHttpProxies(output: string): { http?: string; https?: string } {
  const kv = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z0-9]+)\s*:\s*(.+?)\s*$/.exec(line);
    if (match) kv.set(match[1]!, match[2]!);
  }
  const build = (enableKey: string, hostKey: string, portKey: string): string | undefined => {
    if (kv.get(enableKey) !== "1") return undefined;
    const host = kv.get(hostKey);
    const port = kv.get(portKey);
    if (!host || !port || !/^\d+$/.test(port)) return undefined;
    const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    const candidate = `http://${formattedHost}:${port}`;
    try {
      return validateHttpProxyUrl(candidate, "macOS scutil proxy");
    } catch {
      return undefined;
    }
  };
  return {
    http: build("HTTPEnable", "HTTPProxy", "HTTPPort"),
    https: build("HTTPSEnable", "HTTPSProxy", "HTTPSPort"),
  };
}

/**
 * Prepare child environment for `agy acp`:
 * - Always merges `localhost,127.0.0.1,::1` into `NO_PROXY` and `no_proxy` so
 *   `agy acp` HTTP requests to the local `AgyPiBridge` never route through a proxy.
 * - Honors `PI_ANTIGRAVITY_ACP_PROXY` (`http://` or `https://`) when set.
 * - On macOS, falls back to `scutil --proxy` HTTP/HTTPS settings when no proxy
 *   environment variables are configured.
 */
export function buildAcpChildEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  readMacSystemProxy?: () => string,
  options?: { binaryVersion?: string },
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  const explicit = env.PI_ANTIGRAVITY_ACP_PROXY?.trim();
  if (explicit) {
    const validated = validateHttpProxyUrl(explicit, "PI_ANTIGRAVITY_ACP_PROXY");
    out.HTTP_PROXY = validated;
    out.HTTPS_PROXY = validated;
    out.http_proxy = validated;
    out.https_proxy = validated;
  } else {
    const hasEnvProxy = [
      env.HTTP_PROXY,
      env.HTTPS_PROXY,
      env.ALL_PROXY,
      env.http_proxy,
      env.https_proxy,
      env.all_proxy,
    ].some((val) => Boolean(val?.trim()));
    // agy >= 1.5.25 natively reads macOS/Windows system proxy settings while
    // honoring explicit env vars, NO_PROXY, and loopback bypasses.
    if (!hasEnvProxy && platform === "darwin" && !supportsAgySystemProxy(options?.binaryVersion)) {
      try {
        const raw =
          readMacSystemProxy?.() ??
          execFileSync("scutil", ["--proxy"], {
            encoding: "utf8",
            timeout: 1_500,
            stdio: ["ignore", "pipe", "ignore"],
          });
        const discovered = parseScutilHttpProxies(raw);
        if (discovered.http) {
          out.HTTP_PROXY = discovered.http;
          out.http_proxy = discovered.http;
        }
        if (discovered.https) {
          out.HTTPS_PROXY = discovered.https;
          out.https_proxy = discovered.https;
        }
      } catch {
        // Advisory fallback only.
      }
    }
  }
  out.NO_PROXY = mergeLoopbackNoProxy(out.NO_PROXY ?? out.no_proxy);
  out.no_proxy = mergeLoopbackNoProxy(out.no_proxy ?? out.NO_PROXY);
  return out;
}

/**
 * Choose the ACP permission callback outcome for a turn.
 * - `readOnlyPermissions === true`: allow read-only (`read` / `search`) tools
 *   and reject all mutating, shell, or unspecified tool kinds (`reject_once` / `cancelled`).
 * - Normal headless turn: select `allow_once` (or `allow_always`) if offered, else `cancelled`.
 */
export function selectAcpPermissionOutcome(
  request: AcpPermissionRequest,
  readOnlyPermissions = false,
): AcpPermissionResponse {
  const options = Array.isArray(request.options) ? request.options : [];
  const kind = request.toolCall?.kind;
  const isReadOnlyTool = kind === "read" || kind === "search";
  if (readOnlyPermissions && !isReadOnlyTool) {
    const rejectOpt =
      options.find((opt) => opt.kind === "reject_once") ??
      options.find((opt) => opt.kind === "reject_always");
    if (rejectOpt && typeof rejectOpt.optionId === "string" && rejectOpt.optionId) {
      return { outcome: { outcome: "selected", optionId: rejectOpt.optionId } };
    }
    return { outcome: { outcome: "cancelled" } };
  }
  const allowOpt =
    options.find((opt) => opt.kind === "allow_once") ??
    options.find((opt) => opt.kind === "allow_always") ??
    options.find((opt) => /^allow/i.test(opt.optionId) || /^allow/i.test(opt.name));
  if (allowOpt && typeof allowOpt.optionId === "string" && allowOpt.optionId) {
    return { outcome: { outcome: "selected", optionId: allowOpt.optionId } };
  }
  return { outcome: { outcome: "cancelled" } };
}

/**
 * Convert an ACP `PromptResponse` usage payload into `AgyUsage`.
 *
 * Reconciles `agy acp` 1.5.0+ net accounting (`inputTokens` excludes cache
 * counters and `outputTokens` includes `thoughtTokens`) and legacy formats
 * (`inputTokens` includes `cachedReadTokens` / `cachedWriteTokens` and/or
 * `outputTokens` excludes `thoughtTokens`) against `totalTokens` when present.
 */
export function acpUsageToAgyUsage(response: AcpPromptResponse): AgyUsage | undefined {
  const standard = asRecord(response.usage);
  const meta = asRecord(response._meta);
  const quota = asRecord(meta?.quota);
  const tokenCount = asRecord(quota?.token_count);

  const cacheRead = safeNonNegativeInt(standard?.cachedReadTokens);
  const cacheWrite = safeNonNegativeInt(standard?.cachedWriteTokens);
  const standardInput = safeNonNegativeInt(standard?.inputTokens);
  const quotaInput = safeNonNegativeInt(tokenCount?.input_tokens);
  const rawInput = standardInput ?? quotaInput;
  const rawOutput =
    safeNonNegativeInt(standard?.outputTokens) ?? safeNonNegativeInt(tokenCount?.output_tokens);
  const thinking = safeNonNegativeInt(standard?.thoughtTokens);
  const explicitTotal = safeNonNegativeInt(standard?.totalTokens);

  if (
    rawInput === undefined &&
    rawOutput === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined &&
    thinking === undefined &&
    explicitTotal === undefined
  ) {
    return undefined;
  }

  let uncachedInput = rawInput;
  let resolvedOutput = rawOutput;
  const cr = cacheRead ?? 0;
  const cw = cacheWrite ?? 0;
  const thoughts = thinking ?? 0;

  if (rawInput !== undefined || rawOutput !== undefined) {
    const inVal = rawInput ?? 0;
    const outVal = rawOutput ?? 0;
    const outputIncludesThoughts = thinking === undefined || outVal >= thinking;

    if (explicitTotal !== undefined) {
      const candidates: Array<{ input: number; output: number }> = [];
      // 1. ACP 1.5.0+: input excludes cache counters, output already includes thoughtTokens.
      if (outputIncludesThoughts) {
        candidates.push({ input: inVal, output: outVal });
      }
      // 2. Legacy ACP: input includes cache counters, output excludes thoughts.
      if (inVal >= cr) {
        if (cw > 0 && inVal >= cr + cw) {
          candidates.push({ input: inVal - cr - cw, output: outVal + thoughts });
        }
        candidates.push({ input: inVal - cr, output: outVal + thoughts });
      }
      // 3. Gross input + inclusive output.
      if (outputIncludesThoughts && inVal >= cr) {
        if (cw > 0 && inVal >= cr + cw) {
          candidates.push({ input: inVal - cr - cw, output: outVal });
        }
        candidates.push({ input: inVal - cr, output: outVal });
      }
      // 4. Net input + exclusive output.
      if (thoughts > 0) {
        candidates.push({ input: inVal, output: outVal + thoughts });
      }
      const matched = candidates.find((c) => c.input + c.output + cr + cw === explicitTotal);
      if (matched) {
        if (rawInput !== undefined) uncachedInput = matched.input;
        if (rawOutput !== undefined) resolvedOutput = matched.output;
      } else if (!outputIncludesThoughts && rawOutput !== undefined) {
        resolvedOutput = outVal + thoughts;
      }
    } else {
      if (standardInput === undefined && rawInput !== undefined && cr > 0 && rawInput >= cr) {
        uncachedInput = Math.max(0, rawInput - cr);
      }
      if (!outputIncludesThoughts && rawOutput !== undefined) {
        resolvedOutput = outVal + thoughts;
      }
    }
  }
  const computedTotal = (uncachedInput ?? 0) + (resolvedOutput ?? 0) + cr + cw;

  return {
    ...(uncachedInput !== undefined ? { input_tokens: uncachedInput } : {}),
    ...(resolvedOutput !== undefined ? { output_tokens: resolvedOutput } : {}),
    ...(thinking !== undefined ? { thinking_tokens: thinking } : {}),
    ...(cacheRead !== undefined ? { cache_read_tokens: cacheRead } : {}),
    ...(cacheWrite !== undefined && cacheWrite > 0 ? { cache_write_tokens: cacheWrite } : {}),
    total_tokens: Math.max(explicitTotal ?? 0, computedTotal),
  };
}

/**
 * Fallback normalization when SQLite per-step `generator_metadata` is unavailable:
 * - When `agy acp` emitted `usage_update` (`contextUsed > 0`), use the final
 *   inference's reported context occupancy directly (applying legacy duplicate-cache
 *   correction only when a single inference proves `contextUsed === total + cacheRead`,
 *   never subtracting `cacheRead` from already-correct ACP 1.5.0 `used` counts).
 * - Otherwise divide cumulative `inputTokens` / `cachedReadTokens` by `modelCalls`.
 */
export function normalizeAcpTurnUsageForStepCount(
  usage: AgyUsage,
  modelCalls: number,
  contextUsed?: number,
  usageInferences?: number,
): AgyUsage {
  if (contextUsed !== undefined && contextUsed > 0 && (usageInferences ?? 0) > 0) {
    if (usageInferences === 1) {
      const reconciledTotal = usage.total_tokens ?? 0;
      const cr = usage.cache_read_tokens ?? 0;
      const resolvedTotal =
        cr > 0 && contextUsed === reconciledTotal + cr ? reconciledTotal : contextUsed;
      return {
        ...usage,
        total_tokens: resolvedTotal,
      };
    }
    const output = usage.output_tokens ?? 0;
    const netContextInput = Math.max(0, contextUsed - output);
    const { cache_write_tokens: _cw, ...rest } = usage;
    return {
      ...rest,
      input_tokens: netContextInput,
      cache_read_tokens: 0,
      total_tokens: contextUsed,
    };
  }
  const divisor = Math.max(1, Math.floor(modelCalls));
  if (divisor <= 1) return usage;
  const input =
    usage.input_tokens !== undefined ? Math.round(usage.input_tokens / divisor) : undefined;
  const cacheRead =
    usage.cache_read_tokens !== undefined
      ? Math.round(usage.cache_read_tokens / divisor)
      : undefined;
  const cacheWrite =
    usage.cache_write_tokens !== undefined
      ? Math.round(usage.cache_write_tokens / divisor)
      : undefined;
  const output = usage.output_tokens;
  const total = (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0) + (output ?? 0);
  return {
    ...(input !== undefined ? { input_tokens: input } : {}),
    ...(output !== undefined ? { output_tokens: output } : {}),
    ...(usage.thinking_tokens !== undefined ? { thinking_tokens: usage.thinking_tokens } : {}),
    ...(cacheRead !== undefined ? { cache_read_tokens: cacheRead } : {}),
    ...(cacheWrite !== undefined && cacheWrite > 0 ? { cache_write_tokens: cacheWrite } : {}),
    total_tokens: total,
  };
}

/** Extract lightweight inline quota metadata from ACP `PromptResponse._meta.quota` if present. */
export function extractAcpQuotaSnapshot(response: AcpPromptResponse): AcpQuotaSnapshot | undefined {
  const meta = asRecord(response._meta);
  const quota = asRecord(meta?.quota);
  if (!quota) return undefined;

  const remaining =
    typeof quota.remaining === "number" && Number.isFinite(quota.remaining)
      ? quota.remaining
      : typeof quota.remaining_requests === "number" && Number.isFinite(quota.remaining_requests)
        ? quota.remaining_requests
        : undefined;
  const limit =
    typeof quota.limit === "number" && Number.isFinite(quota.limit)
      ? quota.limit
      : typeof quota.request_limit === "number" && Number.isFinite(quota.request_limit)
        ? quota.request_limit
        : undefined;
  const resetTime =
    typeof quota.reset_time === "string" && quota.reset_time.trim()
      ? quota.reset_time.trim()
      : typeof quota.resetTime === "string" && quota.resetTime.trim()
        ? quota.resetTime.trim()
        : typeof quota.resets_at === "string" && quota.resets_at.trim()
          ? quota.resets_at.trim()
          : undefined;

  if (remaining === undefined && limit === undefined && !resetTime) {
    return undefined;
  }
  return {
    ...(remaining !== undefined ? { remaining } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(resetTime ? { resetTime } : {}),
  };
}

const ACP_NON_RETRYABLE_QUOTA_RE =
  /\bRESOURCE_EXHAUSTED\b|\bSPEND_CAP_REACHED\b|\b429\b|rate.?limit|spend.?cap|prepaid|weekly.?(?:quota|limit)|\bquota\b/i;

/**
 * agy records an exhausted retry (e.g. `503 No capacity`) as an error step and then ends the
 * stream with a normal `end_turn` and no text. Treat that empty turn as the API failure it is.
 */
export function acpEmptyTurnApiFailure(
  stopReason: string,
  responseText: string,
  lastApiError: string | undefined,
): string | undefined {
  if (stopReason !== "end_turn" || responseText.trim() || !lastApiError) return undefined;
  if (ACP_NON_RETRYABLE_QUOTA_RE.test(lastApiError)) {
    return `Antigravity quota exceeded: request failed after agy gave up retrying (${lastApiError}).`;
  }
  return `Antigravity request failed after agy gave up retrying (${lastApiError}).`;
}

/**
 * `agy` sometimes emits account quota exhaustion as an ordinary `end_turn` reply
 * (`Usage Limit Reached ...`) with zero billed tokens instead of `stopReason: "refusal"`.
 * Prefix with `"Antigravity quota exceeded:"` so Pi fails fast without auto-retrying.
 */
export function detectAcpPlainTextQuotaExhaustion(
  stopReason: string,
  responseText: string,
  usage: AgyUsage | undefined,
  quota?: AcpQuotaSnapshot,
): string | undefined {
  if (stopReason !== "end_turn" || (usage?.total_tokens ?? 0) > 0) return undefined;
  const trimmed = responseText.trim();
  if (
    !/^\s*Usage Limit Reached\b[\s\S]*\bYou have reached your current quota for this period\b/i.test(
      trimmed,
    )
  ) {
    return undefined;
  }
  const compact = trimmed.replace(/\s+/g, " ");
  const withReset =
    quota?.resetTime && !compact.includes(quota.resetTime)
      ? `${compact} (resets ${quota.resetTime})`
      : compact;
  return `Antigravity quota exceeded: ${withReset}`;
}

/**
 * Format a clear user-facing error message when an ACP turn stops with a
 * non-`end_turn` reason (e.g. `stopReason === "refusal"` on quota exhaustion).
 */
export function formatAcpStopError(
  stopReason: string,
  rawErr: string | undefined,
  responseText: string,
  quota?: AcpQuotaSnapshot,
): string {
  const appendReset = (msg: string): string =>
    quota?.resetTime && !msg.includes(quota.resetTime)
      ? `${msg} (resets ${quota.resetTime})`
      : msg;

  const ensureNonRetryableRefusal = (msg: string): string =>
    stopReason === "refusal" &&
    ACP_NON_RETRYABLE_QUOTA_RE.test(msg) &&
    !/quota exceeded/i.test(msg)
      ? `Antigravity quota exceeded: ${msg}`
      : msg;

  if (rawErr?.trim()) {
    return ensureNonRetryableRefusal(appendReset(rawErr.trim()));
  }
  const trimmedResponse = responseText.trim();
  if (stopReason === "refusal" && trimmedResponse) {
    return ensureNonRetryableRefusal(appendReset(trimmedResponse.slice(0, 500)));
  }
  if (stopReason === "refusal") {
    return appendReset("Antigravity refused the request or reached its usage quota limit.");
  }
  return appendReset(`agy turn ended early (${stopReason}).`);
}

export function decodeAcpSessionState(raw: unknown): AcpSessionState {
  const record = asRecord(raw);
  if (!record) return {};
  const out: AcpSessionState = {};

  const modes = asRecord(record.modes);
  if (modes && typeof modes.currentModeId === "string" && Array.isArray(modes.availableModes)) {
    out.modes = {
      currentModeId: modes.currentModeId,
      availableModes: modes.availableModes
        .map((m) => asRecord(m))
        .filter((m): m is Record<string, unknown> => Boolean(m && typeof m.id === "string"))
        .map((m) => ({
          id: m.id as string,
          name: typeof m.name === "string" ? m.name : (m.id as string),
          ...(typeof m.description === "string" ? { description: m.description } : {}),
        })),
    };
  }

  const models = asRecord(record.models);
  if (models && typeof models.currentModelId === "string" && Array.isArray(models.availableModels)) {
    out.models = {
      currentModelId: models.currentModelId,
      availableModels: models.availableModels
        .map((m) => asRecord(m))
        .filter((m): m is Record<string, unknown> => Boolean(m && typeof m.modelId === "string"))
        .map((m) => ({
          modelId: m.modelId as string,
          name: typeof m.name === "string" ? m.name : (m.modelId as string),
        })),
    };
  }

  if (Array.isArray(record.configOptions)) {
    const parsedOptions: AcpSessionConfigOption[] = [];
    for (const item of record.configOptions) {
      const opt = asRecord(item);
      if (!opt || typeof opt.id !== "string") continue;
      const name = typeof opt.name === "string" ? opt.name : opt.id;
      const category = typeof opt.category === "string" ? opt.category : null;
      if (opt.type === "boolean" && typeof opt.currentValue === "boolean") {
        parsedOptions.push({ id: opt.id, name, category, type: "boolean", currentValue: opt.currentValue });
      } else if (
        opt.type === "select" &&
        typeof opt.currentValue === "string" &&
        Array.isArray(opt.options)
      ) {
        const selectItems: Array<AcpConfigSelectOption | AcpConfigOptionGroup> = [];
        for (const rawChoice of opt.options) {
          const choice = asRecord(rawChoice);
          if (!choice) continue;
          if (typeof choice.value === "string") {
            selectItems.push({
              value: choice.value,
              name: typeof choice.name === "string" ? choice.name : choice.value,
            });
          } else if (typeof choice.group === "string" && Array.isArray(choice.options)) {
            const groupOpts = choice.options
              .map((g) => asRecord(g))
              .filter((g): g is Record<string, unknown> => Boolean(g && typeof g.value === "string"))
              .map((g) => ({
                value: g.value as string,
                name: typeof g.name === "string" ? g.name : (g.value as string),
              }));
            selectItems.push({
              group: choice.group,
              name: typeof choice.name === "string" ? choice.name : choice.group,
              options: groupOpts,
            });
          }
        }
        parsedOptions.push({
          id: opt.id,
          name,
          category,
          type: "select",
          currentValue: opt.currentValue,
          options: selectItems,
        });
      }
    }
    out.configOptions = parsedOptions;
  }

  return out;
}

type SelectConfigOption = Extract<AcpSessionConfigOption, { type: "select" }>;

export function findAcpSelectOption(
  state: AcpSessionState,
  category: "model" | "thought_level" | "mode",
): SelectConfigOption | undefined {
  if (!state.configOptions) return undefined;
  return state.configOptions.find(
    (opt): opt is SelectConfigOption =>
      opt.type === "select" &&
      (opt.category === category ||
        opt.id === category ||
        (category === "thought_level" && opt.id === "thinking_level")),
  );
}

export function flattenSelectValues(opt: SelectConfigOption): AcpConfigSelectOption[] {
  return opt.options.flatMap((entry) => ("options" in entry ? entry.options : [entry]));
}

export function modelsFromAcpSessionState(state: AcpSessionState): AgyModelInfo[] | undefined {
  const modelOpt = findAcpSelectOption(state, "model");
  const thoughtOpt = findAcpSelectOption(state, "thought_level");

  const supportedEfforts: AgyEffort[] = [];
  if (thoughtOpt) {
    for (const item of flattenSelectValues(thoughtOpt)) {
      const effort = asAgyEffort(item.value);
      if (effort && !supportedEfforts.includes(effort)) {
        supportedEfforts.push(effort);
      }
    }
  }
  const defaultEffort = asAgyEffort(thoughtOpt?.currentValue) ?? supportedEfforts[0];

  const rawEntries: AgyModelInfo[] = [];
  if (modelOpt) {
    const activeModelId = modelOpt.currentValue?.trim();
    for (const choice of flattenSelectValues(modelOpt)) {
      const id = choice.value.trim();
      if (!id) continue;
      // ACP's `thought_level` options only reflect the currently selected model,
      // so avoid copying model-specific tiers (like Hydrogen's `xhigh`) onto others.
      const attachEfforts = !activeModelId || id === activeModelId;
      rawEntries.push({
        id,
        name: choice.name.trim() || id,
        supportedEfforts: attachEfforts ? [...supportedEfforts] : [],
        ...(attachEfforts && defaultEffort ? { defaultEffort } : {}),
      });
    }
  } else if (state.models?.availableModels?.length) {
    const activeModelId = state.models.currentModelId?.trim();
    for (const choice of state.models.availableModels) {
      const id = choice.modelId.trim();
      if (!id) continue;
      const attachEfforts = !activeModelId || id === activeModelId;
      rawEntries.push({
        id,
        name: choice.name.trim() || id,
        supportedEfforts: attachEfforts ? [...supportedEfforts] : [],
        ...(attachEfforts && defaultEffort ? { defaultEffort } : {}),
      });
    }
  }

  if (rawEntries.length === 0) return undefined;
  const merged = mergeAgyModels(rawEntries);
  return merged.length > 0 ? merged : undefined;
}

const KNOWN_AGY_TOOLS = new Set([
  "run_command",
  "command_status",
  "send_command_input",
  "view_file",
  "read_file",
  "view_file_outline",
  "view_code_item",
  "write_to_file",
  "write_file",
  "replace_file_content",
  "multi_replace_file_content",
  "edit_file",
  "sed_file",
  "grep_search",
  "find_by_name",
  "list_dir",
  "list_resources",
  "read_resource",
  "search_web",
  "read_url_content",
  "generate_image",
  "browser_subagent",
  "invoke_subagent",
  "send_message",
  "manage_subagents",
  "swarm",
  "post_message",
  "read_board",
  "swarm_wait",
  "manage_task",
  "run_workflow",
  "update_steps",
  "call_mcp_tool",
]);

function inferAcpToolName(
  update: Record<string, unknown>,
  rawArgs: JsonObject,
): string {
  const meta = asRecord(update._meta);
  // Check explicit metadata first, then flat top-level `update.name` (reported by agy 1.5.8+
  // for MCP tools like `mcp_<server>_pi__read` without `_meta` or `mcpToolName`).
  for (const candidate of [
    meta?.mcpToolName,
    meta?.toolName,
    meta?.tool_name,
    meta?.name,
    update.mcpToolName,
    update.toolName,
    update.name,
  ]) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }

  if (typeof rawArgs.ServerName === "string" && typeof rawArgs.ToolName === "string") {
    return "call_mcp_tool";
  }

  const rawTitle = typeof update.title === "string" ? update.title.trim() : "";
  if (rawTitle) {
    // `agy acp` prefixes MCP and built-in tool titles with "Run " (e.g. "Run mcp_pi-..._pi__read").
    const cleanTitle = rawTitle.replace(/^Run\s+(?=[A-Za-z0-9_.:/-]+)/i, "");
    if (
      /^[A-Za-z0-9_.:/-]+$/.test(cleanTitle) &&
      (KNOWN_AGY_TOOLS.has(cleanTitle) ||
        cleanTitle === "call_mcp_tool" ||
        cleanTitle.startsWith("mcp_") ||
        cleanTitle.startsWith("pi__") ||
        cleanTitle.includes("/pi__") ||
        cleanTitle === rawTitle)
    ) {
      return cleanTitle;
    }
    const prefixMatch = /^([A-Za-z0-9_.:/-]+)(?:\s*[:·—(-]|\s+)/.exec(cleanTitle);
    if (prefixMatch) {
      const prefix = prefixMatch[1]!;
      if (
        KNOWN_AGY_TOOLS.has(prefix) ||
        prefix === "call_mcp_tool" ||
        prefix.startsWith("mcp_") ||
        prefix.startsWith("pi__") ||
        prefix.includes("/pi__")
      ) {
        return prefix;
      }
    }
  }

  const kind = typeof update.kind === "string" ? update.kind : "";
  if (kind === "execute" || typeof rawArgs.CommandLine === "string") return "run_command";
  if (
    kind === "read" ||
    (/^File\s+\S/i.test(rawTitle) &&
      (typeof rawArgs.Path === "string" || typeof rawArgs.AbsolutePath === "string"))
  ) {
    if (typeof rawArgs.DirectoryPath === "string") return "list_dir";
    if (typeof rawArgs.AbsolutePath === "string" && typeof rawArgs.Path !== "string") {
      return "view_file";
    }
    return "read_file";
  }
  if (kind === "edit") {
    if (typeof rawArgs.TargetFile === "string") {
      return Array.isArray(rawArgs.ReplacementChunks)
        ? "multi_replace_file_content"
        : typeof rawArgs.CodeContent === "string"
          ? "write_to_file"
          : "replace_file_content";
    }
    if (typeof rawArgs.Path === "string") {
      return typeof rawArgs.Content === "string" && rawArgs.Target === undefined
        ? "write_file"
        : "edit_file";
    }
  }
  if (kind === "search") {
    if (typeof rawArgs.Pattern === "string" || typeof rawArgs.SearchDirectory === "string") {
      return "find_by_name";
    }
    if (typeof rawArgs.Query === "string") {
      return typeof rawArgs.SearchPath === "string" || typeof rawArgs.Path === "string"
        ? "grep_search"
        : "search_web";
    }
  }
  if (kind === "fetch" && (typeof rawArgs.Url === "string" || typeof rawArgs.url === "string")) {
    return "read_url_content";
  }

  return rawTitle ? rawTitle.slice(0, 120) : kind || "tool";
}

function extractToolArgs(update: Record<string, unknown>): JsonObject {
  const rawInput = asRecord(update.rawInput);
  const args: JsonObject = rawInput ? ({ ...rawInput } as JsonObject) : {};

  if (Object.keys(args).length === 0 && Array.isArray(update.locations)) {
    const firstLoc = asRecord(update.locations[0]);
    if (firstLoc && typeof firstLoc.path === "string") {
      args.Path = firstLoc.path;
      args.AbsolutePath = firstLoc.path;
    }
  }
  return args;
}

function extractToolOutputText(update: Record<string, unknown>): string | undefined {
  if (typeof update.rawOutput === "string" && update.rawOutput.trim()) {
    return update.rawOutput;
  }
  const rawOutputObj = asRecord(update.rawOutput);
  if (rawOutputObj) {
    for (const key of ["output", "stdout", "result", "text", "content"]) {
      if (typeof rawOutputObj[key] === "string" && (rawOutputObj[key] as string).trim()) {
        return rawOutputObj[key] as string;
      }
    }
  }
  if (!Array.isArray(update.content)) return undefined;
  const parts: string[] = [];
  for (const item of update.content.slice(0, 16)) {
    const rec = asRecord(item);
    if (!rec) continue;
    if (rec.type === "content") {
      const inner = asRecord(rec.content);
      if (inner?.type === "text" && typeof inner.text === "string" && inner.text) {
        parts.push(inner.text);
      }
    } else if (rec.type === "diff" && typeof rec.path === "string") {
      parts.push(`[diff: ${rec.path}]`);
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

interface TrackedAcpToolCall {
  stepId: number;
  name: string;
  title?: string;
  kind?: string;
  args: JsonObject;
  started: boolean;
  finished: boolean;
  startedAtMs: number;
}

/**
 * `agy acp` serializes internal `CortexStepErrorMessage` (`step_type = 17`) rows
 * — such as in-process retry notices (`API error (attempt 1): ...`), mid-stream
 * recovery prompts (`The stream was interrupted. Please continue the task you
 * were working on.`), length/tool-call recovery prompts, and terminal quota/API
 * errors — as standalone `agent_message_chunk` updates formatted with
 * `fmt.Sprintf("\n⚠ %s\n", msg)`.
 *
 * Those chunks are internal runner diagnostics or model-directed retry prompts,
 * NOT assistant prose. Appending them as `text` deltas corrupts assistant
 * markdown mid-sentence and permanently saves runner prompts in chat history.
 */
export function extractAcpStepWarningMessage(rawText: string): string | undefined {
  if (!rawText.startsWith("\n⚠ ") || !rawText.endsWith("\n")) {
    return undefined;
  }
  const body = rawText.slice(3, -1).trim();
  return body.length > 0 ? body : undefined;
}

/**
 * Stateful per-turn normalizer converting ACP `session/update` notifications
 * into `pi-agy` `AgyActivity` events and accumulating `outcome.response`.
 */
export class AcpTurnNormalizer {
  readonly #outcome: AgyTurnOutcome;
  readonly #tools = new Map<string, TrackedAcpToolCall>();
  #nextToolStepId = 1;
  #responseStepIndex = 0;
  #toolBatches = 0;
  #inToolBatch = false;
  #sawPostToolChunk = false;
  #streamedTextSegments: string[] = [];
  #currentSegment = "";
  #lastStepWarning: string | undefined;
  #lastContextUsed: number | undefined;
  #usageInferenceCount = 0;
  #lastTurnUsage: AgyUsage | undefined;

  constructor(outcome: AgyTurnOutcome) {
    this.#outcome = outcome;
  }

  consumeUpdate(
    notification: AcpSessionNotification,
    onConfigState?: (patch: AcpSessionState) => void,
  ): AgyActivity[] {
    const update = notification.update;
    const kind = update.sessionUpdate;
    const activities: AgyActivity[] = [];

    switch (kind) {
      case "agent_thought_chunk": {
        if (typeof update.messageId === "string" && update.messageId.trim()) {
          this.#outcome.lastMessageId = update.messageId.trim();
        }
        const content = asRecord(update.content);
        if (content?.type === "text" && typeof content.text === "string" && content.text) {
          const clean = content.text.replace(/[\uFFF9-\uFFFB]/g, "");
          if (clean) {
            this.#lastStepWarning = undefined;
            if (this.#toolBatches > 0) this.#sawPostToolChunk = true;
            this.#inToolBatch = false;
            activities.push({
              type: "thinking_delta",
              delta: clean,
              stepId: this.#responseStepIndex,
            });
          }
        }
        break;
      }
      case "agent_message_chunk": {
        if (typeof update.messageId === "string" && update.messageId.trim()) {
          this.#outcome.lastMessageId = update.messageId.trim();
        }
        const content = asRecord(update.content);
        if (content?.type === "text" && typeof content.text === "string" && content.text) {
          const stepWarning = extractAcpStepWarningMessage(content.text);
          if (stepWarning !== undefined) {
            this.#lastStepWarning = stepWarning;
            const interruptedMidText = this.#currentSegment.length > 0;
            if (interruptedMidText) {
              this.#streamedTextSegments.push(this.#currentSegment);
              this.#currentSegment = "";
            }
            this.#responseStepIndex += 1;
            if (
              interruptedMidText ||
              stepWarning.startsWith("The stream was interrupted.") ||
              stepWarning.startsWith("Please continue from where you left off")
            ) {
              activities.push({
                type: "stream_retry",
                message: "agy stream was interrupted upstream — continuing the turn automatically",
              });
            }
            break;
          }
          const delta = sanitizeAgentResponseDelta(
            this.#outcome,
            this.#responseStepIndex,
            content.text,
          );
          if (delta) {
            this.#lastStepWarning = undefined;
            if (this.#toolBatches > 0) this.#sawPostToolChunk = true;
            this.#inToolBatch = false;
            this.#currentSegment += delta;
            activities.push({
              type: "text",
              delta,
              stepId: this.#responseStepIndex,
            });
          }
        }
        break;
      }
      case "tool_call":
      case "tool_call_update": {
        this.#lastStepWarning = undefined;
        const toolCallId =
          typeof update.toolCallId === "string" && update.toolCallId
            ? update.toolCallId
            : `tool-${this.#nextToolStepId}`;
        const incomingArgs = extractToolArgs(update);
        let tracked = this.#tools.get(toolCallId);
        if (!tracked) {
          const numericId = /^\d+$/.test(toolCallId) ? Number(toolCallId) : undefined;
          const stepId =
            numericId !== undefined && Number.isSafeInteger(numericId) && numericId > 0
              ? numericId
              : this.#nextToolStepId++;
          tracked = {
            stepId,
            name: inferAcpToolName(update, incomingArgs),
            ...(typeof update.title === "string" && update.title.trim()
              ? { title: update.title.trim() }
              : {}),
            ...(typeof update.kind === "string" && update.kind.trim()
              ? { kind: update.kind.trim() }
              : {}),
            args: incomingArgs,
            started: false,
            finished: false,
            startedAtMs: Date.now(),
          };
          this.#tools.set(toolCallId, tracked);
        } else {
          if (typeof update.title === "string" && update.title.trim()) {
            tracked.title = update.title.trim();
          }
          if (typeof update.kind === "string" && update.kind.trim()) {
            tracked.kind = update.kind.trim();
          }
          if (Object.keys(incomingArgs).length > 0) {
            tracked.args = { ...tracked.args, ...incomingArgs };
          }
          if (
            (!KNOWN_AGY_TOOLS.has(tracked.name) || tracked.name === "read_file") &&
            !tracked.name.startsWith("mcp_") &&
            !tracked.name.startsWith("pi__") &&
            !tracked.name.includes("/pi__")
          ) {
            const mergedMeta: Record<string, unknown> = {
              ...(tracked.title ? { title: tracked.title } : {}),
              ...(tracked.kind ? { kind: tracked.kind } : {}),
              ...update,
            };
            const refined = inferAcpToolName(mergedMeta, tracked.args);
            if (refined && refined !== "tool") tracked.name = refined;
          }
        }

        if (this.#currentSegment) {
          this.#streamedTextSegments.push(this.#currentSegment);
          this.#currentSegment = "";
        }
        this.#responseStepIndex += 1;

        const status = typeof update.status === "string" ? update.status : "in_progress";
        const cid = notification.sessionId || this.#outcome.conversationId;
        const emitStart = (): void => {
          if (tracked!.started) return;
          tracked!.started = true;
          if (!this.#inToolBatch) {
            this.#toolBatches += 1;
            this.#inToolBatch = true;
            this.#sawPostToolChunk = false;
          }
          activities.push({
            type: "tool_start",
            stepId: tracked!.stepId,
            conversationId: cid,
            name: tracked!.name,
            args: tracked!.args,
          });
        };

        if (status === "completed") {
          if (!tracked.finished) {
            emitStart();
            tracked.finished = true;
            const output = extractToolOutputText(update);
            const durationSeconds = Math.max(0, (Date.now() - tracked.startedAtMs) / 1000);
            activities.push({
              type: "tool_done",
              stepId: tracked.stepId,
              conversationId: cid,
              name: tracked.name,
              args: tracked.args,
              ...(output !== undefined ? { output } : {}),
              durationSeconds,
            });
          }
        } else if (status === "failed") {
          if (!tracked.finished) {
            emitStart();
            tracked.finished = true;
            const message =
              extractToolOutputText(update) ??
              (typeof update.title === "string" && update.title.trim()
                ? update.title.trim()
                : "tool error");
            activities.push({
              type: "tool_error",
              stepId: tracked.stepId,
              conversationId: cid,
              name: tracked.name,
              args: tracked.args,
              message: message.replace(/\s+/g, " ").slice(0, 160),
            });
          }
        } else if (status !== "pending" || Object.keys(tracked.args).length > 0) {
          emitStart();
        }
        break;
      }
      case "config_option_update": {
        if (onConfigState && Array.isArray(update.configOptions)) {
          onConfigState(decodeAcpSessionState({ configOptions: update.configOptions }));
        }
        break;
      }
      case "current_mode_update": {
        if (onConfigState && typeof update.currentModeId === "string") {
          onConfigState({
            modes: { currentModeId: update.currentModeId, availableModes: [] },
          });
        }
        break;
      }
      case "usage_update": {
        const used = safeNonNegativeInt(update.used);
        if (used !== undefined && used > 0) {
          this.#lastContextUsed = used;
          this.#usageInferenceCount += 1;
        }
        const meta = asRecord(update._meta);
        const agyMeta = asRecord(meta?.antigravity);
        const rawTurnUsage = asRecord(agyMeta?.turnUsage) ?? asRecord(meta?.turnUsage);
        if (rawTurnUsage) {
          const parsedTurnUsage = acpUsageToAgyUsage({
            stopReason: "",
            usage: rawTurnUsage as AcpPromptResponse["usage"],
          });
          if (parsedTurnUsage) {
            this.#lastTurnUsage = parsedTurnUsage;
          }
        }
        break;
      }
      default:
        break;
    }

    this.#outcome.activities.push(...activities);
    return activities;
  }

  /** Estimated number of internal LLM calls in this turn (tool batches + final response). */
  estimatedModelCallCount(): number {
    return Math.max(
      1,
      this.#toolBatches + (this.#toolBatches === 0 || this.#sawPostToolChunk ? 1 : 0),
    );
  }

  /** Final assistant text assembled from the latest post-tool response segment (or full text). */
  finalResponseText(): string {
    if (this.#currentSegment) {
      return stripHallucinatedTurnSuffix(this.#currentSegment);
    }
    const last = this.#streamedTextSegments.at(-1) ?? "";
    return stripHallucinatedTurnSuffix(last);
  }

  /** Latest unrecovered `CortexStepErrorMessage` warning (`\n⚠ ...\n`), if the turn ended on it. */
  lastWarningText(): string | undefined {
    return this.#lastStepWarning;
  }

  /** Latest positive `usage_update.used` context size reported during this turn, if any. */
  lastContextUsed(): number | undefined {
    return this.#lastContextUsed;
  }

  /** Count of positive `usage_update` inference reports observed during this turn. */
  usageInferenceCount(): number {
    return this.#usageInferenceCount;
  }

  /** Latest per-turn token usage reported via `usage_update._meta.antigravity.turnUsage` (`agy >= 1.5.30`). */
  lastTurnUsage(): AgyUsage | undefined {
    return this.#lastTurnUsage;
  }
}

interface PendingRpc {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

export interface AgyAcpClientHandlers {
  onUpdate?: (notification: AcpSessionNotification) => void;
  onPermission?: (request: AcpPermissionRequest) => AcpPermissionResponse | Promise<AcpPermissionResponse>;
  onProtocolWarning?: (line: string) => void;
  onTransportError?: (error: Error) => void;
  getStderrSummary?: () => string | undefined;
}

export class AgyAcpClient {
  readonly #child: AcpChildProcess;
  #handlers: AgyAcpClientHandlers;
  #nextId = 1;
  #pending = new Map<number, PendingRpc>();
  #sessions = new Map<string, AcpSessionState>();
  #stdoutBuf = "";
  #closed = false;
  #closeError: Error | undefined;
  #initPromise: Promise<AcpInitializeResponse> | undefined;
  #initResult: AcpInitializeResponse | undefined;
  #ignoredNoiseLines = 0;

  constructor(child: AcpChildProcess, handlers: AgyAcpClientHandlers = {}) {
    this.#child = child;
    this.#handlers = handlers;

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.#onStdoutData(chunk));
    child.stdin.on("error", () => {
      // Observed on close/EPIPE via child exit handler.
    });
  }

  get ignoredNoiseLines(): number {
    return this.#ignoredNoiseLines;
  }

  get initializeResult(): AcpInitializeResponse | undefined {
    return this.#initResult;
  }

  get closed(): boolean {
    return (
      this.#closed ||
      this.#child.exitCode !== null ||
      this.#child.signalCode !== null ||
      Boolean(this.#child.killed)
    );
  }

  hasPendingRpc(): boolean {
    return this.#pending.size > 0;
  }

  setHandlers(handlers: AgyAcpClientHandlers): void {
    this.#handlers = handlers;
  }

  getSessionState(sessionId: string): AcpSessionState {
    return this.#sessions.get(sessionId) ?? {};
  }

  mergeSessionState(sessionId: string, patch: AcpSessionState): AcpSessionState {
    const prev = this.#sessions.get(sessionId) ?? {};
    const next: AcpSessionState = {
      ...prev,
      ...(patch.configOptions ? { configOptions: patch.configOptions } : {}),
      ...(patch.models ? { models: patch.models } : {}),
      ...(patch.modes
        ? {
            modes: {
              currentModeId: patch.modes.currentModeId,
              availableModes:
                patch.modes.availableModes.length > 0
                  ? patch.modes.availableModes
                  : (prev.modes?.availableModes ?? []),
            },
          }
        : {}),
    };
    this.#sessions.set(sessionId, next);
    return next;
  }

  dropSessionState(sessionId: string): void {
    this.#sessions.delete(sessionId);
  }

  clearSessions(): void {
    this.#sessions.clear();
  }

  async initialize(
    signal?: AbortSignal,
    timeoutMs = DEFAULT_INIT_TIMEOUT_MS,
  ): Promise<AcpInitializeResponse> {
    if (!this.#initPromise) {
      this.#initPromise = this.request<AcpInitializeResponse>(
        "initialize",
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: {
            name: "pi-agy",
            title: "Pi Antigravity Provider",
            version: "1.5.0",
          },
        },
        { timeoutMs },
      ).then((res) => {
        if (res?.protocolVersion !== ACP_PROTOCOL_VERSION) {
          throw new Error(
            `Unsupported agy ACP protocol version: ${String(res?.protocolVersion)}`,
          );
        }
        this.#initResult = res;
        return res;
      }).catch((err) => {
        this.#initPromise = undefined;
        throw err;
      });
      void this.#initPromise.catch(() => undefined);
    }
    return this.#withAbort(this.#initPromise, signal);
  }

  supportsSystemPromptAppend(): boolean {
    return Boolean(this.#initResult?.agentCapabilities?._meta?.antigravity?.systemPrompt?.append);
  }

  supportsPromptImages(): boolean {
    return Boolean(this.#initResult?.agentCapabilities?.promptCapabilities?.image);
  }

  supportsPromptAudio(): boolean {
    return Boolean(this.#initResult?.agentCapabilities?.promptCapabilities?.audio);
  }

  supportsEmbeddedContext(): boolean {
    return Boolean(this.#initResult?.agentCapabilities?.promptCapabilities?.embeddedContext);
  }

  /**
   * Embedded binary media resources (`video/*`, `application/pdf`) were added
   * alongside `promptCapabilities.audio` in `agy 1.5.27`. Older builds advertised
   * `embeddedContext` for text resources only.
   */
  supportsPromptMediaResources(): boolean {
    return this.supportsPromptAudio() && this.supportsEmbeddedContext();
  }

  supportsAdditionalDirectories(): boolean {
    return Boolean(this.#initResult?.agentCapabilities?.sessionCapabilities?.additionalDirectories);
  }

  supportsSessionClose(): boolean {
    return Boolean(this.#initResult?.agentCapabilities?.sessionCapabilities?.close);
  }

  supportsSessionLoad(): boolean {
    return Boolean(
      this.#initResult?.agentCapabilities?.loadSession ||
        this.#initResult?.agentCapabilities?.load_session ||
        this.#initResult?.agentCapabilities?.sessionCapabilities?.load,
    );
  }

  supportsSessionFork(): boolean {
    return Boolean(
      this.#initResult?.agentCapabilities?.sessionCapabilities?.fork ||
        this.#initResult?.agentCapabilities?.session_capabilities?.fork,
    );
  }

  supportsHttpMcp(): boolean {
    return Boolean(
      this.#initResult?.agentCapabilities?.mcpCapabilities?.http ||
        this.#initResult?.agentCapabilities?.mcp_capabilities?.http,
    );
  }

  supportsAutoReview(): boolean {
    return Boolean(this.#initResult?.agentCapabilities?._meta?.antigravity?.autoReview);
  }

  supportsTurnUsage(): boolean {
    return Boolean(this.#initResult?.agentCapabilities?._meta?.antigravity?.turnUsage);
  }

  #buildSessionMeta(options: {
    systemPromptAppend?: string;
    eagerMcpServers?: string[];
  }): Record<string, unknown> | undefined {
    const antigravity: Record<string, unknown> = {};
    if (options.systemPromptAppend && this.supportsSystemPromptAppend()) {
      antigravity.systemPrompt = { append: options.systemPromptAppend };
    }
    const eager = options.eagerMcpServers?.map((s) => s.trim()).filter(Boolean);
    if (eager?.length) {
      antigravity.eagerMcpServers = eager;
    }
    return Object.keys(antigravity).length > 0 ? { antigravity } : undefined;
  }

  getAuthMethods(): AcpAuthMethod[] {
    const raw = this.#initResult?.authMethods;
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (m): m is AcpAuthMethod =>
        Boolean(m && typeof m.id === "string" && m.id.trim() && typeof m.name === "string"),
    );
  }

  async authenticate(
    methodId?: string,
    signal?: AbortSignal,
  ): Promise<{ methodId: string; methodName?: string; authMethods: AcpAuthMethod[] }> {
    await this.initialize(signal);
    const authMethods = this.getAuthMethods();
    const requested = methodId?.trim();
    let chosenId = requested;
    if (!chosenId) {
      chosenId =
        authMethods.find((m) => m.id === "oauth-personal")?.id ??
        authMethods[0]?.id ??
        "oauth-personal";
    } else if (authMethods.length > 0 && !authMethods.some((m) => m.id === chosenId)) {
      const validIds = authMethods.map((m) => m.id).join(", ");
      throw new Error(`Unknown ACP auth method "${chosenId}". Available methods: ${validIds}`);
    }
    await this.request(
      "authenticate",
      { methodId: chosenId },
      { timeoutMs: DEFAULT_AUTH_TIMEOUT_MS, signal },
    );
    const matched = authMethods.find((m) => m.id === chosenId);
    return {
      methodId: chosenId,
      ...(matched?.name ? { methodName: matched.name } : {}),
      authMethods,
    };
  }

  supportsLogout(): boolean {
    return this.#initResult?.agentCapabilities?.auth?.logout != null;
  }

  async logout(signal?: AbortSignal): Promise<{ alreadyLoggedOut: boolean }> {
    await this.initialize(signal);
    if (!this.supportsLogout()) {
      throw new Error("Active agy version does not advertise ACP logout capability.");
    }
    try {
      await this.request("logout", {}, { timeoutMs: DEFAULT_RPC_TIMEOUT_MS, signal });
      return { alreadyLoggedOut: false };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (
        /not\s+(?:logged\s+in|authenticated|signed\s+in)|no\s+active\s+(?:session|account|login)|already\s+logged\s+out/i.test(
          msg,
        )
      ) {
        return { alreadyLoggedOut: true };
      }
      throw error;
    }
  }

  async newSession(
    options: {
      cwd: string;
      additionalDirectories?: string[];
      systemPromptAppend?: string;
      mcpServers?: AcpMcpHttpServer[];
      eagerMcpServers?: string[];
    },
    signal?: AbortSignal,
  ): Promise<AcpNewSessionResponse> {
    await this.initialize(signal);
    const params: Record<string, unknown> = {
      cwd: options.cwd,
      mcpServers: options.mcpServers ?? [],
    };
    if (options.additionalDirectories?.length && this.supportsAdditionalDirectories()) {
      params.additionalDirectories = options.additionalDirectories;
    }
    const meta = this.#buildSessionMeta(options);
    if (meta) params._meta = meta;
    const raw = await this.request<Record<string, unknown>>("session/new", params, {
      timeoutMs: DEFAULT_RPC_TIMEOUT_MS,
      signal,
    });
    const sessionId = typeof raw?.sessionId === "string" ? raw.sessionId.trim() : "";
    if (!sessionId) {
      throw new Error("Invalid ACP session/new response: missing sessionId");
    }
    const state = this.mergeSessionState(sessionId, decodeAcpSessionState(raw));
    return { sessionId, ...state };
  }

  async resumeSession(
    options: {
      sessionId: string;
      cwd: string;
      additionalDirectories?: string[];
      systemPromptAppend?: string;
      mcpServers?: AcpMcpHttpServer[];
      eagerMcpServers?: string[];
    },
    signal?: AbortSignal,
  ): Promise<AcpSessionState> {
    await this.initialize(signal);
    const params: Record<string, unknown> = {
      sessionId: options.sessionId,
      cwd: options.cwd,
      mcpServers: options.mcpServers ?? [],
    };
    if (options.additionalDirectories?.length && this.supportsAdditionalDirectories()) {
      params.additionalDirectories = options.additionalDirectories;
    }
    const meta = this.#buildSessionMeta(options);
    if (meta) params._meta = meta;
    try {
      const raw = await this.request<Record<string, unknown>>("session/resume", params, {
        timeoutMs: DEFAULT_RPC_TIMEOUT_MS,
        signal,
      });
      return this.mergeSessionState(options.sessionId, decodeAcpSessionState(raw));
    } catch (err) {
      // Fallback to session/load only when session/resume is unsupported (-32601)
      // or explicitly instructs loading with session/load.
      const msg = err instanceof Error ? err.message : String(err);
      const shouldTryLoad =
        this.supportsSessionLoad() &&
        ((err instanceof AgyAcpRpcError && err.code === -32601) ||
          /session\/load/i.test(msg));
      if (!shouldTryLoad) throw err;
      const raw = await this.request<Record<string, unknown>>("session/load", params, {
        timeoutMs: DEFAULT_RPC_TIMEOUT_MS,
        signal,
      });
      return this.mergeSessionState(options.sessionId, decodeAcpSessionState(raw));
    }
  }

  async forkSession(
    options: {
      sessionId: string;
      cwd: string;
      forkMessageId?: string;
      additionalDirectories?: string[];
      systemPromptAppend?: string;
      mcpServers?: AcpMcpHttpServer[];
      eagerMcpServers?: string[];
    },
    signal?: AbortSignal,
  ): Promise<AcpNewSessionResponse> {
    await this.initialize(signal);
    if (!this.supportsSessionFork()) {
      throw new Error("ACP session/fork is not supported by this agy version");
    }
    const params: Record<string, unknown> = {
      sessionId: options.sessionId,
      cwd: options.cwd,
      mcpServers: options.mcpServers ?? [],
    };
    if (options.additionalDirectories?.length && this.supportsAdditionalDirectories()) {
      params.additionalDirectories = options.additionalDirectories;
    }
    const baseMeta = this.#buildSessionMeta(options);
    const forkMessageId = options.forkMessageId?.trim();
    if (baseMeta || forkMessageId) {
      params._meta = {
        ...(baseMeta ?? {}),
        ...(forkMessageId
          ? { jetbrains: { air: { fork: { messageId: forkMessageId } } } }
          : {}),
      };
    }
    const raw = await this.request<Record<string, unknown>>("session/fork", params, {
      timeoutMs: DEFAULT_RPC_TIMEOUT_MS,
      signal,
    });
    const sessionId = typeof raw?.sessionId === "string" ? raw.sessionId.trim() : "";
    if (!sessionId) {
      throw new Error("Invalid ACP session/fork response: missing sessionId");
    }
    const state = this.mergeSessionState(sessionId, decodeAcpSessionState(raw));
    return { sessionId, ...state };
  }

  async closeSession(sessionId: string, signal?: AbortSignal): Promise<void> {
    this.dropSessionState(sessionId);
    if (this.#closed || !this.supportsSessionClose()) return;
    try {
      await this.request("session/close", { sessionId }, { timeoutMs: 5_000, signal });
    } catch {
      // Best-effort in-memory handle release.
    }
  }

  /**
   * Dynamically apply `model`, `effort` (`thought_level`), and `mode` to an
   * open ACP session without respawning `agy acp`. Sends RPCs only when the
   * target selector differs from the session's current confirmed value.
   */
  async configureSession(
    sessionId: string,
    options: {
      model?: string;
      effort?: AgyEffort;
      mode?: AgyExecutionMode;
      readOnlyPermissions?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<void> {
    await this.initialize(signal);

    if (options.model) {
      await this.#applyModelAndEffort(sessionId, options.model, options.effort, signal);
    } else if (options.effort) {
      await this.#applyThoughtLevel(sessionId, options.effort, signal);
    }

    const desiredMode = this.#resolveTargetMode(
      sessionId,
      options.mode,
      options.readOnlyPermissions,
    );
    if (desiredMode) {
      await this.#applyMode(sessionId, desiredMode, signal);
    }
  }

  async prompt(
    sessionId: string,
    blocks: AcpPromptBlock[],
    signal?: AbortSignal,
  ): Promise<AcpPromptResponse> {
    if (signal?.aborted) {
      throw new Error("agy turn was aborted.");
    }
    return this.request<AcpPromptResponse>(
      "session/prompt",
      { sessionId, prompt: blocks },
      { signal },
    );
  }

  cancel(sessionId: string): void {
    if (this.#closed) return;
    this.notify("session/cancel", { sessionId });
  }

  request<T = unknown>(
    method: string,
    params: unknown,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    if (this.#closed) {
      return Promise.reject(this.#closeError ?? new Error("ACP connection is closed."));
    }
    if (options.signal?.aborted) {
      return Promise.reject(new Error("agy turn was aborted."));
    }

    const id = this.#nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params });

    return new Promise<T>((resolve, reject) => {
      let onAbort: (() => void) | undefined;
      const cleanup = () => {
        if (onAbort && options.signal) {
          options.signal.removeEventListener("abort", onAbort);
        }
      };

      const pending: PendingRpc = {
        method,
        resolve: (val) => {
          cleanup();
          resolve(val as T);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
      };

      if (options.timeoutMs && options.timeoutMs > 0) {
        const timeoutMs = options.timeoutMs;
        pending.timer = setTimeout(() => {
          this.#pending.delete(id);
          cleanup();
          const detail = this.#handlers.getStderrSummary?.()?.trim();
          reject(
            new AgyAcpTimeoutError(
              method,
              timeoutMs,
              `ACP ${method} timed out after ${timeoutMs}ms${detail ? `: ${detail}` : ""}`,
            ),
          );
        }, timeoutMs);
        pending.timer.unref?.();
      }

      if (options.signal) {
        onAbort = () => {
          const entry = this.#pending.get(id);
          if (!entry) return;
          if (entry.timer) clearTimeout(entry.timer);
          this.#pending.delete(id);
          reject(new Error("agy turn was aborted."));
        };
        // Note: for session/prompt, caller coordinates session/cancel + grace window
        // before rejecting, so only bind immediate rejection on non-prompt RPCs.
        if (method !== "session/prompt") {
          options.signal.addEventListener("abort", onAbort, { once: true });
        }
      }

      this.#pending.set(id, pending);
      try {
        this.#child.stdin.write(`${payload}\n`);
      } catch (err) {
        if (pending.timer) clearTimeout(pending.timer);
        this.#pending.delete(id);
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params: unknown): void {
    if (this.#closed) return;
    try {
      this.#child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    } catch {
      // Ignore write errors during teardown.
    }
  }

  failAll(error: Error): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#closeError = error;
    this.#stdoutBuf = "";
    for (const [, pending] of this.#pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
  }

  async #applyModelAndEffort(
    sessionId: string,
    requestedModel: string,
    requestedEffort: AgyEffort | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    const state = this.getSessionState(sessionId);
    const modelSel = findAcpSelectOption(state, "model");
    const split = splitAgyModelEffort(requestedModel, requestedEffort);

    if (modelSel) {
      const available = new Set(flattenSelectValues(modelSel).map((o) => o.value));
      const baseModel = split.baseModel ?? requestedModel;
      const targetModel = available.has(requestedModel)
        ? requestedModel
        : available.has(baseModel)
          ? baseModel
          : requestedModel;

      if (modelSel.currentValue !== targetModel) {
        await this.#setConfigOption(sessionId, modelSel.id, targetModel, signal);
      }

      const effectiveEffort =
        targetModel === baseModel ? (split.effort ?? requestedEffort) : requestedEffort;
      if (effectiveEffort) {
        await this.#applyThoughtLevel(sessionId, effectiveEffort, signal);
      }
      return;
    }

    // Legacy ACP fallback when configOptions lacks a model selector.
    const baseModel = split.baseModel ?? requestedModel;
    const qualifiedModel =
      split.effort && !requestedModel.endsWith(`-${split.effort}`)
        ? `${baseModel}-${split.effort}`
        : requestedModel;
    if (state.models?.currentModelId !== qualifiedModel) {
      await this.request(
        "session/set_model",
        { sessionId, modelId: qualifiedModel },
        { timeoutMs: DEFAULT_RPC_TIMEOUT_MS, signal },
      );
      if (state.models) {
        this.mergeSessionState(sessionId, {
          models: { ...state.models, currentModelId: qualifiedModel },
        });
      }
    }
  }

  async #applyThoughtLevel(
    sessionId: string,
    effort: AgyEffort,
    signal?: AbortSignal,
  ): Promise<void> {
    const thoughtSel = findAcpSelectOption(this.getSessionState(sessionId), "thought_level");
    if (!thoughtSel) return;
    const supported = flattenSelectValues(thoughtSel).some((o) => o.value === effort);
    if (!supported || thoughtSel.currentValue === effort) return;
    await this.#setConfigOption(sessionId, thoughtSel.id, effort, signal);
  }

  #resolveTargetMode(
    sessionId: string,
    requestedMode: AgyExecutionMode | undefined,
    readOnlyPermissions: boolean | undefined,
  ): string | undefined {
    const state = this.getSessionState(sessionId);
    const modeSel = findAcpSelectOption(state, "mode");
    const availableIds = modeSel
      ? flattenSelectValues(modeSel).map((o) => o.value)
      : (state.modes?.availableModes.map((m) => m.id) ?? []);

    if (readOnlyPermissions) {
      if (availableIds.includes("plan")) return "plan";
      if (availableIds.includes("default")) return "default";
      return undefined;
    }
    const candidate = requestedMode ?? "default";
    if (availableIds.length === 0 || availableIds.includes(candidate)) {
      return candidate;
    }
    return undefined;
  }

  async #applyMode(
    sessionId: string,
    modeId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const state = this.getSessionState(sessionId);
    const modeSel = findAcpSelectOption(state, "mode");
    if (modeSel) {
      if (modeSel.currentValue === modeId) return;
      await this.#setConfigOption(sessionId, modeSel.id, modeId, signal);
      return;
    }
    if (state.modes && state.modes.currentModeId !== modeId) {
      await this.request(
        "session/set_mode",
        { sessionId, modeId },
        { timeoutMs: DEFAULT_RPC_TIMEOUT_MS, signal },
      );
      this.mergeSessionState(sessionId, {
        modes: { ...state.modes, currentModeId: modeId },
      });
    }
  }

  async #setConfigOption(
    sessionId: string,
    configId: string,
    value: string,
    signal?: AbortSignal,
  ): Promise<AcpSessionState> {
    const raw = await this.request<Record<string, unknown>>(
      "session/set_config_option",
      { sessionId, configId, value },
      { timeoutMs: DEFAULT_RPC_TIMEOUT_MS, signal },
    );
    return this.mergeSessionState(sessionId, decodeAcpSessionState(raw));
  }

  #onStdoutData(chunk: string): void {
    if (this.#closed) return;
    this.#stdoutBuf += chunk;
    for (;;) {
      const nl = this.#stdoutBuf.indexOf("\n");
      if (nl < 0) {
        if (Buffer.byteLength(this.#stdoutBuf, "utf8") > DEFAULT_STDIO_MAX_LINE_BYTES) {
          const err = new Error("ACP stdout frame exceeded 8 MiB limit.");
          this.failAll(err);
          this.#handlers.onTransportError?.(err);
        }
        return;
      }
      const rawLine = this.#stdoutBuf.slice(0, nl).replace(/\r$/, "");
      this.#stdoutBuf = this.#stdoutBuf.slice(nl + 1);
      if (Buffer.byteLength(rawLine, "utf8") > DEFAULT_STDIO_MAX_LINE_BYTES) {
        const err = new Error("ACP stdout frame exceeded 8 MiB limit.");
        this.failAll(err);
        this.#handlers.onTransportError?.(err);
        return;
      }
      this.#handleLine(rawLine);
      if (this.#closed) return;
    }
  }

  #handleLine(rawLine: string): void {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    // Filter stray non-JSON stdout noise (e.g. browser-launch messages during OAuth).
    if (!trimmed.startsWith("{")) {
      this.#ignoredNoiseLines += 1;
      this.#handlers.onProtocolWarning?.(trimmed);
      return;
    }

    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Expected JSON-RPC object");
      }
      msg = parsed as Record<string, unknown>;
    } catch (cause) {
      const err = new Error(
        `Invalid JSON-RPC frame from agy acp: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
      this.failAll(err);
      this.#handlers.onTransportError?.(err);
      return;
    }

    const hasId = "id" in msg && msg.id !== undefined && msg.id !== null;
    const method = typeof msg.method === "string" ? msg.method : undefined;

    if (hasId && method) {
      // Server-to-client JSON-RPC request (e.g. session/request_permission).
      void this.#handleInboundRequest(msg.id as string | number, method, msg.params);
      return;
    }

    if (!hasId && method) {
      // Server-to-client JSON-RPC notification (e.g. session/update).
      if (method === "session/update") {
        const params = asRecord(msg.params);
        const update = asRecord(params?.update);
        if (
          params &&
          typeof params.sessionId === "string" &&
          update &&
          typeof update.sessionUpdate === "string"
        ) {
          this.#handlers.onUpdate?.({
            sessionId: params.sessionId,
            update: update as Record<string, unknown> & { sessionUpdate: string },
          });
        }
      }
      return;
    }

    if (hasId && typeof msg.id === "number") {
      const pending = this.#pending.get(msg.id);
      if (!pending) return;
      if (pending.timer) clearTimeout(pending.timer);
      this.#pending.delete(msg.id);

      const rpcErr = asRecord(msg.error);
      if (rpcErr) {
        const code = typeof rpcErr.code === "number" ? rpcErr.code : -32603;
        const errMsg = typeof rpcErr.message === "string" ? rpcErr.message : "ACP RPC error";
        pending.reject(new AgyAcpRpcError(pending.method, code, errMsg, rpcErr.data));
      } else {
        pending.resolve(msg.result);
      }
    }
  }

  async #handleInboundRequest(
    id: string | number,
    method: string,
    rawParams: unknown,
  ): Promise<void> {
    if (method === "session/request_permission") {
      const params = (asRecord(rawParams) ?? {}) as unknown as AcpPermissionRequest;
      try {
        const result = this.#handlers.onPermission
          ? await this.#handlers.onPermission(params)
          : selectAcpPermissionOutcome(params, false);
        this.#sendReply(id, { result });
      } catch {
        this.#sendReply(id, { result: { outcome: { outcome: "cancelled" } } });
      }
      return;
    }
    this.#sendReply(id, {
      error: { code: -32601, message: `Unsupported client method: ${method}` },
    });
  }

  #sendReply(
    id: string | number,
    body: { result: unknown } | { error: { code: number; message: string } },
  ): void {
    if (this.#closed) return;
    try {
      this.#child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...body })}\n`);
    } catch {
      // Ignore write failures during shutdown.
    }
  }

  async #withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    if (signal.aborted) throw new Error("agy turn was aborted.");
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(new Error("agy turn was aborted."));
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (val) => {
          signal.removeEventListener("abort", onAbort);
          resolve(val);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }
}
