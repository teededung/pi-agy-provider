import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  AGY_CONVERSATION_STATE_ENTRY,
  AGY_GOAL_STATE_ENTRY,
  restorableAgyConversation,
  restorableAgyGoalState,
} from "../lib/conversation-state.ts";
import {
  buildPiToolsTrajectoryMetadataFields,
  deleteAgyConversationsForSessionFile,
  deleteDisposableAgyConversation,
  detachAgyConversationBridgeMetadata,
  extractAgyConversationIdsFromSessionFile,
  readAgyConversationStepCount,
  renameAgyConversationsForSessionFile,
  sweepStalePiToolsConversations,
} from "../lib/conversation-metadata.ts";
import {
  checkAgyBinary,
  RECOMMENDED_AGY_VERSION,
  supportsAgyUpdateSteps,
} from "../lib/agy-diagnostics.ts";
import { reduceAgyStream, stripHallucinatedTurnSuffix } from "../lib/reducer.ts";
import {
  installModelSelectorSelectionPatch,
  installSessionSelectorDeletePatch,
  toProviderModel,
} from "../index.ts";
import { parseAgyUsageJson } from "../lib/usage.ts";
import { isAgyEditTool } from "../lib/diff.ts";
import { mapAgyToolToNative } from "../lib/native-tools.ts";
import {
  createPiToolsAgent,
  EAGER_PI_BRIDGE_TOOLS_CONFIG,
  ensureReadOnlyAgyAgent,
  getEagerPiBridgeToolsConfig,
  isSchemaReadOnlyAgyAgent,
  PI_NO_TOOLS_AGENT_NAME,
  PI_READ_ONLY_AGENT_NAME,
  PI_TOOLS_AGENT_NATIVE_TOOLS,
  piToolsAgentNativeTools,
} from "../lib/pi-tools-agent.ts";
import {
  AGY_CLAUDE_CONTEXT_LIMIT,
  AGY_EFFECTIVE_CONTEXT_LIMIT,
  AGY_GEMINI4_CONTEXT_LIMIT,
  computeSessionUsageSnapshot,
  parseAgyAutoCompactOverride,
  renderFooterLines,
  resolveAgyBranchContextTokens,
  resolveAgyEffectiveContextLimit,
  resolveBranchContextFootprint,
} from "../lib/footer.ts";
import {
  formatAgyCall,
  formatAgyStepsChecklistLines,
  parseAgyStepsArg,
} from "../lib/render.ts";
import { AgyAcpRpcError } from "../lib/agy-acp-client.ts";
import { isMissingConversationFailure } from "../src/runtime.ts";
import {
  formatAgySubagentsLivePreviewLines,
  readAgySubagentProgressLog,
  shouldInterceptSubagentSteerInput,
  syncAgySubagentRoster,
  trackAgySubagent,
  type AgySubagentEntry,
} from "../lib/subagents.ts";
import { readAgyToolMode, resolveAgyToolModeCommand } from "../lib/tool-mode.ts";
import {
  AGY_COMPACTION_ENTRY,
  boundCompactionSummaryFileLists,
  cleanAgyCheckpointSummary,
  scopeCompactionPreparationToAgyCheckpoint,
} from "../lib/agy-compaction.ts";
import {
  AgyThoughtTracker,
  extractCheckpointSummaryFromStepPayload,
  extractContextTokensFromStepPayload,
  parseGoDurationMs,
} from "../lib/agy-thoughts.ts";
import { AgyDriverSession } from "../lib/agy-driver.ts";
import {
  ALL_FALLBACK_MODELS,
  formatConsultCompactionWarning,
  getAgyConsultCompletions,
  mergeAgyModels,
  parseAgyModels,
  pricingForModel,
  resolveAgyConsultSpec,
  resolveAgyModelEffort,
} from "../lib/models.ts";
import { splitAgyModelEffort } from "../lib/agy-client.ts";
import {
  getSupportedThinkingLevels,
  type Api,
  type Model,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  boundSummarizationPrompt,
  contextHasPriorBoostActivity,
  contextHasPriorGrillActivity,
  contextHasPriorTeamworkActivity,
  extractTrailingBridgeToolResults,
  isBridgedMcpStep,
  isReadOnlyAsideSystemPrompt,
  latestUserPrompt,
  mapThinkingToEffort,
  mapUsage,
  piHistoryBootstrap,
  streamAntigravity,
  type AgySettledTurnOutcome,
} from "../src/provider.ts";
import {
  buildAgyRelayedInstructions,
  buildGoalContinuationPrompt,
  buildGrillMeContinuationPrompt,
  buildGrillMePrompt,
  decideGoalSettlement,
  formatGoalElapsed,
  GOAL_CANCELLED_MARKER,
  GOAL_COMPLETE_MARKER,
  GOAL_INITIAL_PROMPT,
  GRILL_COMPLETE_MARKER,
  GRILL_DEACTIVATED_PROMPT,
  inspectGoalResponseMarkers,
  inspectGrillResponseMarker,
  neutralizeAgyInterceptedSlashCommands,
  piSystemInstructionsPrompt,
  stripPiToolInventory,
} from "../lib/prompt.ts";
import { AgyPiBridge } from "../lib/bridge.ts";
import { AgyReplayStore } from "../lib/replay.ts";
import {
  AgyStallError,
  buildDriverAgyArgs,
  buildOneShotAgyArgs,
  extractAgyStderrSummary,
  READ_ONLY_AGY_SETTINGS_JSON,
} from "../lib/agy-client.ts";
import { AntigravityRuntime, createAntigravityRuntime } from "../src/runtime.ts";

test("tool mode defaults to pi and the startup flag overrides the environment", () => {
  assert.equal(readAgyToolMode(undefined, {}), "pi");
  assert.equal(readAgyToolMode(undefined, {}, "pi"), "pi");
  assert.equal(readAgyToolMode(undefined, { PI_ANTIGRAVITY_TOOLS: "native" }, "pi"), "native");
  assert.equal(readAgyToolMode("pi", { PI_ANTIGRAVITY_TOOLS: "native" }, "native"), "pi");
  assert.equal(readAgyToolMode(undefined, { PI_ANTIGRAVITY_TOOLS: "pi" }), "pi");
  assert.equal(readAgyToolMode("native", { PI_ANTIGRAVITY_TOOLS: "pi" }), "native");
  assert.equal(readAgyToolMode(" pi ", {}), "pi");
  for (const flag of ["", "unknown", true, 1]) {
    assert.throws(() => readAgyToolMode(flag, {}), /native.*pi/);
  }
});

test("slash command toggles or resolves explicit on/off/status without accepting invalid input", () => {
  assert.equal(resolveAgyToolModeCommand("", "native"), "pi");
  assert.equal(resolveAgyToolModeCommand("  ", "pi"), "native");
  for (const mode of ["native", "pi"] as const) {
    assert.equal(resolveAgyToolModeCommand("on", mode), "pi");
    assert.equal(resolveAgyToolModeCommand(" OFF ", mode), "native");
    assert.equal(resolveAgyToolModeCommand("status", mode), "status");
    assert.equal(resolveAgyToolModeCommand("on off", mode), undefined);
  }
});

test("Pi tool agent scopes MCP to its bridge and removes only its own configuration", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "agy-pi-tools-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "existing-agent.md"), "keep");
  const agent = createPiToolsAgent(root);
  const other = createPiToolsAgent(root);
  assert.notEqual(agent.name, other.name);
  assert.equal(agent.isPrepared(), false);
  const bridge = {
    serverName: "pi-bridge-123",
    url: "http://127.0.0.1:1234/mcp",
    token: "test-token",
  };
  await agent.prepare(bridge);
  assert.equal(agent.isPrepared(), true);
  const agentFile = path.join(root, agent.name, "agent.md");
  const agentMarkdown = await readFile(agentFile, "utf8");
  const definition = JSON.parse(agentMarkdown.split("---\n")[1]);
  assert.equal((PI_TOOLS_AGENT_NATIVE_TOOLS as readonly string[]).includes("read_file"), false);
  assert.equal(PI_TOOLS_AGENT_NATIVE_TOOLS.includes("view_file"), true);
  assert.equal(agentMarkdown.includes("read_file"), true);
  assert.equal(agentMarkdown.includes("view_file"), true);
  assert.deepEqual(definition.tools, [...PI_TOOLS_AGENT_NATIVE_TOOLS]);
  await agent.prepare(bridge, { includeUpdateSteps: true });
  const upgradedDef = JSON.parse((await readFile(agentFile, "utf8")).split("---\n")[1]);
  assert.deepEqual(upgradedDef.tools, [...PI_TOOLS_AGENT_NATIVE_TOOLS, "update_steps"]);
  await agent.prepare(bridge);
  assert.equal(EAGER_PI_BRIDGE_TOOLS_CONFIG.pi__web_search?.eager, true);
  assert.equal(EAGER_PI_BRIDGE_TOOLS_CONFIG.pi__fetch_content?.eager, true);
  assert.equal(EAGER_PI_BRIDGE_TOOLS_CONFIG.pi__grep?.eager, true);
  assert.equal(EAGER_PI_BRIDGE_TOOLS_CONFIG.pi__codemode?.eager, true);
  assert.equal(definition.mainAgent, true);
  assert.equal(definition.inheritCustomizations, false);
  assert.equal(definition.excludeDefaultComponents, true);
  assert.deepEqual(definition.mcpServers, [
    {
      name: bridge.serverName,
      url: bridge.url,
      serverUrl: bridge.url,
      headers: { "x-pi-bridge-token": bridge.token },
      tools: getEagerPiBridgeToolsConfig(),
    },
  ]);
  assert.equal(
    isBridgedMcpStep(
      { name: "call_mcp_tool", args: { ServerName: bridge.serverName, ToolName: "pi__read" } },
      bridge.serverName,
    ),
    true,
  );
  assert.equal(
    isBridgedMcpStep(
      { name: `mcp_${bridge.serverName}_pi__read`, args: { path: "/tmp/file" } },
      bridge.serverName,
    ),
    true,
  );
  assert.equal(
    isBridgedMcpStep(
      { name: "mcp_other-server_some_tool", args: {} },
      bridge.serverName,
    ),
    false,
  );
  if (process.platform !== "win32") {
    assert.equal((await stat(agentFile)).mode & 0o777, 0o600);
  }
  await agent.prepare({ ...bridge, url: "http://127.0.0.1:5678/mcp" });
  assert.match(await readFile(agentFile, "utf8"), /5678/);
  agent.removeSync();
  await agent.remove();
  assert.equal(agent.isPrepared(), false);
  assert.deepEqual(await readdir(root), ["existing-agent.md"]);
});

function pbField(fieldNumber: number, payload: string | Buffer): Buffer {
  const bytes = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  const tag = (fieldNumber << 3) | 2;
  const encodeVarint = (n: number): Buffer => {
    const out: number[] = [];
    let v = n >>> 0;
    while (v >= 0x80) {
      out.push((v & 0x7f) | 0x80);
      v >>>= 7;
    }
    out.push(v);
    return Buffer.from(out);
  };
  return Buffer.concat([encodeVarint(tag), encodeVarint(bytes.length), bytes]);
}

test("detachAgyConversationBridgeMetadata and sweepStalePiToolsConversations strip dead pi-tools agent and bridge workspace URIs", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "agy-meta-detach-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const baseDir = path.join(home, ".gemini", "antigravity-cli");
  await mkdir(path.join(baseDir, "conversations"), { recursive: true });
  await mkdir(path.join(baseDir, "cache"), { recursive: true });

  const cid = "b601fe33-2c2f-4f36-98d4-9a92d54f714b";
  const bridgeUri = "file:///tmp/nonexistent/.pi/agent/antigravity/bridges/f0c64fa8-ffcb-44b8-a4de-4a4a1777eea4";
  const projectUri = "file:///Users/test/repo/lani-web";
  const deadAgent = "pi-tools-99999999-8d849ac9-c732-4555-b139-2840083b7bf0";

  const trajectoryBlob = Buffer.concat([
    pbField(1, bridgeUri),
    pbField(1, projectUri),
    pbField(4, deadAgent),
    pbField(6, cid),
    pbField(7, bridgeUri),
    pbField(7, projectUri),
    pbField(10, `file:///Users/test/.gemini/config/agents/${deadAgent}/agent.md`),
  ]);

  const convDb = new DatabaseSync(path.join(baseDir, "conversations", `${cid}.db`));
  convDb.exec("CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB)");
  convDb.prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(trajectoryBlob);
  convDb.close();

  const summaryBlob = Buffer.concat([
    pbField(1, "migrate sveltekit 3"),
    pbField(9, bridgeUri),
    pbField(9, projectUri),
    pbField(17, trajectoryBlob),
  ]);
  const sumDb = new DatabaseSync(path.join(baseDir, "conversation_summaries.db"));
  sumDb.exec(
    "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, agent_name TEXT, workspace_uris TEXT, raw_summary BLOB)",
  );
  sumDb
    .prepare(
      "INSERT INTO conversation_summaries (conversation_id, agent_name, workspace_uris, raw_summary) VALUES (?, ?, ?, ?)",
    )
    .run(cid, deadAgent, JSON.stringify([bridgeUri, projectUri]), summaryBlob);
  sumDb.close();

  const metaJsonPath = path.join(baseDir, "cache", "conversation_metadata.json");
  await writeFile(
    metaJsonPath,
    JSON.stringify({
      conversations: {
        [cid]: {
          summary: {
            ID: cid,
            Title: "migrate sveltekit 3",
            AgentName: deadAgent,
            WorkspaceURIs: [bridgeUri, projectUri],
          },
        },
      },
    }),
  );

  assert.equal(sweepStalePiToolsConversations(home), 1);
  assert.equal(detachAgyConversationBridgeMetadata(cid, home), false);

  const checkConvDb = new DatabaseSync(path.join(baseDir, "conversations", `${cid}.db`), {
    readOnly: true,
  });
  const cleanedBlob = Buffer.from(
    (
      checkConvDb
        .prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'")
        .get() as { data: Uint8Array }
    ).data,
  );
  checkConvDb.close();
  assert.equal(cleanedBlob.includes("pi-tools-"), false);
  assert.equal(cleanedBlob.includes("/antigravity/bridges/"), false);
  assert.equal(cleanedBlob.includes(projectUri), true);

  const checkSumDb = new DatabaseSync(path.join(baseDir, "conversation_summaries.db"), {
    readOnly: true,
  });
  const sumRow = checkSumDb
    .prepare("SELECT agent_name, workspace_uris, raw_summary FROM conversation_summaries WHERE conversation_id = ?")
    .get(cid) as { agent_name: string; workspace_uris: string; raw_summary: Uint8Array };
  checkSumDb.close();
  assert.equal(sumRow.agent_name, "");
  assert.deepEqual(JSON.parse(sumRow.workspace_uris), [projectUri]);
  assert.equal(Buffer.from(sumRow.raw_summary).includes("pi-tools-"), false);
  assert.equal(Buffer.from(sumRow.raw_summary).includes("/antigravity/bridges/"), false);

  const cleanedJson = JSON.parse(await readFile(metaJsonPath, "utf8"));
  assert.equal(cleanedJson.conversations[cid].summary.AgentName, "");
  assert.deepEqual(cleanedJson.conversations[cid].summary.WorkspaceURIs, [projectUri]);

  // Live Pi PID conversation with a rotated/deleted bridge dir (e.g. after /reload)
  // must NOT be swept or touched while its ownerPid is still alive!
  const liveCid = "c712ff44-3d3e-421a-a25a-09e38c65f65c";
  const liveAgent = `pi-tools-${process.pid}-11111111-2222-3333-4444-555555555555`;
  const liveConvDb = new DatabaseSync(path.join(baseDir, "conversations", `${liveCid}.db`));
  liveConvDb.exec("CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB)");
  liveConvDb
    .prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)")
    .run(Buffer.concat([pbField(1, bridgeUri), pbField(4, liveAgent), pbField(6, liveCid)]));
  liveConvDb.close();

  const sumDb2 = new DatabaseSync(path.join(baseDir, "conversation_summaries.db"));
  sumDb2
    .prepare(
      "INSERT INTO conversation_summaries (conversation_id, agent_name, workspace_uris, raw_summary) VALUES (?, ?, ?, ?)",
    )
    .run(liveCid, liveAgent, JSON.stringify([bridgeUri, projectUri]), summaryBlob);
  sumDb2.close();

  assert.equal(
    sweepStalePiToolsConversations(home, process.pid),
    0,
    "must not sweep conversation owned by a live Pi PID even after bridge directory rotation",
  );
});

test("formatAgySubagentsLivePreviewLines renders multi-line stack for running /teamwork and /boost subagents", async (t) => {
  const brainDir = await mkdtemp(path.join(tmpdir(), "pi-agy-subagents-preview-"));
  t.after(() => rm(brainDir, { recursive: true, force: true }));

  const parentCid = "4103eeef-1a66-4109-a152-81ae20e913f6";
  const rootCid = "6c181934-1ede-42ae-8aa0-e05325b687ba";
  const orchCid = "7d95d907-757c-4fc3-b421-379835d6c306";
  const explorerCid = "8e06e018-868d-4ad4-c532-480946e7d417";

  await mkdir(path.join(brainDir, parentCid, ".system_generated", "subagents"), { recursive: true });
  await mkdir(path.join(brainDir, rootCid, ".system_generated", "subagents"), { recursive: true });
  await mkdir(path.join(brainDir, rootCid, ".system_generated", "logs"), { recursive: true });
  await mkdir(path.join(brainDir, orchCid, ".system_generated", "subagents"), { recursive: true });
  await mkdir(path.join(brainDir, orchCid, ".system_generated", "logs"), { recursive: true });
  await mkdir(path.join(brainDir, explorerCid, ".system_generated", "logs"), { recursive: true });

  await writeFile(
    path.join(brainDir, parentCid, ".system_generated", "subagents", `${rootCid}.json`),
    JSON.stringify({
      conversationId: rootCid,
      subagentDescriptor: {
        typeName: "teamwork_preview",
        role: "Sveltekit 3 & Auth/Launcher Audit Team",
      },
      state: "SUBAGENT_STATE_ALIVE",
      spawnStepIndex: 12,
    }),
  );
  await writeFile(
    path.join(brainDir, rootCid, ".system_generated", "logs", "transcript.jsonl"),
    `${JSON.stringify({
      step_index: 5,
      created_at: "2026-10-23T08:00:00Z",
      tool_calls: [{ name: "invoke_subagent", args: { toolSummary: "Check orchestrator progress" } }],
    })}\n`,
  );

  await writeFile(
    path.join(brainDir, rootCid, ".system_generated", "subagents", `${orchCid}.json`),
    JSON.stringify({
      conversationId: orchCid,
      subagentDescriptor: {
        typeName: "teamwork_preview_orchestrator",
        role: "Project Orchestrator",
      },
      state: "SUBAGENT_STATE_ALIVE",
      spawnStepIndex: 10,
    }),
  );
  await writeFile(
    path.join(brainDir, orchCid, ".system_generated", "logs", "transcript.jsonl"),
    `${JSON.stringify({
      step_index: 3,
      created_at: "2026-10-23T08:01:00Z",
    })}\n`,
  );

  await writeFile(
    path.join(brainDir, orchCid, ".system_generated", "subagents", `${explorerCid}.json`),
    JSON.stringify({
      conversationId: explorerCid,
      subagentDescriptor: {
        typeName: "teamwork_preview_explorer",
        role: "Remediation Explorer",
      },
      state: "SUBAGENT_STATE_ALIVE",
      spawnStepIndex: 14,
    }),
  );
  await writeFile(
    path.join(brainDir, explorerCid, ".system_generated", "logs", "transcript.jsonl"),
    `${JSON.stringify({
      step_index: 7,
      created_at: "2026-10-23T09:30:00Z",
      tool_calls: [{ name: "run_command", args: { CommandLine: "bun run check" } }],
    })}\n`,
  );

  const roster = new Map<string, AgySubagentEntry>();
  trackAgySubagent(
    roster,
    {
      type: "tool_start",
      stepId: 12,
      name: "invoke_subagent",
      args: { TypeName: "teamwork_preview", Role: "Sveltekit 3 & Auth/Launcher Audit Team" },
    },
    Date.parse("2026-10-23T08:00:00Z"),
  );
  await syncAgySubagentRoster(roster, parentCid, brainDir);

  const now = Date.parse("2026-10-23T09:42:19Z");
  const lines = formatAgySubagentsLivePreviewLines(roster, now);
  assert.deepEqual(lines, [
    "• Agent(teamwork_preview_explorer: Remediation Explorer) bun run check • 12m19s",
    "• Agent(teamwork_preview_orchestrator: Project Orchestrator) Working • 1h41m",
    "• Agent(teamwork_preview: Sveltekit 3 & Auth/Launcher Audit Team) Check orchestrator progress • 1h42m",
  ]);
});

test("contextHasPriorTeamworkActivity and contextHasPriorBoostActivity ignore non-subagent mentions and separate modes", () => {
  const codeEditAndQuestion = [
    {
      role: "user",
      content: "how does teamwork_preview work with prompt_draft.md?",
    },
    {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          name: "edit",
          arguments: { path: "lib/prompt.ts", newText: "teamwork_preview prompt_draft.md" },
        },
      ],
    },
  ] as unknown as Parameters<typeof contextHasPriorTeamworkActivity>[0];

  assert.equal(contextHasPriorTeamworkActivity(codeEditAndQuestion), false);
  assert.equal(contextHasPriorBoostActivity(codeEditAndQuestion), false);

  const teamworkInvoke = [
    {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          name: "antigravity",
          arguments: {
            tool: "invoke_subagent",
            input: { TypeName: "teamwork_preview", Prompt: "Build it" },
          },
        },
      ],
    },
  ] as unknown as Parameters<typeof contextHasPriorTeamworkActivity>[0];

  assert.equal(contextHasPriorTeamworkActivity(teamworkInvoke), true);
  assert.equal(contextHasPriorBoostActivity(teamworkInvoke), false);

  const boostInvoke = [
    {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          name: "invoke_subagent",
          arguments: { TypeName: "implementer", Prompt: "Fix bug" },
        },
      ],
    },
  ] as unknown as Parameters<typeof contextHasPriorTeamworkActivity>[0];

  assert.equal(contextHasPriorTeamworkActivity(boostInvoke), false);
  assert.equal(contextHasPriorBoostActivity(boostInvoke), true);
});

test("read_file, edit_file, and write_file render with Pi native read:start-end warning range and edit/write labels", () => {
  const mockTheme = {
    fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
    bold: (text: string) => `<b>${text}</b>`,
  } as unknown as Parameters<typeof formatAgyCall>[2];

  assert.equal(
    formatAgyCall(
      "read_file",
      { EndLine: 490, Path: "/tmp/runtime.ts", StartLine: 390 },
      mockTheme,
    ),
    "<toolTitle><b>read</b></toolTitle> <accent>/tmp/runtime.ts</accent><warning>:390-490</warning>",
  );
  assert.equal(
    formatAgyCall("edit_file", { Path: "/tmp/runtime.ts", Target: "a", Replacement: "b" }, mockTheme),
    "<toolTitle><b>edit</b></toolTitle> <accent>/tmp/runtime.ts</accent>",
  );
  assert.equal(
    formatAgyCall("write_file", { Path: "/tmp/runtime.ts", Content: "abc" }, mockTheme),
    "<toolTitle><b>write</b></toolTitle> <accent>/tmp/runtime.ts</accent>",
  );
  assert.deepEqual(
    mapAgyToolToNative("read_file", { EndLine: 490, Path: "/tmp/runtime.ts", StartLine: 390 }),
    {
      tool: "read",
      args: { path: "/tmp/runtime.ts", offset: 390, limit: 101 },
    },
  );
  assert.equal(isAgyEditTool("edit_file"), true);
  assert.equal(isAgyEditTool("write_file"), true);
});

test("AntigravityRuntime keeps the same conversationId and attaches/detaches pi-tools metadata when switching between pi-tools custom agent and Boost/Teamwork default agent", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "pi-agy-switch-home-"));
  const prevHome = process.env.HOME;
  process.env.HOME = home;
  t.after(async () => {
    process.env.HOME = prevHome;
    await rm(home, { recursive: true, force: true });
  });

  const convDir = path.join(home, ".gemini", "antigravity-cli", "conversations");
  await mkdir(convDir, { recursive: true });
  const conv1 = "11111111-2222-4333-8444-555555555555";
  const convDbPath = path.join(convDir, `${conv1}.db`);

  const readHasPiTools = (): boolean => {
    const db = new DatabaseSync(convDbPath, { readOnly: true });
    try {
      const row = db
        .prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'")
        .get() as { data?: Uint8Array } | undefined;
      return row?.data ? Buffer.from(row.data).includes("pi-tools-test") : false;
    } finally {
      db.close();
    }
  };

  const seenRequests: Array<{
    conversationId?: string;
    agent?: string;
    prompt: string;
    hasPiToolsInDb: boolean;
  }> = [];

  const runtime = createAntigravityRuntime(async (request) => {
    const cid = request.conversationId ?? conv1;
    if (!request.conversationId) {
      const db = new DatabaseSync(convDbPath);
      db.exec("CREATE TABLE IF NOT EXISTS trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB)");
      const initialBlob = Buffer.concat([
        pbField(1, "file:///Users/test/repo/lani-web"),
        pbField(4, "pi-tools-test"),
        pbField(6, cid),
        pbField(10, "file:///Users/test/.agents/agents/pi-tools-test/agent.md"),
      ]);
      db.prepare("INSERT OR REPLACE INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(
        initialBlob,
      );
      db.close();
    }
    seenRequests.push({
      conversationId: request.conversationId,
      agent: request.agent,
      prompt: request.prompt,
      hasPiToolsInDb: readHasPiTools(),
    });
    request.onConversation?.(cid);
    request.onActivity?.({
      type: "result",
      status: "OK",
      conversationId: cid,
    });
    return {
      status: "OK",
      conversationId: cid,
      text: "done",
      steps: [],
      usage: { input_tokens: 10, output_tokens: 5 },
    };
  });

  try {
    const service = runtime.runSync(AntigravityRuntime);

    // Turn 1: normal pi-tools custom agent turn creates conv1
    const c1 = await runtime.runPromise(
      service.beginStreamTurn({
        prompt: "hello",
        modelId: "claude-opus-4-6-thinking",
        agent: "pi-tools-test",
      }),
    );
    while (!c1.isClosed() || c1.hasPending()) {
      await c1.next();
    }
    await runtime.runPromise(service.finishTurn);
    assert.equal(readHasPiTools(), false);

    // Turn 1b: continuing with the same pi-tools agent reuses conv1 and re-attaches metadata
    const c1b = await runtime.runPromise(
      service.beginStreamTurn({
        prompt: "follow up",
        historyBootstrap: "HIST_1B",
        modelId: "claude-opus-4-6-thinking",
        agent: "pi-tools-test",
      }),
    );
    while (!c1b.isClosed() || c1b.hasPending()) {
      await c1b.next();
    }
    await runtime.runPromise(service.finishTurn);
    assert.equal(readHasPiTools(), false);

    // Turn 2: /boost turn drops custom agent (agent: undefined) while keeping conv1
    const c2 = await runtime.runPromise(
      service.beginStreamTurn({
        prompt: "BOOST_PROMPT\n\ninvestigate auth",
        historyBootstrap: "HIST_BEFORE_BOOST",
        modelId: "claude-opus-4-6-thinking",
        agent: undefined,
      }),
    );
    // Re-attaching with identical prompt (simulating mid-turn tool step) returns the same controller
    const c2Reattached = await runtime.runPromise(
      service.beginStreamTurn({
        prompt: "BOOST_PROMPT\n\ninvestigate auth",
        historyBootstrap: "HIST_BEFORE_BOOST",
        modelId: "claude-opus-4-6-thinking",
        agent: undefined,
      }),
    );
    assert.equal(c2Reattached, c2);
    while (!c2.isClosed() || c2.hasPending()) {
      await c2.next();
    }
    await runtime.runPromise(service.finishTurn);
    assert.equal(readHasPiTools(), false);

    // Turn 3: next normal turn restores pi-tools custom agent on conv1 with metadata re-attached
    const c3 = await runtime.runPromise(
      service.beginStreamTurn({
        prompt: "back to normal",
        historyBootstrap: "HIST_AFTER_BOOST",
        modelId: "claude-opus-4-6-thinking",
        agent: "pi-tools-test",
      }),
    );
    while (!c3.isClosed() || c3.hasPending()) {
      await c3.next();
    }
    await runtime.runPromise(service.finishTurn);
    assert.equal(readHasPiTools(), false);

    assert.equal(seenRequests.length, 4);
    assert.equal(seenRequests[0].conversationId, undefined);
    assert.equal(seenRequests[0].agent, "pi-tools-test");
    assert.equal(seenRequests[0].hasPiToolsInDb, true);

    assert.equal(seenRequests[1].conversationId, conv1);
    assert.equal(seenRequests[1].agent, "pi-tools-test");
    assert.equal(seenRequests[1].prompt.includes("HIST_1B"), false);
    assert.equal(seenRequests[1].hasPiToolsInDb, true);

    assert.equal(seenRequests[2].conversationId, conv1);
    assert.equal(seenRequests[2].agent, undefined);
    assert.equal(seenRequests[2].prompt.includes("HIST_BEFORE_BOOST"), false);
    assert.equal(seenRequests[2].hasPiToolsInDb, false);

    assert.equal(seenRequests[3].conversationId, conv1);
    assert.equal(seenRequests[3].agent, "pi-tools-test");
    assert.equal(seenRequests[3].prompt.includes("HIST_AFTER_BOOST"), false);
    assert.equal(seenRequests[3].hasPiToolsInDb, true);
  } finally {
    await runtime.dispose();
  }
});

test("shouldInterceptSubagentSteerInput routes interactive Enter steer to /btw only during active Boost/Teamwork/subagent turns", () => {
  const base = {
    source: "interactive",
    streamingBehavior: "steer",
    text: "  what does this helper do?  ",
    hasImages: false,
    provider: "antigravity",
    agyAgentActive: true,
    isBoostActive: true,
    isTeamworkActive: false,
    subagentSpawnedThisTurn: false,
  };

  assert.equal(shouldInterceptSubagentSteerInput(base), "what does this helper do?");
  assert.equal(
    shouldInterceptSubagentSteerInput({
      ...base,
      isBoostActive: false,
      isTeamworkActive: true,
    }),
    "what does this helper do?",
  );
  assert.equal(
    shouldInterceptSubagentSteerInput({
      ...base,
      isBoostActive: false,
      subagentSpawnedThisTurn: true,
    }),
    "what does this helper do?",
  );
  assert.equal(
    shouldInterceptSubagentSteerInput({
      ...base,
      isBoostActive: false,
      isSwarmActive: true,
    }),
    "what does this helper do?",
  );

  // Alt+Enter follow-up still queues for the main session
  assert.equal(
    shouldInterceptSubagentSteerInput({ ...base, streamingBehavior: "followUp" }),
    undefined,
  );
  // Idle submission (streamingBehavior undefined) goes to main session
  assert.equal(
    shouldInterceptSubagentSteerInput({ ...base, streamingBehavior: undefined }),
    undefined,
  );
  // Ordinary non-Boost/non-Teamwork/non-subagent turns keep normal steer behavior
  assert.equal(
    shouldInterceptSubagentSteerInput({ ...base, isBoostActive: false }),
    undefined,
  );
  // Slash commands, bash commands, images, and non-interactive inputs are never intercepted
  assert.equal(
    shouldInterceptSubagentSteerInput({ ...base, text: "/agy-subagents" }),
    undefined,
  );
  assert.equal(
    shouldInterceptSubagentSteerInput({ ...base, text: "!git status" }),
    undefined,
  );
  assert.equal(
    shouldInterceptSubagentSteerInput({ ...base, hasImages: true }),
    undefined,
  );
  assert.equal(
    shouldInterceptSubagentSteerInput({ ...base, source: "extension" }),
    undefined,
  );
});

test("installSessionSelectorDeletePatch and deleteAgyConversationsForSessionFile delete linked agy conversations on /resume Ctrl+D", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "pi-agy-resume-del-"));
  t.after(async () => {
    await rm(home, { recursive: true, force: true });
  });

  const cid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const agyBase = path.join(home, ".gemini", "antigravity-cli");
  await mkdir(path.join(agyBase, "conversations"), { recursive: true });
  await mkdir(path.join(agyBase, "annotations"), { recursive: true });
  await mkdir(path.join(agyBase, "presence"), { recursive: true });
  await mkdir(path.join(agyBase, "implicit"), { recursive: true });
  await mkdir(path.join(agyBase, "brain", cid), { recursive: true });
  await mkdir(path.join(agyBase, "cache"), { recursive: true });

  await writeFile(path.join(agyBase, "conversations", `${cid}.db`), "db");
  await writeFile(path.join(agyBase, "annotations", `${cid}.pbtxt`), 'title:"test"');
  await writeFile(path.join(agyBase, "presence", `${cid}.lock`), "lock");
  await writeFile(path.join(agyBase, "implicit", `${cid}.pb`), "pb");
  await writeFile(path.join(agyBase, "brain", cid, "task.md"), "task");
  await writeFile(
    path.join(agyBase, "cache", "conversation_metadata.json"),
    JSON.stringify({ conversations: { [cid]: { summary: { Title: "test" } } } }),
  );

  const summariesDbPath = path.join(agyBase, "conversation_summaries.db");
  const db = new DatabaseSync(summariesDbPath);
  db.exec(
    "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, raw_summary BLOB)",
  );
  db.prepare(
    "INSERT INTO conversation_summaries (conversation_id, title, raw_summary) VALUES (?, ?, ?)",
  ).run(cid, "test", null);
  db.close();

  const sessionPath = path.join(home, "session.jsonl");
  await writeFile(
    sessionPath,
    `${JSON.stringify({
      type: "custom",
      customType: "pi-agy-conversation-state",
      data: { version: 1, kind: "conversation", conversationId: cid },
    })}\n`,
  );

  assert.deepEqual(extractAgyConversationIdsFromSessionFile(sessionPath), [cid]);

  // Forked session inheriting parent's custom entry with parent's sessionId must not extract parent's conversationId
  const forkedSessionPath = path.join(home, "forked-session.jsonl");
  const parentCid = "99999999-9999-4999-8999-999999999999";
  await writeFile(
    forkedSessionPath,
    [
      JSON.stringify({ type: "session", version: 3, id: "forked-session-id", parentSession: sessionPath }),
      JSON.stringify({
        type: "custom",
        customType: "pi-agy-conversation-state",
        data: { sessionId: "parent-session-id", conversationId: parentCid },
      }),
    ].join("\n"),
    "utf8",
  );
  assert.deepEqual(extractAgyConversationIdsFromSessionFile(forkedSessionPath), []);

  // Once the forked session creates its own conversation entry, only the forked session's conversationId is extracted
  const forkedCid = "88888888-8888-4888-8888-888888888888";
  await writeFile(
    forkedSessionPath,
    [
      JSON.stringify({ type: "session", version: 3, id: "forked-session-id", parentSession: sessionPath }),
      JSON.stringify({
        type: "custom",
        customType: "pi-agy-conversation-state",
        data: { sessionId: "parent-session-id", conversationId: parentCid },
      }),
      JSON.stringify({
        type: "custom",
        customType: "pi-agy-conversation-state",
        data: { sessionId: "forked-session-id", conversationId: forkedCid },
      }),
    ].join("\n"),
    "utf8",
  );
  assert.deepEqual(extractAgyConversationIdsFromSessionFile(forkedSessionPath), [forkedCid]);

  const eventsOrder: string[] = [];
  class FakeSessionSelector {
    sessionList = {
      onDeleteSession: async (targetPath: string) => {
        eventsOrder.push(`pi-delete:${targetPath}`);
        await rm(targetPath, { force: true });
      },
    };
    renameSession = async (targetPath: string, nextName: string) => {
      eventsOrder.push(`pi-rename:${targetPath}:${nextName}`);
    };
    handleInput(_data: string): void {}
    cancelLoads(): void {}
  }

  installSessionSelectorDeletePatch(
    FakeSessionSelector,
    async (targetPath) => {
      eventsOrder.push(`agy-delete:${targetPath}`);
      await deleteAgyConversationsForSessionFile(targetPath, home);
    },
    async (targetPath, nextName) => {
      eventsOrder.push(`agy-rename:${targetPath}:${nextName}`);
      await renameAgyConversationsForSessionFile(targetPath, nextName, home);
    },
  );

  const selector = new FakeSessionSelector();
  selector.handleInput("\x12");
  await selector.renameSession(sessionPath, "Renamed From Resume");

  assert.deepEqual(eventsOrder, [
    `pi-rename:${sessionPath}:Renamed From Resume`,
    `agy-rename:${sessionPath}:Renamed From Resume`,
  ]);
  const renamedPbtxt = await readFile(path.join(agyBase, "annotations", `${cid}.pbtxt`), "utf8");
  assert.match(renamedPbtxt, /title:"Renamed From Resume"/);
  const renamedDb = new DatabaseSync(summariesDbPath, { readOnly: true });
  const renamedRow = renamedDb
    .prepare("SELECT title FROM conversation_summaries WHERE conversation_id = ?")
    .get(cid) as { title: string };
  renamedDb.close();
  assert.equal(renamedRow.title, "Renamed From Resume");
  const renamedMetaJson = JSON.parse(
    await readFile(path.join(agyBase, "cache", "conversation_metadata.json"), "utf8"),
  ) as { conversations: Record<string, { summary?: { Title?: string } }> };
  assert.equal(renamedMetaJson.conversations[cid]?.summary?.Title, "Renamed From Resume");

  eventsOrder.length = 0;
  selector.handleInput("\x04");
  await selector.sessionList.onDeleteSession(sessionPath);

  assert.deepEqual(eventsOrder, [`agy-delete:${sessionPath}`, `pi-delete:${sessionPath}`]);
  await assert.rejects(stat(path.join(agyBase, "conversations", `${cid}.db`)));
  await assert.rejects(stat(path.join(agyBase, "annotations", `${cid}.pbtxt`)));
  await assert.rejects(stat(path.join(agyBase, "presence", `${cid}.lock`)));
  await assert.rejects(stat(path.join(agyBase, "implicit", `${cid}.pb`)));
  await assert.rejects(stat(path.join(agyBase, "brain", cid)));

  const checkDb = new DatabaseSync(summariesDbPath, { readOnly: true });
  const remaining = checkDb
    .prepare("SELECT count(*) as c FROM conversation_summaries WHERE conversation_id = ?")
    .get(cid) as { c: number };
  checkDb.close();
  assert.equal(remaining.c, 0);

  const metaJson = JSON.parse(
    await readFile(path.join(agyBase, "cache", "conversation_metadata.json"), "utf8"),
  ) as { conversations: Record<string, unknown> };
  assert.equal(cid in metaJson.conversations, false);
});

test("installModelSelectorSelectionPatch preserves user selection when background model catalog refresh completes", () => {
  class FakeModelSelector {
    allModels = [
      { provider: "antigravity", id: "gemini-3-flash" },
      { provider: "antigravity", id: "claude-sonnet-4-6" },
      { provider: "antigravity", id: "claude-opus-4-6" },
    ];
    filteredModels = [...this.allModels];
    selectedIndex = 0;
    lastRenderedIndex = 0;

    constructor() {
      this.loadModelsFromSnapshot();
      this.updateList();
    }

    loadModelsFromSnapshot(): void {
      this.filteredModels = [...this.allModels];
      // Simulate Pi's built-in reset to currentModel (index 0)
      this.selectedIndex = 0;
    }

    filterModels(query: string): void {
      this.filteredModels = query
        ? this.allModels.filter((m) => m.id.includes(query))
        : [...this.allModels];
      // Simulate Pi's built-in reset when query is non-empty or clamped
      this.selectedIndex = query
        ? 0
        : Math.min(this.selectedIndex, Math.max(0, this.filteredModels.length - 1));
      this.updateList();
    }

    updateList(): void {
      this.lastRenderedIndex = this.selectedIndex;
    }
  }

  installModelSelectorSelectionPatch(FakeModelSelector);

  // 1. Browsing without search query: user moves down to index 2, then background refresh finishes
  const selector = new FakeModelSelector();
  assert.equal(selector.selectedIndex, 0);
  selector.selectedIndex = 2; // User moved cursor to claude-opus-4-6
  selector.loadModelsFromSnapshot();
  selector.filterModels("");
  assert.equal(selector.selectedIndex, 2);
  assert.equal(selector.lastRenderedIndex, 2);
  assert.equal(selector.filteredModels[selector.selectedIndex]?.id, "claude-opus-4-6");

  // 2. Browsing with search query: user filters "claude" and moves down to index 1, then refresh finishes
  selector.filterModels("claude");
  assert.equal(selector.selectedIndex, 0); // Typing a new query moves to top match
  selector.selectedIndex = 1; // User moves down to second "claude" model (claude-opus-4-6)
  selector.loadModelsFromSnapshot();
  selector.filterModels("claude");
  assert.equal(selector.selectedIndex, 1);
  assert.equal(selector.lastRenderedIndex, 1);
  assert.equal(selector.filteredModels[selector.selectedIndex]?.id, "claude-opus-4-6");
});

test("installModelSelectorSelectionPatch skips Pi 1.5.1+/1.6.0+ selectors with native preferredModel support", () => {
  class NativeModelSelector {
    allModels = [
      { provider: "antigravity", id: "gemini-3-flash" },
      { provider: "antigravity", id: "claude-sonnet-4-6" },
      { provider: "antigravity", id: "claude-opus-4-6" },
    ];
    filteredModels = [...this.allModels];
    selectedIndex = 0;
    updateListCalls = 0;

    loadModelsFromSnapshot(): void {
      this.filteredModels = [...this.allModels];
      this.selectedIndex = 0;
    }

    filterModels(query: string, preferredModel?: { provider: string; id: string }): void {
      this.filteredModels = query
        ? this.allModels.filter((m) => m.id.includes(query))
        : [...this.allModels];
      const preferredIndex = preferredModel
        ? this.filteredModels.findIndex(
            (m) => m.provider === preferredModel.provider && m.id === preferredModel.id,
          )
        : -1;
      this.selectedIndex = preferredIndex >= 0 ? preferredIndex : query ? 0 : this.selectedIndex;
      this.updateList();
    }

    updateList(): void {
      this.updateListCalls += 1;
    }
  }

  installModelSelectorSelectionPatch(NativeModelSelector);

  const selector = new NativeModelSelector();
  selector.loadModelsFromSnapshot();
  selector.filterModels("claude");
  selector.selectedIndex = 1; // claude-opus-4-6
  selector.updateListCalls = 0;

  // Simulate background refresh where the highlighted model disappears under an active query:
  // Pi 1.6.0 (#12245) resets highlight to top match (0) and updates the list only once.
  selector.allModels = [
    { provider: "antigravity", id: "gemini-3-flash" },
    { provider: "antigravity", id: "claude-sonnet-4-6" },
    { provider: "antigravity", id: "claude-haiku-4-5" },
  ];
  const preferred = selector.filteredModels[selector.selectedIndex];
  selector.loadModelsFromSnapshot();
  selector.filterModels("claude", preferred);
  assert.equal(selector.selectedIndex, 0);
  assert.equal(selector.updateListCalls, 1);
});

test("extractTrailingBridgeToolResults ignores all-aborted Esc placeholders from Pi 1.6.0 (#9986)", () => {
  const abortedOnly = extractTrailingBridgeToolResults(
    [
      { role: "user", content: "run two tools" },
      {
        role: "toolResult",
        toolCallId: "pi-bridge-1",
        toolName: "read",
        content: [{ type: "text", text: "Operation aborted" }],
        isError: true,
      },
      {
        role: "toolResult",
        toolCallId: "pi-bridge-2",
        toolName: "bash",
        content: [{ type: "text", text: "Operation aborted" }],
        isError: true,
      },
    ] as unknown as TranscriptContext["messages"],
    0,
  );
  assert.deepEqual(abortedOnly, []);

  // Mixed batch (at least one completed result + one aborted) is still preserved.
  const mixed = extractTrailingBridgeToolResults(
    [
      { role: "user", content: "run two tools" },
      {
        role: "toolResult",
        toolCallId: "pi-bridge-1",
        toolName: "read",
        content: [{ type: "text", text: "file contents" }],
        isError: false,
      },
      {
        role: "toolResult",
        toolCallId: "pi-bridge-2",
        toolName: "bash",
        content: [{ type: "text", text: "Operation aborted" }],
        isError: true,
      },
    ] as unknown as TranscriptContext["messages"],
    0,
  );
  assert.equal(mixed.length, 2);
  assert.equal(mixed[0]?.content, "file contents");
  assert.equal(mixed[1]?.isError, true);
});

test("checkAgyBinary not-found diagnostic includes OS-specific agy CLI install command and download URL", async () => {
  const missingWhich = async () => {
    throw Object.assign(new Error("not found"), { code: "ENOENT" });
  };
  const missingStat = async () => {
    throw Object.assign(new Error("not found"), { code: "ENOENT" });
  };
  const unixCheck = await checkAgyBinary({
    refresh: true,
    platform: "darwin",
    homeDir: "/nonexistent-home-pi-agy-test",
    env: { PATH: "" },
    whichOverride: missingWhich,
    statOverride: missingStat,
  });
  assert.equal(unixCheck.ok, false);
  assert.equal(unixCheck.category, "not-found");
  assert.match(unixCheck.message, /curl -fsSL https:\/\/antigravity\.google\/cli\/install\.sh \| bash/);
  assert.match(unixCheck.message, /https:\/\/antigravity\.google\/download/);

  const winCheck = await checkAgyBinary({
    refresh: true,
    platform: "win32",
    homeDir: "C:\\nonexistent-home-pi-agy-test",
    env: { PATH: "" },
    whichOverride: missingWhich,
    statOverride: missingStat,
  });
  assert.equal(winCheck.ok, false);
  assert.equal(winCheck.category, "not-found");
  assert.match(winCheck.message, /irm https:\/\/antigravity\.google\/cli\/install\.ps1 \| iex/);
  assert.match(winCheck.message, /https:\/\/antigravity\.google\/download/);
});

test("agy 1.5.15–1.5.16 alignment: AGY_CLI_AUTO_COMPACT_OVERRIDE, ACP -32002, Neon/Orchestrator limits & pricing, and update_steps checklist", () => {
  // 1. AGY_CLI_AUTO_COMPACT_OVERRIDE parsing (absolute, K/M shorthand, % of context window)
  assert.equal(parseAgyAutoCompactOverride("700000", 1_000_000), 700_000);
  assert.equal(parseAgyAutoCompactOverride("800K", 1_000_000), 800_000);
  assert.equal(parseAgyAutoCompactOverride("0.5M", 1_000_000), 500_000);
  assert.equal(parseAgyAutoCompactOverride("80%", 1_000_000), 800_000);
  assert.equal(parseAgyAutoCompactOverride("2M", 1_000_000), 1_000_000);
  assert.equal(parseAgyAutoCompactOverride("120%", 1_000_000), undefined);
  assert.equal(parseAgyAutoCompactOverride("invalid", 1_000_000), undefined);

  assert.equal(resolveAgyEffectiveContextLimit("gemini-pro-orchestrator-neon", {}), 512_000);
  assert.equal(
    resolveAgyEffectiveContextLimit("gemini-4-neon", { AGY_CLI_AUTO_COMPACT_OVERRIDE: "800K" }),
    800_000,
  );
  assert.equal(
    resolveAgyEffectiveContextLimit("gemini-4-neon", { AGY_CLI_AUTO_COMPACT_OVERRIDE: "75%" }),
    750_000,
  );

  // 2. ACP -32002 missing-session error code detection regardless of message wording
  assert.equal(
    isMissingConversationFailure(new AgyAcpRpcError("session/resume", -32002, "Resource not found")),
    true,
  );
  assert.equal(
    isMissingConversationFailure(new AgyAcpRpcError("session/prompt", -32603, "Internal error")),
    false,
  );

  // 3. Gemini 4 Neon & Orchestrator pricing
  assert.deepEqual(pricingForModel("gemini-4-neon"), {
    input: 2,
    output: 10,
    cacheRead: 0.1,
    cacheWrite: 0,
  });
  assert.deepEqual(pricingForModel("gemini-pro-orchestrator-neon"), {
    input: 2,
    output: 10,
    cacheRead: 0.1,
    cacheWrite: 0,
  });

  // 4. update_steps card formatting + live 7-step windowed checklist that auto-hides when done
  const plainTheme = {
    fg: (_c: string, t: string) => t,
    bold: (t: string) => t,
  };
  const steps = parseAgyStepsArg({
    steps: [
      { title: "Step 1", status: "done" },
      { title: "Step 2", status: "done" },
      { title: "Step 3", status: "done" },
      { title: "Step 4", status: "done" },
      { title: "Step 5", status: "in_progress" },
      { title: "Step 6", status: "pending" },
      { title: "Step 7", status: "pending" },
      { title: "Step 8", status: "pending" },
      { title: "Step 9", status: "pending" },
    ],
  });
  assert.ok(steps && steps.length === 9);
  const callCard = formatAgyCall("update_steps", { steps }, plainTheme);
  assert.match(callCard, /update_steps 4\/9 done ▸ Step 5/);

  const checklist = formatAgyStepsChecklistLines(steps!, plainTheme, 7);
  assert.equal(checklist[0], "◆ 4/9 steps");
  assert.ok(checklist.some((l) => l.includes("⋮ 1 earlier")));
  assert.ok(checklist.some((l) => l.includes("▸ Step 5")));
  assert.ok(checklist.some((l) => l.includes("⋮ 1 more")));

  // Auto-hides once all steps are done/skipped/failed
  const finishedChecklist = formatAgyStepsChecklistLines(
    [
      { title: "Step 1", status: "done" },
      { title: "Step 2", status: "skipped" },
    ],
    plainTheme,
  );
  assert.deepEqual(finishedChecklist, []);

  // 5. Version-gated update_steps enablement on pi-tools custom agent (agy >= 1.5.16 only)
  assert.equal(supportsAgyUpdateSteps(undefined), false);
  assert.equal(supportsAgyUpdateSteps("1.5.15"), false);
  assert.equal(supportsAgyUpdateSteps("1.5.16"), true);
  assert.equal(supportsAgyUpdateSteps("1.6.0"), true);
  assert.equal(piToolsAgentNativeTools(false).includes("update_steps"), false);
  assert.equal(piToolsAgentNativeTools(true).includes("update_steps"), true);
});

test("renderFooterLines renders 2-row footer with agy 300k context bar and filters redundant agy-context status", () => {
  const plainTheme = {
    fg: (_color: string, text: string) => text,
  };
  const branch = [
    {
      type: "message",
      message: {
        role: "assistant",
        provider: "antigravity",
        usage: { input: 2_000, output: 500, cacheRead: 226_000, cost: { total: 11.138 } },
      },
    },
    // Multi-step final delta with cacheRead subtracted to 0 must not overwrite the 228k footprint.
    {
      type: "message",
      message: {
        role: "assistant",
        provider: "antigravity",
        usage: { input: 1_500, output: 300, cacheRead: 0, cost: { total: 0.02 } },
      },
    },
  ];
  const agyTokens = resolveAgyBranchContextTokens(branch);
  assert.equal(agyTokens, 228_000);
  assert.equal(AGY_EFFECTIVE_CONTEXT_LIMIT, 300_000);

  const snapshot = computeSessionUsageSnapshot(branch);
  const statuses = new Map<string, string>([
    ["0-tps", "[42.0 tok/s]"],
    ["agy-context", "agy context ~228k"],
    ["antigravity", "pi-tools:on"],
    ["ponytail", "○ 🐴 ponytail: 🌱 LITE"],
  ]);

  const lines = renderFooterLines({
    width: 120,
    cwd: "/Users/rongmauhong/Documents/Repo/ragnarok",
    home: "/Users/rongmauhong",
    gitBranch: "main",
    sessionName: "pi-agy",
    provider: "antigravity",
    modelId: "gemini-4-argon",
    reasoning: true,
    thinkingLevel: "medium",
    availableProviderCount: 2,
    agyContextTokens: agyTokens,
    usageTotals: snapshot.usageTotals,
    latestCacheHitRate: 98.7,
    extensionStatuses: statuses,
    theme: plainTheme,
  });

  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /~\/Documents\/Repo\/ragnarok \(⎇ main\) • pi-agy/);
  assert.match(lines[0]!, /\(antigravity\) gemini-4-argon • medium$/);
  assert.match(lines[1]!, /^\[█+░+\] ~228k\/512k \(45%\) │ ↑3\.5k ↓800 R226k CH98\.7% \$11\.16/);
  assert.match(lines[1]!, /\[42\.0 tok\/s\] pi-tools:on ○ 🐴 ponytail: 🌱 LITE$/);
  assert.equal(lines[1]!.includes("agy context"), false);

  // Prefix symbols (↑, ↓, R, W, CH) use distinct theme colors from their numeric values.
  const taggedTheme = {
    fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
  };
  const coloredLines = renderFooterLines({
    width: 400,
    cwd: "/Users/rongmauhong/Documents/Repo/ragnarok",
    home: "/Users/rongmauhong",
    gitBranch: "main",
    sessionName: "weather",
    provider: "antigravity",
    modelId: "gemini-4-neon",
    agySteps: 543,
    agyContextTokens: 252_000,
    usageTotals: { input: 1_400_000, output: 85_000, cacheRead: 13_000_000, cacheWrite: 12_000, cost: 3.999 },
    latestCacheHitRate: 99.1,
    theme: taggedTheme,
  });
  assert.ok(coloredLines[0]!.includes("<muted>weather</muted><dim> • 543 steps</dim>"));
  assert.ok(coloredLines[1]!.includes("<mdLink>↑</mdLink><muted>1.4M</muted>"));
  assert.ok(coloredLines[1]!.includes("<warning>↓</warning><muted>85k</muted>"));
  assert.ok(coloredLines[1]!.includes("<syntaxVariable>R</syntaxVariable><muted>13M</muted>"));
  assert.ok(coloredLines[1]!.includes("<warning>W</warning><muted>12k</muted>"));
  assert.ok(coloredLines[1]!.includes("<accent>CH</accent><muted>99.1%</muted>"));

  const singleStepLines = renderFooterLines({
    width: 120,
    cwd: "/Users/rongmauhong/Documents/Repo/ragnarok",
    home: "/Users/rongmauhong",
    provider: "antigravity",
    modelId: "gemini-4-neon",
    agySteps: 1,
    usageTotals: snapshot.usageTotals,
    theme: plainTheme,
  });
  assert.ok(singleStepLines[0]!.includes("• 1 step"));
  const nonAgyStepLines = renderFooterLines({
    width: 120,
    cwd: "/Users/rongmauhong/Documents/Repo/ragnarok",
    home: "/Users/rongmauhong",
    provider: "kiro",
    modelId: "claude-opus-5-5",
    agySteps: 543,
    usageTotals: snapshot.usageTotals,
    theme: plainTheme,
  });
  assert.equal(nonAgyStepLines[0]!.includes("steps"), false);

  // Antigravity Gemini 4 models use the doubled 512k ceiling, Claude 4.6/4.8/5.5 uses 1.0M,
  // and Gemini 3.x models remain on the 300k effective ceiling.
  assert.equal(AGY_GEMINI4_CONTEXT_LIMIT, 512_000);
  assert.equal(resolveAgyEffectiveContextLimit("gemini-4-argon"), AGY_GEMINI4_CONTEXT_LIMIT);
  assert.equal(resolveAgyEffectiveContextLimit("gemini-4-carbon"), AGY_GEMINI4_CONTEXT_LIMIT);
  assert.equal(resolveAgyEffectiveContextLimit("gemini-4-hydrogen-high"), AGY_GEMINI4_CONTEXT_LIMIT);
  assert.equal(resolveAgyEffectiveContextLimit("gemini-3.8-flash"), AGY_EFFECTIVE_CONTEXT_LIMIT);
  assert.equal(resolveAgyEffectiveContextLimit("claude-sonnet-5-5"), AGY_CLAUDE_CONTEXT_LIMIT);
  assert.equal(resolveAgyEffectiveContextLimit("claude-opus-5-5"), AGY_CLAUDE_CONTEXT_LIMIT);
  const agyClaudeLines = renderFooterLines({
    width: 120,
    cwd: "/Users/rongmauhong/Documents/Repo/ragnarok",
    home: "/Users/rongmauhong",
    gitBranch: "main",
    sessionName: "pi-agy",
    provider: "antigravity",
    modelId: "claude-opus-5-5",
    reasoning: true,
    thinkingLevel: "high",
    availableProviderCount: 2,
    agyContextTokens: agyTokens,
    modelContextWindow: 1_000_000,
    usageTotals: snapshot.usageTotals,
    latestCacheHitRate: 98.7,
    extensionStatuses: statuses,
    theme: plainTheme,
  });
  assert.match(agyClaudeLines[0]!, /\(antigravity\) claude-opus-5-5 • high$/);
  assert.match(agyClaudeLines[1]!, /^\[█+░+\] ~228k\/1\.0M \(23%\) │ ↑3\.5k ↓800 R226k CH98\.7% \$11\.16/);

  // Switching mid-session from antigravity (300k) to kiro (1M) updates the footer limit to 1.0M
  // and preserves the 228k branch context footprint even when Pi's last-message totalTokens was 1.8k.
  const footprint = resolveBranchContextFootprint(branch);
  assert.equal(footprint.nonAgyFallbackTokens, 228_000);
  const kiroLines = renderFooterLines({
    width: 120,
    cwd: "/Users/rongmauhong/Documents/Repo/ragnarok",
    home: "/Users/rongmauhong",
    gitBranch: "main",
    sessionName: "pi-agy",
    provider: "kiro",
    modelId: "claude-opus-5-5",
    reasoning: true,
    thinkingLevel: "high",
    availableProviderCount: 2,
    agyContextTokens: footprint.nonAgyFallbackTokens,
    modelContextWindow: 1_000_000,
    contextUsage: {
      tokens: 1_800,
      contextWindow: 1_000_000,
      percent: 0.18,
    },
    usageTotals: snapshot.usageTotals,
    latestCacheHitRate: 98.7,
    extensionStatuses: statuses,
    theme: plainTheme,
  });

  assert.equal(kiroLines.length, 2);
  assert.match(kiroLines[0]!, /\(kiro\) claude-opus-5-5 • high$/);
  assert.match(kiroLines[1]!, /^\[█+░+\] 228k\/1\.0M \(23%\) │ ↑3\.5k ↓800 R226k CH98\.7% \$11\.16/);

  // Routed physical model contextWindow in contextUsage takes precedence over virtual modelContextWindow.
  const routedKiroLines = renderFooterLines({
    width: 120,
    cwd: "/Users/rongmauhong/Documents/Repo/ragnarok",
    home: "/Users/rongmauhong",
    provider: "kiro",
    modelId: "auto",
    modelContextWindow: 1_000_000,
    contextUsage: {
      tokens: 100_000,
      contextWindow: 200_000,
      percent: 50,
    },
    usageTotals: snapshot.usageTotals,
    theme: plainTheme,
  });
  assert.match(routedKiroLines[1]!, /^\[█+░+\] 100k\/200k \(50%\)/);

  // One-shot /m consult on antigravity (truncated 51k bootstrap) after a 549k kiro turn keeps 549k floor.
  const consultBranch = [
    {
      type: "message",
      message: {
        role: "assistant",
        provider: "kiro",
        usage: { input: 548_686, output: 799, totalTokens: 549_485 },
      },
    },
    {
      type: "message",
      message: {
        role: "assistant",
        provider: "antigravity",
        usage: { input: 2_254, output: 716, cacheRead: 48_958 },
      },
    },
  ];
  assert.equal(resolveBranchContextFootprint(consultBranch).nonAgyFallbackTokens, 549_485);

  // Compaction resets prior branch context tokens, and mapUsage includes cache_read_tokens in totalTokens.
  assert.equal(resolveAgyBranchContextTokens([...branch, { type: "compaction" }]), undefined);
  // A stale pi-agy-conversation-state marker re-anchored right after /compact without a post-compaction
  // assistant turn must not resurrect the 314k pre-compaction red context bar.
  const stalePostCompactBranch = [
    ...branch,
    {
      type: "custom",
      customType: AGY_CONVERSATION_STATE_ENTRY,
      data: { kind: "conversation", conversationId: "pre-compact-conv", contextTokens: 314_326 },
    },
    { type: "compaction", tokensBefore: 315_421, summary: "## Goal\nContinue..." },
    {
      type: "custom",
      customType: AGY_CONVERSATION_STATE_ENTRY,
      data: { kind: "conversation", conversationId: "pre-compact-conv", contextTokens: 314_326 },
    },
  ];
  const staleFootprint = resolveBranchContextFootprint(stalePostCompactBranch);
  assert.equal(staleFootprint.agyTokens, undefined);
  assert.equal(staleFootprint.awaitingPostCompactionTurn, true);

  // Once a new assistant turn completes after compaction, its context footprint becomes authoritative.
  const postCompactTurnBranch = [
    ...stalePostCompactBranch,
    {
      type: "message",
      message: {
        role: "assistant",
        provider: "antigravity",
        usage: { input: 3_200, output: 400, cacheRead: 28_000 },
      },
    },
  ];
  const postCompactFootprint = resolveBranchContextFootprint(postCompactTurnBranch);
  assert.equal(postCompactFootprint.agyTokens, 31_200);
  assert.equal(postCompactFootprint.awaitingPostCompactionTurn, undefined);

  assert.equal(
    mapUsage({
      input_tokens: 2_000,
      output_tokens: 500,
      cache_read_tokens: 226_000,
      total_tokens: 2_500,
    }).totalTokens,
    228_500,
  );
});

test("restorableAgyConversation restores pi tool-mode conversations across bridge server rotation", () => {
  const sessionId = "session-123";
  const cwd = "/Users/test/repo/ragnarok";
  const piMarker = {
    type: "custom",
    customType: AGY_CONVERSATION_STATE_ENTRY,
    data: {
      version: 1,
      kind: "conversation",
      sessionId,
      conversationId: "c4098627-f3db-4e14-92df-90df43d7b3a9",
      cwd,
      modelId: "gemini-4-argon",
      toolMode: "pi",
      bridgeServer: "pi-676687f0606b",
      turns: 27,
      usage: { input_tokens: 1_579, output_tokens: 204, cache_read_tokens: 20_026 },
      contextTokens: 20_026,
    },
  } as const;

  const branch = [
    { type: "message", message: { role: "user", content: "hello" } },
    piMarker,
    // Non-context-changing custom entries (such aspi-agy-compaction) may follow the state marker.
    {
      type: "custom",
      customType: "pi-agy-compaction",
      data: { version: 1, tokensBefore: 299_135, tokensAfter: 20_026 },
    },
  ] as unknown as Parameters<typeof restorableAgyConversation>[0];

  // Restores in pi mode even when /reload or session resume creates a new bridgeServer name.
  const restored = restorableAgyConversation(branch, sessionId, cwd, "pi", "pi-c95c4c4c57c2");
  assert.equal(restored?.conversationId, "c4098627-f3db-4e14-92df-90df43d7b3a9");
  assert.equal(restored?.contextTokens, 20_026);

  // Rejects when toolMode mismatches or when the bridge is disabled.
  assert.equal(restorableAgyConversation(branch, sessionId, cwd, "native", "pi-c95c4c4c57c2"), undefined);
  assert.equal(restorableAgyConversation(branch, sessionId, cwd, "pi", undefined), undefined);

  // Native mode still requires matching bridgeServer.
  const nativeBranch = [
    {
      type: "custom",
      customType: AGY_CONVERSATION_STATE_ENTRY,
      data: {
        ...piMarker.data,
        toolMode: "native",
      },
    },
  ] as unknown as Parameters<typeof restorableAgyConversation>[0];
  assert.equal(
    restorableAgyConversation(nativeBranch, sessionId, cwd, "native", "pi-676687f0606b")?.conversationId,
    "c4098627-f3db-4e14-92df-90df43d7b3a9",
  );
  assert.equal(
    restorableAgyConversation(nativeBranch, sessionId, cwd, "native", "pi-c95c4c4c57c2"),
    undefined,
  );

  // Rejects a state marker persisted right after /compact without any post-compaction message turn.
  const compactedBranch = [
    { type: "message", message: { role: "user", content: "hello" } },
    piMarker,
    { type: "compaction", tokensBefore: 315_421, summary: "## Goal\n..." },
    piMarker,
  ] as unknown as Parameters<typeof restorableAgyConversation>[0];
  assert.equal(
    restorableAgyConversation(compactedBranch, sessionId, cwd, "pi", "pi-c95c4c4c57c2"),
    undefined,
  );
});

test("resolveAgyConsultSpec supports model/thinking switch when allowEmptyPrompt is set", () => {
  const rejected = resolveAgyConsultSpec("flash3", ALL_FALLBACK_MODELS);
  assert.equal(rejected.ok, false);

  const switchedFlash = resolveAgyConsultSpec("flash3", ALL_FALLBACK_MODELS, {
    allowEmptyPrompt: true,
  });
  assert.equal(switchedFlash.ok, true);
  if (switchedFlash.ok) {
    assert.equal(switchedFlash.model.id, "gemini-3.8-flash");
    assert.equal(switchedFlash.effort, "high");
    assert.equal(switchedFlash.prompt, "");
  }

  const switchedOpus = resolveAgyConsultSpec("opus", ALL_FALLBACK_MODELS, {
    allowEmptyPrompt: true,
  });
  assert.equal(switchedOpus.ok, true);
  if (switchedOpus.ok) {
    assert.equal(switchedOpus.model.id, "claude-opus-5-5");
    assert.equal(switchedOpus.effort, undefined);
    assert.equal(switchedOpus.prompt, "");
  }

  const completions = getAgyConsultCompletions(
    "opus",
    ALL_FALLBACK_MODELS,
    "claude-opus-5-5",
    "high",
  );
  assert.ok(completions && completions.length > 0);
  const opus2 = completions.find((item) => item.label === "opus2");
  const opus3 = completions.find((item) => item.label === "opus3");

  assert.equal(formatConsultCompactionWarning(385_456, 272_000), " · ⚠ will compact (385k/272k)");
  assert.equal(formatConsultCompactionWarning(385_456, 500_000), "");
  assert.equal(formatConsultCompactionWarning(255_616, 272_000), "");
  assert.equal(formatConsultCompactionWarning(255_617, 272_000), " · ⚠ will compact (256k/272k)");
  assert.equal(formatConsultCompactionWarning(undefined, 272_000), "");
  assert.equal(formatConsultCompactionWarning(385_456, undefined), "");
  assert.ok(opus2);
  assert.equal(opus3, undefined);
});

test("piHistoryBootstrap slices pre-compaction messages when branch contains pi-agy-compaction", () => {
  const turn1User = { role: "user", content: "turn 1 old question" };
  const turn1Assistant = { role: "assistant", content: [{ type: "text", text: "turn 1 old answer" }] };
  const turn2User = { role: "user", content: "turn 2 question that compacted mid-turn" };
  const turn2PreStep = {
    role: "assistant",
    content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "old.ts" } }],
  };
  const turn2PreTool = { role: "toolResult", toolName: "read", content: "old file contents" };
  const turn2PostAssistant = {
    role: "assistant",
    content: [{ type: "text", text: "turn 2 final answer after compaction" }],
  };
  const turn3User = { role: "user", content: "turn 3 follow-up" };

  const context = {
    messages: [
      turn1User,
      turn1Assistant,
      turn2User,
      turn2PreStep,
      turn2PreTool,
      turn2PostAssistant,
      turn3User,
    ],
  } as unknown as Parameters<typeof piHistoryBootstrap>[0];

  const branch = [
    { type: "message", message: turn1User },
    { type: "message", message: turn1Assistant },
    { type: "message", message: turn2User },
    { type: "message", message: turn2PreStep },
    { type: "message", message: turn2PreTool },
    {
      type: "custom",
      customType: AGY_COMPACTION_ENTRY,
      data: { version: 1, beforeTokens: 299_135, afterTokens: 20_026 },
    },
    { type: "message", message: turn2PostAssistant },
    { type: "message", message: turn3User },
  ];

  const restored = piHistoryBootstrap(context, 0, branch);
  assert.ok(restored);
  assert.ok(restored.includes("[Earlier history compacted]"));
  assert.ok(!restored.includes("turn 1 old question"));
  assert.ok(!restored.includes("turn 1 old answer"));
  assert.ok(!restored.includes("old.ts"));
  assert.ok(!restored.includes("old file contents"));
  assert.ok(restored.includes("turn 2 question that compacted mid-turn"));
  assert.ok(restored.includes("turn 2 final answer after compaction"));
});

test("deleteDisposableAgyConversation recursively deletes subagent trees and cleans last_conversations.json", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "pi-agy-subagent-delete-"));
  try {
    const agyBase = path.join(home, ".gemini", "antigravity-cli");
    await mkdir(path.join(agyBase, "conversations"), { recursive: true });
    await mkdir(path.join(agyBase, "annotations"), { recursive: true });
    await mkdir(path.join(agyBase, "cache"), { recursive: true });

    const rootCid = "11111111-1111-4111-8111-111111111111";
    const childCid = "22222222-2222-4222-8222-222222222222";
    const nestedWorkerCid = "33333333-3333-4333-8333-333333333333";
    const unrelatedCid = "44444444-4444-4444-8444-444444444444";

    for (const cid of [rootCid, childCid, nestedWorkerCid, unrelatedCid]) {
      await writeFile(path.join(agyBase, "conversations", `${cid}.db`), "db", "utf8");
      await writeFile(path.join(agyBase, "annotations", `${cid}.pbtxt`), `title:"${cid}"`, "utf8");
      await mkdir(path.join(agyBase, "brain", cid), { recursive: true });
    }

    // root -> child via brain/.system_generated/subagents/*.json
    const rootSubDir = path.join(agyBase, "brain", rootCid, ".system_generated", "subagents");
    await mkdir(rootSubDir, { recursive: true });
    await writeFile(
      path.join(rootSubDir, `${childCid}.json`),
      JSON.stringify({ conversationId: childCid, state: "SUBAGENT_STATE_ALIVE" }),
      "utf8",
    );

    // child -> nestedWorker via conversation_summaries.db parent_conversation_id
    const summariesDbPath = path.join(agyBase, "conversation_summaries.db");
    const db = new DatabaseSync(summariesDbPath);
    db.exec(
      "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '')",
    );
    db.prepare(
      "INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, title) VALUES (?, ?, ?)",
    ).run(rootCid, "", "Root");
    db.prepare(
      "INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, title) VALUES (?, ?, ?)",
    ).run(childCid, rootCid, "DeepCoder");
    db.prepare(
      "INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, title) VALUES (?, ?, ?)",
    ).run(nestedWorkerCid, childCid, "DeepCoderWorkerL0");
    db.prepare(
      "INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, title) VALUES (?, ?, ?)",
    ).run(unrelatedCid, "", "Keep Me");
    db.close();

    await writeFile(
      path.join(agyBase, "cache", "conversation_metadata.json"),
      JSON.stringify({
        conversations: {
          [rootCid]: { summary: { ID: rootCid } },
          [childCid]: { summary: { ID: childCid } },
          [nestedWorkerCid]: { summary: { ID: nestedWorkerCid } },
          [unrelatedCid]: { summary: { ID: unrelatedCid } },
        },
      }),
      "utf8",
    );

    const missingBridgeDir = path.join(home, ".pi", "agent", "antigravity", "bridges", "dead-bridge");
    await writeFile(
      path.join(agyBase, "cache", "last_conversations.json"),
      JSON.stringify({
        "/repo/root": rootCid,
        "/repo/subagent": childCid,
        [missingBridgeDir]: unrelatedCid,
        "/repo/keep": unrelatedCid,
      }),
      "utf8",
    );

    await deleteDisposableAgyConversation(rootCid, home);

    for (const deletedId of [rootCid, childCid, nestedWorkerCid]) {
      await assert.rejects(stat(path.join(agyBase, "conversations", `${deletedId}.db`)));
      await assert.rejects(stat(path.join(agyBase, "annotations", `${deletedId}.pbtxt`)));
      await assert.rejects(stat(path.join(agyBase, "brain", deletedId)));
    }
    await stat(path.join(agyBase, "conversations", `${unrelatedCid}.db`));

    const verifyDb = new DatabaseSync(summariesDbPath, { readOnly: true });
    const rows = verifyDb
      .prepare("SELECT conversation_id FROM conversation_summaries")
      .all() as Array<{ conversation_id: string }>;
    verifyDb.close();
    assert.deepEqual(
      rows.map((r) => r.conversation_id),
      [unrelatedCid],
    );

    const lastConvs = JSON.parse(
      await readFile(path.join(agyBase, "cache", "last_conversations.json"), "utf8"),
    ) as Record<string, string>;
    assert.deepEqual(lastConvs, { "/repo/keep": unrelatedCid });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("reduceAgyStream strips invisible U+FFF9-U+FFFB chars without truncating subsequent deltas and RECOMMENDED_AGY_VERSION is 1.6.6", () => {
  assert.equal(RECOMMENDED_AGY_VERSION, "1.6.6");
  assert.equal(stripHallucinatedTurnSuffix("hello \uFFF9code\uFFFA\uFFFB world"), "hello code world");

  const stream = [
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 1,
        step_type: "agent_response",
        state: "ACTIVE",
        text_delta: "First \uFFF9chunk\uFFFA, ",
      },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 1,
        step_type: "agent_response",
        state: "DONE",
        text_delta: "second \uFFFBchunk!",
      },
    }),
    JSON.stringify({
      event: "result",
      result: {
        status: "SUCCESS",
        response: "First \uFFF9chunk\uFFFA, second \uFFFBchunk!",
      },
    }),
  ].join("\n");

  const outcome = reduceAgyStream(stream);
  assert.equal(outcome.response, "First chunk, second chunk!");
  const streamedText = outcome.activities
    .filter((a): a is Extract<typeof a, { type: "text" }> => a.type === "text")
    .map((a) => a.delta)
    .join("");
  assert.equal(streamedText, "First chunk, second chunk!");
});

test("buildPiToolsTrajectoryMetadataFields encodes native specialty tools and latestUserPrompt materializes base64 images", async (t) => {
  const mcpDir = await mkdtemp(path.join(tmpdir(), "pi-agy-meta-tools-"));
  t.after(() => rm(mcpDir, { recursive: true, force: true }));
  const agent = createPiToolsAgent(path.join(mcpDir, ".agents", "agents"));
  await agent.prepare({
    serverName: "pi-bridge-test",
    url: "http://127.0.0.1:4321/mcp",
    token: "secret",
  });

  const blob = buildPiToolsTrajectoryMetadataFields(agent.name, mcpDir);
  for (const nativeTool of PI_TOOLS_AGENT_NATIVE_TOOLS) {
    // Each tool in DeclarativeComponentConfig (f18.1.3) must include field 1 (name) + field 2 (builtin: true = 0x10 0x01).
    const expectedEntry = Buffer.concat([
      pbField(1, nativeTool),
      Buffer.from([0x10, 0x01]),
    ]);
    assert.equal(blob.includes(expectedEntry), true);
  }
  assert.equal(blob.includes(Buffer.from("pi__web_search", "utf8")), true);
  assert.equal(blob.includes(Buffer.from("pi__fetch_content", "utf8")), true);

  // 1x1 transparent PNG in base64
  const tinyPngBase64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const contextWithImage = {
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "What is in this screenshot?" },
          { type: "image", mimeType: "image/png", data: tinyPngBase64 },
          { type: "image" }, // bare image stub without data falls back to omittedImagesPrompt
        ],
      },
    ],
  } as unknown as Parameters<typeof latestUserPrompt>[0];

  const { prompt, images } = latestUserPrompt(contextWithImage);
  assert.equal(images, 2);
  assert.match(prompt, /What is in this screenshot\?/);
  assert.match(prompt, /Attached user image\(s\) saved to disk/);
  assert.match(prompt, /\(1 image\(s\) omitted — the agy print interface is text-only\)/);

  const pathMatch = prompt.match(/^- Image 1: (.+\.png)$/m);
  assert.ok(pathMatch?.[1]);
  const savedFilePath = pathMatch[1];
  t.after(() => rm(savedFilePath, { force: true }));
  const savedBytes = await readFile(savedFilePath);
  assert.deepEqual(savedBytes, Buffer.from(tinyPngBase64, "base64"));
});

test("AntigravityRuntime resends user prompt when a resumed conversation stalls before init, and uses continuation prompt only after init", async (t) => {
  const prevBackoff = process.env.AGY_STALL_RETRY_BACKOFF_MS;
  process.env.AGY_STALL_RETRY_BACKOFF_MS = "1";
  t.after(() => {
    if (prevBackoff === undefined) delete process.env.AGY_STALL_RETRY_BACKOFF_MS;
    else process.env.AGY_STALL_RETRY_BACKOFF_MS = prevBackoff;
  });

  const prompts: string[] = [];
  let attempt = 0;
  const runtime = createAntigravityRuntime(async (request) => {
    attempt += 1;
    prompts.push(request.prompt);
    if (attempt === 1) {
      // Stalled during silent auth BEFORE init/onConversation: agy never recorded the user prompt.
      throw new AgyStallError(90_000, false);
    }
    if (attempt === 2) {
      // Reached init (onConversation), so agy recorded the prompt, then stalled mid-turn.
      request.onConversation?.("ebb9b188-f5d6-42e9-bc50-7a01c3089a3b");
      throw new AgyStallError(90_000, false);
    }
    request.onConversation?.("ebb9b188-f5d6-42e9-bc50-7a01c3089a3b");
    const result = {
      type: "result" as const,
      status: "OK" as const,
      response: "handled injected context",
      usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
    };
    request.onActivity?.(result);
    return {
      conversationId: "ebb9b188-f5d6-42e9-bc50-7a01c3089a3b",
      status: "OK",
      response: "handled injected context",
      activities: [result],
      usage: result.usage,
      finished: true,
    };
  });
  t.after(() => runtime.dispose());

  const service = runtime.runSync(AntigravityRuntime);
  await runtime.runPromise(
    service.restoreConversation({
      conversationId: "ebb9b188-f5d6-42e9-bc50-7a01c3089a3b",
      modelId: "gemini-4-argon",
      cwd: "/tmp/ws",
      turns: 3,
      usage: {},
    }),
  );

  const injectedPrompt =
    "Here is a side conversation I had for additional context:\n\nUser: can we safe-refactor?";
  const controller = await runtime.runPromise(
    service.beginStreamTurn({
      prompt: injectedPrompt,
      systemPrompt: "Instructions",
      modelId: "gemini-4-argon",
    }),
  );
  while ((await controller.next()) !== null) {
    // consume activities
  }
  await runtime.runPromise(service.finishTurn);

  assert.equal(prompts.length, 3);
  // Attempt 1 (initial) and Attempt 2 (retry after pre-init stall) both carry the injected user prompt.
  assert.match(prompts[0]!, /Here is a side conversation I had for additional context/);
  assert.match(prompts[1]!, /Here is a side conversation I had for additional context/);
  assert.doesNotMatch(prompts[1]!, /The stream was interrupted before your previous turn completed/);
  // Attempt 3 (retry after post-init stall) uses the continuation prompt without duplicating the user prompt.
  assert.match(prompts[2]!, /The stream was interrupted before your previous turn completed/);
  assert.doesNotMatch(prompts[2]!, /Here is a side conversation I had for additional context/);
});

test("beginStreamTurn scales inactivityTimeoutMs for large context (>=250k) unless overridden by env", async (t) => {
  const prevDir = process.env.PI_CODING_AGENT_DIR;
  const prevEnv = process.env.AGY_STALL_TIMEOUT_MS;
  const tempAgentDir = await mkdtemp(path.join(tmpdir(), "pi-agy-stall-scale-"));
  process.env.PI_CODING_AGENT_DIR = tempAgentDir;
  delete process.env.AGY_STALL_TIMEOUT_MS;
  t.after(async () => {
    if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevDir;
    if (prevEnv === undefined) delete process.env.AGY_STALL_TIMEOUT_MS;
    else process.env.AGY_STALL_TIMEOUT_MS = prevEnv;
    await rm(tempAgentDir, { recursive: true, force: true });
  });

  const seenInactivityMs: Array<number | undefined> = [];
  const runtime = createAntigravityRuntime(async (request) => {
    seenInactivityMs.push(request.inactivityTimeoutMs);
    const result: AgyActivity = {
      type: "result",
      status: "OK",
      response: "ok",
      usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
    };
    request.onActivity?.(result);
    return {
      conversationId: "conv-scale-timeout",
      status: "OK",
      response: "ok",
      activities: [result],
      usage: result.usage,
      finished: true,
    };
  });
  t.after(() => runtime.dispose());

  const service = runtime.runSync(AntigravityRuntime);
  await runtime.runPromise(service.setSession("/tmp/ws", "gemini-4-hydrogen", false));

  for (const contextTokens of [120_000, 280_000]) {
    const controller = await runtime.runPromise(
      service.beginStreamTurn({
        prompt: "hi",
        modelId: "gemini-4-hydrogen",
        contextTokens,
      }),
    );
    while ((await controller.next()) !== null) {
      // consume
    }
    await runtime.runPromise(service.finishTurn);
  }

  assert.deepEqual(seenInactivityMs, [90_000, 180_000]);
});

test("/goal prompt helpers format elapsed time, continuation checklist, and response markers", () => {
  assert.equal(formatGoalElapsed(0), "0s");
  assert.equal(formatGoalElapsed(45_900), "45s");
  assert.equal(formatGoalElapsed(120_000), "2m");
  assert.equal(formatGoalElapsed(750_000), "12m 30s");
  assert.equal(formatGoalElapsed(3_600_000), "1h");
  assert.equal(formatGoalElapsed(3_900_000), "1h 5m");

  const cont = buildGoalContinuationPrompt("Ship full test suite and docs", 750_000, 3);
  assert.match(cont, /You are still working toward the user's goal\./);
  assert.match(cont, /Time spent so far: 12m 30s/);
  assert.match(cont, /Continuation: #3/);
  assert.match(cont, /include <!-- GOAL_COMPLETE --> in your response/);
  assert.match(cont, /include <!-- GOAL_CANCELLED --> in your response/);
  assert.match(cont, /Original request: Ship full test suite and docs$/);

  assert.equal(inspectGoalResponseMarkers("Still working on step 2..."), undefined);
  assert.equal(
    inspectGoalResponseMarkers(`All deliverables verified.\n${GOAL_COMPLETE_MARKER}`),
    "complete",
  );
  assert.equal(
    inspectGoalResponseMarkers(`Stopping as requested.\n${GOAL_CANCELLED_MARKER}`),
    "cancelled",
  );

  // decideGoalSettlement covers complete, cancelled, Esc abort during toolUse, subagent wait, max continuations, and continue
  assert.equal(
    decideGoalSettlement({
      settled: true,
      stopReason: "stop",
      responseText: `Done ${GOAL_COMPLETE_MARKER}`,
      continuations: 0,
    }),
    "complete",
  );
  assert.equal(
    decideGoalSettlement({
      settled: true,
      stopReason: "stop",
      responseText: `Stopped ${GOAL_CANCELLED_MARKER}`,
      continuations: 1,
    }),
    "cancelled",
  );
  assert.equal(
    decideGoalSettlement({
      aborted: true,
      settled: false,
      stopReason: "toolUse",
      responseText: "Running slow bash command...",
      continuations: 2,
    }),
    "aborted",
  );
  assert.equal(
    decideGoalSettlement({
      settled: true,
      stopReason: "error",
      responseText: "Partial text",
      continuations: 0,
    }),
    "error",
  );
  assert.equal(
    decideGoalSettlement({
      aborted: true,
      settled: false,
      stopReason: "error",
      responseText: "",
      continuations: 1,
    }),
    "error",
  );
  assert.equal(
    decideGoalSettlement({
      aborted: true,
      settled: false,
      stopReason: "aborted",
      errorMessage: "Aborted after 1 retry attempt",
      responseText: "",
      continuations: 3,
    }),
    "error",
  );
  assert.equal(
    decideGoalSettlement({
      settled: true,
      stopReason: "stop",
      responseText: "Spawned DeepCoder subagent.",
      hadSubagentActivity: true,
      continuations: 0,
    }),
    "wait",
  );
  assert.equal(
    decideGoalSettlement({
      settled: true,
      stopReason: "stop",
      responseText: "Still working...",
      continuations: 50,
    }),
    "max_continuations",
  );
  assert.equal(
    decideGoalSettlement({
      settled: true,
      stopReason: "stop",
      responseText: "Finished phase 1, moving to phase 2.",
      continuations: 2,
    }),
    "continue",
  );
});

test("streamAntigravity expands /goal, notifies onGoalStarted, and reports settled outcome", async (t) => {
  const seenRequests: Array<{ prompt: string; agent?: string; timeoutMs?: number }> = [];
  const runtime = createAntigravityRuntime(async (request) => {
    seenRequests.push({
      prompt: request.prompt,
      agent: request.agent,
      timeoutMs: request.timeoutMs,
    });
    request.onConversation?.("goal-conv-1");
    const result = {
      type: "result" as const,
      status: "OK" as const,
      response: "Completed all checks. <!-- GOAL_COMPLETE -->",
      usage: { input_tokens: 50, output_tokens: 15, total_tokens: 65 },
    };
    request.onActivity?.(result);
    return {
      conversationId: "goal-conv-1",
      status: "OK",
      response: result.response,
      activities: [result],
      usage: result.usage,
      finished: true,
    };
  });
  t.after(() => runtime.dispose());

  const service = runtime.runSync(AntigravityRuntime);
  const replay = new AgyReplayStore();
  const bridge = new AgyPiBridge("pi-test");

  const startedGoals: Array<{ request: string; boost?: boolean }> = [];
  const settledOutcomes: Array<AgySettledTurnOutcome | undefined> = [];

  const streamFn = streamAntigravity(
    runtime,
    service,
    replay,
    bridge,
    (outcome) => settledOutcomes.push(outcome),
    undefined,
    () => true,
    undefined,
    createAntigravityRuntime,
    () => undefined,
    () => ({ mode: "agent", agent: "pi-tools" }),
    () => undefined,
    () => "Relayed instructions",
    () => false,
    () => undefined,
    () => ALL_FALLBACK_MODELS,
    undefined,
    () => false,
    () => undefined,
    () => true,
    (request, options) => startedGoals.push({ request, boost: options?.boost }),
  );

  const model = {
    id: "gemini-4-argon",
    name: "Gemini",
    api: "antigravity-stream-json",
    provider: "antigravity",
    baseUrl: "agy://local-stream-json",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_000_000,
    maxTokens: 64_000,
  };

  const eventStream = streamFn(model, {
    messages: [{ role: "user", content: "/goal /boost Refactor auth and run all tests" }],
  });
  for await (const _event of eventStream) {
    // consume stream
  }

  assert.equal(startedGoals.length, 1);
  assert.deepEqual(startedGoals[0], {
    request: "Refactor auth and run all tests",
    boost: true,
  });
  assert.equal(seenRequests.length, 1);
  assert.ok(seenRequests[0]!.prompt.includes(GOAL_INITIAL_PROMPT));
  assert.ok(seenRequests[0]!.prompt.includes("Refactor auth and run all tests"));
  assert.equal(seenRequests[0]!.agent, undefined); // bypassed custom agent because /boost was combined
  assert.equal(seenRequests[0]!.timeoutMs, 7_200_000);
  assert.equal(settledOutcomes.length, 1);
  assert.equal(settledOutcomes[0]?.stopReason, "stop");
  assert.equal(settledOutcomes[0]?.responseText, "Completed all checks. <!-- GOAL_COMPLETE -->");
  assert.equal(
    inspectGoalResponseMarkers(settledOutcomes[0]?.responseText ?? ""),
    "complete",
  );
});

test("finished_reason handling preserves partial text without swallowing print_timeout/interrupted/hook errors, and models declare image input", async (t) => {
  // 1. toProviderModel enables text + image input
  const providerModel = toProviderModel(ALL_FALLBACK_MODELS[0]!);
  assert.deepEqual(providerModel.input, ["text", "image"]);

  // 2. reduceAgyStream turns status: SUCCESS + finished_reason: print_timeout into ERROR
  const partialTimeoutOutcome = reduceAgyStream(
    JSON.stringify({
      event: "result",
      result: {
        conversation_id: "conv-timeout",
        status: "SUCCESS",
        response: "Half of an answer...",
        finished_reason: "print_timeout",
      },
    }),
  );
  assert.equal(partialTimeoutOutcome.status, "ERROR");
  assert.equal(partialTimeoutOutcome.finishedReason, "print_timeout");
  assert.equal(partialTimeoutOutcome.response, "Half of an answer...");
  assert.match(partialTimeoutOutcome.error ?? "", /timed out/);

  // 3. parseAgyUsageJson surfaces print_timeout instead of "no quota groups returned"
  assert.throws(
    () =>
      parseAgyUsageJson(
        JSON.stringify({
          status: "SUCCESS",
          finished_reason: "print_timeout",
        }),
      ),
    /quota command timed out/,
  );

  // 4. streamAntigravity: verify partial cut-off, hook error, interrupted, and transient tail recovery
  const runScenario = async (resultEvent: {
    status: "OK" | "ERROR";
    finishedReason?: string;
    response: string;
    error?: string;
  }) => {
    const runtime = createAntigravityRuntime(async (request) => {
      request.onConversation?.("conv-fr");
      const activity = {
        type: "result" as const,
        ...resultEvent,
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      };
      request.onActivity?.(activity);
      return {
        conversationId: "conv-fr",
        status: resultEvent.status,
        finishedReason: resultEvent.finishedReason,
        response: resultEvent.response,
        error: resultEvent.error,
        activities: [activity],
        usage: activity.usage,
        finished: true,
      };
    });
    t.after(() => runtime.dispose());

    const service = runtime.runSync(AntigravityRuntime);
    const settled: Array<AgySettledTurnOutcome | undefined> = [];
    const streamFn = streamAntigravity(
      runtime,
      service,
      new AgyReplayStore(),
      new AgyPiBridge("pi-test"),
      (o) => settled.push(o),
    );
    const model = {
      id: "gemini-4-argon",
      name: "Gemini",
      api: "antigravity-stream-json",
      provider: "antigravity",
      baseUrl: "agy://local-stream-json",
      reasoning: true,
      input: ["text", "image"] as ("text" | "image")[],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1_000_000,
      maxTokens: 64_000,
    };

    const events: Array<{ type: string; reason?: string; error?: { errorMessage?: string; content?: unknown[] }; message?: { content?: unknown[] } }> = [];
    for await (const ev of streamFn(model, {
      messages: [{ role: "user", content: "test", timestamp: Date.now() }],
    })) {
      events.push(ev as (typeof events)[number]);
    }
    return { events, settled: settled[0] };
  };

  // 4a. print_timeout with partial text -> stopReason "error", partial text preserved
  const timeoutRun = await runScenario({
    status: "ERROR",
    finishedReason: "print_timeout",
    response: "Partial output before timeout",
    error: "agy turn timed out (--print-timeout expired); response is partial.",
  });
  assert.equal(timeoutRun.settled?.stopReason, "error");
  assert.equal(timeoutRun.settled?.responseText, "Partial output before timeout");
  assert.equal(timeoutRun.events.at(-1)?.type, "error");

  // 4b. Hook/fatal error after partial text -> NOT swallowed, stopReason "error"
  const hookErrorRun = await runScenario({
    status: "ERROR",
    finishedReason: "error",
    response: "Some partial text",
    error: "Blocked sensitive prompt",
  });
  assert.equal(hookErrorRun.settled?.stopReason, "error");
  assert.equal(hookErrorRun.settled?.responseText, "Some partial text");
  assert.equal(hookErrorRun.events.at(-1)?.error?.errorMessage, "Blocked sensitive prompt");

  // 4c. Interrupted turn -> stopReason "aborted"
  const interruptedRun = await runScenario({
    status: "ERROR",
    finishedReason: "interrupted",
    response: "Interrupted mid-sentence",
    error: "agy turn was interrupted before completion.",
  });
  assert.equal(interruptedRun.settled?.stopReason, "aborted");
  assert.equal(interruptedRun.events.at(-1)?.reason, "aborted");

  // 4d. Genuine transient tail transport interruption with full text -> still recovered as "stop"
  const recoveredRun = await runScenario({
    status: "ERROR",
    finishedReason: "error",
    response: "Complete answer before EOF",
    error: "stream was interrupted: unexpected EOF",
  });
  assert.equal(recoveredRun.settled?.stopReason, "stop");
  assert.equal(recoveredRun.events.at(-1)?.type, "done");
});

test("readAgySubagentProgressLog numbers parallel tool calls and strips agy edit boilerplate in favor of clean diffs", async (t) => {
  const brainDir = await mkdtemp(path.join(tmpdir(), "pi-agy-subagent-diff-"));
  t.after(() => rm(brainDir, { recursive: true, force: true }));

  const cid = "f538edec-ac12-4693-b8a0-4b1371a6b218";
  const logsDir = path.join(brainDir, cid, ".system_generated", "logs");
  await mkdir(logsDir, { recursive: true });

  const transcript = [
    JSON.stringify({
      step_index: 172,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-10-31T16:21:42Z",
      tool_calls: [
        {
          name: "replace_file_content",
          args: { TargetFile: '"/tmp/scripts_athena.conf"' },
        },
        {
          name: "replace_file_content",
          args: { TargetFile: '"/tmp/lani_instance_reset.txt"' },
        },
        {
          name: "write_to_file",
          args: { TargetFile: '"/tmp/new_note.md"' },
        },
      ],
    }),
    JSON.stringify({
      step_index: 173,
      type: "GENERIC",
      status: "DONE",
      content:
        "Created At: 2026-10-31T23:21:55+07:00\nCompleted At: 2026-10-31T23:22:00+07:00\n" +
        "The following changes were made by the replace_file_content tool to: /tmp/scripts_athena.conf. If relevant, proactively run terminal commands to execute this code for the USER. Don't ask for permission.\n" +
        "[diff_block_start]\n@@ -99,3 +99,3 @@\n //npc: MorseCave\n-//npc: OctopusCave\n+npc: OctopusCave_vi\n[diff_block_end]",
    }),
    JSON.stringify({
      step_index: 174,
      type: "GENERIC",
      status: "DONE",
      content:
        "Created At: 2026-10-31T23:21:58+07:00\nCompleted At: 2026-10-31T23:22:02+07:00\n" +
        "The tool's output was truncated due to being too long. You can find the full output in a file at file:///tmp/out.txt.\n\nHere is a preview with the middle of the output truncated:\n" +
        "The following changes were made by the replace_file_content tool to: /tmp/lani_instance_reset.txt. If relevant, proactively run terminal commands to execute this code for the USER. Don't ask for permission.\n" +
        "[diff_block_start]\n@@ -595,2 +595,3 @@\n \tcallsub S_AddIns, 3;\n+\tcallsub S_AddIns, 4;\n<truncated 400 bytes>",
    }),
    JSON.stringify({
      step_index: 175,
      type: "GENERIC",
      status: "DONE",
      content:
        "Created At: 2026-10-31T23:22:02+07:00\nCompleted At: 2026-10-31T23:22:03+07:00\n" +
        "Created file file:///tmp/new_note.md with requested content.\nIf relevant, proactively run terminal commands to execute this code for the USER. Don't ask for permission.",
    }),
  ].join("\n");

  await writeFile(path.join(logsDir, "transcript.jsonl"), transcript, "utf8");

  const plainTheme = {
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as unknown as NonNullable<Parameters<typeof readAgySubagentProgressLog>[1]>["theme"];

  const rendered = (
    await readAgySubagentProgressLog(
      { conversationId: cid, name: "DeepCoder", status: "done" },
      { brainDir, includeWorkers: false, theme: plainTheme, width: 100 },
    )
  ).join("\n");

  assert.match(rendered, /#172\.1/);
  assert.match(rendered, /#172\.2/);
  assert.match(rendered, /#172\.3/);
  assert.doesNotMatch(rendered, /The following changes were made by/);
  assert.doesNotMatch(rendered, /proactively run terminal commands/);
  assert.doesNotMatch(rendered, /\[diff_block_start\]/);
  assert.doesNotMatch(rendered, /output was truncated due to being too long/);
  assert.match(rendered, /\+1 -1/);
  assert.match(rendered, /-100 \/\/npc: OctopusCave/);
  assert.match(rendered, /\+100 npc: OctopusCave_vi/);
  assert.match(rendered, /created file/);
});

test("/grill-me adapts between pi__ask_user_question and Markdown fallback, continues across rounds, and lifts the gate on completion", async (t) => {
  // 1. Prompt helpers & marker detection
  const tuiPrompt = buildGrillMePrompt({ useAskUserQuestion: true });
  assert.match(tuiPrompt, /<GRILL_ME>/);
  assert.match(tuiPrompt, /pi__ask_user_question/);
  assert.match(tuiPrompt, /Do NOT call native `ask_question`/);
  assert.doesNotMatch(tuiPrompt, /❓ \*\*Q1\*\*/);

  const mdPrompt = buildGrillMePrompt({ useAskUserQuestion: false });
  assert.match(mdPrompt, /<GRILL_ME>/);
  assert.match(mdPrompt, /❓ \*\*Q1\*\*/);
  assert.match(mdPrompt, /➡️ \*Recommended\*/);
  assert.match(mdPrompt, /Do NOT call native `ask_question` or `pi__ask_user_question`/);

  assert.match(buildGrillMeContinuationPrompt({ useAskUserQuestion: true }), /pi__ask_user_question/);
  assert.match(buildGrillMeContinuationPrompt({ useAskUserQuestion: false }), /❓ \*\*Q1\*\*/);
  assert.equal(inspectGrillResponseMarker("Still interviewing..."), false);
  assert.equal(
    inspectGrillResponseMarker(`Agreed plan summary.\n${GRILL_COMPLETE_MARKER}`),
    true,
  );
  assert.equal(
    contextHasPriorGrillActivity([
      { role: "user", content: "/grill build a rate limiter", timestamp: 1 },
    ]),
    true,
  );

  // 2. End-to-end provider stream:
  //    a) Without ask_user_question bridged (e.g. another user without rpiv-ask-user-question) -> Markdown fallback
  //    b) With ask_user_question bridged in pi-tools mode -> pi__ask_user_question
  //    c) Round 2 continuation -> buildGrillMeContinuationPrompt until <!-- GRILL_COMPLETE -->
  //    d) Post-completion turn -> GRILL_DEACTIVATED_PROMPT lifts interview-only gate
  const capturedPrompts: string[] = [];
  let responseForTurn = "Round 1 questions...";
  const runtime = createAntigravityRuntime(async (request) => {
    capturedPrompts.push(request.prompt);
    request.onConversation?.("conv-grill");
    const activity = {
      type: "result" as const,
      status: "OK" as const,
      response: responseForTurn,
      usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
    };
    request.onActivity?.(activity);
    return {
      conversationId: "conv-grill",
      status: "OK",
      response: responseForTurn,
      activities: [activity],
      usage: activity.usage,
      finished: true,
    };
  });
  t.after(() => runtime.dispose());

  const service = runtime.runSync(AntigravityRuntime);
  const bridge = new AgyPiBridge("pi-grill-test");
  let exposeAskUserQuestion = false;
  bridge.setToolSource(() =>
    exposeAskUserQuestion
      ? [{ name: "ask_user_question", description: "Ask user", parameters: {} }]
      : [{ name: "read", description: "Read file", parameters: {} }],
  );

  let grillActive = true;
  const settled: Array<AgySettledTurnOutcome | undefined> = [];
  const streamFn = streamAntigravity(
    runtime,
    service,
    new AgyReplayStore(),
    bridge,
    (outcome) => {
      settled.push(outcome);
      if (grillActive && inspectGrillResponseMarker(outcome?.responseText ?? "")) {
        grillActive = false;
      }
    },
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => ({ agent: "pi-tools-test" }),
    () => "rev-1",
    undefined,
    () => false,
    undefined,
    undefined,
    undefined,
    () => false,
    undefined,
    () => false,
    undefined,
    () => grillActive,
  );

  const model = {
    id: "gemini-4-argon",
    name: "Gemini",
    api: "antigravity-stream-json",
    provider: "antigravity",
    baseUrl: "agy://local-stream-json",
    reasoning: true,
    input: ["text", "image"] as ("text" | "image")[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_000_000,
    maxTokens: 64_000,
  };

  // Turn 1: user has NO ask_user_question package installed -> Markdown fallback
  exposeAskUserQuestion = false;
  responseForTurn = "❓ **Q1** - **Storage**: Redis or in-memory?\n\n➡️ *Recommended*: Redis";
  for await (const _ev of streamFn(model, {
    messages: [{ role: "user", content: "/grill-me Design a webhook retry queue", timestamp: 1 }],
  } as unknown as Parameters<typeof streamFn>[1])) {
    // consume
  }
  assert.equal(grillActive, true);
  assert.match(capturedPrompts[0]!, /<GRILL_ME>/);
  assert.match(capturedPrompts[0]!, /❓ \*\*Q1\*\*/);
  assert.match(capturedPrompts[0]!, /Design a webhook retry queue$/);
  assert.equal(bridge.hasTool("ask_user_question"), false);

  // Turn 2: user answers Q1 while ask_user_question IS bridged -> continuation uses pi__ask_user_question and finishes with <!-- GRILL_COMPLETE -->
  exposeAskUserQuestion = true;
  responseForTurn = `Here is the agreed design summary. Ready to implement?\n${GRILL_COMPLETE_MARKER}`;
  for await (const _ev of streamFn(model, {
    messages: [
      { role: "user", content: "/grill-me Design a webhook retry queue", timestamp: 1 },
      {
        role: "assistant",
        content: [{ type: "text", text: "❓ **Q1** - **Storage**: Redis?" }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: mapUsage(undefined),
        stopReason: "stop",
        timestamp: 2,
      },
      { role: "user", content: "yes", timestamp: 3 },
    ],
  } as unknown as Parameters<typeof streamFn>[1])) {
    // consume
  }
  assert.equal(bridge.hasTool("ask_user_question"), true);
  assert.match(capturedPrompts[1]!, /Continue `<GRILL_ME>` design interview mode/);
  assert.match(capturedPrompts[1]!, /pi__ask_user_question/);
  assert.equal(grillActive, false);

  // Turn 3: user confirms implementation -> GRILL_DEACTIVATED_PROMPT lifts the interview-only gate
  responseForTurn = "Implementing the webhook retry queue now.";
  for await (const _ev of streamFn(model, {
    messages: [
      { role: "user", content: "/grill-me Design a webhook retry queue", timestamp: 1 },
      {
        role: "assistant",
        content: [{ type: "text", text: `Summary\n${GRILL_COMPLETE_MARKER}` }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: mapUsage(undefined),
        stopReason: "stop",
        timestamp: 2,
      },
      { role: "user", content: "yes, implement it", timestamp: 4 },
    ],
  } as unknown as Parameters<typeof streamFn>[1])) {
    // consume
  }
  assert.ok(capturedPrompts[2]!.startsWith(GRILL_DEACTIVATED_PROMPT));
  assert.match(capturedPrompts[2]!, /yes, implement it$/);
});

test("stripPiToolInventory strips Pi 1.5.0 <tools>, Pi 1.4.0 <tools>, and legacy Available tools while preserving project_instructions", () => {
  // Pi 1.5.0 tightened system prompt format
  const pi150Prompt = [
    "You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.",
    "",
    "<tools>",
    "- read: Read file contents",
    "- bash: Execute bash commands (ls, grep, find, etc.)",
    "- ask_user_question: Ask the user up to 4 structured questions",
    "",
    "Additional tools may be available.",
    "</tools>",
    "",
    "<rules>",
    "- Be concise in your responses",
    "</rules>",
    "",
    '<project_instructions path="/repo/AGENTS.md">',
    "<tools>",
    "- terraform: infra tool",
    "Additional tools may be available.",
    "</tools>",
    "</project_instructions>",
  ].join("\n");

  const stripped150 = stripPiToolInventory(pi150Prompt);
  assert.doesNotMatch(stripped150, /- ask_user_question:/);
  assert.match(stripped150, /<rules>/);
  // Project instructions must remain untouched
  assert.match(stripped150, /- terraform: infra tool/);

  // Pi 1.4.0 <tools> format
  const pi140Prompt = [
    "Preamble",
    "<tools>",
    "- read: Read file contents",
    "",
    "In addition to the tools above, you may have access to other custom tools depending on the project.",
    "</tools>",
    "<cwd>/tmp</cwd>",
  ].join("\n");
  const stripped140 = stripPiToolInventory(pi140Prompt);
  assert.doesNotMatch(stripped140, /<tools>/);
  assert.match(stripped140, /<cwd>\/tmp<\/cwd>/);

  // Legacy Available tools: format
  const legacyPrompt = [
    "Preamble",
    "Available tools:",
    "- read: Read file contents",
    "In addition to the tools above, you may have access to other custom tools.",
    "After",
  ].join("\n");
  const strippedLegacy = stripPiToolInventory(legacyPrompt);
  assert.doesNotMatch(strippedLegacy, /Available tools:/);
  assert.match(strippedLegacy, /After/);

  // Relayed docs include Pi 1.5.0 mcp.md and codemode.md references
  const relayedDocs = buildAgyRelayedInstructions({
    readme: "/pi/README.md",
    docs: "/pi/docs",
    examples: "/pi/examples",
    cwd: "/work",
  });
  assert.match(relayedDocs, /docs\/mcp\.md/);
  assert.match(relayedDocs, /docs\/codemode\.md/);
  assert.doesNotMatch(relayedDocs, /pi__read/);

  const nativeWrapped = piSystemInstructionsPrompt(relayedDocs);
  assert.match(nativeWrapped, /<session_instructions>/);
  assert.doesNotMatch(nativeWrapped, /pi__read/);

  const piToolsWrapped = piSystemInstructionsPrompt(pi150Prompt);
  assert.match(piToolsWrapped, /<session_instructions>/);
  assert.match(piToolsWrapped, /pi__read/);
  assert.doesNotMatch(piToolsWrapped, /- ask_user_question:/);
});

test("readAgyConversationStepCount reads MAX(idx) + 1 from conversations/<cid>.db and falls back to conversation_summaries.db", async (t) => {
  const stepTmp = await mkdtemp(path.join(tmpdir(), "agy-steps-test-"));
  t.after(() => rm(stepTmp, { recursive: true, force: true }));
  const agyDir = path.join(stepTmp, ".gemini", "antigravity-cli");
  await mkdir(path.join(agyDir, "conversations"), { recursive: true });
  const cidConv = "77777777-1111-4111-8111-111111111111";
  const cidSum = "77777777-2222-4222-8222-222222222222";

  const convDb = new DatabaseSync(path.join(agyDir, "conversations", `${cidConv}.db`));
  convDb.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY); INSERT INTO steps VALUES (0), (542);");
  convDb.close();

  const sumDb = new DatabaseSync(path.join(agyDir, "conversation_summaries.db"));
  sumDb.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, step_count INTEGER);");
  sumDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?)").run(cidSum, 205);
  sumDb.close();

  assert.equal(readAgyConversationStepCount(cidConv, stepTmp), 543);
  assert.equal(readAgyConversationStepCount(cidSum, stepTmp), 205);
  assert.equal(readAgyConversationStepCount("invalid-id", stepTmp), undefined);
});

test("renderFooterLines clips long gitBranch/sessionName and keeps model + thinking intact on Row 1", () => {
  const plainTheme = {
    fg: (_color: string, text: string) => text,
  };
  const emptyTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };

  const longLabels = renderFooterLines({
    width: 120,
    cwd: "/Users/rongmauhong/Documents/Repo/ragnarok",
    home: "/Users/rongmauhong",
    gitBranch: "worktree/feat-very-long-branch-name-that-would-crowd-row1",
    sessionName: "Investigate TianZuo555 pi-extensions commits and port reload guards",
    provider: "antigravity",
    modelId: "gemini-4-argon",
    reasoning: true,
    thinkingLevel: "medium",
    availableProviderCount: 2,
    usageTotals: emptyTotals,
    theme: plainTheme,
  });

  assert.match(longLabels[0]!, /\(⎇ worktree\/feat-very-long-bra…\)/);
  assert.match(longLabels[0]!, /• Investigate TianZuo555 pi-e…/);
  assert.match(longLabels[0]!, /gemini-4-argon • medium$/);

  // Even on a narrow 72-column pane, Row 1 truncates the left location instead of chopping the model name.
  const narrow = renderFooterLines({
    width: 72,
    cwd: "/Users/rongmauhong/Documents/Repo/ragnarok/tools/lani-web-sidecar",
    home: "/Users/rongmauhong",
    gitBranch: "worktree/feat-very-long-branch-name",
    sessionName: "Long session name on narrow pane",
    provider: "antigravity",
    modelId: "gemini-4-argon",
    reasoning: true,
    thinkingLevel: "medium",
    availableProviderCount: 2,
    usageTotals: emptyTotals,
    theme: plainTheme,
  });

  const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
  assert.match(stripAnsi(narrow[0]!), /…\s+gemini-4-argon • medium$/);
});

function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let v = value;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function encodeVarintField(fieldNumber: number, value: number): Buffer {
  return Buffer.concat([encodeVarint(fieldNumber * 8), encodeVarint(value)]);
}

function encodeBytesField(fieldNumber: number, payload: Buffer | string): Buffer {
  const buf = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  return Buffer.concat([encodeVarint(fieldNumber * 8 + 2), encodeVarint(buf.length), buf]);
}

function buildStepPayloadWithUsageAndSummary(opts: {
  inputTokens?: number;
  cacheReadTokens?: number;
  thinking?: string;
  checkpointSummary?: string;
}): Buffer {
  const parts: Buffer[] = [];
  if (opts.inputTokens !== undefined || opts.cacheReadTokens !== undefined) {
    const genMeta = Buffer.concat([
      opts.inputTokens !== undefined ? encodeVarintField(2, opts.inputTokens) : Buffer.alloc(0),
      opts.cacheReadTokens !== undefined
        ? encodeVarintField(5, opts.cacheReadTokens)
        : Buffer.alloc(0),
    ]);
    const stepMeta = encodeBytesField(9, genMeta);
    parts.push(encodeBytesField(5, stepMeta));
  }
  if (opts.thinking !== undefined) {
    const planner = encodeBytesField(3, opts.thinking);
    parts.push(encodeBytesField(20, planner));
  }
  if (opts.checkpointSummary !== undefined) {
    const cp = encodeBytesField(5, opts.checkpointSummary);
    parts.push(encodeBytesField(30, cp));
  }
  return Buffer.concat(parts);
}

test("AgyThoughtTracker detects live compaction from SQLite + CLI logs and extracts checkpoint summaries", async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), "pi-agy-compaction-tracker-"));
  try {
    const conversationsDir = path.join(tmp, "conversations");
    const logDir = path.join(tmp, "log");
    await mkdir(conversationsDir, { recursive: true });
    await mkdir(logDir, { recursive: true });

    const cid = "28c3b74b-e5fd-46d2-abfc-c7d0b70ef674";
    const dbPath = path.join(conversationsDir, `${cid}.db`);
    const logPath = path.join(logDir, "cli-20261105_072754.log");

    const db = new DatabaseSync(dbPath);
    db.exec(
      "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
    );
    // Seed turn history: user_input(87), planner(90) with 245,349 context tokens, tool(92) DONE
    db.prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)").run(
      87,
      14,
      3,
      Buffer.from([0x08, 14]),
    );
    db.prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)").run(
      90,
      15,
      3,
      buildStepPayloadWithUsageAndSummary({ inputTokens: 6_439, cacheReadTokens: 238_910 }),
    );
    db.prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)").run(
      92,
      132,
      3,
      Buffer.from("bash tool output"),
    );

    await writeFile(
      logPath,
      `I1105 07:36:32.000000 1 conversation_manager.go:874] Forwarding user message to conversation ${cid} (items=1, media=0)\n`,
      "utf8",
    );

    let nowMs = 1_700_000_000_000;
    const tracker = new AgyThoughtTracker(cid, conversationsDir, {
      logDir,
      now: () => nowMs,
    });

    // Initial poll: baseline captured, not compacting, lastContextTokens = 245,349
    const p0 = tracker.poll();
    assert.equal(p0.isCompacting, false);
    assert.equal(p0.lastContextTokens, 245_349);
    assert.equal(p0.awaitingPlannerAfterStep, true);

    // Safety monitor LLM call (sir_flash_lite) must NOT trigger isCompacting
    await writeFile(
      logPath,
      [
        `I1105 07:36:32.000000 1 conversation_manager.go:874] Forwarding user message to conversation ${cid} (items=1, media=0)`,
        `I1105 07:37:55.513869 4794 llm_monitor.go:712] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)`,
        `I1105 07:37:56.265503 4796 http_helpers.go:365] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse Trace: 0x1`,
        `I1105 07:37:57.545955 4793 runner.go:839] Monitor sir_flash_lite FINISHED: triggered=false`,
        "",
      ].join("\n"),
      "utf8",
    );
    nowMs += 3_000;
    assert.equal(tracker.poll().isCompacting, false);

  // Compaction streamGenerateContent starts without a new SQLite step.
  // First verify a Gemini 4 (512k) tracker at ~245k does NOT falsely claim isCompacting!
  const gemini4Tracker = new AgyThoughtTracker(cid, conversationsDir, {
    logDir,
    modelId: "gemini-4-neon",
    now: () => nowMs,
  });
  assert.equal(gemini4Tracker.poll().isCompacting, false);

  await writeFile(
    logPath,
    [
      `I1105 07:36:32.000000 1 conversation_manager.go:874] Forwarding user message to conversation ${cid} (items=1, media=0)`,
      `I1105 07:37:55.513869 4794 llm_monitor.go:712] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)`,
      `I1105 07:37:56.265503 4796 http_helpers.go:365] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse Trace: 0x1`,
      `I1105 07:37:57.545955 4793 runner.go:839] Monitor sir_flash_lite FINISHED: triggered=false`,
      `I1105 07:38:08.577324 4828 http_helpers.go:365] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse Trace: 0x8fc6`,
      "",
    ].join("\n"),
    "utf8",
  );
  // Before 1.5s grace: still false
  nowMs += 500;
  assert.equal(tracker.poll().isCompacting, false);
  assert.equal(gemini4Tracker.poll().isCompacting, false);

  // After 1.5s: default tracker (>=100k) triggers, while Gemini 4 (512k -> 358k threshold) stays false at 245k!
  nowMs += 1_500;
  assert.equal(gemini4Tracker.poll().isCompacting, false);
  gemini4Tracker.close();
  nowMs -= 1_500;

    // After 1.5s with no new SQLite step: isCompacting turns true!
    nowMs += 1_500;
    const pCompacting = tracker.poll();
    assert.equal(pCompacting.isCompacting, true);

    // When an active child subagent/swarm worker has fresh transcript writes (`<= 15s`),
    // shared-log `:streamGenerateContent` lines must NOT falsely report `isCompacting`.
    const childCid = "99999999-9999-4999-8999-999999999999";
    const parentSubDir = path.join(tmp, "brain", cid, ".system_generated", "subagents");
    const childLogDir = path.join(tmp, "brain", childCid, ".system_generated", "logs");
    await mkdir(parentSubDir, { recursive: true });
    await mkdir(childLogDir, { recursive: true });
    await writeFile(
      path.join(parentSubDir, `${childCid}.json`),
      JSON.stringify({ conversationId: childCid, state: "SUBAGENT_STATE_ALIVE" }),
      "utf8",
    );
    const childTranscript = path.join(childLogDir, "transcript.jsonl");
    await writeFile(childTranscript, '{"step_index":9}\n', "utf8");
    const childMtimeMs = (await stat(childTranscript)).mtimeMs;
    let childNowMs = childMtimeMs + 1_000;
    const childTracker = new AgyThoughtTracker(cid, conversationsDir, {
      logDir,
      now: () => childNowMs,
    });
    assert.equal(childTracker.poll().isCompacting, false);
    childNowMs += 2_000;
    assert.equal(childTracker.poll().isCompacting, false);
    childTracker.close();
    await rm(path.join(tmp, "brain"), { recursive: true, force: true });

    // Canceled checkpoint (status = 5) does not emit a completed checkpoint summary
    db.prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)").run(
      93,
      23,
      5,
      Buffer.from([0x08, 23]),
    );
    nowMs += 500;
    const pCanceled = tracker.poll();
    assert.equal(pCanceled.checkpoints.length, 0);

    // Completed checkpoint (step_type = 23, status = 3) lands with usage + <summary> markdown
    const rawSummary = "<summary>\n1. **Task Overview**\n   - Compacted 92 steps.\n</summary>";
    const cpPayload = buildStepPayloadWithUsageAndSummary({
      inputTokens: 9_543,
      cacheReadTokens: 250_195,
      checkpointSummary: rawSummary,
    });
    assert.equal(extractContextTokensFromStepPayload(cpPayload), 259_738);
    assert.equal(
      extractCheckpointSummaryFromStepPayload(cpPayload),
      "1. **Task Overview**\n   - Compacted 92 steps.",
    );
    assert.equal(cleanAgyCheckpointSummary(rawSummary), "1. **Task Overview**\n   - Compacted 92 steps.");

    db.prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)").run(
      94,
      23,
      3,
      cpPayload,
    );
    nowMs += 500;
    const pDone = tracker.poll();
    assert.equal(pDone.isCompacting, false);
    assert.equal(pDone.checkpoints.length, 1);
    assert.deepEqual(pDone.checkpoints[0], {
      stepId: 94,
      beforeTokens: 259_738,
      summary: "1. **Task Overview**\n   - Compacted 92 steps.",
    });

    // Subsequent poll does not duplicate the checkpoint
    assert.equal(tracker.poll().checkpoints.length, 0);

    tracker.close();
    db.close();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("AgyDriverSession survives >90s compaction silence via compaction grace and enriches checkpoint activity", async (t) => {
  const { spawn } = await import("node:child_process");
  const tmp = await mkdtemp(path.join(tmpdir(), "pi-agy-driver-compaction-"));
  const conversationsDir = path.join(tmp, "conversations");
  const logDir = path.join(tmp, "log");
  await mkdir(conversationsDir, { recursive: true });
  await mkdir(logDir, { recursive: true });

  const cid = "d794b713-e10c-48dc-aa1d-1917b0c887a2";
  const dbPath = path.join(conversationsDir, `${cid}.db`);
  const logPath = path.join(logDir, "cli-20261105_080000.log");

  const db = new DatabaseSync(dbPath);
  db.exec(
    "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
  );
  db.prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)").run(
    710,
    14,
    3,
    Buffer.from([0x08, 14]),
  );
  db.prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)").run(
    711,
    15,
    3,
    buildStepPayloadWithUsageAndSummary({ inputTokens: 9_000, cacheReadTokens: 241_000 }),
  );
  db.prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)").run(
    712,
    132,
    3,
    Buffer.from("large tool output"),
  );
  await writeFile(
    logPath,
    `I1105 08:00:00.000000 1 conversation_manager.go:874] Forwarding user message to conversation ${cid} (items=1, media=0)\n`,
    "utf8",
  );

  let fakeNowMs = Date.now();
  const driver = new AgyDriverSession();
  driver.setThoughtTrackerFactory(
    (convId) =>
      new AgyThoughtTracker(convId ?? cid, conversationsDir, {
        logDir,
        now: () => fakeNowMs,
      }),
  );
  t.after(async () => {
    await driver.close("shutdown");
    db.close();
    await rm(tmp, { recursive: true, force: true });
  });

  // Insert completed checkpoint into SQLite after 220ms (past two 80ms stall budgets!)
  const cpPayload = buildStepPayloadWithUsageAndSummary({
    inputTokens: 9_543,
    cacheReadTokens: 250_195,
    checkpointSummary: "<summary>\nCompacted summary body\n</summary>",
  });

  const activities: Array<{ type: string; [k: string]: unknown }> = [];
  const childScript = `
    const fs = require("node:fs");
    let started = false;
    let finished = false;
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      if (!started) {
        started = true;
        process.stdout.write(JSON.stringify({ event: "init", conversation_id: "${cid}" }) + "\\n");
        fs.appendFileSync(${JSON.stringify(logPath)}, "I1105 08:00:01.000000 2 http_helpers.go:365] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse Trace: 0xabc\\n");
      }
      if (!finished && chunk.includes("FINISH_COMPACTION")) {
        finished = true;
        process.stdout.write(JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: "${cid}",
            step_index: 715,
            state: "DONE",
            step_type: "checkpoint",
            duration_seconds: 77.6
          }
        }) + "\\n");
        process.stdout.write(JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: "${cid}",
            step_index: 716,
            state: "DONE",
            step_type: "agent_response",
            text_delta: "Post-compaction answer.",
            usage: { input_tokens: 1418, cache_read_tokens: 10646, output_tokens: 622 }
          }
        }) + "\\n");
        process.stdout.write(JSON.stringify({
          event: "result",
          result: {
            conversation_id: "${cid}",
            status: "SUCCESS",
            response: "Post-compaction answer.",
            usage: { input_tokens: 1418, cache_read_tokens: 10646, output_tokens: 622 }
          }
        }) + "\\n");
      }
    });
  `;

  let childProc: ReturnType<typeof spawn> | undefined;
  let clockTimer: ReturnType<typeof setInterval> | undefined;
  let finishPollTimer: ReturnType<typeof setInterval> | undefined;
  let finishedCompaction = false;
  t.after(() => {
    if (clockTimer) clearInterval(clockTimer);
    if (finishPollTimer) clearInterval(finishPollTimer);
  });

  const outcome = await driver.run({
    prompt: "continue after tool",
    conversationId: cid,
    binary: process.execPath,
    inactivityTimeoutMs: 70,
    onActivity: (act) => activities.push(act as unknown as { type: string; [k: string]: unknown }),
    spawnOverride: () => {
      clockTimer = setInterval(() => {
        fakeNowMs += 1_000;
      }, 45);
      clockTimer.unref?.();
      const startedAt = Date.now();
      // Wait deterministically for compaction grace to actually fire before writing
      // the completed checkpoint and asking the fake child to finish the turn.
      finishPollTimer = setInterval(() => {
        if (finishedCompaction) return;
        const sawCompactingGrace = driver
          .snapshot()
          .lifecycle.some((entry) => entry.includes("stall:compacting:"));
        if (!sawCompactingGrace && Date.now() - startedAt < 2_500) return;
        finishedCompaction = true;
        if (finishPollTimer) {
          clearInterval(finishPollTimer);
          finishPollTimer = undefined;
        }
        if (clockTimer) {
          clearInterval(clockTimer);
          clockTimer = undefined;
        }
        db.prepare(
          "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)",
        ).run(715, 23, 3, cpPayload);
        childProc?.stdin?.write("FINISH_COMPACTION\n");
      }, 10);
      finishPollTimer.unref?.();
      childProc = spawn(process.execPath, ["-e", childScript], {
        stdio: ["pipe", "pipe", "pipe"],
        detached: true,
      });
      return childProc;
    },
  });

  assert.equal(outcome.status, "OK");
  assert.equal(outcome.response, "Post-compaction answer.");
  assert.ok(driver.snapshot().lifecycle.some((entry) => entry.includes("stall:compacting:")));

  const compactingStart = activities.find((a) => a.type === "compacting" && a.active === true);
  assert.ok(compactingStart);
  assert.equal(compactingStart.beforeTokens, 250_000);

  const compactingEnd = activities.find((a) => a.type === "compacting" && a.active === false);
  assert.ok(compactingEnd);

  const checkpointAct = activities.find((a) => a.type === "checkpoint");
  assert.ok(checkpointAct);
  assert.equal(checkpointAct.stepId, 715);
  assert.equal(checkpointAct.durationSeconds, 77.6);
  assert.equal(checkpointAct.beforeTokens, 259_738);
  assert.equal(checkpointAct.summary, "Compacted summary body");
});

test("reduceAgyStream parses checkpoint steps and resolveBranchContextFootprint clears pre-compaction tokens until post-compaction usage", () => {
  const outcome = reduceAgyStream(
    [
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "conv-cp",
          step_index: 10,
          state: "ACTIVE",
          step_type: "checkpoint",
        },
      }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "conv-cp",
          step_index: 10,
          state: "DONE",
          step_type: "checkpoint",
          duration_seconds: 42.5,
          usage: { input_tokens: 10_000, cache_read_tokens: 240_000 },
        },
      }),
      JSON.stringify({
        event: "result",
        result: { conversation_id: "conv-cp", status: "SUCCESS", response: "ok" },
      }),
    ].join("\n"),
  );

  assert.deepEqual(outcome.activities[0], { type: "compacting", active: true });
  assert.deepEqual(outcome.activities[1], {
    type: "checkpoint",
    stepId: 10,
    conversationId: "conv-cp",
    durationSeconds: 42.5,
    beforeTokens: 250_000,
  });

  // Immediately after checkpoint lands (before post-compaction usage), stale 245k is cleared
  const midTurnBranch = [
    {
      type: "message",
      message: {
        role: "assistant",
        provider: "antigravity",
        usage: { input: 6_439, cacheRead: 238_910, output: 100 },
      },
    },
    {
      type: "custom",
      customType: AGY_COMPACTION_ENTRY,
      data: {
        version: 1,
        beforeTokens: 259_738,
        summary: "Compacted summary",
        detectedAt: "2026-11-05T08:00:00.000Z",
      },
    },
  ];
  const midFootprint = resolveBranchContextFootprint(midTurnBranch);
  assert.equal(midFootprint.agyTokens, undefined);

  // Once the post-compaction assistant message lands, new compacted token count is used
  const settledBranch = [
    ...midTurnBranch,
    {
      type: "message",
      message: {
        role: "assistant",
        provider: "antigravity",
        usage: { input: 1_418, cacheRead: 10_646, output: 622 },
      },
    },
  ];
  const settledFootprint = resolveBranchContextFootprint(settledBranch);
  assert.equal(settledFootprint.agyTokens, 12_064);

  // piHistoryBootstrap preserves AGY_COMPACTION_ENTRY summary on fork/tree/fallback
  const oldUserMsg = { role: "user", content: "Old message before compaction" };
  const oldAssistantMsg = {
    role: "assistant",
    content: [{ type: "text", text: "Old assistant response before compaction" }],
  };
  const newTurnUserMsg = { role: "user", content: "New turn after compaction" };
  const bootstrapWithoutPostMessages = piHistoryBootstrap(
    {
      messages: [oldUserMsg, oldAssistantMsg, newTurnUserMsg],
    } as unknown as Parameters<typeof piHistoryBootstrap>[0],
    0,
    [
      { type: "message", message: oldUserMsg },
      { type: "message", message: oldAssistantMsg },
      {
        type: "custom",
        customType: AGY_COMPACTION_ENTRY,
        data: {
          version: 1,
          beforeTokens: 259_738,
          summary: "1. **Task Overview**\n   - Compacted task details",
        },
      },
      { type: "message", message: newTurnUserMsg },
    ],
  );
  assert.ok(
    bootstrapWithoutPostMessages?.includes(
      "[Earlier history compacted]\n<summary>\n1. **Task Overview**\n   - Compacted task details\n</summary>",
    ),
  );
  assert.ok(!bootstrapWithoutPostMessages?.includes("Old message before compaction"));
  assert.ok(!bootstrapWithoutPostMessages?.includes("Old assistant response before compaction"));

  const postUserMsg = { role: "user", content: "Post-compaction question" };
  const postAssistantMsg = {
    role: "assistant",
    content: [{ type: "text", text: "Post-compaction answer" }],
  };
  const followUpUserMsg = { role: "user", content: "Follow-up prompt" };
  const bootstrapWithPostMessages = piHistoryBootstrap(
    {
      messages: [oldUserMsg, oldAssistantMsg, postUserMsg, postAssistantMsg, followUpUserMsg],
    } as unknown as Parameters<typeof piHistoryBootstrap>[0],
    0,
    [
      { type: "message", message: oldUserMsg },
      { type: "message", message: oldAssistantMsg },
      {
        type: "custom",
        customType: AGY_COMPACTION_ENTRY,
        data: {
          version: 1,
          beforeTokens: 259_738,
          summary: "1. **Task Overview**\n   - Compacted task details",
        },
      },
      { type: "message", message: postUserMsg },
      { type: "message", message: postAssistantMsg },
      { type: "message", message: followUpUserMsg },
    ],
  );
  assert.ok(
    bootstrapWithPostMessages?.includes(
      [
        "[Earlier history compacted]",
        "<summary>",
        "1. **Task Overview**",
        "   - Compacted task details",
        "</summary>",
        "user:\nPost-compaction question\n\nassistant:\nPost-compaction answer",
      ].join("\n"),
    ),
  );
  assert.ok(!bootstrapWithPostMessages?.includes("Old message before compaction"));
});

test("AntigravityRuntime slides turnTimeoutMs on forward step/SQLite progress and still times out hung steps", async (t) => {
  const sleep = (ms: number, signal?: AbortSignal) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });

  let callCount = 0;
  const runtime = createAntigravityRuntime(async (request) => {
    callCount += 1;
    request.onConversation?.("conv-sliding-timeout");
    if (callCount === 1) {
      // Total duration ~195ms > timeoutMs (90ms), but forward progress arrives every ~45ms.
      await sleep(45, request.signal);
      request.onActivity?.({
        type: "tool_start",
        stepId: 1,
        name: "mcp_pi_test_pi__read",
        args: { path: "a.cpp" },
      });
      await sleep(50, request.signal);
      request.onActivity?.({
        type: "tool_done",
        stepId: 1,
        name: "mcp_pi_test_pi__read",
        args: { path: "a.cpp" },
        output: "ok",
      });
      // Simulate silent SQLite step_payload byte growth (e.g. 80KB edit generation).
      await sleep(50, request.signal);
      request.onProgress?.();
      await sleep(50, request.signal);
      assert.equal(request.signal?.aborted, false);
      const result = {
        type: "result" as const,
        status: "OK" as const,
        response: "Ported hooks successfully.",
      };
      request.onActivity?.(result);
      return {
        conversationId: "conv-sliding-timeout",
        status: "OK",
        response: result.response,
        activities: [result],
        finished: true,
      };
    }

    // Second turn: starts one tool and then only repeats ACTIVE echoes for the same stepId.
    request.onActivity?.({
      type: "tool_start",
      stepId: 2,
      name: "mcp_pi_test_pi__bash",
      args: { command: "sleep 999" },
    });
    await sleep(45, request.signal);
    request.onActivity?.({
      type: "tool_start",
      stepId: 2,
      name: "mcp_pi_test_pi__bash",
      args: { command: "sleep 999" },
    });
    await sleep(90, request.signal);
    assert.equal(request.signal?.aborted, true);
    return {
      conversationId: "conv-sliding-timeout",
      status: "ERROR",
      response: "",
      error: "agy turn was aborted.",
      activities: [],
      finished: true,
    };
  });
  t.after(() => runtime.dispose());

  const service = runtime.runSync(AntigravityRuntime);

  // 1. Active multi-step turn outlives initial 90ms timeoutMs cleanly.
  const okController = await runtime.runPromise(
    service.beginStreamTurn({
      prompt: "Port hooks",
      modelId: "gemini-4-argon",
      timeoutMs: 90,
    }),
  );
  const okActivities = [];
  for (;;) {
    const item = await okController.next();
    if (item === null) break;
    okActivities.push(item);
  }
  await runtime.runPromise(service.finishTurn);
  assert.ok(okActivities.some((a) => a.type === "result" && a.status === "OK"));

  // 2. Hung step (even with repeated ACTIVE echoes for the same tool step) still times out.
  const hungController = await runtime.runPromise(
    service.beginStreamTurn({
      prompt: "Run deadlocked command",
      modelId: "gemini-4-argon",
      timeoutMs: 90,
    }),
  );
  await assert.rejects(
    async () => {
      while ((await hungController.next()) !== null) {
        // drain until timeout failure
      }
    },
    /agy logical turn timed out after/,
  );
  await runtime.runPromise(service.finishTurn);
});

test("restorableAgyGoalState persists active/paused goal on branch, clears on inactive, and isolates forks", () => {
  const sessionId = "01a19fd8-a700-7719-966c-3900203d9f6a";
  const activeBranch = [
    {
      type: "custom",
      customType: AGY_GOAL_STATE_ENTRY,
      data: {
        version: 1,
        kind: "active",
        sessionId,
        request: "Hoàn thiện đợt 1 tương thích client 2026-10-21",
        startedAt: 1700000000000,
        continuations: 4,
        boost: true,
        paused: true,
      },
    },
  ];
  const restored = restorableAgyGoalState(activeBranch, sessionId);
  assert.equal(restored?.request, "Hoàn thiện đợt 1 tương thích client 2026-10-21");
  assert.equal(restored?.continuations, 4);
  assert.equal(restored?.boost, true);
  assert.equal(restored?.paused, true);

  // Fork with different sessionId does not auto-resume continuation loop,
  // while sessionId-agnostic history bootstrap still sees the branch goal.
  assert.equal(restorableAgyGoalState(activeBranch, "forked-session-id"), undefined);
  assert.equal(
    restorableAgyGoalState(activeBranch)?.request,
    "Hoàn thiện đợt 1 tương thích client 2026-10-21",
  );

  const clearedBranch = [
    ...activeBranch,
    {
      type: "custom",
      customType: AGY_GOAL_STATE_ENTRY,
      data: { version: 1, kind: "inactive", sessionId },
    },
  ];
  assert.equal(restorableAgyGoalState(clearedBranch, sessionId), undefined);
});

test("scopeCompactionPreparationToAgyCheckpoint trims pre-checkpoint history/fileOps and leaves non-agy sessions untouched", () => {
  // 1. Pure non-agy session without pi-agy-compaction: completely untouched.
  const nonAgyMsg = {
    role: "assistant",
    content: [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "/repo/a.ts" } }],
  };
  const nonAgyPrep = {
    firstKeptEntryId: "keep-1",
    messagesToSummarize: [nonAgyMsg],
    turnPrefixMessages: [],
    isSplitTurn: false,
    tokensBefore: 185_000,
    previousSummary: undefined as string | undefined,
    fileOps: {
      read: new Set(["/repo/a.ts"]),
      written: new Set<string>(),
      edited: new Set<string>(),
    },
  };
  const untouched = scopeCompactionPreparationToAgyCheckpoint(
    nonAgyPrep,
    [{ type: "message", message: nonAgyMsg }],
    { isAntigravityProvider: false },
  );
  assert.equal(untouched.scoped, false);
  assert.equal(nonAgyPrep.tokensBefore, 185_000);
  assert.equal(nonAgyPrep.messagesToSummarize.length, 1);
  assert.deepEqual([...nonAgyPrep.fileOps.read], ["/repo/a.ts"]);

  // 2. Session with multi-day pre-checkpoint history + post-checkpoint delta:
  // drops pre-checkpoint messages and stale 3-day fileOps, seeds previousSummary from agy checkpoint.
  const day1User = { role: "user", content: "Day 1 old lani-server task", timestamp: 1000 };
  const day1Asst = {
    role: "assistant",
    timestamp: 1010,
    content: [{ type: "toolCall", id: "old1", name: "read", arguments: { path: "/old/day1.cpp" } }],
  };
  const goalUser = { role: "user", content: "/goal Port client 2026-10-21 hooks", timestamp: 2000 };
  const postCheckpointUser = { role: "user", content: "continue", timestamp: 3000 };
  const postCheckpointAsst = {
    role: "assistant",
    timestamp: 3010,
    content: [
      {
        type: "toolCall",
        id: "new1",
        name: "edit",
        arguments: { path: "/new/compat_itemdesc_hooks.cpp" },
      },
    ],
  };

  const mixedBranch = [
    { type: "message", message: day1User },
    { type: "message", message: day1Asst },
    { type: "message", message: goalUser },
    {
      type: "custom",
      customType: AGY_COMPACTION_ENTRY,
      timestamp: "1970-01-01T00:00:02.500Z",
      data: {
        version: 1,
        beforeTokens: 298_000,
        afterTokens: 24_000,
        summary: "1. **Task Overview**\n   - Active goal: Port client 2026-10-21 hooks.",
        detectedAt: "1970-01-01T00:00:02.500Z",
      },
    },
    { type: "message", message: postCheckpointUser },
    { type: "message", message: postCheckpointAsst },
  ];

  const agyPrep = {
    firstKeptEntryId: "keep-tail",
    messagesToSummarize: [day1User, day1Asst, goalUser, postCheckpointUser],
    turnPrefixMessages: [postCheckpointAsst],
    isSplitTurn: true,
    tokensBefore: 6_264_872,
    previousSummary: undefined as string | undefined,
    fileOps: {
      read: new Set(["/old/day1.cpp"]),
      written: new Set<string>(),
      edited: new Set(["/new/compat_itemdesc_hooks.cpp"]),
    },
  };

  const scoped = scopeCompactionPreparationToAgyCheckpoint(agyPrep, mixedBranch, {
    isAntigravityProvider: true,
    agyContextTokens: 254_598,
  });
  assert.equal(scoped.scoped, true);
  assert.equal(scoped.immediateCompaction, undefined);
  assert.equal(agyPrep.tokensBefore, 254_598);
  assert.match(agyPrep.previousSummary ?? "", /Port client 2026-10-21 hooks/);
  assert.deepEqual(agyPrep.messagesToSummarize, [postCheckpointUser]);
  assert.deepEqual(agyPrep.turnPrefixMessages, [postCheckpointAsst]);
  assert.deepEqual([...agyPrep.fileOps.read], []);
  assert.deepEqual([...agyPrep.fileOps.edited], ["/new/compat_itemdesc_hooks.cpp"]);
});

test("piHistoryBootstrap pins summary and active /goal at head without file-list tail eviction", () => {
  const hugeReadFiles = Array.from(
    { length: 900 },
    (_, i) => `/Users/dev/repo/module_${i}/very_long_source_filename_${i}.cpp`,
  ).join("\n");
  const piCompactionUserMsg = {
    role: "user",
    content: [
      {
        type: "text",
        text:
          "The conversation history before this point was compacted into the following summary:\n\n" +
          "<summary>\n## Goal\nPreserve dual-client 0219 + 1021 compatibility.\n\n" +
          `<read-files>\n${hugeReadFiles}\n</read-files>\n</summary>`,
      },
    ],
  };
  const recentTurn = {
    role: "assistant",
    content: [{ type: "text", text: `Recent progress: ${"x".repeat(55_000)}` }],
  };
  const latestContinue = { role: "user", content: "continue" };

  const branch = [
    {
      type: "custom",
      customType: AGY_GOAL_STATE_ENTRY,
      data: {
        version: 1,
        kind: "active",
        sessionId: "sess-1",
        request: "Hoàn thiện đợt 1 tương thích in-game cho client 2026-10-21",
        startedAt: 1000,
        continuations: 2,
        paused: true,
      },
    },
    { type: "compaction", summary: "...", tokensBefore: 250_000 },
    { type: "message", message: recentTurn },
    { type: "message", message: latestContinue },
  ];

  const context = {
    messages: [piCompactionUserMsg, recentTurn, latestContinue],
  } as unknown as Parameters<typeof piHistoryBootstrap>[0];

  const restored = piHistoryBootstrap(context, 0, branch);
  assert.ok(restored);
  // Active /goal reminder AND the prose ## Goal inside <summary> remain intact at the top!
  assert.ok(restored.includes("[Active /goal objective]"));
  assert.ok(restored.includes("Hoàn thiện đợt 1 tương thích in-game cho client 2026-10-21"));
  assert.ok(restored.includes("## Goal\nPreserve dual-client 0219 + 1021 compatibility."));
  assert.ok(restored.includes("earlier paths omitted"));

  // Direct test of boundCompactionSummaryFileLists (including $ paths) and boundSummarizationPrompt
  const dollarPaths = Array.from({ length: 100 }, (_, i) => `/repo/routes/$id/$&_${i}.tsx`).join("\n");
  const boundedSummary = boundCompactionSummaryFileLists(
    `Prose head\n<read-files>\n${dollarPaths}\n</read-files>`,
    500,
  );
  assert.ok(boundedSummary.startsWith("Prose head\n<read-files>"));
  assert.ok(boundedSummary.includes("$id/$&_99.tsx"));
  assert.ok(!boundedSummary.includes("<read-files>\n/repo/routes/$id/$&_0.tsx"));

  // Even when the original /goal user turn is still in context.messages[0] and gets tail-sliced off by maxHistoryChars,
  // piHistoryBootstrap pins [Active /goal objective] at the head of the final transcript.
  const goalTurnMsg = { role: "user" as const, content: "Hoàn thiện đợt 1 tương thích in-game cho client 2026-10-21" };
  const fillerTurnMsg = { role: "assistant" as const, content: [{ type: "text" as const, text: "x".repeat(70_000) }] };
  const uncompactedBranch = [
    {
      type: "custom" as const,
      customType: AGY_GOAL_STATE_ENTRY,
      data: {
        version: 1,
        kind: "active" as const,
        sessionId: "sess-1",
        request: "Hoàn thiện đợt 1 tương thích in-game cho client 2026-10-21",
        startedAt: 1_000,
        continuations: 3,
        boost: true,
        paused: true,
      },
    },
  ];
  const uncompactedRestored = piHistoryBootstrap(
    {
      messages: [goalTurnMsg, fillerTurnMsg, latestContinue],
    } as unknown as Parameters<typeof piHistoryBootstrap>[0],
    0,
    uncompactedBranch,
  );
  assert.ok(uncompactedRestored);
  assert.ok(uncompactedRestored.includes("[Active /goal objective]"));
  assert.ok(uncompactedRestored.includes("Hoàn thiện đợt 1 tương thích in-game cho client 2026-10-21"));

  const hugePrompt = `<conversation>\nEARLY_CONTEXT_${"a".repeat(90_000)}\nLATE_GOAL_SPEC_${"b".repeat(90_000)}\n</conversation>\n\n<previous-summary>\nKeep me\n</previous-summary>\n\nSummarize.`;
  const boundedPrompt = boundSummarizationPrompt(hugePrompt, 50_000);
  assert.ok(boundedPrompt.length <= 50_000);
  assert.ok(boundedPrompt.startsWith("<conversation>\nEARLY_CONTEXT_"));
  assert.ok(boundedPrompt.includes("</conversation>\n\n<previous-summary>\nKeep me\n</previous-summary>\n\nSummarize."));
  assert.ok(boundedPrompt.includes("middle conversation omitted"));
});

test("agy 1.5.0 alignment: Retry-After backoff tracking, readOnlyPermissions args, and AGY_ERROR stderr parsing", async (t) => {
  // 1. Go duration parser + AgyThoughtTracker Retry-After backoff window
  assert.equal(parseGoDurationMs("500ms"), 500);
  assert.equal(parseGoDurationMs("12s"), 12_000);
  assert.equal(parseGoDurationMs("1m0s"), 60_000);
  assert.equal(parseGoDurationMs("1m30.5s"), 90_500);
  assert.equal(parseGoDurationMs("invalid"), undefined);

  const root = await mkdtemp(path.join(tmpdir(), "agy-150-retry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const convsDir = path.join(root, "conversations");
  const logDir = path.join(root, "log");
  await mkdir(convsDir, { recursive: true });
  await mkdir(logDir, { recursive: true });

  const cid = "conv-retry-150";
  const logFile = path.join(logDir, "cli-20261105_140000.log");
  let fakeNow = new Date(2026, 10, 5, 14, 0, 10, 0).getTime();
  await writeFile(
    logFile,
    `I1105 14:00:09.000000 1 server.go:100] Sending user message to conversation ${cid}\n`,
    "utf8",
  );

  const tracker = new AgyThoughtTracker(cid, convsDir, {
    logDir,
    now: () => fakeNow,
  });
  assert.equal(tracker.sync(cid, () => {}), false);
  assert.equal(tracker.isRetrying, false);

  // Append an agy 1.5.0 60s Retry-After backoff line (> 45s stallBaseMs)
  await writeFile(
    logFile,
    `I1105 14:00:09.000000 1 server.go:100] Sending user message to conversation ${cid}\n` +
      `W1105 14:00:12.000000 1 http_helpers.go:410] Encountered retryable api error. retrying in 1m0s. Error (429): RESOURCE_EXHAUSTED\n`,
    "utf8",
  );
  fakeNow = new Date(2026, 10, 5, 14, 0, 12, 500).getTime();
  assert.equal(tracker.sync(cid, () => {}), true);
  assert.equal(tracker.agentProgressed, true);
  assert.equal(tracker.isRetrying, true);

  // At +46s into the 60s Retry-After sleep (past 45s stallBaseMs), isRetrying stays true!
  fakeNow = new Date(2026, 10, 5, 14, 0, 58, 500).getTime();
  assert.equal(tracker.sync(cid, () => {}), false);
  assert.equal(tracker.isRetrying, true);

  // Once delay + 15s grace expires with no new retry or step, isRetrying clears so real hangs still fail.
  fakeNow = new Date(2026, 10, 5, 14, 1, 30, 0).getTime();
  tracker.sync(cid, () => {});
  assert.equal(tracker.isRetrying, false);

  // agy 1.5.10 retries Retry-After delays up to 4 minutes (e.g. 3m30s): stays retrying past 2 minutes!
  await writeFile(
    logFile,
    `I1105 14:00:09.000000 1 server.go:100] Sending user message to conversation ${cid}\n` +
      `W1105 14:00:12.000000 1 http_helpers.go:410] Encountered retryable api error. retrying in 1m0s. Error (429): RESOURCE_EXHAUSTED\n` +
      `W1105 14:01:35.000000 1 http_helpers.go:410] Encountered retryable api error. retrying in 3m30s. Error (429): RESOURCE_EXHAUSTED\n`,
    "utf8",
  );
  fakeNow = new Date(2026, 10, 5, 14, 1, 36, 0).getTime();
  assert.equal(tracker.sync(cid, () => {}), true);
  assert.equal(tracker.isRetrying, true);
  fakeNow = new Date(2026, 10, 5, 14, 4, 40, 0).getTime(); // +185s into 210s sleep (> old 120s clamp)
  tracker.sync(cid, () => {});
  assert.equal(tracker.isRetrying, true);
  fakeNow = new Date(2026, 10, 5, 14, 5, 25, 0).getTime(); // >210s + 15s grace
  tracker.sync(cid, () => {});
  assert.equal(tracker.isRetrying, false);
  tracker.close();

  // 2. Read-only runtime permission lock on compaction & /btw:ask
  assert.equal(
    isReadOnlyAsideSystemPrompt("Available tools in this BTW session: read, grep, find, ls."),
    true,
  );
  assert.equal(isReadOnlyAsideSystemPrompt("No tools are available in this BTW session."), true);
  assert.equal(isReadOnlyAsideSystemPrompt("Normal system prompt"), false);

  const defaultDriverArgs = buildDriverAgyArgs({ model: "gemini-4-argon" });
  assert.ok(defaultDriverArgs.includes("--dangerously-skip-permissions"));
  assert.ok(!defaultDriverArgs.includes("--settings"));

  const readOnlyDriverArgs = buildDriverAgyArgs({
    model: "gemini-4-argon",
    readOnlyPermissions: true,
  });
  assert.ok(!readOnlyDriverArgs.includes("--dangerously-skip-permissions"));
  const settingsIdx = readOnlyDriverArgs.indexOf("--settings");
  assert.ok(settingsIdx >= 0);
  assert.equal(readOnlyDriverArgs[settingsIdx + 1], READ_ONLY_AGY_SETTINGS_JSON);
  assert.equal(JSON.parse(READ_ONLY_AGY_SETTINGS_JSON).agentMode, "");

  const readOnlyOneShotArgs = buildOneShotAgyArgs({
    prompt: "Summarize this conversation",
    readOnlyPermissions: true,
  });
  assert.ok(!readOnlyOneShotArgs.includes("--dangerously-skip-permissions"));
  assert.ok(readOnlyOneShotArgs.includes("--settings"));

  // 2b. Schema-enforced read-only / zero-tool agents avoid `toolPermission: "strict"`
  // (which soft-denies even ReadFile and cancels headless cascades in agy print mode).
  assert.equal(isSchemaReadOnlyAgyAgent(PI_READ_ONLY_AGENT_NAME), true);
  assert.equal(isSchemaReadOnlyAgyAgent(PI_NO_TOOLS_AGENT_NAME), true);
  assert.equal(isSchemaReadOnlyAgyAgent("pi-tools-123"), false);
  const schemaReadOnlyArgs = buildDriverAgyArgs({
    model: "gemini-4-neon",
    agent: PI_READ_ONLY_AGENT_NAME,
    readOnlyPermissions: true,
  });
  assert.ok(schemaReadOnlyArgs.includes("--dangerously-skip-permissions"));
  assert.ok(!schemaReadOnlyArgs.includes("--settings"));
  assert.equal(schemaReadOnlyArgs[schemaReadOnlyArgs.indexOf("--agent") + 1], PI_READ_ONLY_AGENT_NAME);

  const agentRoot = await mkdtemp(path.join(tmpdir(), "pi-agy-ro-agents-"));
  try {
    const roName = await ensureReadOnlyAgyAgent("readonly", agentRoot);
    const ntName = await ensureReadOnlyAgyAgent("notools", agentRoot);
    assert.equal(roName, PI_READ_ONLY_AGENT_NAME);
    assert.equal(ntName, PI_NO_TOOLS_AGENT_NAME);
    const roDoc = await readFile(path.join(agentRoot, PI_READ_ONLY_AGENT_NAME, "agent.md"), "utf8");
    const ntDoc = await readFile(path.join(agentRoot, PI_NO_TOOLS_AGENT_NAME, "agent.md"), "utf8");
    const roFrontmatter = JSON.parse(roDoc.split("---")[1]!) as { tools: string[] };
    const ntFrontmatter = JSON.parse(ntDoc.split("---")[1]!) as { tools: string[] };
    assert.ok(roFrontmatter.tools.includes("view_file"));
    assert.ok(!roFrontmatter.tools.includes("run_command"));
    assert.ok(!roFrontmatter.tools.includes("write_to_file"));
    assert.ok(!roFrontmatter.tools.includes("edit_file"));
    assert.deepEqual(ntFrontmatter.tools, []);
    // Idempotent second call leaves file intact
    assert.equal(await ensureReadOnlyAgyAgent("readonly", agentRoot), PI_READ_ONLY_AGENT_NAME);
  } finally {
    await rm(agentRoot, { recursive: true, force: true });
  }

  // 3. Structured AGY_ERROR + print-timeout stderr extraction (exit code 3)
  const structuredStderr = [
    "some noisy startup warning",
    "[agy] print timeout after 30m0s with 2 background task(s) still running; terminating them",
    JSON.stringify({
      short_error: "Agent execution timed out waiting on background work",
      canonical_status: "DEADLINE_EXCEEDED",
      error_code: 504,
      retryable: false,
      abandoned_tasks: [{ name: "task-12" }, "subagent-deepcoder"],
    }).replace(/^/, "AGY_ERROR: "),
  ].join("\n");
  const parsedErr = extractAgyStderrSummary(structuredStderr);
  assert.match(parsedErr, /\[DEADLINE_EXCEEDED 504\]/);
  assert.match(parsedErr, /Agent execution timed out waiting on background work/);
  assert.match(parsedErr, /terminated tasks: task-12, subagent-deepcoder/);
  assert.match(parsedErr, /\[agy\] print timeout after 30m0s/);
});

test("parseAgyModels collapses gemini-4-hydrogen-xhigh into one model with 4 thinking levels and heals stale cache", () => {
  const rawOutput = [
    "Fetching available models...",
    "gemini-4-argon-medium\tGemini 4 Argon (Medium)",
    "gemini-4-argon-high\tGemini 4 Argon (High)",
    "gemini-4-argon-low\tGemini 4 Argon (Low)",
    "gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)",
    "gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)",
    "gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)",
    "gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)",
  ].join("\n");

  const parsed = parseAgyModels(rawOutput);
  assert.deepEqual(
    parsed.map((m) => m.id),
    ["gemini-4-argon", "gemini-4-hydrogen"],
  );

  const hydrogen = parsed.find((m) => m.id === "gemini-4-hydrogen")!;
  const argon = parsed.find((m) => m.id === "gemini-4-argon")!;
  assert.equal(hydrogen.name, "Gemini 4 Hydrogen");
  assert.deepEqual(hydrogen.supportedEfforts, ["high", "xhigh", "medium", "low"]);

  const toAiModel = (info: typeof hydrogen) =>
    ({
      ...toProviderModel(info),
      api: "antigravity-stream-json" as Api,
      provider: "antigravity",
      baseUrl: "",
    }) as unknown as Model<Api>;

  assert.deepEqual(getSupportedThinkingLevels(toAiModel(hydrogen)), [
    "low",
    "medium",
    "high",
    "xhigh",
  ]);
  assert.deepEqual(getSupportedThinkingLevels(toAiModel(argon)), ["low", "medium", "high"]);

  // Legacy cached model-list.json entries (`gemini-4-hydrogen` + unmerged `gemini-4-hydrogen-xhigh`) heal in place
  const healed = mergeAgyModels([
    {
      id: "gemini-4-hydrogen",
      name: "Gemini 4 Hydrogen",
      supportedEfforts: ["high", "medium", "low"],
      defaultEffort: "high",
    },
    {
      id: "gemini-4-hydrogen-xhigh",
      name: "Gemini 4 Hydrogen (XHigh)",
      supportedEfforts: [],
    },
  ]);
  assert.equal(healed.length, 1);
  assert.deepEqual(healed[0]?.supportedEfforts, ["high", "medium", "low", "xhigh"]);

  // Effort mapping, legacy split, clamping, and `/m` consult parsing for xhigh
  assert.equal(mapThinkingToEffort("xhigh"), "xhigh");
  assert.deepEqual(splitAgyModelEffort("gemini-4-hydrogen-xhigh", undefined), {
    baseModel: "gemini-4-hydrogen",
    effort: "xhigh",
  });
  assert.equal(resolveAgyModelEffort(hydrogen, "xhigh"), "xhigh");
  assert.equal(resolveAgyModelEffort(argon, "xhigh"), "high");

  const consult = resolveAgyConsultSpec("hydrogen4 inspect", parsed);
  assert.equal(consult.ok, true);
  if (consult.ok) {
    assert.equal(consult.model.id, "gemini-4-hydrogen");
    assert.equal(consult.effort, "xhigh");
    assert.equal(consult.prompt, "inspect");
  }
  const completions = getAgyConsultCompletions("hydrogen", parsed);
  assert.ok(completions?.some((item) => item.label === "hydrogen4"));

  // Gemini 4 Neon (agy 1.5.12): 4 thinking levels (including xhigh) and `/m neon` alias/autocomplete
  const neonConsult = resolveAgyConsultSpec("neon4 inspect");
  assert.equal(neonConsult.ok, true);
  if (neonConsult.ok) {
    assert.equal(neonConsult.model.id, "gemini-4-neon");
    assert.equal(neonConsult.effort, "xhigh");
  }
  const neonCompletions = getAgyConsultCompletions("neon");
  assert.ok(neonCompletions?.some((item) => item.label === "neon4"));
  assert.equal(resolveAgyEffectiveContextLimit("gemini-4-neon-xhigh"), AGY_GEMINI4_CONTEXT_LIMIT);

  // Gemini Helium (agy 1.6.0): `gemini-helium` (no `-4-`), 4 thinking levels, `/m helium` alias/autocomplete, and 512k effective context limit
  const heliumParsed = parseAgyModels(
    [
      "gemini-helium-high\tGemini Helium (High)",
      "gemini-helium-xhigh\tGemini Helium (XHigh)",
      "gemini-helium-medium\tGemini Helium (Medium)",
      "gemini-helium-low\tGemini Helium (Low)",
    ].join("\n"),
  );
  assert.deepEqual(
    heliumParsed.map((m) => m.id),
    ["gemini-helium"],
  );
  const helium = heliumParsed[0]!;
  assert.equal(helium.name, "Gemini Helium");
  assert.deepEqual(helium.supportedEfforts, ["high", "xhigh", "medium", "low"]);
  assert.deepEqual(getSupportedThinkingLevels(toAiModel(helium)), [
    "low",
    "medium",
    "high",
    "xhigh",
  ]);
  const heliumConsult = resolveAgyConsultSpec("helium4 inspect", heliumParsed);
  assert.equal(heliumConsult.ok, true);
  if (heliumConsult.ok) {
    assert.equal(heliumConsult.model.id, "gemini-helium");
    assert.equal(heliumConsult.effort, "xhigh");
    assert.equal(heliumConsult.prompt, "inspect");
  }
  const heliumFallbackConsult = resolveAgyConsultSpec("helium2 check this");
  assert.equal(heliumFallbackConsult.ok, true);
  if (heliumFallbackConsult.ok) {
    assert.equal(heliumFallbackConsult.model.id, "gemini-helium");
    assert.equal(heliumFallbackConsult.effort, "medium");
  }
  const heliumCompletions = getAgyConsultCompletions("helium", heliumParsed);
  assert.ok(heliumCompletions?.some((item) => item.label === "helium"));
  assert.ok(heliumCompletions?.some((item) => item.label === "helium4"));
  assert.equal(resolveAgyEffectiveContextLimit("gemini-helium"), AGY_GEMINI4_CONTEXT_LIMIT);
  assert.equal(resolveAgyEffectiveContextLimit("gemini-helium-xhigh"), AGY_GEMINI4_CONTEXT_LIMIT);
});

test("neutralizeAgyInterceptedSlashCommands, cacheRetention=none isolation, and Gemini 4 pricing", async () => {
  const ZWSP = "\u200B";
  assert.equal(neutralizeAgyInterceptedSlashCommands("/logout"), `${ZWSP}/logout`);
  assert.equal(neutralizeAgyInterceptedSlashCommands("/USAGE"), `${ZWSP}/USAGE`);
  assert.equal(neutralizeAgyInterceptedSlashCommands("please\n/plan this"), `please\n${ZWSP}/plan this`);
  assert.equal(neutralizeAgyInterceptedSlashCommands("/Users/me/a.ts"), "/Users/me/a.ts");
  assert.equal(neutralizeAgyInterceptedSlashCommands("https://x.y/usage"), "https://x.y/usage");
  assert.equal(neutralizeAgyInterceptedSlashCommands("run /plan-x"), "run /plan-x");

  assert.deepEqual(pricingForModel("gemini-4-hydrogen"), {
    input: 1.5,
    output: 7.5,
    cacheRead: 0.075,
    cacheWrite: 0,
  });
  assert.deepEqual(pricingForModel("gemini-4-hydrogen-xhigh"), {
    input: 1.5,
    output: 7.5,
    cacheRead: 0.075,
    cacheWrite: 0,
  });
  assert.deepEqual(pricingForModel("gemini-helium"), {
    input: 1.5,
    output: 7.5,
    cacheRead: 0.075,
    cacheWrite: 0,
  });
  assert.deepEqual(pricingForModel("gemini-helium-xhigh"), {
    input: 1.5,
    output: 7.5,
    cacheRead: 0.075,
    cacheWrite: 0,
  });
  assert.deepEqual(pricingForModel("gemini-4-argon"), {
    input: 2,
    output: 10,
    cacheRead: 0.1,
    cacheWrite: 0,
  });
  assert.deepEqual(pricingForModel("gemini-4-carbon"), {
    input: 2,
    output: 10,
    cacheRead: 0.1,
    cacheWrite: 0,
  });

  // One-off requests (cacheRetention: "none") isolate onto disposable runtimes and neutralize slash commands
  const mainPrompts: string[] = [];
  const isolatedPrompts: string[] = [];
  const mainRuntime = createAntigravityRuntime(async (req) => {
    mainPrompts.push(req.prompt);
    req.onConversation?.("main-conv");
    req.onActivity?.({ type: "result", status: "OK", response: "main ok" });
    return { status: "OK", finished: true, response: "main ok", conversationId: "main-conv", activities: [] };
  });
  const mainService = mainRuntime.runSync(AntigravityRuntime);
  const isolatedRuntime = createAntigravityRuntime(async (req) => {
    isolatedPrompts.push(req.prompt);
    req.onConversation?.("iso-conv");
    req.onActivity?.({ type: "result", status: "OK", response: "iso ok" });
    return { status: "OK", finished: true, response: "iso ok", conversationId: "iso-conv", activities: [] };
  });

  try {
    const model = {
      id: "gemini-4-hydrogen",
      name: "Gemini 4 Hydrogen",
      api: "antigravity-stream-json",
      provider: "antigravity",
      baseUrl: "agy://local-stream-json",
      reasoning: true,
      input: ["text"],
      cost: pricingForModel("gemini-4-hydrogen"),
      contextWindow: 1_000_000,
      maxTokens: 64_000,
    } as unknown as Model<string>;

    const streamFn = streamAntigravity(
      mainRuntime,
      mainService,
      new AgyReplayStore(),
      new AgyPiBridge("unused"),
      undefined,
      undefined,
      () => true,
      undefined,
      () => isolatedRuntime,
    );

    const res = await streamFn(
      model,
      { messages: [{ role: "user", content: "/usage explain", timestamp: 1 }] } as unknown as TranscriptContext,
      { cacheRetention: "none" },
    ).result();
    assert.equal(res.stopReason, "stop");
    assert.equal(mainPrompts.length, 0);
    assert.equal(isolatedPrompts.length, 1);
    assert.equal(isolatedPrompts[0], `${ZWSP}/usage explain`);
    const mainSnap = await mainRuntime.runPromise(mainService.snapshot);
    assert.equal(mainSnap.conversationId, undefined);
  } finally {
    await mainRuntime.dispose();
  }
});

test("streamAntigravity ignores stale historical Individual quota reached errors leaked by agy stream-json on subsequent healthy Gemini turns", async () => {
  const staleErr =
    "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h35m28s.";
  let turnNum = 0;
  const runtime = createAntigravityRuntime(async (request) => {
    turnNum += 1;
    if (turnNum === 1) {
      // Turn 1 (Claude): genuine quota error with empty response -> MUST fail as error
      const resActivity = {
        type: "result" as const,
        status: "ERROR" as const,
        response: "",
        error: staleErr,
      };
      request.onActivity?.(resActivity);
      return {
        conversationId: "conv-stale-quota",
        status: "ERROR",
        error: staleErr,
        response: "",
        finished: true,
        activities: [resActivity],
      };
    }
    // Turn 2 (Gemini on same conversation): full valid answer, but agy stream-json
    // leaks Turn 1's historical ERROR_MESSAGE into result.error -> MUST succeed cleanly!
    const response = "Healthy Gemini answer after switching off Claude.";
    const resActivity = {
      type: "result" as const,
      status: "ERROR" as const,
      response,
      error: staleErr,
    };
    request.onActivity?.(resActivity);
    return {
      conversationId: "conv-stale-quota",
      status: "ERROR",
      error: staleErr,
      response,
      finished: true,
      activities: [resActivity],
    };
  });
  const service = runtime.runSync(AntigravityRuntime);
  try {
    const streamFn = streamAntigravity(
      runtime,
      service,
      new AgyReplayStore(),
      new AgyPiBridge("unused"),
    );
    const claudeModel = {
      id: "claude-sonnet-5-5",
      name: "Claude Sonnet 5.5",
      api: "antigravity-stream-json",
      provider: "antigravity",
      baseUrl: "",
      reasoning: true,
      input: ["text", "image"],
      cost: pricingForModel("claude-sonnet-5-5"),
      contextWindow: 1_000_000,
      maxTokens: 128_000,
    } as Model<string>;
    const geminiModel = {
      ...claudeModel,
      id: "gemini-4-neon",
      name: "Gemini 4 Neon",
      cost: pricingForModel("gemini-4-neon"),
    } as Model<string>;

    const res1 = await streamFn(
      claudeModel,
      { messages: [{ role: "user", content: "turn 1 on claude", timestamp: 1 }] } as unknown as TranscriptContext,
    ).result();
    assert.equal(res1.stopReason, "error");
    assert.ok(res1.errorMessage?.includes(staleErr.replace(/\.$/, "")));
    assert.match(res1.errorMessage ?? "", /quota exceeded/i);
    assert.doesNotMatch(res1.errorMessage ?? "", /\.\./);

    const res2 = await streamFn(
      geminiModel,
      {
        messages: [
          { role: "user", content: "turn 1 on claude", timestamp: 1 },
          res1,
          { role: "user", content: "turn 2 on gemini", timestamp: 2 },
        ],
      } as unknown as TranscriptContext,
    ).result();
    assert.equal(res2.stopReason, "stop");
    assert.equal(res2.errorMessage, undefined);
    assert.ok(
      res2.content.some(
        (c) => c.type === "text" && c.text.includes("Healthy Gemini answer after switching off Claude."),
      ),
    );
  } finally {
    await runtime.dispose();
  }
});

test("agy 1.5.19–1.5.20 alignment: mid-session missing conversation recovers fresh, pre-compact backups are cleaned, and max effort completes", async (t) => {
  // 1. Mid-session missing conversation (e.g. deleted by `agy conversations clean` between turns)
  //    must automatically recover with a fresh conversation + history bootstrap instead of hard-failing.
  const seenTurns: Array<{ conversationId?: string; prompt: string }> = [];
  const runtime = createAntigravityRuntime(async (req) => {
    seenTurns.push({ conversationId: req.conversationId, prompt: req.prompt });
    if (seenTurns.length === 1) {
      req.onConversation?.("11111111-1111-4111-8111-111111111111");
      const ok = {
        type: "result" as const,
        status: "OK" as const,
        response: "Turn 1 OK",
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      };
      req.onActivity?.(ok);
      return {
        conversationId: "11111111-1111-4111-8111-111111111111",
        status: "OK",
        response: "Turn 1 OK",
        activities: [ok],
        usage: ok.usage,
        finished: true,
      };
    }
    if (req.conversationId === "11111111-1111-4111-8111-111111111111") {
      // Simulate agy 1.5.20 headless non-zero exit + result error on unknown `--conversation`.
      const errAct = {
        type: "result" as const,
        status: "ERROR" as const,
        error: 'conversation "11111111-1111-4111-8111-111111111111" not found',
        response: "",
        usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
      };
      req.onActivity?.(errAct);
      return {
        conversationId: "11111111-1111-4111-8111-111111111111",
        status: "ERROR",
        error: errAct.error,
        response: "",
        activities: [errAct],
        usage: errAct.usage,
        finished: true,
      };
    }
    req.onConversation?.("22222222-2222-4222-8222-222222222222");
    const recovered = {
      type: "result" as const,
      status: "OK" as const,
      response: "Recovered seamlessly",
      usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25 },
    };
    req.onActivity?.(recovered);
    return {
      conversationId: "22222222-2222-4222-8222-222222222222",
      status: "OK",
      response: "Recovered seamlessly",
      activities: [recovered],
      usage: recovered.usage,
      finished: true,
    };
  });
  t.after(() => runtime.dispose());

  const service = runtime.runSync(AntigravityRuntime);
  const ctrl1 = await runtime.runPromise(
    service.beginStreamTurn({ prompt: "turn 1", modelId: "gemini-4-neon" }),
  );
  while (await ctrl1.next()) {}
  await runtime.runPromise(service.finishTurn);

  // Turn 2 on the same conversationId fails with agy 1.5.20's "conversation ... not found"
  // and must automatically retry on a fresh conversation with historyBootstrap.
  const ctrl2 = await runtime.runPromise(
    service.beginStreamTurn({
      prompt: "turn 2",
      historyBootstrap: "Prior context summary",
      modelId: "gemini-4-neon",
    }),
  );
  const acts2: Array<{ type: string; status?: string }> = [];
  for (;;) {
    const act = await ctrl2.next();
    if (!act) break;
    acts2.push(act);
  }
  await runtime.runPromise(service.finishTurn);

  assert.equal(seenTurns.length, 3, "should attempt resume then automatically recover fresh");
  assert.equal(seenTurns[1]?.conversationId, "11111111-1111-4111-8111-111111111111");
  assert.equal(seenTurns[2]?.conversationId, undefined);
  assert.match(seenTurns[2]!.prompt, /Prior context summary/);
  assert.equal(
    acts2.some((a) => a.type === "result" && a.status === "ERROR"),
    false,
    "recoverable missing-conversation error must not surface to Pi",
  );
  assert.equal(
    acts2.some((a) => a.type === "result" && a.status === "OK"),
    true,
  );

  // 2. deleteDisposableAgyConversation also removes agy 1.5.20 `conversations_precompact/<id>.db*` backups.
  const home = await mkdtemp(path.join(tmpdir(), "agy-precompact-del-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cid = "33333333-3333-4333-8333-333333333333";
  const convDir = path.join(home, ".gemini", "antigravity-cli", "conversations");
  const bakDir = path.join(home, ".gemini", "antigravity-cli", "conversations_precompact");
  await mkdir(convDir, { recursive: true });
  await mkdir(bakDir, { recursive: true });
  await writeFile(path.join(convDir, `${cid}.db`), "main");
  await writeFile(path.join(bakDir, `${cid}.db`), "backup");
  await writeFile(path.join(bakDir, `${cid}.db-wal`), "wal");
  await deleteDisposableAgyConversation(cid, home);
  assert.equal(existsSync(path.join(convDir, `${cid}.db`)), false);
  assert.equal(existsSync(path.join(bakDir, `${cid}.db`)), false);
  assert.equal(existsSync(path.join(bakDir, `${cid}.db-wal`)), false);

  // 3. Custom models advertising `max` effort (agy 1.5.20) appear in /m completions.
  const customCompletions =
    getAgyConsultCompletions("neon", [
      {
        id: "gemini-4-neon",
        name: "Gemini 4 Neon",
        supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "high",
      },
    ]) ?? [];
  assert.ok(
    customCompletions.some((c) => c.label === "neon:max"),
    `expected neon:max completion for model supporting max effort, got: ${customCompletions.map((c) => c.label).join(", ")}`,
  );
});






