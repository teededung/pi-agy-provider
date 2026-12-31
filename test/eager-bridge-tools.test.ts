import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import antigravityExtension from "../index.ts";
import { AgyPiBridge } from "../lib/bridge.ts";
import {
  createPiToolsAgent,
  EAGER_PI_BRIDGE_TOOLS,
  EAGER_PI_BRIDGE_TOOLS_CONFIG,
  getEagerPiBridgeTools,
  getEagerPiBridgeToolsConfig,
  getEagerSettingsDiskReadCount,
  resolvePiAgentSettingsFile,
} from "../lib/pi-tools-agent.ts";
import { clearAgyReloadHandoff, computeReloadHandoffFingerprint } from "../lib/reload-handoff.ts";

test("getEagerPiBridgeTools returns defaults when unconfigured and appends normalized deduplicated extras from settings.json and env", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "agy-eager-tools-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const settingsFile = path.join(dir, "settings.json");

  assert.deepEqual(
    getEagerPiBridgeTools({ env: {}, settingsFile }),
    [...EAGER_PI_BRIDGE_TOOLS],
  );
  assert.deepEqual(
    getEagerPiBridgeToolsConfig({ env: {}, settingsFile }),
    EAGER_PI_BRIDGE_TOOLS_CONFIG,
  );

  // Settings file appends bare and pi__-prefixed names, trims whitespace, ignores invalid/empty/duplicate entries.
  await writeFile(
    settingsFile,
    JSON.stringify({
      antigravity: {
        eagerBridgeTools: [
          " ctx_reduce ",
          "pi__ctx_search",
          "read",
          "pi__read",
          "",
          "   ",
          "pi__",
          "pi__   ",
          42,
          null,
          "ctx_reduce",
        ],
      },
    }),
  );

  assert.deepEqual(getEagerPiBridgeTools({ env: {}, settingsFile }), [
    ...EAGER_PI_BRIDGE_TOOLS,
    "pi__ctx_reduce",
    "pi__ctx_search",
  ]);

  // Env var supports comma, semicolon, and whitespace separators and merges with settings.json without duplicates.
  const merged = getEagerPiBridgeTools({
    env: {
      PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS:
        "pi__ctx_search, custom_tool;  pi__another_tool   read pi__ ",
    },
    settingsFile,
  });
  assert.deepEqual(merged, [
    ...EAGER_PI_BRIDGE_TOOLS,
    "pi__ctx_reduce",
    "pi__ctx_search",
    "pi__custom_tool",
    "pi__another_tool",
  ]);

  const config = getEagerPiBridgeToolsConfig({
    env: { PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS: "custom_tool" },
    settingsFile,
  });
  assert.deepEqual(config.pi__ctx_reduce, { eager: true });
  assert.deepEqual(config.pi__custom_tool, { eager: true });
  assert.deepEqual(config.pi__read, { eager: true });

  // Malformed settings.json falls back cleanly to defaults + env.
  await writeFile(settingsFile, "{not-valid-json");
  assert.deepEqual(
    getEagerPiBridgeTools({
      env: { PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS: "ctx_reduce" },
      settingsFile,
    }),
    [...EAGER_PI_BRIDGE_TOOLS, "pi__ctx_reduce"],
  );
});

test("createPiToolsAgent dynamically picks up configured eager bridge tools and invalidates prepare cache", async (t) => {
  const agentRoot = await mkdtemp(path.join(tmpdir(), "agy-eager-agent-"));
  const piAgentDir = await mkdtemp(path.join(tmpdir(), "agy-eager-pi-dir-"));
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevEnv = process.env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS;
  t.after(async () => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevEnv === undefined) delete process.env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS;
    else process.env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS = prevEnv;
    await rm(agentRoot, { recursive: true, force: true });
    await rm(piAgentDir, { recursive: true, force: true });
  });

  process.env.PI_CODING_AGENT_DIR = piAgentDir;
  delete process.env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS;

  const agent = createPiToolsAgent(agentRoot);
  const bridgeInfo = {
    serverName: "pi-eager-test",
    url: "http://127.0.0.1:4321/mcp",
    token: "tok-eager",
  };
  await agent.prepare(bridgeInfo);
  const agentFile = path.join(agentRoot, agent.name, "agent.md");
  const initialDef = JSON.parse((await readFile(agentFile, "utf8")).split("---\n")[1]!);
  assert.equal(initialDef.mcpServers[0].tools.pi__ctx_reduce, undefined);

  // Configure via settings.json and env after initial prepare; re-prepare must update agent.md.
  await writeFile(
    path.join(piAgentDir, "settings.json"),
    JSON.stringify({ antigravity: { eagerBridgeTools: ["ctx_reduce"] } }),
  );
  process.env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS = "pi__env_tool";
  await agent.prepare(bridgeInfo);
  const updatedDef = JSON.parse((await readFile(agentFile, "utf8")).split("---\n")[1]!);
  assert.deepEqual(updatedDef.mcpServers[0].tools.pi__ctx_reduce, { eager: true });
  assert.deepEqual(updatedDef.mcpServers[0].tools.pi__env_tool, { eager: true });
});

test("AgyPiBridge tools/list dynamically marks configured extra eager bridge tools with alwaysLoad", async (t) => {
  const piAgentDir = await mkdtemp(path.join(tmpdir(), "agy-eager-bridge-dir-"));
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevEnv = process.env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS;
  t.after(async () => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevEnv === undefined) delete process.env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS;
    else process.env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS = prevEnv;
    await rm(piAgentDir, { recursive: true, force: true });
  });

  process.env.PI_CODING_AGENT_DIR = piAgentDir;
  await writeFile(
    path.join(piAgentDir, "settings.json"),
    JSON.stringify({ antigravity: { eagerBridgeTools: ["ctx_reduce"] } }),
  );
  process.env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS = "pi__env_tool";

  const bridge = new AgyPiBridge("pi-eager-bridge");
  bridge.setToolSource(() => [
    { name: "read", description: "Read", parameters: { type: "object", properties: {} } },
    { name: "ctx_reduce", description: "Reduce context", parameters: { type: "object", properties: {} } },
    { name: "env_tool", description: "Env tool", parameters: { type: "object", properties: {} } },
    { name: "lazy_tool", description: "Lazy tool", parameters: { type: "object", properties: {} } },
  ]);
  bridge.refreshTools();
  const revWithExtras = bridge.catalogRevision;
  await bridge.start();
  t.after(() => bridge.close());

  const listTools = async () => {
    const resp = await fetch(bridge.url!, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(resp.status, 200);
    const body = (await resp.json()) as {
      result: { tools: Array<{ name: string; _meta?: Record<string, unknown> }> };
    };
    return new Map(body.result.tools.map((tool) => [tool.name, tool]));
  };

  const toolsWithExtras = await listTools();
  assert.deepEqual(toolsWithExtras.get("pi__read")?._meta, { "antigravity/alwaysLoad": true });
  assert.deepEqual(toolsWithExtras.get("pi__ctx_reduce")?._meta, { "antigravity/alwaysLoad": true });
  assert.deepEqual(toolsWithExtras.get("pi__env_tool")?._meta, { "antigravity/alwaysLoad": true });
  assert.equal(toolsWithExtras.get("pi__lazy_tool")?._meta, undefined);

  // Removing the env override updates catalog revision and flips pi__env_tool back to lazy.
  delete process.env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS;
  assert.equal(bridge.refreshTools(), true);
  assert.equal(bridge.catalogRevision, revWithExtras + 1);
  const toolsAfterDrop = await listTools();
  assert.deepEqual(toolsAfterDrop.get("pi__ctx_reduce")?._meta, { "antigravity/alwaysLoad": true });
  assert.equal(toolsAfterDrop.get("pi__env_tool")?._meta, undefined);
});

test("AgyPiBridge avoids synchronous settings.json reads on hot-path refreshes and updates catalog on refreshEagerTools", async (t) => {
  const piAgentDir = await mkdtemp(path.join(tmpdir(), "agy-eager-cache-dir-"));
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevEnv = process.env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS;
  t.after(async () => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevEnv === undefined) delete process.env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS;
    else process.env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS = prevEnv;
    await rm(piAgentDir, { recursive: true, force: true });
  });

  process.env.PI_CODING_AGENT_DIR = piAgentDir;
  delete process.env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS;
  const settingsFile = path.join(piAgentDir, "settings.json");
  await writeFile(
    settingsFile,
    JSON.stringify({ antigravity: { eagerBridgeTools: ["ctx_reduce"] } }),
  );

  const bridge = new AgyPiBridge("pi-eager-cache-bridge");
  bridge.setToolSource(() => [
    { name: "read", description: "Read", parameters: { type: "object", properties: {} } },
    { name: "ctx_reduce", description: "Reduce", parameters: { type: "object", properties: {} } },
    { name: "ctx_search", description: "Search", parameters: { type: "object", properties: {} } },
    { name: "env_tool", description: "Env", parameters: { type: "object", properties: {} } },
  ]);

  await bridge.refreshEagerTools();
  bridge.refreshTools();
  const revInitial = bridge.catalogRevision;
  const catalogByName = () => new Map(bridge.getToolCatalog().map((tool) => [tool.name, tool]));

  assert.deepEqual(catalogByName().get("pi__ctx_reduce")?._meta, { "antigravity/alwaysLoad": true });
  assert.equal(catalogByName().get("pi__ctx_search")?._meta, undefined);

  // Overwriting settings.json on disk must not be re-read synchronously by hot-path refreshTools().
  await writeFile(
    settingsFile,
    JSON.stringify({ antigravity: { eagerBridgeTools: ["ctx_search"] } }),
  );
  assert.equal(bridge.refreshTools(), false);
  assert.equal(bridge.catalogRevision, revInitial);
  assert.deepEqual(catalogByName().get("pi__ctx_reduce")?._meta, { "antigravity/alwaysLoad": true });
  assert.equal(catalogByName().get("pi__ctx_search")?._meta, undefined);

  // In-memory env overrides still take effect on refreshTools() without disk I/O.
  process.env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS = "env_tool";
  assert.equal(bridge.refreshTools(), true);
  assert.equal(bridge.catalogRevision, revInitial + 1);
  assert.deepEqual(catalogByName().get("pi__env_tool")?._meta, { "antigravity/alwaysLoad": true });

  // Async refreshEagerTools() picks up the updated settings.json and bumps catalogRevision.
  assert.equal(await bridge.refreshEagerTools(), true);
  assert.equal(bridge.catalogRevision, revInitial + 2);
  assert.equal(catalogByName().get("pi__ctx_reduce")?._meta, undefined);
  assert.deepEqual(catalogByName().get("pi__ctx_search")?._meta, { "antigravity/alwaysLoad": true });
  assert.deepEqual(catalogByName().get("pi__env_tool")?._meta, { "antigravity/alwaysLoad": true });
});

test("getEagerPiBridgeTools caches settings.json by stat metadata off hot path, honors getAgentDir(), and reload fingerprint tracks bridge config modules", async (t) => {
  const fp = computeReloadHandoffFingerprint();
  assert.match(fp, /\.\/pi-tools-agent\.ts:/);
  assert.match(fp, /\.\/mcp-config\.ts:/);

  const piAgentDir = await mkdtemp(path.join(tmpdir(), "agy-eager-stat-cache-"));
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevEnv = process.env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS;
  t.after(async () => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevEnv === undefined) delete process.env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS;
    else process.env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS = prevEnv;
    await rm(piAgentDir, { recursive: true, force: true });
  });

  process.env.PI_CODING_AGENT_DIR = piAgentDir;
  delete process.env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS;
  assert.equal(resolvePiAgentSettingsFile(), path.join(getAgentDir(), "settings.json"));

  const settingsFile = resolvePiAgentSettingsFile();
  await writeFile(
    settingsFile,
    JSON.stringify({ antigravity: { eagerBridgeTools: ["ctx_reduce"] } }),
  );

  const readsBefore = getEagerSettingsDiskReadCount();
  for (let i = 0; i < 8; i++) {
    assert.ok(getEagerPiBridgeTools().includes("pi__ctx_reduce"));
  }
  assert.equal(
    getEagerSettingsDiskReadCount() - readsBefore,
    1,
    "repeated hot-path getEagerPiBridgeTools() calls must reuse stat-validated cache instead of rereading settings.json",
  );

  // Overwrite with identical byte length ("ctx_reduce" -> "ctx_search"): nanosecond stat cache must still invalidate
  await writeFile(
    settingsFile,
    JSON.stringify({ antigravity: { eagerBridgeTools: ["ctx_search"] } }),
  );
  const updated = getEagerPiBridgeTools();
  assert.equal(updated.includes("pi__ctx_reduce"), false);
  assert.equal(updated.includes("pi__ctx_search"), true);
  assert.equal(getEagerSettingsDiskReadCount() - readsBefore, 2);
});

test("warm /reload refreshes eagerBridgeTools across HTTP tools/list, mcp_config.json, and pi-tools agent.md", async (t: TestContext) => {
  await clearAgyReloadHandoff();
  const root = await mkdtemp(path.join(tmpdir(), "pi-agy-eager-reload-"));
  const homeDir = path.join(root, "home");
  const agentDir = path.join(root, "pi-agent");
  const cwd = path.join(root, "cwd");
  await mkdir(path.join(homeDir, ".gemini", "antigravity-cli", "conversations"), { recursive: true });
  await mkdir(path.join(homeDir, ".gemini", "antigravity-cli", "cache"), { recursive: true });
  await mkdir(path.join(agentDir, "antigravity"), { recursive: true });
  await mkdir(cwd, { recursive: true });

  await writeFile(
    path.join(agentDir, "antigravity", "model-list.json"),
    JSON.stringify({
      fetchedAt: Date.now(),
      source: "live",
      models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon", supportedEfforts: ["high"], defaultEffort: "high" }],
    }),
  );
  await writeFile(
    path.join(agentDir, "antigravity", "usage-cache.json"),
    JSON.stringify({ fetchedAt: Date.now(), buckets: [], accountEmailChecked: true }),
  );
  const settingsPath = path.join(agentDir, "settings.json");
  await writeFile(settingsPath, JSON.stringify({ antigravity: { toolMode: "pi" } }));

  const savedEnv = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    AGY_BINARY: process.env.AGY_BINARY,
    PI_ANTIGRAVITY_TOOLS: process.env.PI_ANTIGRAVITY_TOOLS,
    PI_ANTIGRAVITY_DRIVER: process.env.PI_ANTIGRAVITY_DRIVER,
    PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS: process.env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS,
  };
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.AGY_BINARY = path.join(root, "no-real-agy-binary");
  delete process.env.PI_ANTIGRAVITY_TOOLS;
  delete process.env.PI_ANTIGRAVITY_DRIVER;
  delete process.env.PI_ANTIGRAVITY_EAGER_BRIDGE_TOOLS;

  const makePi = () => {
    const handlers = new Map<string, Array<(...args: any[]) => any>>();
    const allTools = [
      { name: "read", description: "Read", parameters: { type: "object", properties: {} } },
      { name: "ctx_reduce", description: "Reduce context", parameters: { type: "object", properties: {} } },
    ];
    return {
      on(event: string, handler: (...args: any[]) => any) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
      registerProvider() {},
      registerCommand() {},
      registerShortcut() {},
      registerFlag() {},
      registerTool() {},
      registerToolRenderer() {},
      registerMessageRenderer() {},
      registerEntryRenderer() {},
      registerMarkdownTransformer() {},
      getFlag() {
        return undefined;
      },
      getThinkingLevel() {
        return "high" as const;
      },
      setThinkingLevel() {},
      setModel() {
        return Promise.resolve(true);
      },
      getActiveTools() {
        return ["read", "ctx_reduce"];
      },
      getAllTools() {
        return allTools;
      },
      setActiveTools() {},
      getCommands() {
        return [];
      },
      appendEntry() {},
      setSessionName() {},
      sendUserMessage() {},
      events: { on() {}, emit() {} },
      async emit(event: string, payload: any, ctx?: any) {
        for (const handler of handlers.get(event) ?? []) {
          await handler(payload, ctx);
        }
      },
    };
  };
  const fakeCtx = {
    cwd,
    hasUI: false,
    model: { provider: "antigravity", id: "gemini-4-neon" },
    sessionManager: {
      getSessionId: () => "sess-eager-reload",
      getSessionName: () => "Eager Reload Test",
      getSessionFile: () => path.join(cwd, "sess.jsonl"),
      getLeafId: () => "m-1",
      getEntryCount: () => 2,
      getEntries: () => [],
      getBranch: () => [],
    },
    ui: {
      notify() {},
      setStatus() {},
      setWidget() {},
      setFooter() {},
      setWorkingMessage() {},
    },
    modelRegistry: { getAvailable: () => [] },
  };

  let activePi: ReturnType<typeof makePi> | undefined;
  t.after(async () => {
    if (activePi) {
      await activePi.emit("session_shutdown", { reason: "exit" }, fakeCtx).catch(() => {});
    }
    await clearAgyReloadHandoff();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });

  const pi1 = makePi();
  activePi = pi1;
  antigravityExtension(pi1 as any);
  await pi1.emit("session_start", { reason: "startup" }, fakeCtx);

  const bridgesRoot = path.join(agentDir, "antigravity", "bridges");
  const dirs1 = await readdir(bridgesRoot);
  assert.equal(dirs1.length, 1);
  const bridgeDir = path.join(bridgesRoot, dirs1[0]!);
  const mcpCfgPath = path.join(bridgeDir, ".agents", "mcp_config.json");
  const cfgBefore = JSON.parse(await readFile(mcpCfgPath, "utf8"));
  const serverEntryBefore = Object.values(cfgBefore.mcpServers)[0] as {
    serverUrl: string;
    headers: Record<string, string>;
    tools: Record<string, unknown>;
  };
  assert.equal(serverEntryBefore.tools.pi__ctx_reduce, undefined);

  // User edits settings.json and runs /reload
  await writeFile(
    settingsPath,
    JSON.stringify({ antigravity: { toolMode: "pi", eagerBridgeTools: ["ctx_reduce"] } }),
  );
  await pi1.emit("session_shutdown", { reason: "reload" }, fakeCtx);

  const pi2 = makePi();
  activePi = pi2;
  antigravityExtension(pi2 as any);
  await pi2.emit("session_start", { reason: "reload" }, fakeCtx);

  const dirs2 = await readdir(bridgesRoot);
  assert.deepEqual(dirs2, dirs1, "warm /reload must preserve the same bridge directory");

  // 1. mcp_config.json updated with pi__ctx_reduce
  const cfgAfter = JSON.parse(await readFile(mcpCfgPath, "utf8"));
  const serverEntryAfter = Object.values(cfgAfter.mcpServers)[0] as {
    serverUrl: string;
    headers: Record<string, string>;
    tools: Record<string, unknown>;
  };
  assert.deepEqual(serverEntryAfter.tools.pi__ctx_reduce, { eager: true });

  // 2. HTTP bridge tools/list updated with alwaysLoad on pi__ctx_reduce
  const resp = await fetch(serverEntryAfter.serverUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      connection: "close",
      ...serverEntryAfter.headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(resp.status, 200);
  const body = (await resp.json()) as {
    result: { tools: Array<{ name: string; _meta?: Record<string, unknown> }> };
  };
  const ctxReduceEntry = body.result.tools.find((tool) => tool.name === "pi__ctx_reduce");
  assert.deepEqual(ctxReduceEntry?._meta, { "antigravity/alwaysLoad": true });

  // 3. Legacy agent.md updated with pi__ctx_reduce; ACP agent.md stays MCP-free (delivered via ACP mcpServers)
  const bridgeAgentsDir = path.join(bridgeDir, ".agents", "agents");
  const agentNames = await readdir(bridgeAgentsDir);
  assert.equal(agentNames.length, 1);
  const legacyAgentMd = await readFile(path.join(bridgeAgentsDir, agentNames[0]!, "agent.md"), "utf8");
  const legacyDef = JSON.parse(legacyAgentMd.split("---\n")[1]!);
  assert.deepEqual(legacyDef.mcpServers[0].tools.pi__ctx_reduce, { eager: true });

  const acpAgentMd = await readFile(
    path.join(bridgeDir, "acp-agent", ".agents", "agents", agentNames[0]!, "agent.md"),
    "utf8",
  );
  const acpDef = JSON.parse(acpAgentMd.split("---\n")[1]!);
  assert.equal(acpDef.mcpServers, undefined);
});
