import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import {
  AgyAcpClient,
  buildAcpAgyArgs,
  buildAcpChildEnvironment,
} from "../lib/agy-acp-client.ts";
import { AgyAcpDriverSession, isBridgedToolName } from "../lib/agy-acp-driver.ts";
import { createPiToolsAgent } from "../lib/pi-tools-agent.ts";
import {
  RECOMMENDED_AGY_VERSION,
  supportsAgyHttpMcp,
  supportsAgySystemProxy,
} from "../lib/agy-diagnostics.ts";
import {
  AgyThoughtTracker,
  LEGACY_UPSTREAM_STREAM_WAIT_WINDOW_MS,
  resolveUpstreamStreamWaitWindowMs,
  UPSTREAM_STREAM_WAIT_WINDOW_MS,
} from "../lib/agy-thoughts.ts";
import { AgyPiBridge } from "../lib/bridge.ts";
import {
  deleteDisposableAgyConversation,
  deriveFallbackAgyConversationTitle,
  formatAgyConversationTitle,
  isSyntheticAgyTitle,
  renameAgyConversationsForSessionFile,
  resolveAgyConversationSequence,
  shouldApplyFallbackAgyTitle,
  syncAgyConversationTitle,
} from "../lib/conversation-metadata.ts";
import {
  AGY_CONVERSATION_STATE_ENTRY,
  forkableAgyConversation,
  isSameBranchTipTreeNavigation,
  needsAgyStateReanchor,
  restorableAgyConversation,
  restorableTreeAgyConversation,
} from "../lib/conversation-state.ts";
import { createPrivateMcpConfig } from "../lib/mcp-config.ts";
import { extractBridgedToolSummary } from "../lib/tool-summary.ts";

function createHttpMcpFakeAcpSpawn() {
  const rpcLog: Array<{ method: string; params: any }> = [];
  const spawnArgsLog: string[][] = [];

  const spawnOverride = (_cmd: string, args: string[]) => {
    spawnArgsLog.push([...args]);
    const child = new EventEmitter() as any;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    child.stdin = stdin;
    child.stdout = stdout;
    child.stderr = stderr;
    child.pid = 42424;
    child.exitCode = null;
    child.signalCode = null;
    child.killed = false;
    child.kill = () => {
      if (!child.killed) {
        child.killed = true;
        child.exitCode = 0;
        queueMicrotask(() => child.emit("close", 0, null));
      }
      return true;
    };

    let buf = "";
    stdin.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        rpcLog.push({ method: msg.method, params: msg.params });
        const reply = (result: unknown) =>
          stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n");

        if (msg.method === "initialize") {
          reply({
            protocolVersion: 1,
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { image: true },
              sessionCapabilities: {
                resume: {},
                close: {},
                fork: {},
                additionalDirectories: {},
              },
              mcpCapabilities: { http: true },
              auth: { logout: {} },
              _meta: { antigravity: { tier: true, systemPrompt: { append: true }, autoReview: true } },
            },
            agentInfo: { name: "Antigravity ACP Server", version: "1.5.26" },
            authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
          });
        } else if (msg.method === "session/new") {
          reply({
            sessionId: "11111111-1111-4111-8111-111111111526",
            models: { availableModels: [{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }] },
          });
        } else if (msg.method === "session/prompt") {
          stdout.write(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: msg.params.sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "ok" },
                },
              },
            }) + "\n",
          );
          reply({ stopReason: "end_turn" });
        } else if (msg.method === "session/close") {
          reply({});
        } else if (msg.id !== undefined) {
          reply({});
        }
      }
    });

    return child;
  };

  return { rpcLog, spawnArgsLog, spawnOverride };
}

test("agy 1.5.26: diagnostics version gates and RECOMMENDED_AGY_VERSION", () => {
  assert.equal(RECOMMENDED_AGY_VERSION, "1.5.30");
  assert.equal(supportsAgySystemProxy("1.5.24"), false);
  assert.equal(supportsAgySystemProxy("1.5.25"), true);
  assert.equal(supportsAgySystemProxy("1.5.26"), true);
  assert.equal(supportsAgyHttpMcp("1.5.25"), false);
  assert.equal(supportsAgyHttpMcp("1.5.26"), true);
  assert.equal(supportsAgyHttpMcp(undefined), false);
});

test("agy 1.5.26: AgyPiBridge tools/list marks core EAGER_PI_BRIDGE_TOOLS with _meta['antigravity/alwaysLoad'] and keeps non-core tools lazy", async (t) => {
  const bridge = new AgyPiBridge("pi-test12345678");
  bridge.requireToken("tok-1526");
  bridge.setToolSource(() => [
    { name: "read", description: "Read file", parameters: { type: "object", properties: {} } },
    { name: "codemode", description: "Batch script", parameters: { type: "object", properties: {} } },
    { name: "huge_third_party_tool", description: "Heavy MCP tool", parameters: { type: "object", properties: {} } },
  ]);
  bridge.setDynamicTools([
    {
      name: "activate_skill",
      description: "Activate skill",
      parameters: { type: "object", properties: {} },
      handler: async () => ({ content: "ok", isError: false }),
    },
  ]);
  bridge.refreshTools();
  await bridge.start();
  t.after(() => bridge.close());

  const resp = await fetch(bridge.url!, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-pi-bridge-token": "tok-1526",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(resp.status, 200);
  const payload = (await resp.json()) as {
    result: { tools: Array<{ name: string; _meta?: Record<string, unknown> }> };
  };
  const byName = new Map(payload.result.tools.map((tool) => [tool.name, tool]));
  assert.deepEqual(byName.get("pi__read")?._meta, { "antigravity/alwaysLoad": true });
  assert.deepEqual(byName.get("pi__codemode")?._meta, { "antigravity/alwaysLoad": true });
  assert.equal(byName.get("pi__huge_third_party_tool")?._meta, undefined);
  assert.equal(byName.get("pi__activate_skill")?._meta, undefined);
});

test("agy 1.5.26: AgyAcpClient parses mcpCapabilities.http + autoReview and passes eagerMcpServers in _meta", async () => {
  const toServer = new PassThrough();
  const fromServer = new PassThrough();
  const seen: Array<{ method: string; params: any }> = [];
  let buf = "";
  toServer.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const req = JSON.parse(line);
      seen.push({ method: req.method, params: req.params });
      if (req.method === "initialize") {
        fromServer.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: {
                mcpCapabilities: { http: true },
                sessionCapabilities: { resume: {}, close: {}, fork: {}, additionalDirectories: {} },
                auth: { logout: {} },
                _meta: { antigravity: { tier: true, systemPrompt: { append: true }, autoReview: true } },
              },
            },
          }) + "\n",
        );
      } else if (req.method === "session/new") {
        fromServer.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: { sessionId: "11111111-1111-4111-8111-111111111111" },
          }) + "\n",
        );
      }
    }
  });

  const client = new AgyAcpClient({ stdin: toServer, stdout: fromServer });
  await client.initialize();
  assert.equal(client.supportsHttpMcp(), true);
  assert.equal(client.supportsAutoReview(), true);

  await client.newSession({
    cwd: "/repo",
    systemPromptAppend: "extra",
    eagerMcpServers: ["pi-abc123456789"],
  });
  const newCall = seen.find((c) => c.method === "session/new");
  assert.deepEqual(newCall?.params._meta, {
    antigravity: {
      systemPrompt: { append: "extra" },
      eagerMcpServers: ["pi-abc123456789"],
    },
  });
  toServer.end();
  fromServer.end();
});

test("agy 1.5.26: buildAcpAgyArgs and AgyAcpDriverSession preload Pi bridge via ACP mcpServers without duplicate agent.md / mcp_config.json registration", async (t) => {
  const mcpCfg = createPrivateMcpConfig();
  t.after(() => mcpCfg.remove());
  await mcpCfg.write("http://127.0.0.1:55555/mcp", "tok-bridge");

  const acpAgentDir = path.join(mcpCfg.directory, "acp-agent");
  const piToolsAgent = createPiToolsAgent(
    path.join(mcpCfg.directory, ".agents", "agents"),
    path.join(acpAgentDir, ".agents", "agents"),
  );
  await piToolsAgent.prepare(
    { serverName: mcpCfg.serverName, url: "http://127.0.0.1:55555/mcp", token: "tok-bridge" },
    { includeUpdateSteps: true },
  );

  const { existsSync, readFileSync } = await import("node:fs");
  const legacyAgentMd = readFileSync(
    path.join(mcpCfg.directory, ".agents", "agents", piToolsAgent.name, "agent.md"),
    "utf8",
  );
  const acpAgentMd = readFileSync(
    path.join(acpAgentDir, ".agents", "agents", piToolsAgent.name, "agent.md"),
    "utf8",
  );
  assert.match(legacyAgentMd, /"mcpServers"/);
  assert.doesNotMatch(acpAgentMd, /"mcpServers"/);
  assert.equal(existsSync(path.join(acpAgentDir, ".agents", "mcp_config.json")), false);

  // Spawn args:
  // - native mode on >= 1.5.26 omits --add-dir mcpDirectory
  // - pi-tools mode on >= 1.5.26 points --add-dir at acp-agent (no mcp_config.json / no agent.mcpServers)
  // - < 1.5.26 keeps full mcpDirectory
  assert.deepEqual(
    buildAcpAgyArgs({ cwd: "/repo", mcpDirectory: mcpCfg.directory, binaryVersion: "1.5.26" }),
    ["acp", "--add-dir", "/repo"],
  );
  assert.deepEqual(
    buildAcpAgyArgs({
      cwd: "/repo",
      mcpDirectory: mcpCfg.directory,
      agent: piToolsAgent.name,
      binaryVersion: "1.5.26",
    }),
    ["acp", "--add-dir", "/repo", "--add-dir", acpAgentDir, "--agent", piToolsAgent.name],
  );
  assert.deepEqual(
    buildAcpAgyArgs({ cwd: "/repo", mcpDirectory: mcpCfg.directory, binaryVersion: "1.5.25" }),
    ["acp", "--add-dir", "/repo", "--add-dir", mcpCfg.directory],
  );

  // Pi-tools mode on 1.5.26: MUST pass mcpServers via ACP so agy synchronously
  // preloads the bridge before step 1, while pointing additionalDirectories at acp-agent
  // so the bridge is never registered twice.
  const fakePi = createHttpMcpFakeAcpSpawn();
  const piDriver = new AgyAcpDriverSession();
  t.after(() => piDriver.close("shutdown"));
  await piDriver.run({
    prompt: "hello",
    model: "gemini-4-neon",
    effort: "high",
    cwd: "/repo",
    agent: piToolsAgent.name,
    mcpDirectory: mcpCfg.directory,
    spawnOverride: fakePi.spawnOverride,
  });
  const piNew = fakePi.rpcLog.find((c) => c.method === "session/new")!;
  assert.equal(piNew.params.mcpServers.length, 1);
  assert.equal(piNew.params.mcpServers[0].name, mcpCfg.serverName);
  assert.deepEqual(piNew.params.additionalDirectories, [acpAgentDir]);
  assert.deepEqual(piDriver.snapshot().acpCapabilities, {
    httpMcp: true,
    autoReview: true,
    sessionFork: true,
    logout: true,
    turnUsage: false,
  });

  // Native mode on 1.5.26: sends mcpServers over ACP and omits mcpDirectory from additionalDirectories
  const fakeNative = createHttpMcpFakeAcpSpawn();
  const nativeDriver = new AgyAcpDriverSession();
  t.after(() => nativeDriver.close("shutdown"));
  await nativeDriver.run({
    prompt: "hello native",
    model: "gemini-4-neon",
    effort: "high",
    cwd: "/repo",
    mcpDirectory: mcpCfg.directory,
    spawnOverride: fakeNative.spawnOverride,
  });
  const nativeNew = fakeNative.rpcLog.find((c) => c.method === "session/new")!;
  assert.equal(nativeNew.params.mcpServers.length, 1);
  assert.equal(nativeNew.params.mcpServers[0].name, mcpCfg.serverName);
  assert.equal(nativeNew.params.additionalDirectories, undefined);
});

test("agy 1.5.26: buildAcpChildEnvironment skips macOS scutil proxy probe on agy >= 1.5.25", () => {
  let scutilCalled = false;
  const env1526 = buildAcpChildEnvironment(
    {},
    "darwin",
    () => {
      scutilCalled = true;
      return "HTTPEnable : 1\nHTTPProxy : 127.0.0.1\nHTTPPort : 8888\n";
    },
    { binaryVersion: "1.5.26" },
  );
  assert.equal(scutilCalled, false);
  assert.equal(env1526.HTTP_PROXY, undefined);
  assert.equal(env1526.NO_PROXY, "localhost,127.0.0.1,::1");

  const env1524 = buildAcpChildEnvironment(
    {},
    "darwin",
    () => {
      scutilCalled = true;
      return "HTTPEnable : 1\nHTTPProxy : 127.0.0.1\nHTTPPort : 8888\n";
    },
    { binaryVersion: "1.5.24" },
  );
  assert.equal(scutilCalled, true);
  assert.equal(env1524.HTTP_PROXY, "http://127.0.0.1:8888");
});

test("agy 1.5.26: bridged tool detection and toolSummary matching survive renamed MCP server names with underscores", () => {
  assert.equal(isBridgedToolName("mcp_pi-abc123456789_pi__read"), true);
  assert.equal(isBridgedToolName("mcp_acp_pi-abc123456789_pi__read"), true);
  assert.equal(isBridgedToolName("mcp_pi_abc123_2_pi__bash"), true);

  const serverName = "pi-abc123456789";
  const fromRenamedDirect = extractBridgedToolSummary(
    {
      name: `mcp_acp_${serverName}_pi__read`,
      args: { path: "a.ts", toolSummary: "Read a.ts" },
    },
    serverName,
  );
  assert.equal(fromRenamedDirect?.tool, "read");
  assert.equal(fromRenamedDirect?.summary, "Read a.ts");

  const fromRenamedLazy = extractBridgedToolSummary(
    {
      name: "call_mcp_tool",
      args: {
        ServerName: `acp_${serverName}`,
        ToolName: "pi__read",
        Arguments: { path: "a.ts" },
        toolSummary: "Read a.ts via lazy call",
      },
    },
    serverName,
  );
  assert.equal(fromRenamedLazy?.tool, "read");
  assert.equal(fromRenamedLazy?.summary, "Read a.ts via lazy call");
});

test("agy 1.5.26: UPSTREAM_STREAM_WAIT_WINDOW_MS restores 5m30s (330s) default while retaining 630s for 1.5.10-1.5.25", () => {
  assert.equal(UPSTREAM_STREAM_WAIT_WINDOW_MS, 330_000);
  assert.equal(LEGACY_UPSTREAM_STREAM_WAIT_WINDOW_MS, 630_000);
  assert.equal(resolveUpstreamStreamWaitWindowMs("1.5.26"), 330_000);
  assert.equal(resolveUpstreamStreamWaitWindowMs("1.5.25"), 630_000);
  assert.equal(resolveUpstreamStreamWaitWindowMs("1.5.10"), 630_000);
  assert.equal(resolveUpstreamStreamWaitWindowMs(undefined), 330_000);

  const tmpDir = mkdtempSync(path.join(tmpdir(), "agy-1526-window-"));
  try {
    const cid = "ba665661-fbda-4b54-949a-f2f892ba1526";
    const db = new DatabaseSync(path.join(tmpDir, `${cid}.db`));
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)");
    db.close();
    const logPath = path.join(tmpDir, "cli-20261208_100000.log");
    writeFileSync(
      logPath,
      `I1208 10:00:00.000000 100 conversation_manager.go:933] Sending user message to conversation ${cid} (items=1, media=0)\n`,
      "utf8",
    );

    let nowMs = new Date(2026, 11, 8, 10, 0, 1, 0).getTime();
    const tracker = new AgyThoughtTracker(undefined, tmpDir, {
      logDir: tmpDir,
      now: () => nowMs,
      upstreamStreamWaitWindowMs: resolveUpstreamStreamWaitWindowMs("1.5.26"),
    });
    tracker.sync(cid, () => {});
    assert.equal(tracker.isAwaitingUpstreamStream, true);
    nowMs = new Date(2026, 11, 8, 10, 5, 20, 0).getTime(); // +320s (< 330s)
    assert.equal(tracker.isAwaitingUpstreamStream, true);
    nowMs = new Date(2026, 11, 8, 10, 5, 35, 0).getTime(); // +335s (> 330s)
    assert.equal(tracker.isAwaitingUpstreamStream, false);
    tracker.close();
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("conversation restore: preserves agy conversation across same-provider antigravity model_change and still rejects cross-provider switches", () => {
  const sessionId = "sess-hoiphuc";
  const cwd = "/repo";
  const marker = {
    type: "custom",
    customType: AGY_CONVERSATION_STATE_ENTRY,
    data: {
      version: 1,
      kind: "conversation",
      sessionId,
      conversationId: "8ab421d0-172e-48e1-b21b-6e08ed432265",
      cwd,
      modelId: "gemini-4-carbon",
      toolMode: "pi",
      bridgeServer: "pi-oldbridge123",
      turns: 24,
      usage: { input_tokens: 100, output_tokens: 50 },
      contextTokens: 326_538,
    },
  };

  // Same-provider switch (Carbon -> Neon + thinking_level_change + system inventory msg) must restore!
  const sameProviderBranch = [
    { type: "message", message: { role: "user", content: "hi" } },
    marker,
    { type: "model_change", provider: "antigravity", modelId: "gemini-4-neon" },
    { type: "thinking_level_change", thinkingLevel: "xhigh" },
    { type: "message", message: { role: "system", content: "" } },
  ] as unknown as Parameters<typeof restorableAgyConversation>[0];

  assert.equal(
    restorableAgyConversation(sameProviderBranch, sessionId, cwd, "pi", "pi-newbridge456")
      ?.conversationId,
    "8ab421d0-172e-48e1-b21b-6e08ed432265",
  );
  assert.equal(
    forkableAgyConversation(sameProviderBranch, "forked-sess", cwd, "pi", "pi-newbridge456")
      ?.conversationId,
    "8ab421d0-172e-48e1-b21b-6e08ed432265",
  );

  // Cross-provider switch (antigravity -> kiro) or unknown provider must NOT restore.
  const crossProviderBranch = [
    marker,
    { type: "model_change", provider: "kiro", modelId: "claude-opus-5-5" },
  ] as unknown as Parameters<typeof restorableAgyConversation>[0];
  assert.equal(
    restorableAgyConversation(crossProviderBranch, sessionId, cwd, "pi", "pi-newbridge456"),
    undefined,
  );

  const missingProviderBranch = [
    marker,
    { type: "model_change", modelId: "unknown-model" },
  ] as unknown as Parameters<typeof restorableAgyConversation>[0];
  assert.equal(
    restorableAgyConversation(missingProviderBranch, sessionId, cwd, "pi", "pi-newbridge456"),
    undefined,
  );
});

test("conversation restore: preserves agy conversation across aborted/errored turns on /reload and triggers tip re-anchor", () => {
  const sessionId = "sess-job3";
  const cwd = "/repo";
  const cid = "907ab1f0-f474-41cc-9623-b23ea2ff4118";
  const marker = {
    type: "custom",
    customType: AGY_CONVERSATION_STATE_ENTRY,
    data: {
      version: 1,
      kind: "conversation",
      sessionId,
      conversationId: cid,
      cwd,
      modelId: "gemini-4-neon",
      toolMode: "pi",
      bridgeServer: "pi-oldbridge123",
      turns: 7,
      usage: { input_tokens: 3904, output_tokens: 2624 },
      contextTokens: 302_756,
    },
  };

  // Exact `job3` scenario: user sent "continue", hit Esc (`aborted`), then ran `/reload`.
  const abortedBranch = [
    { type: "message", message: { role: "user", content: "earlier" } },
    marker,
    { type: "message", message: { role: "user", content: "continue" } },
    {
      type: "message",
      message: { role: "assistant", provider: "antigravity", stopReason: "aborted", content: [] },
    },
  ] as unknown as Parameters<typeof restorableAgyConversation>[0];
  assert.equal(
    restorableAgyConversation(abortedBranch, sessionId, cwd, "pi", "pi-newbridge456")
      ?.conversationId,
    cid,
  );
  assert.equal(needsAgyStateReanchor(abortedBranch), true);
  assert.equal(needsAgyStateReanchor(abortedBranch, cid), true);
  assert.equal(needsAgyStateReanchor(abortedBranch, "00000000-0000-4000-8000-000000000000"), false);

  // Mid-tool aborted antigravity turn must also restore cleanly.
  const midToolAbortedBranch = [
    marker,
    { type: "message", message: { role: "user", content: "fix" } },
    {
      type: "message",
      message: { role: "assistant", provider: "antigravity", stopReason: "toolUse", content: [] },
    },
    { type: "message", message: { role: "toolResult", content: "ok" } },
    {
      type: "message",
      message: { role: "assistant", provider: "antigravity", stopReason: "aborted", content: [] },
    },
  ] as unknown as Parameters<typeof restorableAgyConversation>[0];
  assert.equal(
    restorableAgyConversation(midToolAbortedBranch, sessionId, cwd, "pi", "pi-newbridge456")
      ?.conversationId,
    cid,
  );

  // Errored antigravity turn (e.g. 503 No capacity) before /reload must also restore.
  const erroredBranch = [
    marker,
    { type: "message", message: { role: "user", content: "retry" } },
    {
      type: "message",
      message: { role: "assistant", provider: "antigravity", stopReason: "error", content: [] },
    },
  ] as unknown as Parameters<typeof restorableAgyConversation>[0];
  assert.equal(
    restorableAgyConversation(erroredBranch, sessionId, cwd, "pi", "pi-newbridge456")
      ?.conversationId,
    cid,
  );

  // Marker already at tip (only harmless thinking_level_change after it) does NOT need re-anchor.
  const cleanTipBranch = [
    marker,
    { type: "thinking_level_change", thinkingLevel: "high" },
  ] as unknown as Parameters<typeof restorableAgyConversation>[0];
  assert.equal(needsAgyStateReanchor(cleanTipBranch), false);

  // Negative cases: MUST STILL REJECT
  // 1. Dangling user message with no antigravity assistant entry
  const danglingUser = [
    marker,
    { type: "message", message: { role: "user", content: "never sent" } },
  ] as unknown as Parameters<typeof restorableAgyConversation>[0];
  assert.equal(
    restorableAgyConversation(danglingUser, sessionId, cwd, "pi", "pi-newbridge456"),
    undefined,
  );
  assert.equal(needsAgyStateReanchor(danglingUser, cid), false);

  // 2. Non-antigravity aborted/completed turn (e.g. Grok / xai-oauth)
  const otherProviderTurn = [
    marker,
    { type: "message", message: { role: "user", content: "ask grok" } },
    {
      type: "message",
      message: { role: "assistant", provider: "xai-oauth", stopReason: "aborted", content: [] },
    },
  ] as unknown as Parameters<typeof restorableAgyConversation>[0];
  assert.equal(
    restorableAgyConversation(otherProviderTurn, sessionId, cwd, "pi", "pi-newbridge456"),
    undefined,
  );
  assert.equal(needsAgyStateReanchor(otherProviderTurn, cid), false);

  // 3. Compaction followed by aborted turn must NOT resurrect pre-compaction conversation
  const compactedThenAborted = [
    marker,
    { type: "compaction", tokensBefore: 300_000, summary: "summary" },
    { type: "message", message: { role: "user", content: "after compact" } },
    {
      type: "message",
      message: { role: "assistant", provider: "antigravity", stopReason: "aborted", content: [] },
    },
  ] as unknown as Parameters<typeof restorableAgyConversation>[0];
  assert.equal(
    restorableAgyConversation(compactedThenAborted, sessionId, cwd, "pi", "pi-newbridge456"),
    undefined,
  );
  assert.equal(needsAgyStateReanchor(compactedThenAborted, cid), false);
});

test("/tree navigation: cancels hidden-metadata same-branch re-selection and restores un-diverged branch tips without stale rewind", () => {
  const sessionId = "sess-tree";
  const cwd = "/repo";
  const cidA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const cidB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

  const makeMarker = (
    id: string,
    parentId: string | null,
    conversationId: string,
    turns: number,
    contextTokens: number,
  ) => ({
    type: "custom",
    id,
    parentId,
    customType: AGY_CONVERSATION_STATE_ENTRY,
    data: {
      version: 1,
      kind: "conversation",
      sessionId,
      conversationId,
      cwd,
      modelId: "gemini-4-neon",
      toolMode: "pi",
      bridgeServer: "pi-oldbridge123",
      turns,
      usage: { input_tokens: 1000 * turns, output_tokens: 500 * turns },
      contextTokens,
    },
  });

  const makeReset = (id: string, parentId: string | null) => ({
    type: "custom",
    id,
    parentId,
    customType: AGY_CONVERSATION_STATE_ENTRY,
    data: { version: 1, kind: "reset", sessionId, cwd },
  });

  // 1. Same-branch tip re-selection via /tree (user selects last visible assistant message `a2`
  //    while `oldLeafId` is hidden `a4` marker after `a3` tool summaries).
  const a1 = { type: "message", id: "a1", parentId: null, message: { role: "user", content: "hi" } };
  const a2 = {
    type: "message",
    id: "a2",
    parentId: "a1",
    message: { role: "assistant", provider: "antigravity", stopReason: "stop", content: [] },
  };
  const a3 = {
    type: "custom",
    id: "a3",
    parentId: "a2",
    customType: "pi-agy-tool-summaries",
    data: {},
  };
  const a4 = makeMarker("a4", "a3", cidA, 1, 120_000);
  const a4Think = {
    type: "thinking_level_change",
    id: "a4t",
    parentId: "a4",
    thinkingLevel: "high",
  };

  assert.equal(
    isSameBranchTipTreeNavigation(
      {
        targetId: "a2",
        oldLeafId: "a4",
        commonAncestorId: "a2",
        entriesToSummarize: [a3, a4] as any,
        userWantsSummary: false,
      },
      a2 as any,
    ),
    true,
  );
  assert.equal(
    isSameBranchTipTreeNavigation(
      {
        targetId: "a2",
        oldLeafId: "a4t",
        commonAncestorId: "a2",
        entriesToSummarize: [a3, a4, a4Think] as any,
        userWantsSummary: false,
      },
      a2 as any,
    ),
    true,
  );
  // Must NOT cancel when summarizing, labeling, selecting user message, switching branches, or rewinding real turns.
  assert.equal(
    isSameBranchTipTreeNavigation(
      {
        targetId: "a2",
        oldLeafId: "a4",
        commonAncestorId: "a2",
        entriesToSummarize: [a3, a4] as any,
        userWantsSummary: true,
      },
      a2 as any,
    ),
    false,
  );
  assert.equal(
    isSameBranchTipTreeNavigation(
      {
        targetId: "a2",
        oldLeafId: "a4",
        commonAncestorId: "a2",
        entriesToSummarize: [a3, a4] as any,
        userWantsSummary: false,
        label: "saved",
      },
      a2 as any,
    ),
    false,
  );
  assert.equal(
    isSameBranchTipTreeNavigation(
      {
        targetId: "a1",
        oldLeafId: "a4",
        commonAncestorId: "a1",
        entriesToSummarize: [a2, a3, a4] as any,
        userWantsSummary: false,
      },
      a1 as any,
    ),
    false,
  );
  assert.equal(
    isSameBranchTipTreeNavigation(
      {
        targetId: "a2",
        oldLeafId: "b4",
        commonAncestorId: "a1",
        entriesToSummarize: [a3, a4] as any,
        userWantsSummary: false,
      },
      a2 as any,
    ),
    false,
  );
  // Non-agy tail (e.g. only thinking_level_change) stays untouched.
  assert.equal(
    isSameBranchTipTreeNavigation(
      {
        targetId: "a2",
        oldLeafId: "a4t",
        commonAncestorId: "a2",
        entriesToSummarize: [a4Think] as any,
        userWantsSummary: false,
      },
      a2 as any,
    ),
    false,
  );

  // 2. Switching between two distinct branch tips in /tree preserves each branch's agy conversation + context tokens.
  const bReset = makeReset("br", "a2");
  const b1 = { type: "message", id: "b1", parentId: "br", message: { role: "user", content: "alt" } };
  const b2 = {
    type: "message",
    id: "b2",
    parentId: "b1",
    message: { role: "assistant", provider: "antigravity", stopReason: "stop", content: [] },
  };
  const b3 = makeMarker("b3", "b2", cidB, 1, 80_000);
  const twoBranchTree = [a1, a2, a3, a4, bReset, b1, b2, b3] as any;

  // Selecting hidden marker `a4` directly restores cidA without re-anchor.
  const directTip = restorableTreeAgyConversation(
    twoBranchTree,
    [a1, a2, a3, a4] as any,
    sessionId,
    cwd,
    "pi",
    "pi-newbridge456",
  );
  assert.equal(directTip?.state.conversationId, cidA);
  assert.equal(directTip?.state.contextTokens, 120_000);
  assert.equal(directTip?.needsReanchor, false);

  // Selecting last visible assistant message `a2` (default /tree filter) restores cidA and requests tip re-anchor.
  const visibleTip = restorableTreeAgyConversation(
    twoBranchTree,
    [a1, a2] as any,
    sessionId,
    cwd,
    "pi",
    "pi-newbridge456",
  );
  assert.equal(visibleTip?.state.conversationId, cidA);
  assert.equal(visibleTip?.state.contextTokens, 120_000);
  assert.equal(visibleTip?.needsReanchor, true);

  // Jumping back to `a2` again AFTER a sibling re-anchor marker `a4dup` was appended onto `a2` still restores cidA.
  const a4Dup = makeMarker("a4dup", "a2", cidA, 1, 120_000);
  const reanchoredTree = [...twoBranchTree, a4Dup] as any;
  assert.equal(
    restorableTreeAgyConversation(
      reanchoredTree,
      [a1, a2] as any,
      sessionId,
      cwd,
      "pi",
      "pi-newbridge456",
    )?.state.conversationId,
    cidA,
  );

  // Selecting `a2` with a label appended onto `a2` still restores cidA.
  const aLabel = { type: "label", id: "albl", parentId: "a2", targetId: "a2", label: "keep" };
  assert.equal(
    restorableTreeAgyConversation(
      [...twoBranchTree, aLabel] as any,
      [a1, a2, aLabel] as any,
      sessionId,
      cwd,
      "pi",
      "pi-newbridge456",
    )?.state.conversationId,
    cidA,
  );

  // 3. CRITICAL SAFETY GUARDS: rewinding to an earlier turn of cidA MUST return undefined!
  const a5 = { type: "message", id: "a5", parentId: "a4", message: { role: "user", content: "turn 2" } };
  const a6 = {
    type: "message",
    id: "a6",
    parentId: "a5",
    message: { role: "assistant", provider: "antigravity", stopReason: "stop", content: [] },
  };
  const a7 = makeMarker("a7", "a6", cidA, 2, 210_000);
  const progressedTree = [a1, a2, a3, a4, a5, a6, a7] as any;

  // Selecting `a2` or `a4` when cidA has already progressed to turn 2 (`a7`) must NOT restore stale cidA.
  assert.equal(
    restorableTreeAgyConversation(
      progressedTree,
      [a1, a2] as any,
      sessionId,
      cwd,
      "pi",
      "pi-newbridge456",
    ),
    undefined,
  );
  assert.equal(
    restorableTreeAgyConversation(
      progressedTree,
      [a1, a2, a3, a4] as any,
      sessionId,
      cwd,
      "pi",
      "pi-newbridge456",
    ),
    undefined,
  );

  // Selecting `a4` when an un-anchored turn (`a5`, `a6Aborted`) ran after `a4` must NOT restore cidA.
  const a6Aborted = {
    type: "message",
    id: "a6a",
    parentId: "a5",
    message: { role: "assistant", provider: "antigravity", stopReason: "aborted", content: [] },
  };
  assert.equal(
    restorableTreeAgyConversation(
      [a1, a2, a3, a4, a5, a6Aborted] as any,
      [a1, a2, a3, a4] as any,
      sessionId,
      cwd,
      "pi",
      "pi-newbridge456",
    ),
    undefined,
  );

  // Selecting a branch ending with `reset` must NOT walk past reset to resurrect cidA.
  assert.equal(
    restorableTreeAgyConversation(
      twoBranchTree,
      [a1, a2, bReset] as any,
      sessionId,
      cwd,
      "pi",
      "pi-newbridge456",
    ),
    undefined,
  );
});

test("conversation titles: formatAgyConversationTitle, resolveAgyConversationSequence, and renameAgyConversationsForSessionFile number duplicate conversations cleanly", async () => {
  assert.equal(formatAgyConversationTitle("auto @hoiphuc", 1), "auto @hoiphuc");
  assert.equal(formatAgyConversationTitle("auto @hoiphuc", 2), "auto @hoiphuc (2)");
  assert.equal(formatAgyConversationTitle("auto @hoiphuc", 3), "auto @hoiphuc (3)");

  const sessionId = "sess-main";
  const c1 = "11111111-1111-4111-8111-111111111111";
  const c2 = "22222222-2222-4222-8222-222222222222";
  const c3 = "33333333-3333-4333-8333-333333333333";
  const parentConv = "99999999-9999-4999-8999-999999999999";

  const entries = [
    // Forked parent session's entry must be ignored for child sequence numbering.
    {
      type: "custom",
      customType: AGY_CONVERSATION_STATE_ENTRY,
      data: { version: 1, kind: "conversation", sessionId: "sess-parent", conversationId: parentConv },
    },
    {
      type: "custom",
      customType: AGY_CONVERSATION_STATE_ENTRY,
      data: { version: 1, kind: "conversation", sessionId, conversationId: c1 },
    },
    {
      type: "custom",
      customType: AGY_CONVERSATION_STATE_ENTRY,
      data: { version: 1, kind: "conversation", sessionId, conversationId: c1 },
    },
    {
      type: "custom",
      customType: AGY_CONVERSATION_STATE_ENTRY,
      data: { version: 1, kind: "conversation", sessionId, conversationId: c2 },
    },
  ];
  assert.equal(resolveAgyConversationSequence([], sessionId, c1), 1);
  assert.equal(resolveAgyConversationSequence(entries, sessionId, c1), 1);
  assert.equal(resolveAgyConversationSequence(entries, sessionId, c2), 2);
  // Brand-new conversationId not yet appended to entries gets next sequence (3).
  assert.equal(resolveAgyConversationSequence(entries, sessionId, c3), 3);

  // Verify renameAgyConversationsForSessionFile writes numbered titles to annotations + summaries DB.
  const fakeHome = mkdtempSync(path.join(tmpdir(), "agy-numbered-rename-"));
  try {
    const agyBase = path.join(fakeHome, ".gemini", "antigravity-cli");
    const annotationsDir = path.join(agyBase, "annotations");
    const convsDir = path.join(agyBase, "conversations");
    const sessionPath = path.join(fakeHome, "session.jsonl");
    const { mkdirSync, readFileSync } = await import("node:fs");
    mkdirSync(annotationsDir, { recursive: true });
    mkdirSync(convsDir, { recursive: true });

    for (const cid of [c1, c2, c3]) {
      writeFileSync(path.join(convsDir, `${cid}.db`), "");
      writeFileSync(path.join(annotationsDir, `${cid}.pbtxt`), `title:"old"\n`);
    }
    const summariesDb = new DatabaseSync(path.join(agyBase, "conversation_summaries.db"));
    summariesDb.exec(
      "CREATE TABLE conversation_summaries (cascade_id TEXT PRIMARY KEY, summary TEXT, updated_at INTEGER)",
    );
    for (const cid of [c1, c2, c3]) {
      summariesDb
        .prepare("INSERT INTO conversation_summaries (cascade_id, summary, updated_at) VALUES (?, ?, ?)")
        .run(cid, "old", 1);
    }
    summariesDb.close();

    writeFileSync(
      sessionPath,
      [
        JSON.stringify({ type: "session", id: sessionId }),
        ...entries.map((e) => JSON.stringify(e)),
        JSON.stringify({
          type: "custom",
          customType: AGY_CONVERSATION_STATE_ENTRY,
          data: { version: 1, kind: "conversation", sessionId, conversationId: c3 },
        }),
      ].join("\n") + "\n",
    );

    const renamed = await renameAgyConversationsForSessionFile(sessionPath, "auto @hoiphuc", fakeHome);
    assert.deepEqual(renamed, [c1, c2, c3]);
    assert.match(readFileSync(path.join(annotationsDir, `${c1}.pbtxt`), "utf8"), /title:"auto @hoiphuc"/);
    assert.match(readFileSync(path.join(annotationsDir, `${c2}.pbtxt`), "utf8"), /title:"auto @hoiphuc \(2\)"/);
    assert.match(readFileSync(path.join(annotationsDir, `${c3}.pbtxt`), "utf8"), /title:"auto @hoiphuc \(3\)"/);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("agy 1.5.26: deleteDisposableAgyConversation traverses conversation_parents and purges conversations_fts + conversation_parents", async () => {
  const fakeHome = mkdtempSync(path.join(tmpdir(), "agy-1526-delete-tables-"));
  try {
    const { mkdirSync } = await import("node:fs");
    const agyBase = path.join(fakeHome, ".gemini", "antigravity-cli");
    mkdirSync(path.join(agyBase, "conversations"), { recursive: true });
    mkdirSync(path.join(agyBase, "conversations_precompact"), { recursive: true });

    const rootCid = "aaaaaaaa-1111-4111-8111-111111111526";
    const childCid = "bbbbbbbb-2222-4222-8222-222222221526";
    const keepCid = "cccccccc-3333-4333-8333-333333331526";

    for (const cid of [rootCid, childCid, keepCid]) {
      writeFileSync(path.join(agyBase, "conversations", `${cid}.db`), "db");
      writeFileSync(path.join(agyBase, "conversations_precompact", `${cid}.db`), "pre");
    }

    const dbPath = path.join(agyBase, "conversation_summaries.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, title TEXT);
      CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL);
      CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED, title, searchable_text);
    `);
    for (const [cid, title] of [
      [rootCid, "Root"],
      [childCid, "Child"],
      [keepCid, "Keep"],
    ] as const) {
      db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?)").run(cid, null, title);
      db.prepare("INSERT INTO conversations_fts VALUES (?, ?, ?)").run(cid, title, `${title} text`);
    }
    db.prepare("INSERT INTO conversation_parents VALUES (?, ?)").run(childCid, rootCid);
    db.close();

    await deleteDisposableAgyConversation(rootCid, fakeHome);

    const checkDb = new DatabaseSync(dbPath, { readOnly: true });
    const summaries = (
      checkDb.prepare("SELECT conversation_id FROM conversation_summaries").all() as Array<{
        conversation_id: string;
      }>
    ).map((r) => r.conversation_id);
    const ftsRows = (
      checkDb.prepare("SELECT conversation_id FROM conversations_fts").all() as Array<{
        conversation_id: string;
      }>
    ).map((r) => r.conversation_id);
    const parentRows = checkDb.prepare("SELECT conversation_id FROM conversation_parents").all();
    checkDb.close();

    assert.deepEqual(summaries, [keepCid]);
    assert.deepEqual(ftsRows, [keepCid]);
    assert.deepEqual(parentRows, []);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("conversation titles: unnamed Pi sessions derive clean fallback title and never clobber real native titles", async () => {
  // 1. Strip image markdown references, unwrap synthetic wrappers, skip empty/synthetic messages
  const entries = [
    {
      type: "message",
      message: {
        role: "user",
        content: [{ type: "image", data: "abc", mimeType: "image/png" }],
      },
    },
    {
      type: "message",
      message: {
        role: "user",
        content: "<session_instructions>\nrules only\n</session_instructions>",
      },
    },
    {
      type: "message",
      message: {
        role: "user",
        content: [
          {
            type: "text",
            text: "[[image1]](file:///Users/demo/Shottr%202026.png) ở trang /skill/5041 giúp mình gỡ bỏ phần hiển thị thừa\ndòng thứ hai",
          },
        ],
      },
    },
  ];
  assert.equal(
    deriveFallbackAgyConversationTitle(entries),
    "ở trang /skill/5041 giúp mình gỡ bỏ phần hiển thị thừa",
  );

  // Long first prompt gets truncated cleanly with ellipsis
  const longEntries = [
    {
      type: "message",
      message: {
        role: "user",
        content: "a".repeat(120),
      },
    },
  ];
  const truncated = deriveFallbackAgyConversationTitle(longEntries, 40)!;
  assert.ok(truncated.length <= 40);
  assert.ok(truncated.endsWith("..."));

  // Synthetic title classifier
  assert.equal(isSyntheticAgyTitle(undefined), true);
  assert.equal(isSyntheticAgyTitle(""), true);
  assert.equal(isSyntheticAgyTitle("<session_instructions>"), true);
  assert.equal(isSyntheticAgyTitle("<restored_session_context>"), true);
  assert.equal(isSyntheticAgyTitle("check marco"), false);

  // 2. shouldApplyFallbackAgyTitle: allow on missing/empty/synthetic, block on real pbtxt or real DB title
  const fakeHome = mkdtempSync(path.join(tmpdir(), "agy-fallback-title-"));
  try {
    const { mkdirSync } = await import("node:fs");
    const agyBase = path.join(fakeHome, ".gemini", "antigravity-cli");
    mkdirSync(path.join(agyBase, "annotations"), { recursive: true });

    const emptyCid = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
    const syntheticCid = "22222222-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
    const nativeAutoCid = "33333333-aaaa-4aaa-8aaa-aaaaaaaaaaa3";
    const f2RenamedCid = "44444444-aaaa-4aaa-8aaa-aaaaaaaaaaa4";

    const dbPath = path.join(agyBase, "conversation_summaries.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, raw_summary BLOB);
      CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED, title, searchable_text);
    `);
    db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, NULL)").run(emptyCid, "");
    db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, NULL)").run(
      syntheticCid,
      "<session_instructions>",
    );
    db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, NULL)").run(
      nativeAutoCid,
      "Fix Skill Display",
    );
    db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, NULL)").run(f2RenamedCid, "");
    db.prepare("INSERT INTO conversations_fts VALUES (?, ?, ?)").run(
      syntheticCid,
      "<session_instructions>",
      "body",
    );
    db.close();

    writeFileSync(
      path.join(agyBase, "annotations", `${f2RenamedCid}.pbtxt`),
      'title:"Custom F2 Name"\n',
      "utf8",
    );

    assert.equal(await shouldApplyFallbackAgyTitle(emptyCid, fakeHome), true);
    assert.equal(await shouldApplyFallbackAgyTitle(syntheticCid, fakeHome), true);
    assert.equal(await shouldApplyFallbackAgyTitle(nativeAutoCid, fakeHome), false);
    assert.equal(await shouldApplyFallbackAgyTitle(f2RenamedCid, fakeHome), false);

    // 3. syncAgyConversationTitle also replaces `<session_instructions>` in conversations_fts
    await syncAgyConversationTitle(syntheticCid, "Fix skill 5041", fakeHome);
    const checkDb = new DatabaseSync(dbPath, { readOnly: true });
    const ftsTitles = (
      checkDb
        .prepare("SELECT title FROM conversations_fts WHERE conversation_id = ?")
        .all(syntheticCid) as Array<{ title: string }>
    ).map((r) => r.title);
    checkDb.close();
    assert.deepEqual(ftsTitles, ["Fix skill 5041"]);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});
