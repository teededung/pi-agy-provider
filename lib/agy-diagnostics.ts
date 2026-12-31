import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { gte, prerelease, rcompare, valid } from "semver";
import which from "which";
import { killAgyTree, trackAgyChild, untrackAgyChild } from "./agy-children.ts";

export const MIN_AGY_VERSION = "1.1.22";
/** Soft target: includes headless usage/models/agents, HEIC/HEIF prompt images, strict MCP schema validation, symlinked ACP workspaces, optional swarm_wait since, ACP error-step/logout/thinking fixes, 16x parallel read-only tools, multimodal read_file, and HTTP MCP through agy 1.6.6. */
export const RECOMMENDED_AGY_VERSION = "1.6.6";
export const AGY_UPDATE_STEPS_MIN_VERSION = "1.5.16";
export const AGY_USAGE_SUBCOMMAND_MIN_VERSION = "1.5.22";
export const AGY_SYSTEM_PROXY_MIN_VERSION = "1.5.25";
export const AGY_HTTP_MCP_MIN_VERSION = "1.5.26";
export const AGY_ACP_MULTIMODAL_MIN_VERSION = "1.5.27";
export const AGY_PER_TURN_FORK_MIN_VERSION = "1.5.28";
export const AGY_LOGIN_SUBCOMMAND_MIN_VERSION = "1.5.28";
export const AGY_INCREMENTAL_TASK_LOG_MIN_VERSION = "1.5.31";
export function isBelowRecommendedAgy(version: string | undefined): boolean {
  return Boolean(version && valid(version) && !gte(version, RECOMMENDED_AGY_VERSION));
}
export function supportsAgyUpdateSteps(version: string | undefined): boolean {
  return Boolean(version && valid(version) && gte(version, AGY_UPDATE_STEPS_MIN_VERSION));
}
export function supportsAgyUsageSubcommand(version: string | undefined): boolean {
  return Boolean(version && valid(version) && gte(version, AGY_USAGE_SUBCOMMAND_MIN_VERSION));
}
export function supportsAgySystemProxy(version: string | undefined): boolean {
  return Boolean(version && valid(version) && gte(version, AGY_SYSTEM_PROXY_MIN_VERSION));
}
export function supportsAgyHttpMcp(version: string | undefined): boolean {
  return Boolean(version && valid(version) && gte(version, AGY_HTTP_MCP_MIN_VERSION));
}
export function supportsAgyAcpMultimodal(version: string | undefined): boolean {
  return Boolean(version && valid(version) && gte(version, AGY_ACP_MULTIMODAL_MIN_VERSION));
}
export function supportsAgyPerTurnFork(version: string | undefined): boolean {
  return Boolean(version && valid(version) && gte(version, AGY_PER_TURN_FORK_MIN_VERSION));
}
export function supportsAgyLoginSubcommand(version: string | undefined): boolean {
  return Boolean(version && valid(version) && gte(version, AGY_LOGIN_SUBCOMMAND_MIN_VERSION));
}
export function supportsAgyIncrementalTaskLog(version: string | undefined): boolean {
  return Boolean(version && valid(version) && gte(version, AGY_INCREMENTAL_TASK_LOG_MIN_VERSION));
}
export const AGY_VERSION_TIMEOUT_MS = 5_000;
const DIAGNOSTIC_LIMIT = 8_192;
const COMMAND_OUTPUT_LIMIT = 1024 * 1024;

export type AgyBinarySource = "override" | "path" | "managed";
export type AgyBinaryFailureCategory =
  | "not-found"
  | "permission-denied"
  | "timeout"
  | "spawn-failed"
  | "invalid-version"
  | "unsupported-version";

export interface AgyBinaryCandidateReport {
  binary: string;
  source: AgyBinarySource;
  ok: boolean;
  version?: string;
  development?: boolean;
  category?: AgyBinaryFailureCategory;
  message?: string;
}

export interface AgyBinarySuccess {
  ok: true;
  configured: string;
  binary: string;
  source: AgyBinarySource;
  version: string;
  development: boolean;
  stdout: string;
  stderr: string;
  candidates?: AgyBinaryCandidateReport[];
  selectionReason?: string;
  revision?: string;
}

export interface AgyBinaryFailure {
  ok: false;
  configured: string;
  binary?: string;
  source?: AgyBinarySource;
  category: AgyBinaryFailureCategory;
  message: string;
  stdout: string;
  stderr: string;
  candidates?: AgyBinaryCandidateReport[];
}

export type AgyBinaryCheck = AgyBinarySuccess | AgyBinaryFailure;

export class AgyCompatibilityError extends Error {
  readonly diagnostic: AgyBinaryFailure;

  constructor(diagnostic: AgyBinaryFailure) {
    super(diagnostic.message);
    this.name = "AgyCompatibilityError";
    this.diagnostic = diagnostic;
  }
}

interface BinaryCandidate {
  configured: string;
  binary: string;
  source: AgyBinarySource;
}

interface SpawnLikeError extends Error {
  code?: string;
}

export interface CheckAgyBinaryOptions {
  refresh?: boolean;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  spawnOverride?: typeof spawn;
  statOverride?: (file: string) => Promise<{ mtimeMs: number; ctimeMs?: number; size: number }>;
  whichOverride?: (
    command: string,
    options?: { path?: string; pathExt?: string },
  ) => Promise<string>;
}

type CachedAgyBinaryEntry = { key: string; result: AgyBinarySuccess };

const GLOBAL_BINARY_CACHE_SYMBOL = Symbol.for("pi-agy-provider.binaryCache");

let cachedSuccess: CachedAgyBinaryEntry | undefined;
let inFlightDefaultCheck: Promise<AgyBinaryCheck> | undefined;

function readGlobalBinaryCache(): CachedAgyBinaryEntry | undefined {
  return (globalThis as Record<symbol, CachedAgyBinaryEntry | undefined>)[
    GLOBAL_BINARY_CACHE_SYMBOL
  ];
}

function writeGlobalBinaryCache(entry: CachedAgyBinaryEntry | undefined): void {
  (globalThis as Record<symbol, CachedAgyBinaryEntry | undefined>)[GLOBAL_BINARY_CACHE_SYMBOL] =
    entry;
}

function isDefaultBinaryCheckOptions(options: CheckAgyBinaryOptions): boolean {
  return (
    !options.spawnOverride &&
    !options.statOverride &&
    !options.whichOverride &&
    !options.env &&
    !options.homeDir &&
    !options.platform
  );
}

export function resetAgyBinaryCache(): void {
  cachedSuccess = undefined;
  writeGlobalBinaryCache(undefined);
}

async function binaryCacheIdentity(
  options: CheckAgyBinaryOptions,
  resolved: Awaited<ReturnType<typeof resolveAgyBinary>>,
): Promise<{ key: string; candidateRevisions: Map<string, string> }> {
  const env = options.env ?? process.env;
  const stat = options.statOverride ?? fs.stat;
  const signatures = await Promise.all(
    resolved.candidates.map(async (candidate) => {
      let signature: string;
      try {
        const info = await stat(candidate.binary);
        signature = `${candidate.binary}:${info.size}:${info.mtimeMs}:${info.ctimeMs ?? ""}`;
      } catch {
        signature = `${candidate.binary}:missing`;
      }
      return {
        cache: `${candidate.source}:${signature}`,
        binary: candidate.binary,
        revision: createHash("sha256").update(signature).digest("hex"),
      };
    }),
  );
  const material = [
    env.AGY_BINARY === undefined ? "auto" : `override:${env.AGY_BINARY}`,
    env.PATH ?? "",
    env.PATHEXT ?? "",
    options.homeDir ?? os.homedir(),
    options.platform ?? process.platform,
    ...signatures.map(({ cache }) => cache),
  ].join("\0");
  return {
    key: createHash("sha256").update(material).digest("hex"),
    candidateRevisions: new Map(
      signatures.map(({ binary, revision }) => [binary, revision] as const),
    ),
  };
}

function boundedAppend(current: string, chunk: string, limit = DIAGNOSTIC_LIMIT): string {
  const next = current + chunk;
  return next.length <= limit ? next : next.slice(-limit);
}

export function extractAgyVersion(
  stdout: string,
  stderr = "",
):
  | { version: string; development: false }
  | { version: "dev" | "HEAD"; development: true }
  | undefined {
  const text = `${stdout}\n${stderr}`;
  if (/\bHEAD\b/.test(text)) return { version: "HEAD", development: true };
  if (/\bdev(?:elopment)?\b/i.test(text)) return { version: "dev", development: true };
  const match = text.match(/(?:^|\s)v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?=\s|$)/m);
  if (!match || !valid(match[1])) return undefined;
  return { version: match[1], development: false };
}

async function resolveCandidate(
  configured: string,
  source: AgyBinarySource,
  resolveWhich: NonNullable<CheckAgyBinaryOptions["whichOverride"]>,
  env: NodeJS.ProcessEnv,
): Promise<BinaryCandidate | undefined> {
  if (!configured.trim()) return undefined;
  try {
    const resolved = await resolveWhich(configured, {
      path: env.PATH,
      pathExt: env.PATHEXT,
    });
    return { configured, binary: path.resolve(resolved), source };
  } catch {
    return undefined;
  }
}

export async function resolveAgyBinary(
  options: CheckAgyBinaryOptions = {},
): Promise<{ candidates: BinaryCandidate[]; configured: string; strict: boolean }> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const resolveWhich =
    options.whichOverride ?? ((command, opts) => which(command, opts) as Promise<string>);
  const explicit = env.AGY_BINARY;
  if (explicit !== undefined) {
    const candidate = await resolveCandidate(explicit, "override", resolveWhich, env);
    return {
      candidates: candidate ? [candidate] : [],
      configured: explicit,
      strict: true,
    };
  }

  const candidates: BinaryCandidate[] = [];
  const fromPath = await resolveCandidate("agy", "path", resolveWhich, env);
  if (fromPath) candidates.push(fromPath);
  const managed = path.join(homeDir, ".gemini", "bin", platform === "win32" ? "agy.exe" : "agy");
  const managedCandidate = await resolveCandidate(managed, "managed", resolveWhich, env);
  if (
    managedCandidate &&
    !candidates.some((candidate) => candidate.binary === managedCandidate.binary)
  ) {
    candidates.push(managedCandidate);
  }
  return { candidates, configured: "agy", strict: false };
}

function classifySpawnError(error: SpawnLikeError): AgyBinaryFailureCategory {
  if (error.code === "ENOENT") return "not-found";
  if (error.code === "EACCES" || error.code === "EPERM") return "permission-denied";
  return "spawn-failed";
}

function checkCandidate(
  candidate: BinaryCandidate,
  configured: string,
  options: CheckAgyBinaryOptions,
): Promise<AgyBinaryCheck> {
  return new Promise((resolve) => {
    const doSpawn = options.spawnOverride ?? spawn;
    let stdout = "";
    let stderr = "";
    let versionHint: ReturnType<typeof extractAgyVersion>;
    let settled = false;
    const child = doSpawn(candidate.binary, ["--version"], {
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
      windowsHide: true,
    });
    trackAgyChild(child);

    const settle = (result: AgyBinaryCheck) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      untrackAgyChild(child);
      resolve(result);
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      versionHint ??= extractAgyVersion(chunk);
      stdout = boundedAppend(stdout, chunk);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      versionHint ??= extractAgyVersion("", chunk);
      stderr = boundedAppend(stderr, chunk);
    });
    child.on("error", (error: SpawnLikeError) => {
      const category = classifySpawnError(error);
      settle({
        ok: false,
        configured,
        binary: candidate.binary,
        source: candidate.source,
        category,
        message: `antigravity: cannot run agy at ${candidate.binary} (${error.message}).`,
        stdout,
        stderr,
      });
    });
    child.on("close", (code) => {
      if (settled) return;
      if (code !== 0) {
        settle({
          ok: false,
          configured,
          binary: candidate.binary,
          source: candidate.source,
          category: "spawn-failed",
          message: `antigravity: agy --version exited with code ${code ?? "signal"}.`,
          stdout,
          stderr,
        });
        return;
      }
      const parsed = versionHint ?? extractAgyVersion(stdout, stderr);
      if (!parsed) {
        settle({
          ok: false,
          configured,
          binary: candidate.binary,
          source: candidate.source,
          category: "invalid-version",
          message: `antigravity: agy at ${candidate.binary} returned an unrecognized version.`,
          stdout,
          stderr,
        });
        return;
      }
      if (!parsed.development && !gte(parsed.version, MIN_AGY_VERSION)) {
        settle({
          ok: false,
          configured,
          binary: candidate.binary,
          source: candidate.source,
          category: "unsupported-version",
          message: `antigravity: agy ${parsed.version} is unsupported; install ${MIN_AGY_VERSION} or newer.`,
          stdout,
          stderr,
        });
        return;
      }
      settle({
        ok: true,
        configured,
        binary: candidate.binary,
        source: candidate.source,
        version: parsed.version,
        development: parsed.development,
        stdout,
        stderr,
      });
    });

    const timer = setTimeout(() => {
      killAgyTree(child);
      settle({
        ok: false,
        configured,
        binary: candidate.binary,
        source: candidate.source,
        category: "timeout",
        message: `antigravity: agy --version timed out after ${Math.round((options.timeoutMs ?? AGY_VERSION_TIMEOUT_MS) / 1000)}s.`,
        stdout,
        stderr,
      });
    }, options.timeoutMs ?? AGY_VERSION_TIMEOUT_MS);
  });
}

function candidateReport(checked: AgyBinaryCheck): AgyBinaryCandidateReport | undefined {
  if (!checked.binary || !checked.source) return undefined;
  return checked.ok
    ? {
        binary: checked.binary,
        source: checked.source,
        ok: true,
        version: checked.version,
        development: checked.development,
      }
    : {
        binary: checked.binary,
        source: checked.source,
        ok: false,
        category: checked.category,
        message: checked.message,
      };
}

function selectAgyCandidate(successes: AgyBinarySuccess[]): AgyBinarySuccess | undefined {
  const versioned = successes.filter((candidate) => !candidate.development);
  const stable = versioned.filter((candidate) => prerelease(candidate.version) === null);
  if (stable.length > 0) {
    return [...stable].sort((left, right) => rcompare(left.version, right.version))[0];
  }
  if (versioned.length > 0) {
    return [...versioned].sort((left, right) => rcompare(left.version, right.version))[0];
  }
  return successes[0];
}

export const AGY_INSTALL_CMD_UNIX = "curl -fsSL https://antigravity.google/cli/install.sh | bash";
export const AGY_INSTALL_CMD_WINDOWS = "irm https://antigravity.google/cli/install.ps1 | iex";
export const AGY_DOWNLOAD_URL = "https://antigravity.google/download";

export function formatAgyInstallHint(platform: NodeJS.Platform = process.platform): string {
  const cmd = platform === "win32" ? AGY_INSTALL_CMD_WINDOWS : AGY_INSTALL_CMD_UNIX;
  return `Install agy: \`${cmd}\` (or ${AGY_DOWNLOAD_URL}), or set AGY_BINARY.`;
}

export async function checkAgyBinary(options: CheckAgyBinaryOptions = {}): Promise<AgyBinaryCheck> {
  const useGlobalCache = isDefaultBinaryCheckOptions(options);
  if (options.refresh) {
    cachedSuccess = undefined;
    if (useGlobalCache) writeGlobalBinaryCache(undefined);
  }
  if (useGlobalCache && !options.refresh) {
    if (inFlightDefaultCheck) return inFlightDefaultCheck;
    const job = runCheckAgyBinary(options, true).finally(() => {
      if (inFlightDefaultCheck === job) inFlightDefaultCheck = undefined;
    });
    inFlightDefaultCheck = job;
    return job;
  }
  return runCheckAgyBinary(options, useGlobalCache);
}

async function runCheckAgyBinary(
  options: CheckAgyBinaryOptions,
  useGlobalCache: boolean,
): Promise<AgyBinaryCheck> {
  const resolved = await resolveAgyBinary(options);
  const cacheIdentity = await binaryCacheIdentity(options, resolved);
  const activeCache = useGlobalCache ? (cachedSuccess ?? readGlobalBinaryCache()) : cachedSuccess;
  if (activeCache?.key === cacheIdentity.key) {
    cachedSuccess = activeCache;
    return activeCache.result;
  }
  if (resolved.candidates.length === 0) {
    return {
      ok: false,
      configured: resolved.configured,
      category: "not-found",
      message: resolved.strict
        ? `antigravity: AGY_BINARY=${JSON.stringify(resolved.configured)} is not executable.`
        : `antigravity: agy was not found on PATH or at ~/.gemini/bin/agy. ${formatAgyInstallHint(options.platform)}`,
      stdout: "",
      stderr: "",
      candidates: [],
    };
  }

  const checks = await Promise.all(
    resolved.candidates.map(async (candidate): Promise<AgyBinaryCheck> => {
      try {
        return await checkCandidate(candidate, resolved.configured, options);
      } catch (error) {
        return {
          ok: false,
          configured: resolved.configured,
          binary: candidate.binary,
          source: candidate.source,
          category: "spawn-failed",
          message: `antigravity: cannot run agy at ${candidate.binary} (${error instanceof Error ? error.message : String(error)}).`,
          stdout: "",
          stderr: "",
        };
      }
    }),
  );
  const reports = checks
    .map(candidateReport)
    .filter((report): report is AgyBinaryCandidateReport => report !== undefined);
  const selected = selectAgyCandidate(
    checks.filter((checked): checked is AgyBinarySuccess => checked.ok),
  );
  if (selected) {
    const result: AgyBinarySuccess = {
      ...selected,
      candidates: reports,
      revision: cacheIdentity.candidateRevisions.get(selected.binary),
      selectionReason: resolved.strict
        ? "explicit AGY_BINARY override"
        : selected.development
          ? "development fallback; no compatible versioned candidate was available"
          : prerelease(selected.version) !== null
            ? "highest compatible prerelease; no stable candidate was available"
            : `highest compatible stable version among ${checks.length} candidate${checks.length === 1 ? "" : "s"}`,
    };
    const entry = { key: cacheIdentity.key, result };
    cachedSuccess = entry;
    if (useGlobalCache) writeGlobalBinaryCache(entry);
    return result;
  }

  const lastFailure = [...checks]
    .reverse()
    .find((checked): checked is AgyBinaryFailure => !checked.ok);
  return lastFailure
    ? { ...lastFailure, candidates: reports }
    : {
        ok: false,
        configured: resolved.configured,
        category: "spawn-failed",
        message: "antigravity: no agy candidate could be checked.",
        stdout: "",
        stderr: "",
        candidates: reports,
      };
}

export async function getAgyBinary(options: CheckAgyBinaryOptions = {}): Promise<string> {
  const checked = await checkAgyBinary(options);
  if (!checked.ok) throw new AgyCompatibilityError(checked);
  return checked.binary;
}

export interface RunAgyCommandOptions {
  binary?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxOutputBytes?: number;
  cwd?: string;
  spawnOverride?: typeof spawn;
}

export interface AgyCommandResult {
  binary: string;
  stdout: string;
  stderr: string;
}

/** Run one bounded auxiliary agy command through the selected compatible binary. */
export async function runAgyCommand(
  args: readonly string[],
  options: RunAgyCommandOptions = {},
): Promise<AgyCommandResult> {
  const binary = options.binary ?? (await getAgyBinary());
  if (options.signal?.aborted) {
    const error = new Error("agy command was aborted.");
    error.name = "AbortError";
    throw error;
  }
  return new Promise((resolve, reject) => {
    const doSpawn = options.spawnOverride ?? spawn;
    const limit = options.maxOutputBytes ?? COMMAND_OUTPUT_LIMIT;
    let stdout = "";
    let stderr = "";
    let settled = false;
    const child = doSpawn(binary, [...args], {
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
      windowsHide: true,
    });
    trackAgyChild(child);

    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      untrackAgyChild(child);
    };
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    const fail = (message: string) => settle(() => reject(new Error(message)));
    const append = (current: string, chunk: string, streamName: string): string => {
      const next = current + chunk;
      if (Buffer.byteLength(next, "utf8") > limit) {
        killAgyTree(child);
        fail(`agy ${args[0] ?? "command"} ${streamName} exceeded ${limit} bytes.`);
        return current;
      }
      return next;
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (!settled) stdout = append(stdout, chunk, "stdout");
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (!settled) stderr = append(stderr, chunk, "stderr");
    });
    child.on("error", (error: SpawnLikeError) => {
      fail(`failed to run ${binary} (${error.message}).`);
    });
    child.on("close", (code) => {
      if (settled) return;
      if (code === 0) {
        settle(() => resolve({ binary, stdout, stderr }));
      } else {
        fail(stderr.trim() || `agy ${args[0] ?? "command"} exited with code ${code ?? "signal"}`);
      }
    });

    const onAbort = () => {
      killAgyTree(child);
      settle(() => {
        const error = new Error("agy command was aborted.");
        error.name = "AbortError";
        reject(error);
      });
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      killAgyTree(child);
      fail(
        `agy ${args[0] ?? "command"} timed out after ${Math.round((options.timeoutMs ?? 15_000) / 1000)}s.`,
      );
    }, options.timeoutMs ?? 15_000);
  });
}

/** True when the selected conversation database exists and is readable. */
export async function isReadableFile(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    const stat = await fs.stat(file);
    return stat.isFile();
  } catch {
    return false;
  }
}

export interface AgyLoginStatus {
  signedIn: boolean;
  email?: string;
  method?: string;
  raw: string;
}

const AGY_LOGIN_STATUS_SIGNED_IN_RE = /^Signed in as\s+([^\s(]+)(?:\s*\(([^)]+)\))?\.?$/i;

/** Parse stdout/stderr and exit code of `agy login --status` (`agy >= 1.5.28`). */
export function parseAgyLoginStatusOutput(
  stdout: string,
  stderr = "",
  exitCode?: number,
): AgyLoginStatus {
  const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n").trim();
  const firstLine = combined.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const match = AGY_LOGIN_STATUS_SIGNED_IN_RE.exec(firstLine);
  if (match && exitCode !== 1) {
    const email = match[1]?.trim();
    const method = match[2]?.trim();
    return {
      signedIn: true,
      ...(email ? { email } : {}),
      ...(method ? { method } : {}),
      raw: combined,
    };
  }
  if (exitCode === 0 && firstLine && !/not signed in/i.test(firstLine)) {
    return { signedIn: true, raw: combined };
  }
  return { signedIn: false, raw: combined || "Not signed in." };
}

/**
 * Probe current Antigravity authentication state via `agy login --status`
 * (`agy >= 1.5.28`). Returns `undefined` when the installed binary is older
 * than 1.5.28 or fails to run.
 */
export async function checkAgyLoginStatus(options: {
  binary?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
} = {}): Promise<AgyLoginStatus | undefined> {
  let binary = options.binary;
  if (!binary) {
    const checked = await checkAgyBinary();
    if (!checked.ok) return undefined;
    if (!checked.development && !supportsAgyLoginSubcommand(checked.version)) {
      return undefined;
    }
    binary = checked.binary;
  }
  return await new Promise<AgyLoginStatus | undefined>((resolve) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    const settle = (value: AgyLoginStatus | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const child = spawn(binary, ["login", "--status"], {
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    trackAgyChild(child);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout = boundedAppend(stdout, chunk, DIAGNOSTIC_LIMIT);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr = boundedAppend(stderr, chunk, DIAGNOSTIC_LIMIT);
    });
    child.on("error", () => {
      untrackAgyChild(child);
      settle(undefined);
    });
    child.on("close", (code) => {
      untrackAgyChild(child);
      if (code === 0 || code === 1) {
        settle(parseAgyLoginStatusOutput(stdout, stderr, code));
        return;
      }
      settle(undefined);
    });
    const onAbort = () => {
      killAgyTree(child);
      settle(undefined);
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      killAgyTree(child);
      settle(undefined);
    }, options.timeoutMs ?? 5_000);
  });
}

/** Clear saved OAuth credentials via top-level `agy logout` (`agy >= 1.5.28`). */
export async function runAgyLogoutCommand(options: {
  timeoutMs?: number;
  signal?: AbortSignal;
} = {}): Promise<{ ok: boolean; output: string }> {
  const checked = await checkAgyBinary();
  if (!checked.ok || (!checked.development && !supportsAgyLoginSubcommand(checked.version))) {
    return { ok: false, output: "" };
  }
  try {
    const res = await runAgyCommand(["logout"], {
      timeoutMs: options.timeoutMs ?? 10_000,
      signal: options.signal,
    });
    return { ok: true, output: res.stdout.trim() || res.stderr.trim() };
  } catch (error) {
    return {
      ok: false,
      output: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface AgyDoctorRow {
  label: string;
  value: string;
}

export interface AgyDoctorSection {
  title: string;
  rows: readonly AgyDoctorRow[];
}

function shortenHomeInText(text: string, homeDir: string): string {
  const normalized = homeDir.replace(/[\\/]+$/, "");
  if (!normalized || normalized === "/") return text;
  return text.split(`${normalized}/`).join("~/").split(`${normalized}\\`).join("~\\");
}

/** Format grouped `/agy-doctor` sections with aligned labels and `~/` path shortening. */
export function formatAgyDoctorReport(
  sections: readonly AgyDoctorSection[],
  options: { homeDir?: string; title?: string } = {},
): string {
  const homeDir = options.homeDir ?? os.homedir();
  const nonEmpty = sections.filter((section) => section.rows.length > 0);
  const longestLabel = nonEmpty.reduce(
    (max, section) =>
      section.rows.reduce((innerMax, row) => Math.max(innerMax, row.label.length), max),
    0,
  );
  const labelWidth = Math.max(10, longestLabel + 2);
  const lines: string[] = [options.title ?? "Antigravity Doctor"];

  for (const section of nonEmpty) {
    lines.push("", `[${section.title}]`);
    for (const row of section.rows) {
      const paddedLabel = row.label.length < labelWidth ? row.label.padEnd(labelWidth) : `${row.label} `;
      lines.push(`  ${paddedLabel}${shortenHomeInText(row.value, homeDir)}`);
    }
  }
  return lines.join("\n");
}
