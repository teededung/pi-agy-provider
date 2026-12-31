import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, statSync } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { PI_TOOLS_AGENT_DESCRIPTION, piToolsAgentPrompt } from "./prompt.ts";

/** Core Pi tools marked eager so agy registers them as direct native tool declarations without lazy schema reads. */
export const EAGER_PI_BRIDGE_TOOLS = [
  "pi__read",
  "pi__bash",
  "pi__edit",
  "pi__write",
  "pi__ask_user_question",
  "pi__grep",
  "pi__find",
  "pi__ls",
  "pi__web_search",
  "pi__fetch_content",
  "pi__get_search_content",
  "pi__source_check",
  "pi__x_search",
  "pi__codemode",
] as const;

/**
 * Antigravity-exclusive native tools kept available alongside bridged Pi tools
 * so models retain native image viewing (`view_file`, avoiding ACP MCP image
 * offloading), image generation, and built-in web fallback when Pi web
 * extensions are not installed.
 *
 * Note: In `agy 1.5.0+`, `"view_file"` already resolves to the built-in
 * `read_file` declaration; listing both `"read_file"` and `"view_file"` fails
 * executor construction with a duplicate `"read_file"` tool conflict.
 */
export const PI_TOOLS_AGENT_NATIVE_TOOLS = [
  "view_file",
  "generate_image",
  "search_web",
  "read_url_content",
] as const;

/**
 * Native tools declared on the `pi-tools-*` custom agent. `update_steps` is
 * gated on `agy >= 1.5.16` because older binaries reject unknown tool names
 * when constructing a custom-agent executor.
 */
export function piToolsAgentNativeTools(includeUpdateSteps = false): string[] {
  return includeUpdateSteps
    ? [...PI_TOOLS_AGENT_NATIVE_TOOLS, "update_steps"]
    : [...PI_TOOLS_AGENT_NATIVE_TOOLS];
}

export const EAGER_PI_BRIDGE_TOOLS_CONFIG: Record<string, { eager: true }> = Object.fromEntries(
  EAGER_PI_BRIDGE_TOOLS.map((toolName) => [toolName, { eager: true as const }]),
);

const BRIDGE_TOOL_PREFIX = "pi__";

function resolvePiAgentDir(env: NodeJS.ProcessEnv): string {
  const raw = env.PI_CODING_AGENT_DIR?.trim();
  if (!raw) return path.join(homedir(), ".pi", "agent");
  if (raw === "~") return homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return path.join(homedir(), raw.slice(2));
  }
  return raw;
}

export function resolvePiAgentSettingsFile(env?: NodeJS.ProcessEnv): string {
  if (env !== undefined) {
    return path.join(resolvePiAgentDir(env), "settings.json");
  }
  return path.join(getAgentDir(), "settings.json");
}

function normalizeEagerBridgeToolName(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const bare = trimmed.startsWith(BRIDGE_TOOL_PREFIX)
    ? trimmed.slice(BRIDGE_TOOL_PREFIX.length).trim()
    : trimmed;
  if (!bare) return undefined;
  return `${BRIDGE_TOOL_PREFIX}${bare}`;
}

function parseConfiguredEagerBridgeToolsFromSettingsText(text: string): string[] {
  const parsed: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const antigravity = (parsed as Record<string, unknown>).antigravity;
  if (!antigravity || typeof antigravity !== "object" || Array.isArray(antigravity)) return [];
  const rawList = (antigravity as Record<string, unknown>).eagerBridgeTools;
  if (!Array.isArray(rawList)) return [];
  const out: string[] = [];
  for (const item of rawList) {
    const normalized = normalizeEagerBridgeToolName(item);
    if (normalized) out.push(normalized);
  }
  return out;
}

interface CachedSettingsEagerTools {
  settingsFile: string;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  tools: readonly string[];
}

let cachedSettingsEagerTools: CachedSettingsEagerTools | undefined;
let eagerSettingsDiskReadCount = 0;

/** Test diagnostics counter for verifying stat-cached `settings.json` reads off hot paths. */
export function getEagerSettingsDiskReadCount(): number {
  return eagerSettingsDiskReadCount;
}

function matchesSettingsStatCache(
  cache: CachedSettingsEagerTools | undefined,
  settingsFile: string,
  st: { ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint },
): cache is CachedSettingsEagerTools {
  return Boolean(
    cache &&
      cache.settingsFile === settingsFile &&
      cache.ino === st.ino &&
      cache.size === st.size &&
      cache.mtimeNs === st.mtimeNs &&
      cache.ctimeNs === st.ctimeNs,
  );
}

export function readConfiguredEagerBridgeToolsFromSettings(settingsFile: string): string[] {
  let st: { ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint };
  try {
    st = statSync(settingsFile, { bigint: true });
  } catch {
    if (cachedSettingsEagerTools?.settingsFile === settingsFile) {
      cachedSettingsEagerTools = undefined;
    }
    return [];
  }
  if (matchesSettingsStatCache(cachedSettingsEagerTools, settingsFile, st)) {
    return [...cachedSettingsEagerTools.tools];
  }
  try {
    eagerSettingsDiskReadCount += 1;
    const tools = parseConfiguredEagerBridgeToolsFromSettingsText(
      readFileSync(settingsFile, "utf8"),
    );
    cachedSettingsEagerTools = {
      settingsFile,
      ino: st.ino,
      size: st.size,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
      tools,
    };
    return [...tools];
  } catch {
    cachedSettingsEagerTools = {
      settingsFile,
      ino: st.ino,
      size: st.size,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
      tools: [],
    };
    return [];
  }
}

export async function readConfiguredEagerBridgeToolsFromSettingsAsync(
  settingsFile: string,
): Promise<string[]> {
  let st: { ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint };
  try {
    st = await stat(settingsFile, { bigint: true });
  } catch {
    if (cachedSettingsEagerTools?.settingsFile === settingsFile) {
      cachedSettingsEagerTools = undefined;
    }
    return [];
  }
  if (matchesSettingsStatCache(cachedSettingsEagerTools, settingsFile, st)) {
    return [...cachedSettingsEagerTools.tools];
  }
  try {
    eagerSettingsDiskReadCount += 1;
    const tools = parseConfiguredEagerBridgeToolsFromSettingsText(
      await readFile(settingsFile, "utf8"),
    );
    cachedSettingsEagerTools = {
      settingsFile,
      ino: st.ino,
      size: st.size,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
      tools,
    };
    return [...tools];
  } catch {
    cachedSettingsEagerTools = {
      settingsFile,
      ino: st.ino,
      size: st.size,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
      tools: [],
    };
    return [];
  }
}

function parseEagerBridgeToolsEnv(raw: string | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const part of raw.split(/[,;\s]+/)) {
    const normalized = normalizeEagerBridgeToolName(part);
    if (normalized) out.push(normalized);
  }
  return out;
}

/** Combine default eager Pi bridge tools with normalized settings and env overrides. */
export function mergeEagerPiBridgeTools(
  settingsTools: readonly string[],
  envRaw: string | undefined,
): string[] {
  const seen = new Set<string>(EAGER_PI_BRIDGE_TOOLS);
  const result: string[] = [...EAGER_PI_BRIDGE_TOOLS];
  const extras = [...settingsTools, ...parseEagerBridgeToolsEnv(envRaw)];
  for (const toolName of extras) {
    if (seen.has(toolName)) continue;
    seen.add(toolName);
    result.push(toolName);
  }
  return result;
}

export interface EagerPiBridgeToolsOptions {
  env?: NodeJS.ProcessEnv;
  settingsFile?: string;
}

/**
 * Resolve the effective eager Pi bridge tool list: default `EAGER_PI_BRIDGE_TOOLS`
 * plus any additional tools configured in `~/.pi/agent/settings.json`
 * (`antigravity.eagerBridgeTools`) and `PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS`.
 * Both bare names (`ctx_reduce`) and prefixed names (`pi__ctx_reduce`) are
 * accepted and normalized to `pi__<name>` with duplicates removed.
 */
export function getEagerPiBridgeTools(options?: EagerPiBridgeToolsOptions): string[] {
  const settingsFile = options?.settingsFile ?? resolvePiAgentSettingsFile(options?.env);
  const env = options?.env ?? process.env;
  return mergeEagerPiBridgeTools(
    readConfiguredEagerBridgeToolsFromSettings(settingsFile),
    env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS,
  );
}

/** Asynchronous variant of `getEagerPiBridgeTools()` using non-blocking `settings.json` I/O. */
export async function getEagerPiBridgeToolsAsync(
  options?: EagerPiBridgeToolsOptions,
): Promise<string[]> {
  const settingsFile = options?.settingsFile ?? resolvePiAgentSettingsFile(options?.env);
  const env = options?.env ?? process.env;
  return mergeEagerPiBridgeTools(
    await readConfiguredEagerBridgeToolsFromSettingsAsync(settingsFile),
    env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS,
  );
}

/** Map `getEagerPiBridgeTools()` to the `{ [toolName]: { eager: true } }` config object. */
export function getEagerPiBridgeToolsConfig(
  options?: EagerPiBridgeToolsOptions,
): Record<string, { eager: true }> {
  return Object.fromEntries(
    getEagerPiBridgeTools(options).map((toolName) => [toolName, { eager: true as const }]),
  );
}

/** Asynchronous variant of `getEagerPiBridgeToolsConfig()`. */
export async function getEagerPiBridgeToolsConfigAsync(
  options?: EagerPiBridgeToolsOptions,
): Promise<Record<string, { eager: true }>> {
  return Object.fromEntries(
    (await getEagerPiBridgeToolsAsync(options)).map((toolName) => [
      toolName,
      { eager: true as const },
    ]),
  );
}

export interface PiToolsAgentBridge {
  serverName: string;
  url: string;
  token: string;
}

/** One session-owned agent, discovered by agy without changing the workspace. */
export function createPiToolsAgent(
  agentRoot = path.join(homedir(), ".gemini", "config", "agents"),
  acpAgentRoot?: string,
) {
  const name = `pi-tools-${process.pid}-${randomUUID()}`;
  const directory = path.join(agentRoot, name);
  const acpDirectory = acpAgentRoot ? path.join(acpAgentRoot, name) : undefined;
  let prepared = false;
  let preparedSignature: string | undefined;
  let lastIncludeUpdateSteps = false;

  return {
    name,
    isPrepared: () => prepared,
    async prepare(
      bridge: PiToolsAgentBridge,
      options?: { includeUpdateSteps?: boolean },
    ): Promise<void> {
      const includeUpdateSteps =
        options?.includeUpdateSteps !== undefined
          ? Boolean(options.includeUpdateSteps)
          : lastIncludeUpdateSteps;
      const eagerToolsConfig = await getEagerPiBridgeToolsConfigAsync();
      const nextSignature = `${bridge.serverName}\0${bridge.url}\0${bridge.token}\0${includeUpdateSteps ? "1" : "0"}\0${Object.keys(eagerToolsConfig).join(",")}`;
      if (prepared && preparedSignature === nextSignature) return;
      prepared = false;
      preparedSignature = undefined;
      const baseDefinition = {
        name,
        description: PI_TOOLS_AGENT_DESCRIPTION,
        mainAgent: true,
        subagent: false,
        inheritCustomizations: false,
        excludeDefaultComponents: true,
        tools: piToolsAgentNativeTools(includeUpdateSteps),
      };
      const legacyDefinition = {
        ...baseDefinition,
        mcpServers: [
          {
            name: bridge.serverName,
            url: bridge.url,
            serverUrl: bridge.url,
            headers: { "x-pi-bridge-token": bridge.token },
            tools: eagerToolsConfig,
          },
        ],
      };
      const promptBody = piToolsAgentPrompt(bridge.serverName);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      // JSON is valid YAML frontmatter and safely quotes the URL, name and token.
      await writeFile(
        path.join(directory, "agent.md"),
        `---
${JSON.stringify(legacyDefinition, null, 2)}
---

${promptBody}
`,
        { mode: 0o600 },
      );
      if (acpDirectory) {
        // On agy >= 1.5.26 (`mcpCapabilities.http: true`), ACP `session/new` and
        // `session/resume` deliver the bridge via `mcpServers` (synchronously
        // preloaded before step 1). Keeping an isolated agent-only discovery root
        // without `mcpServers` or `.agents/mcp_config.json` prevents duplicate
        // bridge registration/renaming while preserving the full legacy files for
        // `stream-json` and older `agy` binaries.
        await mkdir(acpDirectory, { recursive: true, mode: 0o700 });
        await writeFile(
          path.join(acpDirectory, "agent.md"),
          `---
${JSON.stringify(baseDefinition, null, 2)}
---

${promptBody}
`,
          { mode: 0o600 },
        );
      }
      prepared = true;
      preparedSignature = nextSignature;
      lastIncludeUpdateSteps = includeUpdateSteps;
    },
    async remove(): Promise<void> {
      prepared = false;
      preparedSignature = undefined;
      await rm(directory, { recursive: true, force: true });
      if (acpDirectory) {
        await rm(acpDirectory, { recursive: true, force: true });
      }
    },
    removeSync(): void {
      prepared = false;
      preparedSignature = undefined;
      try {
        rmSync(directory, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup on process exit.
      }
      if (acpDirectory) {
        try {
          rmSync(acpDirectory, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup on process exit.
        }
      }
    },
  };
}

/** Static schema-enforced read-only agent for `/btw:ask` (no edit/write/shell tools declared). */
export const PI_READ_ONLY_AGENT_NAME = "pi-agy-readonly";
/** Static zero-tool agent for `/compact` and `/btw:summarize` (pure text summarization). */
export const PI_NO_TOOLS_AGENT_NAME = "pi-agy-notools";

export const PI_READ_ONLY_AGENT_TOOLS = [
  "view_file",
  "grep_search",
  "find_by_name",
  "list_dir",
  "search_web",
  "read_url_content",
] as const;

export function isSchemaReadOnlyAgyAgent(agent?: string): boolean {
  return agent === PI_READ_ONLY_AGENT_NAME || agent === PI_NO_TOOLS_AGENT_NAME;
}

/**
 * Materialize a static read-only (or zero-tool) custom `agy` agent definition.
 * Because the file contains no session-specific secrets or ports, concurrent Pi
 * sessions share it safely and atomic write+rename prevents partial reads.
 * Returns the agent name on success, or `undefined` if writing fails so callers
 * can fall back to `READ_ONLY_AGY_SETTINGS_JSON`.
 */
export async function ensureReadOnlyAgyAgent(
  kind: "readonly" | "notools",
  agentRoot = path.join(homedir(), ".gemini", "config", "agents"),
): Promise<string | undefined> {
  const name = kind === "notools" ? PI_NO_TOOLS_AGENT_NAME : PI_READ_ONLY_AGENT_NAME;
  const definition = {
    name,
    description:
      kind === "notools"
        ? "Text-only summarization assistant for Pi compaction and aside summaries."
        : "Read-only side-question assistant for Pi /btw:ask (file reading and web lookup only).",
    mainAgent: true,
    subagent: false,
    inheritCustomizations: false,
    excludeDefaultComponents: true,
    tools: kind === "notools" ? [] : [...PI_READ_ONLY_AGENT_TOOLS],
  };
  const body =
    kind === "notools"
      ? "Answer or summarize the provided context directly as plain text without calling tools."
      : "Answer read-only side questions directly using only the declared read/search tools. Never attempt to modify files or run shell commands.";
  const content = `---\n${JSON.stringify(definition, null, 2)}\n---\n\n${body}\n`;
  const dir = path.join(agentRoot, name);
  const target = path.join(dir, "agent.md");
  try {
    try {
      if ((await readFile(target, "utf8")) === content) return name;
    } catch {
      // Missing or unreadable — write fresh below.
    }
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = path.join(dir, `.agent.md.${process.pid}.${randomUUID()}.tmp`);
    await writeFile(tmp, content, { mode: 0o600 });
    await rename(tmp, target);
    return name;
  } catch {
    return undefined;
  }
}
