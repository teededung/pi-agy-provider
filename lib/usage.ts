/**
 * agy model-quota fetch — ports the interactive `/usage` (`/quota`) slash
 * command by expanding it in print mode. agy has no `usage` subcommand; with
 * slash expansion left enabled, `agy --print /usage --output-format json`
 * returns the same structured quota payload the TUI panel shows, and reports
 * zero tokens (it is a command, not a model turn).
 */

import { spawn } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { killAgyTree, trackAgyChild, untrackAgyChild } from "./agy-children.ts";
import {
  checkAgyBinary,
  checkAgyLoginStatus,
  getAgyBinary,
  supportsAgyLoginSubcommand,
  supportsAgyUsageSubcommand,
} from "./agy-diagnostics.ts";

export const USAGE_TIMEOUT_MS = 30_000;
/** Cached quota younger than this displays immediately without auto-refreshing in background. */
export const USAGE_CACHE_FRESH_MS = 60_000;
/** Background pre-warm skips when shared cache is younger than this. */
export const USAGE_PREWARM_STALE_MS = 120_000;
/** Cross-process pre-warm lock expiry (handles crashed processes). */
const USAGE_PREWARM_LOCK_MS = 35_000;

export interface CachedAgyUsage {
  report: AgyUsageReport;
  fetchedAt: number;
}

export interface AgyUsageBucket {
  id: string;
  name: string;
  description?: string;
  window: string;
  /** Omitted by `agy >= 1.5.28` when quota remaining info is unavailable. */
  remainingFraction?: number;
  /** Count-based remaining quota reported by `agy >= 1.5.29` when a bucket tracks discrete units instead of a fraction. */
  remainingAmount?: number;
  resetTime?: string;
}

export interface AgyUsageGroup {
  name: string;
  description?: string;
  buckets: AgyUsageBucket[];
}

export interface AgyUsageReport {
  accountEmail?: string;
  accountEmailChecked?: boolean;
  description?: string;
  groups: AgyUsageGroup[];
}

export function usageReportHasEmailState(report: AgyUsageReport): boolean {
  return Boolean(report.accountEmail || report.accountEmailChecked);
}

export interface FetchAgyUsageOptions {
  binary?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Override shared cache file path (defaults to `<agentDir>/antigravity/usage-cache.json`). Pass `""` to disable disk caching. */
  cachePath?: string;
  /** Test seam: replaces `execFile`. */
  execFileOverride?: (
    file: string,
    args: readonly string[],
    options: { timeout?: number; signal?: AbortSignal; encoding?: string; maxBuffer?: number },
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) => unknown;
}

export interface PrewarmAgyUsageOptions extends FetchAgyUsageOptions {
  /** Override current timestamp (ms) for testing. */
  now?: number;
  /** Minimum cache age (ms) before pre-warming. Defaults to `USAGE_PREWARM_STALE_MS`. */
  staleMs?: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function unwrapResult(parsed: unknown): Record<string, unknown> {
  const root = asRecord(parsed);
  if (!root) throw new Error("agy-usage: quota response was not an object.");
  if (root.event === "result") {
    const inner = asRecord(root.result);
    if (inner) return inner;
  }
  return root;
}

function parseBucket(value: unknown): AgyUsageBucket | undefined {
  const rec = asRecord(value);
  if (!rec) return undefined;
  const id = asString(rec.id) ?? asString(rec.name);
  const name = asString(rec.name) ?? asString(rec.id);
  const remaining =
    asNumber(rec.remaining_fraction) ?? asNumber(rec.remainingFraction) ?? asNumber(rec.remaining);
  const remainingAmount = asNumber(rec.remaining_amount) ?? asNumber(rec.remainingAmount);
  if (!id || !name) return undefined;
  return {
    id,
    name,
    description: asString(rec.description),
    window: asString(rec.window) ?? id,
    ...(remaining !== undefined ? { remainingFraction: remaining } : {}),
    ...(remainingAmount !== undefined ? { remainingAmount } : {}),
    resetTime: asString(rec.reset_time) ?? asString(rec.resetTime),
  };
}

function parseGroup(value: unknown): AgyUsageGroup | undefined {
  const rec = asRecord(value);
  if (!rec) return undefined;
  const name = asString(rec.name);
  if (!name) return undefined;
  const buckets = Array.isArray(rec.buckets)
    ? rec.buckets
        .map(parseBucket)
        .filter((bucket): bucket is AgyUsageBucket => bucket !== undefined)
    : [];
  return { name, description: asString(rec.description), buckets };
}

/** Parse `agy --print /usage --output-format json` stdout (or a stream-json result envelope). */
export function parseAgyUsageJson(text: string): AgyUsageReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("agy-usage: quota response was not valid JSON.");
  }
  const result = unwrapResult(parsed);
  const finishedReason = asString(result.finished_reason);
  if (finishedReason === "print_timeout") {
    throw new Error(asString(result.error) ?? "agy-usage: quota command timed out.");
  }
  if (finishedReason === "interrupted") {
    throw new Error(asString(result.error) ?? "agy-usage: quota command was interrupted.");
  }
  const status = asString(result.status);
  if ((status && status !== "SUCCESS" && status !== "OK") || finishedReason) {
    throw new Error(
      asString(result.error) ?? `agy-usage: quota command failed (${finishedReason ?? status}).`,
    );
  }
  const command = asRecord(result.command);
  if (command && asString(command.name) && command.name !== "usage") {
    throw new Error(`agy-usage: expected usage command, got "${asString(command.name)}".`);
  }
  const data = asRecord(command?.data) ?? asRecord(result.data);
  const groups = Array.isArray(data?.groups)
    ? data.groups.map(parseGroup).filter((group): group is AgyUsageGroup => group !== undefined)
    : [];
  if (groups.length === 0) {
    throw new Error("agy-usage: no quota groups returned.");
  }
  return { description: asString(data?.description), groups };
}

const BAR_SEGMENTS = 20;
const LABEL_COLUMN = 18;

/** Remaining allowance as a 0–100 percentage. */
export function remainingPercent(fraction: number): number {
  return Math.round(Math.min(1, Math.max(0, fraction)) * 100);
}

function padTime(value: number): string {
  return value.toString().padStart(2, "0");
}

/** Clock-style reset matching pi-usage `/usage`: `14:30` today or `09:10 on 4 Sep`. */
export function formatReset(iso: string, now: Date = new Date()): string | undefined {
  const reset = new Date(iso);
  const ms = reset.getTime();
  // Google returns Unix epoch 0 (`1970-01-01T00:00:00Z`) for untouched 100% windows.
  if (Number.isNaN(ms) || ms <= 86_400_000) return undefined;
  const time = `${padTime(reset.getHours())}:${padTime(reset.getMinutes())}`;
  if (reset.toDateString() === now.toDateString()) return time;
  return `${time} on ${reset.getDate()} ${reset.toLocaleDateString("en-US", { month: "short" })}`;
}

/** Time until reset like Antigravity: `3d 22h`, `4h 5m`, `12m`. Undefined once it has passed. */
export function formatRemaining(iso: string, now: Date = new Date()): string | undefined {
  const resetMs = new Date(iso).getTime();
  if (Number.isNaN(resetMs) || resetMs <= 86_400_000) return undefined;
  const totalMinutes = Math.floor((resetMs - now.getTime()) / 60_000);
  if (totalMinutes <= 0) return undefined;
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

export function usageBarParts(
  fraction: number,
  segments = BAR_SEGMENTS,
): { filled: string; empty: string } {
  const filledCount = Math.round(Math.min(1, Math.max(0, fraction)) * segments);
  return {
    filled: "█".repeat(filledCount),
    empty: "░".repeat(segments - filledCount),
  };
}

export function usageBar(fraction: number, segments = BAR_SEGMENTS): string {
  const { filled, empty } = usageBarParts(fraction, segments);
  return `[${filled}${empty}]`;
}

/** Color severity for a remaining quota fraction: green (>50%), yellow (21–50%), red (<=20%). */
export function usageQuotaTone(fraction: number): "success" | "warning" | "error" {
  const pct = remainingPercent(fraction);
  if (pct <= 20) return "error";
  if (pct <= 50) return "warning";
  return "success";
}

/** Window label matching `/usage` (`weekly` → `Weekly limit`, `5h` → `5h limit`). */
export function usageWindowLabel(bucket: AgyUsageBucket): string {
  const window = bucket.window.toLowerCase();
  if (window === "weekly" || window.includes("week")) return "Weekly limit";
  if (window === "5h" || window.includes("5") || window.includes("hour")) return "5h limit";
  const stripped = bucket.name.replace(/\s*limit remaining$/i, "").trim() || bucket.name;
  return /limit$/i.test(stripped) ? stripped : `${stripped} limit`;
}

function windowRank(bucket: AgyUsageBucket): number {
  const window = bucket.window.toLowerCase();
  if (window === "5h" || window.includes("hour") || /\b5h\b/.test(window)) return 0;
  if (window === "weekly" || window.includes("week")) return 1;
  return 2;
}

export function sortUsageBuckets(buckets: readonly AgyUsageBucket[]): AgyUsageBucket[] {
  return [...buckets].sort((a, b) => windowRank(a) - windowRank(b));
}

function formatBucket(bucket: AgyUsageBucket, now: Date): string {
  const label = `${usageWindowLabel(bucket)}:`.padEnd(LABEL_COLUMN);
  const parts =
    bucket.remainingFraction !== undefined
      ? [`${usageBar(bucket.remainingFraction)} ${remainingPercent(bucket.remainingFraction)}% left`]
      : bucket.remainingAmount !== undefined
        ? [`${Math.max(0, Math.round(bucket.remainingAmount))} remaining`]
        : ["quota info unavailable"];
  const reset = bucket.resetTime ? formatReset(bucket.resetTime, now) : undefined;
  const remaining = bucket.resetTime ? formatRemaining(bucket.resetTime, now) : undefined;
  if (remaining && reset) parts.push(`resets in ${remaining} (${reset})`);
  else if (remaining) parts.push(`resets in ${remaining}`);
  else if (reset) parts.push(`resets (${reset})`);
  return `  ${label}${parts.join(" · ")}`;
}

/** Multi-line report in the same layout as pi-usage `/usage`. */
export function formatAgyUsageReport(report: AgyUsageReport, now: Date = new Date()): string {
  const body = report.groups
    .map((group) => {
      const buckets = sortUsageBuckets(group.buckets);
      const lines = [group.name];
      if (buckets.length === 0 && group.description) {
        for (const descLine of group.description.split(/\r?\n/)) {
          const trimmed = descLine.trim();
          if (trimmed) lines.push(`  ${trimmed}`);
        }
      }
      for (let i = 0; i < buckets.length; i++) {
        if (i > 0) lines.push("");
        lines.push(formatBucket(buckets[i], now));
      }
      return lines.join("\n");
    })
    .join("\n\n");
  return report.accountEmail ? `Account: ${report.accountEmail}\n\n${body}` : body;
}

const AGY_LOG_AUTH_EMAIL_RE =
  /\b(?:applyAuthResult:\s*email=|OAuth:\s*authenticated successfully as\s+)([^\s,;]+)/g;

/**
 * Extract the authenticated account email written by the official `agy` CLI
 * into its `--log-file` output (without reading any OAuth credential files).
 */
export function parseAgyAuthEmailFromLog(logText: string): string | undefined {
  if (!logText) return undefined;
  let matched: string | undefined;
  for (const match of logText.matchAll(AGY_LOG_AUTH_EMAIL_RE)) {
    const candidate = match[1]?.trim();
    if (candidate && candidate.includes("@")) {
      matched = candidate;
    }
  }
  return matched;
}

export function buildAgyUsageArgs(
  timeoutMs = USAGE_TIMEOUT_MS,
  useSubcommand = false,
  logFile?: string,
): string[] {
  const globalPrefix = logFile ? ["--log-file", logFile] : [];
  if (useSubcommand) {
    return [...globalPrefix, "usage", "--json"];
  }
  const timeout = Math.max(1, Math.ceil(timeoutMs / 1000));
  // Legacy fallback for agy < 1.5.22: slash expansion in print mode.
  return [
    ...globalPrefix,
    "--print",
    "/usage",
    "--output-format",
    "json",
    "--print-timeout",
    `${timeout}s`,
  ];
}

function defaultExec(
  file: string,
  args: readonly string[],
  options: { timeout?: number; signal?: AbortSignal; encoding?: string; maxBuffer?: number },
  callback: (error: Error | null, stdout: string, stderr: string) => void,
): void {
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abortHandler: (() => void) | undefined;
  let out = "";
  let errOut = "";
  const settle = (fn: () => void) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    if (abortHandler) options.signal?.removeEventListener("abort", abortHandler);
    fn();
  };
  // Raw spawn (execFile drops `detached`): own process group + tracked, so
  // timeout/abort reaps agy's whole tree instead of the direct child only.
  const child = spawn(file, [...args], {
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
    windowsHide: true,
    signal: options.signal,
  });
  trackAgyChild(child);
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    out += chunk;
    if (options.maxBuffer !== undefined && out.length > options.maxBuffer) {
      settle(() => {
        killAgyTree(child);
        callback(new Error("stdout maxBuffer exceeded"), "", "");
      });
    }
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    errOut = (errOut + chunk).slice(-8_192);
  });
  child.on("error", (error) => {
    settle(() => {
      untrackAgyChild(child);
      callback(error, "", "");
    });
  });
  child.on("close", (code) => {
    settle(() => {
      untrackAgyChild(child);
      callback(
        code === 0
          ? null
          : new Error(errOut.trim() || `${file} exited with code ${code ?? "signal"}`),
        out,
        errOut,
      );
    });
  });
  abortHandler = () => {
    settle(() => {
      killAgyTree(child);
      callback(new Error("aborted"), "", "");
    });
  };
  options.signal?.addEventListener("abort", abortHandler, { once: true });
  if (options.timeout !== undefined) {
    timer = setTimeout(() => {
      settle(() => {
        killAgyTree(child);
        callback(new Error(`${file} timed out after ${options.timeout}ms`), "", "");
      });
    }, options.timeout);
  }
}

/** Resolve the shared cross-tab usage cache path dynamically via `getAgentDir()`. */
export function usageCacheFile(): string {
  return path.join(getAgentDir(), "antigravity", "usage-cache.json");
}

/** Human-readable cache age (`just now`, `24s ago`, `3m ago`, `2h ago`). */
export function formatUsageAge(fetchedAt: number, now: number = Date.now()): string {
  const deltaSec = Math.max(0, Math.floor((now - fetchedAt) / 1000));
  if (deltaSec < 10) return "just now";
  if (deltaSec < 60) return `${deltaSec}s ago`;
  const mins = Math.floor(deltaSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

export function readCachedAgyUsage(cachePath: string = usageCacheFile()): CachedAgyUsage | undefined {
  if (!cachePath) return undefined;
  try {
    const raw = JSON.parse(readFileSync(cachePath, "utf8")) as unknown;
    const rec = asRecord(raw);
    if (!rec) return undefined;
    const fetchedAt = asNumber(rec.fetchedAt);
    const reportRec = asRecord(rec.report);
    if (fetchedAt === undefined || !reportRec) return undefined;
    const groups = Array.isArray(reportRec.groups)
      ? reportRec.groups
          .map(parseGroup)
          .filter((group): group is AgyUsageGroup => group !== undefined)
      : [];
    if (groups.length === 0) return undefined;
    return {
      fetchedAt,
      report: {
        accountEmail: asString(reportRec.accountEmail),
        ...(reportRec.accountEmailChecked === true ? { accountEmailChecked: true } : {}),
        description: asString(reportRec.description),
        groups,
      },
    };
  } catch {
    return undefined;
  }
}

export function writeCachedAgyUsage(
  report: AgyUsageReport,
  fetchedAt: number = Date.now(),
  cachePath: string = usageCacheFile(),
): void {
  if (!cachePath) return;
  try {
    const dir = path.dirname(cachePath);
    mkdirSync(dir, { recursive: true });
    const tmp = `${cachePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    writeFileSync(tmp, JSON.stringify({ fetchedAt, report }), "utf8");
    renameSync(tmp, cachePath);
  } catch {
    // Best-effort cache write; never fail a quota fetch on read-only FS.
  }
}

interface InFlightUsageRequest {
  promise: Promise<AgyUsageReport>;
  controller: AbortController;
  waiters: number;
}

const inFlightUsageByKey = new Map<string, InFlightUsageRequest>();

function makeAbortError(message = "aborted"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function runRawAgyUsageFetch(
  options: FetchAgyUsageOptions,
  signal: AbortSignal,
  cachePath: string,
): Promise<AgyUsageReport> {
  return (async () => {
    let binary = options.binary;
    let useSubcommand = false;
    let canUseLoginStatus = false;
    if (!binary && !options.execFileOverride) {
      const checked = await checkAgyBinary();
      if (checked.ok) {
        binary = checked.binary;
        useSubcommand = Boolean(
          checked.development || supportsAgyUsageSubcommand(checked.version),
        );
        canUseLoginStatus = Boolean(
          checked.development || supportsAgyLoginSubcommand(checked.version),
        );
      } else {
        binary = await getAgyBinary();
      }
    } else if (!binary) {
      binary = "agy";
    }
    const timeoutMs = options.timeoutMs ?? USAGE_TIMEOUT_MS;
    const run = options.execFileOverride ?? defaultExec;
    let logDir: string | undefined;
    let logFile: string | undefined;
    try {
      logDir = mkdtempSync(path.join(tmpdir(), "pi-agy-usage-"));
      logFile = path.join(logDir, "agy.log");
    } catch {
      // Best-effort temp log dir; fall back to fetching quota without account email.
    }
    try {
      const report = await new Promise<AgyUsageReport>((resolve, reject) => {
        run(
          binary,
          buildAgyUsageArgs(timeoutMs, useSubcommand, logFile),
          { timeout: timeoutMs, signal, encoding: "utf8", maxBuffer: 1024 * 1024 },
          (error, stdout, stderr) => {
            if (error) {
              if (signal.aborted || error.name === "AbortError") {
                reject(makeAbortError(error.message));
                return;
              }
              reject(new Error(stderr.trim() || error.message));
              return;
            }
            try {
              resolve(parseAgyUsageJson(stdout));
            } catch (parseError) {
              reject(parseError);
            }
          },
        );
      });
      if (logFile) {
        report.accountEmailChecked = true;
        try {
          const email = parseAgyAuthEmailFromLog(readFileSync(logFile, "utf8"));
          if (email) report.accountEmail = email;
        } catch {
          // Best-effort email extraction; quota report remains valid without it.
        }
      }
      if (!report.accountEmail && canUseLoginStatus && !signal.aborted) {
        const loginStatus = await checkAgyLoginStatus({ binary, signal });
        if (loginStatus) {
          report.accountEmailChecked = true;
          if (loginStatus.email) report.accountEmail = loginStatus.email;
        }
      }
      if (cachePath) writeCachedAgyUsage(report, Date.now(), cachePath);
      return report;
    } finally {
      if (logDir) {
        try {
          rmSync(logDir, { recursive: true, force: true });
        } catch {
          // Best-effort temp log cleanup.
        }
      }
    }
  })();
}

/**
 * Run `agy --print /usage` and parse the structured quota payload.
 * Deduplicates concurrent in-process calls targeting the same cache path and
 * persists the result into the shared cross-tab cache.
 */
export async function fetchAgyUsage(options: FetchAgyUsageOptions = {}): Promise<AgyUsageReport> {
  if (options.signal?.aborted) throw makeAbortError();
  const cachePath = options.cachePath !== undefined ? options.cachePath : usageCacheFile();
  const key = cachePath || "__nocache__";

  let flight = inFlightUsageByKey.get(key);
  if (!flight) {
    const controller = new AbortController();
    const promise = runRawAgyUsageFetch(options, controller.signal, cachePath).finally(() => {
      if (inFlightUsageByKey.get(key) === flight) {
        inFlightUsageByKey.delete(key);
      }
    });
    flight = { promise, controller, waiters: 0 };
    inFlightUsageByKey.set(key, flight);
  }

  flight.waiters += 1;
  const activeFlight = flight;

  if (!options.signal) {
    try {
      return await activeFlight.promise;
    } finally {
      activeFlight.waiters = Math.max(0, activeFlight.waiters - 1);
    }
  }

  return new Promise<AgyUsageReport>((resolve, reject) => {
    let settled = false;
    const releaseWaiter = () => {
      activeFlight.waiters = Math.max(0, activeFlight.waiters - 1);
      if (activeFlight.waiters === 0) {
        activeFlight.controller.abort();
      }
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      releaseWaiter();
      reject(makeAbortError());
    };
    options.signal!.addEventListener("abort", onAbort, { once: true });
    void activeFlight.promise.then(
      (report) => {
        if (settled) return;
        settled = true;
        options.signal!.removeEventListener("abort", onAbort);
        activeFlight.waiters = Math.max(0, activeFlight.waiters - 1);
        resolve(report);
      },
      (error) => {
        if (settled) return;
        settled = true;
        options.signal!.removeEventListener("abort", onAbort);
        activeFlight.waiters = Math.max(0, activeFlight.waiters - 1);
        reject(error);
      },
    );
  });
}

function tryAcquirePrewarmLock(lockPath: string, now: number): boolean {
  try {
    mkdirSync(path.dirname(lockPath), { recursive: true });
    try {
      const st = statSync(lockPath);
      if (now - st.mtimeMs > USAGE_PREWARM_LOCK_MS) {
        rmSync(lockPath, { force: true });
      }
    } catch {
      // Lock file does not exist yet.
    }
    const fd = openSync(lockPath, "wx");
    try {
      writeFileSync(fd, `${process.pid}\n`, "utf8");
    } finally {
      closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Quietly refreshes the shared usage cache in the background when it is missing
 * or older than `staleMs` (default 2 min). Uses a cross-process lock file so
 * multiple Pi tabs never spawn duplicate `agy --print /usage` refreshes.
 * Returns `true` if a refresh ran and succeeded, `false` if skipped or failed.
 */
export async function prewarmAgyUsage(options: PrewarmAgyUsageOptions = {}): Promise<boolean> {
  const now = options.now ?? Date.now();
  const staleMs = options.staleMs ?? USAGE_PREWARM_STALE_MS;
  const cachePath = options.cachePath !== undefined ? options.cachePath : usageCacheFile();
  if (!cachePath) return false;

  const cached = readCachedAgyUsage(cachePath);
  if (cached && usageReportHasEmailState(cached.report) && now - cached.fetchedAt < staleMs) {
    return false;
  }

  const lockPath = `${cachePath}.lock`;
  if (!tryAcquirePrewarmLock(lockPath, now)) return false;

  try {
    await fetchAgyUsage({ ...options, cachePath });
    return true;
  } catch {
    return false;
  } finally {
    try {
      rmSync(lockPath, { force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
}
