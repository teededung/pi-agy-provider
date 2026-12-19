import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import antigravityExtension from "../index.ts";
import { AgyAcpDriverSession, DEFAULT_SHUTDOWN_OPTIMIZE_MAX_BYTES } from "../lib/agy-acp-driver.ts";
import {
  SessionTitleSyncGate,
  attachAgyConversationBridgeMetadata,
  detachAgyConversationBridgeMetadata,
  scheduleBackgroundPiToolsSweep,
  sweepStalePiToolsConversationsDetailed,
  syncAgyConversationTitle,
} from "../lib/conversation-metadata.ts";
import { readSqlitePageSize } from "../lib/storage-hygiene.ts";

function encodeVarint(value: number): Buffer {
  const out: number[] = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return Buffer.from(out);
}

function pbField(fieldNumber: number, value: string | Buffer): Buffer {
  const bytes = typeof value === "string" ? Buffer.from(value, "utf-8") : value;
  const tag = (fieldNumber << 3) | 2;
  return Buffer.concat([encodeVarint(tag), encodeVarint(bytes.length), bytes]);
}

function createFakePi() {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> | void }>();
  const providers = new Map<string, any>();
  const appended: Array<{ customType: string; data: unknown }> = [];
  const flags: Record<string, string | undefined> = {};

  return {
    on(event: string, handler: (...args: any[]) => any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerProvider(name: string, spec: any) {
      providers.set(name, spec);
    },
    registerCommand(name: string, spec: { handler: (args: string, ctx: any) => Promise<void> | void }) {
      commands.set(name, spec);
    },
    registerShortcut() {},
    registerFlag() {},
    registerTool() {},
    registerToolRenderer() {},
    registerMessageRenderer() {},
    registerEntryRenderer() {},
    registerMarkdownTransformer() {},
    getFlag(name: string) {
      return flags[name];
    },
    getThinkingLevel() {
      return "high" as const;
    },
    setThinkingLevel() {},
    setModel() {
      return Promise.resolve(true);
    },
    getActiveTools() {
      return ["read", "bash"];
    },
    getAllTools() {
      return [
        { name: "read", description: "Read file", parameters: { type: "object", properties: {} } },
        { name: "bash", description: "Run shell", parameters: { type: "object", properties: {} } },
      ];
    },
    setActiveTools() {},
    getCommands() {
      return [];
    },
    appendEntry(customType: string, data: unknown) {
      appended.push({ customType, data });
    },
    setSessionName() {},
    sendUserMessage() {},
    events: {
      on() {},
      emit() {},
    },
    async emit(event: string, payload: any, ctx?: any) {
      for (const handler of handlers.get(event) ?? []) {
        await handler(payload, ctx);
      }
    },
    appended,
    providers,
    commands,
  };
}

async function setupIsolatedExtensionEnv(
  t: TestContext,
  initialSettings?: Record<string, unknown>,
) {
  const root = await mkdtemp(path.join(tmpdir(), "pi-agy-iso-"));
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
  if (initialSettings) {
    await writeFile(path.join(agentDir, "settings.json"), JSON.stringify(initialSettings, null, 2));
  }

  const savedEnv = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    AGY_BINARY: process.env.AGY_BINARY,
    PI_ANTIGRAVITY_TOOLS: process.env.PI_ANTIGRAVITY_TOOLS,
    PI_ANTIGRAVITY_DRIVER: process.env.PI_ANTIGRAVITY_DRIVER,
  };
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.AGY_BINARY = path.join(root, "no-real-agy-binary");
  delete process.env.PI_ANTIGRAVITY_TOOLS;
  delete process.env.PI_ANTIGRAVITY_DRIVER;

  t.after(async () => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });

  return { homeDir, agentDir, cwd };
}

function makeFakeCtx(cwd: string) {
  return {
    cwd,
    hasUI: false,
    model: { provider: "antigravity", id: "gemini-4-neon" },
    sessionManager: {
      getSessionId: () => "sess-iso",
      getSessionName: () => "Isolated Session",
      getSessionFile: () => path.join(cwd, "sess.jsonl"),
      getLeafId: () => "m-1",
      getEntryCount: () => 2,
      getEntries: () => [],
      getBranch: () => [],
    },
    ui: { notify() {}, setStatus() {}, setWidget() {}, setFooter() {}, setWorkingMessage() {} },
    modelRegistry: { getAvailable: () => [] },
  };
}

function seedDeadConversation(
  homeDir: string,
  cid: string,
  agentName: string,
  bridgeUri: string,
  projectUri = "file:///Users/test/repo/demo",
  options?: { summaryAgentName?: string },
) {
  const baseDir = path.join(homeDir, ".gemini", "antigravity-cli");
  const convDb = new DatabaseSync(path.join(baseDir, "conversations", `${cid}.db`));
  convDb.exec("CREATE TABLE IF NOT EXISTS trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB)");
  const traj = Buffer.concat([
    pbField(1, bridgeUri),
    pbField(1, projectUri),
    pbField(4, agentName),
    pbField(6, cid),
  ]);
  convDb.prepare("INSERT OR REPLACE INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(traj);
  convDb.close();

  const sumDb = new DatabaseSync(path.join(baseDir, "conversation_summaries.db"));
  sumDb.exec(
    "CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, agent_name TEXT, workspace_uris TEXT, raw_summary BLOB)",
  );
  const summaryBlob = Buffer.concat([
    pbField(1, `Task ${cid.slice(-4)}`),
    pbField(9, bridgeUri),
    pbField(9, projectUri),
  ]);
  sumDb
    .prepare(
      "INSERT OR REPLACE INTO conversation_summaries (conversation_id, agent_name, workspace_uris, raw_summary) VALUES (?, ?, ?, ?)",
    )
    .run(
      cid,
      options?.summaryAgentName ?? agentName,
      JSON.stringify([bridgeUri, projectUri]),
      summaryBlob,
    );
  sumDb.close();
}

test("issue #4 (part A): SessionTitleSyncGate short-circuits O(1) without rescanning entries when unchanged", () => {
  const gate = new SessionTitleSyncGate();

  assert.equal(
    gate.shouldSkip({
      sessionId: "sess-1",
      conversationId: "11111111-1111-4111-8111-111111111111",
      explicitName: undefined,
      leafId: "leaf-1",
      entryCount: 10,
    }),
    false,
  );

  gate.markNoTitle({ sessionId: "sess-1", leafId: "leaf-1", entryCount: 10 });
  assert.equal(
    gate.shouldSkip({
      sessionId: "sess-1",
      conversationId: "11111111-1111-4111-8111-111111111111",
      explicitName: undefined,
      leafId: "leaf-1",
      entryCount: 10,
    }),
    true,
  );
  assert.equal(
    gate.shouldSkip({
      sessionId: "sess-1",
      conversationId: "11111111-1111-4111-8111-111111111111",
      explicitName: undefined,
      leafId: "leaf-2",
      entryCount: 11,
    }),
    false,
  );

  gate.markSynced({
    sessionId: "sess-1",
    conversationId: "11111111-1111-4111-8111-111111111111",
    explicitName: undefined,
    titleKey: "11111111-1111-4111-8111-111111111111:fallback:Hello world",
  });
  assert.equal(
    gate.shouldSkip({
      sessionId: "sess-1",
      conversationId: "11111111-1111-4111-8111-111111111111",
      explicitName: undefined,
      leafId: "leaf-9999",
      entryCount: 12845,
    }),
    true,
  );

  assert.equal(
    gate.shouldSkip({
      sessionId: "sess-1",
      conversationId: "11111111-1111-4111-8111-111111111111",
      explicitName: "Renamed Session",
      leafId: "leaf-9999",
      entryCount: 12845,
    }),
    false,
  );

  const gate2 = new SessionTitleSyncGate();
  gate2.restore(gate.snapshot());
  assert.equal(
    gate2.shouldSkip({
      sessionId: "sess-1",
      conversationId: "11111111-1111-4111-8111-111111111111",
      explicitName: undefined,
      leafId: "leaf-9999",
      entryCount: 12845,
    }),
    true,
  );
});

test("review #12: probeSessionTitleContext caches getSessionName() by (sessionId, leafId, entryCount) so unnamed large sessions avoid repeated reverse scans", async (t) => {
  const env = await setupIsolatedExtensionEnv(t, { antigravity: { toolMode: "pi" } });
  const cid = "c1000000-0000-4000-8000-000000000001";
  const baseDir = path.join(env.homeDir, ".gemini", "antigravity-cli");
  const convDb = new DatabaseSync(path.join(baseDir, "conversations", `${cid}.db`));
  convDb.exec("CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB)");
  convDb.prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(pbField(6, cid));
  convDb.close();

  let getEntriesCalls = 0;
  let getSessionNameCalls = 0;
  let leafId = "m-199";
  let entryCount = 200;
  let currentName: string | undefined = undefined;

  const branchEntries = [
    {
      type: "message",
      id: "m-0",
      message: { role: "user", content: [{ type: "text", text: "First prompt" }] },
    },
    {
      type: "custom",
      id: "m-199",
      customType: "pi-agy-conversation-state",
      data: {
        version: 1,
        kind: "conversation",
        sessionId: "sess-title-cache",
        conversationId: cid,
        modelId: "gemini-4-neon",
        cwd: env.cwd,
        toolMode: "pi",
        bridgeServer: "pi-bridge-restored",
        turns: 1,
        usage: {},
      },
    },
  ];

  const ctx = {
    cwd: env.cwd,
    hasUI: false,
    model: { provider: "antigravity", id: "gemini-4-neon" },
    sessionManager: {
      getSessionId: () => "sess-title-cache",
      getSessionName: () => {
        getSessionNameCalls += 1;
        return currentName;
      },
      getSessionFile: () => path.join(env.cwd, "sess.jsonl"),
      getLeafId: () => leafId,
      getEntryCount: () => entryCount,
      getEntries: () => {
        getEntriesCalls += 1;
        return branchEntries.slice();
      },
      getBranch: () => branchEntries.slice(),
    },
    ui: { notify() {}, setStatus() {}, setWidget() {}, setFooter() {}, setWorkingMessage() {} },
    modelRegistry: { getAvailable: () => [] },
  };

  const pi = createFakePi();
  t.after(async () => {
    await pi.emit("session_shutdown", { reason: "exit" }, ctx).catch(() => {});
  });
  antigravityExtension(pi as any);

  await pi.emit("session_start", { reason: "startup" }, ctx);
  assert.equal(getEntriesCalls, 1, "session_start must scan getEntries() at most once");
  assert.equal(getSessionNameCalls, 1, "session_start must read getSessionName() once");

  await pi.emit("session_shutdown", { reason: "exit" }, ctx);
  assert.equal(getSessionNameCalls, 1, "unchanged exit must reuse cached getSessionName() without rescanning");
  assert.equal(getEntriesCalls, 1, "unchanged exit must not rescan getEntries()");

  const pi2 = createFakePi();
  t.after(async () => {
    await pi2.emit("session_shutdown", { reason: "exit" }, ctx).catch(() => {});
  });
  antigravityExtension(pi2 as any);
  getSessionNameCalls = 0;
  getEntriesCalls = 0;
  await pi2.emit("session_start", { reason: "startup" }, ctx);
  assert.equal(getSessionNameCalls, 1);

  currentName = "Renamed Explicitly";
  leafId = "m-200";
  entryCount = 201;
  await pi2.emit("session_shutdown", { reason: "exit" }, ctx);
  assert.equal(getSessionNameCalls, 2, "leafId/entryCount change must invalidate sessionName cache");
});

test("issue #4 (real-session perf): syncAgyConversationTitle uses in-process SQLite and skips redundant UPDATE/FTS5 re-indexing when title already matches", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "agy-title-noop-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const baseDir = path.join(home, ".gemini", "antigravity-cli");
  await mkdir(path.join(baseDir, "annotations"), { recursive: true });
  const cid = "f9000000-0000-4000-8000-000000000001";
  const dbPath = path.join(baseDir, "conversation_summaries.db");

  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, raw_summary BLOB);
    CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED, title, body);
  `);
  db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?)").run(
    cid,
    "Old Title",
    pbField(1, "Old Title"),
  );
  db.prepare("INSERT INTO conversations_fts VALUES (?, ?, ?)").run(cid, "Old Title", "body text");
  db.close();

  assert.equal(await syncAgyConversationTitle(cid, "thắp hương (10)", home), true);
  const check1 = new DatabaseSync(dbPath, { readOnly: true });
  const row1 = check1
    .prepare("SELECT title, raw_summary FROM conversation_summaries WHERE conversation_id = ?")
    .get(cid) as { title: string; raw_summary: Uint8Array };
  const fts1 = check1
    .prepare("SELECT title FROM conversations_fts WHERE conversation_id = ?")
    .get(cid) as { title: string };
  check1.close();
  assert.equal(row1.title, "thắp hương (10)");
  assert.ok(Buffer.from(row1.raw_summary).includes(Buffer.from("thắp hương (10)", "utf8")));
  assert.equal(fts1.title, "thắp hương (10)");

  const guardDb = new DatabaseSync(dbPath);
  guardDb.exec(`
    CREATE TABLE write_log (id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT);
    CREATE TRIGGER log_summary_update AFTER UPDATE ON conversation_summaries
    BEGIN
      INSERT INTO write_log(note) VALUES ('hit');
    END;
  `);
  guardDb.close();

  assert.equal(await syncAgyConversationTitle(cid, "thắp hương (10)", home), true);
  const check2 = new DatabaseSync(dbPath, { readOnly: true });
  const writes = check2.prepare("SELECT COUNT(*) AS n FROM write_log").get() as { n: number };
  check2.close();
  assert.equal(writes.n, 0, "no-op title sync must perform 0 SQLite UPDATEs");
});

test("review #2 + #8: background sweep worker runs from node_modules/pi-agy-provider layout, writes marker only on success, surfaces errors, and unrefs cleanly", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "agy-nm-worker-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const home = path.join(root, "home");
  await mkdir(path.join(home, ".gemini", "antigravity-cli", "conversations"), { recursive: true });
  await mkdir(path.join(home, ".gemini", "antigravity-cli", "cache"), { recursive: true });

  const nmLibDir = path.join(root, "node_modules", "pi-agy-provider", "lib");
  await mkdir(nmLibDir, { recursive: true });
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  await copyFile(path.join(repoRoot, "lib", "pi-tools-sweep.mjs"), path.join(nmLibDir, "pi-tools-sweep.mjs"));
  await copyFile(path.join(repoRoot, "lib", "sweep-worker.mjs"), path.join(nmLibDir, "sweep-worker.mjs"));

  const cid = "b2000000-0000-4000-8000-000000000001";
  const deadAgent = "pi-tools-99999999-8d849ac9-c732-4555-b139-2840083b7bf0";
  const bridgeUri = "file:///tmp/nonexistent/.pi/agent/antigravity/bridges/dead-nm-bridge";
  seedDeadConversation(home, cid, deadAgent, bridgeUri);

  const markerPath = path.join(home, ".pi", "agent", "antigravity", "last-full-sweep.json");

  const reportedErrors: string[] = [];
  const brokenResult = await scheduleBackgroundPiToolsSweep(home, process.pid, {
    throttleMs: 0,
    workerUrl: pathToFileURL(path.join(nmLibDir, "does-not-exist.mjs")),
    onError: (msg) => reportedErrors.push(msg),
  });
  assert.ok(brokenResult?.error, "broken worker must report error");
  assert.equal(reportedErrors.length, 1, "broken worker must invoke onError instead of silent discard");
  assert.equal(existsSync(markerPath), false, "failed worker must NOT write 12h throttle marker");

  const nmWorkerUrl = pathToFileURL(path.join(nmLibDir, "sweep-worker.mjs"));
  const okResult = await scheduleBackgroundPiToolsSweep(home, process.pid, {
    throttleMs: 0,
    busyTimeoutMs: 250,
    workerUrl: nmWorkerUrl,
    onError: (msg) => assert.fail(`unexpected worker error: ${msg}`),
  });
  assert.equal(okResult?.error, undefined);
  assert.equal(okResult?.cleaned, 1);
  assert.equal(okResult?.failed, 0);
  assert.equal(existsSync(markerPath), true, "successful sweep must write throttle marker");

  const throttled = scheduleBackgroundPiToolsSweep(home, process.pid, {
    throttleMs: 60_000,
    workerUrl: nmWorkerUrl,
  });
  assert.equal(throttled, undefined);

  const sleepyWorkerPath = path.join(root, "sleepy-worker.mjs");
  await writeFile(sleepyWorkerPath, `setTimeout(() => {}, 15_000);\n`, "utf8");
  const runnerScript = path.join(root, "check-unref.mjs");
  await writeFile(
    runnerScript,
    `
import { pathToFileURL } from "node:url";
import { scheduleBackgroundPiToolsSweep } from ${JSON.stringify(pathToFileURL(path.join(repoRoot, "lib", "conversation-metadata.ts")).href)};
scheduleBackgroundPiToolsSweep(${JSON.stringify(home)}, process.pid, {
  throttleMs: 0,
  workerUrl: pathToFileURL(${JSON.stringify(sleepyWorkerPath)}),
  onError: () => {},
});
`,
    "utf8",
  );
  const unrefStart = Date.now();
  const child = spawnSync(process.execPath, ["--experimental-strip-types", runnerScript], {
    timeout: 5_000,
    encoding: "utf8",
  });
  const unrefElapsed = Date.now() - unrefStart;
  assert.equal(child.status, 0, `unref child failed: ${child.stderr}`);
  assert.ok(
    unrefElapsed < 3_000,
    `worker.unref() must let Node exit immediately instead of waiting 15s, took ${unrefElapsed}ms`,
  );
});

test("review #3 (Race B) + #4: sweep revalidates live owners and never drops failed/locked/rolled-back conversations", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "agy-sweep-safety-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const baseDir = path.join(home, ".gemini", "antigravity-cli");
  await mkdir(path.join(baseDir, "conversations"), { recursive: true });
  await mkdir(path.join(baseDir, "cache"), { recursive: true });

  const deadAgent = "pi-tools-99999999-8d849ac9-c732-4555-b139-2840083b7bf0";
  const liveAgent = `pi-tools-${process.pid}-11111111-2222-4333-8444-555555555555`;
  const bridgeUri = "file:///tmp/nonexistent/.pi/agent/antigravity/bridges/dead-bridge";
  const liveBridgeUri = "file:///tmp/live/.pi/agent/antigravity/bridges/live-bridge";
  const projectUri = "file:///Users/test/repo/demo";

  const liveCid = "d3000000-0000-4000-8000-000000000001";
  seedDeadConversation(home, liveCid, liveAgent, liveBridgeUri, projectUri, {
    summaryAgentName: deadAgent,
  });

  const liveRes = sweepStalePiToolsConversationsDetailed(home, process.pid, { busyTimeoutMs: 100 });
  assert.equal(liveRes.cleaned, 0, "must NEVER strip a conversation with a live owner in trajectory DB");
  assert.equal(liveRes.skippedLive, 1);
  assert.equal(liveRes.failed, 0);

  const liveTrajDb = new DatabaseSync(path.join(baseDir, "conversations", `${liveCid}.db`), { readOnly: true });
  const liveRow = liveTrajDb.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get() as {
    data: Uint8Array;
  };
  liveTrajDb.close();
  assert.ok(
    Buffer.from(liveRow.data).includes(Buffer.from(liveAgent, "utf8")),
    "live agent metadata must remain present after sweep",
  );

  const lockedTrajCid = "d4000000-0000-4000-8000-000000000002";
  seedDeadConversation(home, lockedTrajCid, deadAgent, bridgeUri, projectUri);

  const trajLock = new DatabaseSync(path.join(baseDir, "conversations", `${lockedTrajCid}.db`));
  trajLock.exec("BEGIN EXCLUSIVE;");
  const lockedTrajRes = sweepStalePiToolsConversationsDetailed(home, process.pid, { busyTimeoutMs: 25 });
  trajLock.exec("ROLLBACK;");
  trajLock.close();

  assert.equal(lockedTrajRes.cleaned, 0, "locked trajectory DB must not be counted as cleaned");
  assert.equal(lockedTrajRes.failed, 1, "locked trajectory DB must increment failed");

  const sumCheck1 = new DatabaseSync(path.join(baseDir, "conversation_summaries.db"), { readOnly: true });
  const sumRow1 = sumCheck1
    .prepare("SELECT agent_name FROM conversation_summaries WHERE conversation_id = ?")
    .get(lockedTrajCid) as { agent_name: string };
  sumCheck1.close();
  assert.equal(sumRow1.agent_name, deadAgent, "summary must stay intact while trajectory DB failed");

  const sumTriggerDb = new DatabaseSync(path.join(baseDir, "conversation_summaries.db"));
  sumTriggerDb.exec(`
    CREATE TRIGGER force_summary_rollback
    BEFORE UPDATE ON conversation_summaries
    BEGIN
      SELECT RAISE(ABORT, 'forced rollback');
    END;
  `);
  sumTriggerDb.close();

  const rollbackRes = sweepStalePiToolsConversationsDetailed(home, process.pid, { busyTimeoutMs: 50 });
  assert.equal(rollbackRes.cleaned, 0, "rolled-back summary transaction must NEVER report cleaned > 0");
  assert.ok(rollbackRes.failed >= 1, "rolled-back summary transaction must report failed >= 1");

  const sumDropDb = new DatabaseSync(path.join(baseDir, "conversation_summaries.db"));
  sumDropDb.exec("DROP TRIGGER force_summary_rollback;");
  sumDropDb.exec("BEGIN EXCLUSIVE;");
  const lockStart = Date.now();
  const lockedBgRes = await scheduleBackgroundPiToolsSweep(home, process.pid, {
    throttleMs: 0,
    busyTimeoutMs: 25,
  });
  const lockElapsed = Date.now() - lockStart;
  sumDropDb.exec("ROLLBACK;");
  sumDropDb.close();

  assert.ok(lockElapsed < 1_500, `locked summary sweep must fail fast, took ${lockElapsed}ms`);
  assert.equal(lockedBgRes?.cleaned, 0);
  assert.ok((lockedBgRes?.failed ?? 0) >= 1);
  assert.equal(
    existsSync(path.join(home, ".pi", "agent", "antigravity", "last-full-sweep.json")),
    false,
    "summary lock contention must NOT write throttle marker",
  );

  const retryRes = sweepStalePiToolsConversationsDetailed(home, process.pid, { busyTimeoutMs: 100 });
  assert.equal(retryRes.cleaned, 1);
  assert.equal(retryRes.failed, 0);
  assert.equal(retryRes.skippedLive, 1);

  assert.equal(detachAgyConversationBridgeMetadata(lockedTrajCid, home, { busyTimeoutMs: 50 }), false);
  assert.equal(attachAgyConversationBridgeMetadata(lockedTrajCid, liveAgent, undefined, home), true);
});

test("review #11: session_shutdown(exit) detaches only its own conversation and never stalls on foreign locked DBs", async (t) => {
  const env = await setupIsolatedExtensionEnv(t, { antigravity: { toolMode: "native" } });
  const deadAgent = "pi-tools-99999999-8d849ac9-c732-4555-b139-2840083b7bf0";
  const bridgeUri = "file:///tmp/nonexistent/.pi/agent/antigravity/bridges/foreign-dead";

  const lockDbs: DatabaseSync[] = [];
  t.after(() => {
    for (const db of lockDbs) {
      try {
        db.exec("ROLLBACK;");
      } catch {}
      try {
        db.close();
      } catch {}
    }
  });

  for (let i = 1; i <= 5; i += 1) {
    const cid = `e5000000-0000-4000-8000-00000000000${i}`;
    seedDeadConversation(env.homeDir, cid, deadAgent, bridgeUri);
    const db = new DatabaseSync(path.join(env.homeDir, ".gemini", "antigravity-cli", "conversations", `${cid}.db`));
    db.exec("BEGIN EXCLUSIVE;");
    lockDbs.push(db);
  }

  const pi = createFakePi();
  const ctx = makeFakeCtx(env.cwd);
  antigravityExtension(pi as any);
  await pi.emit("session_start", { reason: "startup" }, ctx);

  const exitStart = Date.now();
  await pi.emit("session_shutdown", { reason: "exit" }, ctx);
  const exitElapsed = Date.now() - exitStart;
  assert.ok(
    exitElapsed < 400,
    `exit must not stall on 5 locked foreign DBs (was ~883ms before), took ${exitElapsed}ms`,
  );
});

test("issue #4 (part C): shutdown skips synchronous VACUUM on large conversation DBs (> DEFAULT_SHUTDOWN_OPTIMIZE_MAX_BYTES)", async (t) => {
  assert.ok(
    DEFAULT_SHUTDOWN_OPTIMIZE_MAX_BYTES <= 8 * 1024 * 1024,
    `shutdown optimize ceiling should be <= 8MB, got ${DEFAULT_SHUTDOWN_OPTIMIZE_MAX_BYTES}`,
  );

  const dir = await mkdtemp(path.join(tmpdir(), "agy-shutdown-opt-cap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const convDir = path.join(dir, "conversations");
  await mkdir(convDir, { recursive: true });
  const bigCid = "f1000000-0000-4000-8000-000000000001";
  const bigDbPath = path.join(convDir, `${bigCid}.db`);

  const fakeAcpScript = path.join(dir, "fake-acp.mjs");
  await writeFile(
    fakeAcpScript,
    `
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import readline from "node:readline";
const convDir = ${JSON.stringify(convDir)};
const bigCid = ${JSON.stringify(bigCid)};
const rl = readline.createInterface({ input: process.stdin });
const reply = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    reply({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (req.method === "session/new") {
    const db = new DatabaseSync(path.join(convDir, bigCid + ".db"));
    db.exec("PRAGMA page_size = 32768; PRAGMA journal_mode = WAL; CREATE TABLE items (id INTEGER PRIMARY KEY, blob BLOB);");
    db.prepare("INSERT INTO items (id, blob) VALUES (1, ?)").run(Buffer.alloc(96 * 1024, 0x41));
    db.close();
    reply({ jsonrpc: "2.0", id: req.id, result: { sessionId: bigCid } });
    return;
  }
  if (req.method === "session/prompt") {
    reply({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: req.params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } },
      },
    });
    reply({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } });
    return;
  }
  reply({ jsonrpc: "2.0", id: req.id, result: {} });
});
`,
    "utf8",
  );

  const spawnOverride = ((_cmd: string, _args?: readonly string[], opts?: any) =>
    spawn(process.execPath, [fakeAcpScript], {
      cwd: opts?.cwd ?? dir,
      stdio: ["pipe", "pipe", "pipe"],
      detached: opts?.detached,
    })) as unknown as typeof spawn;

  const driverBig = new AgyAcpDriverSession({
    conversationsDir: convDir,
    shutdownOptimizeMaxBytes: 32 * 1024,
  });
  await driverBig.run({
    prompt: "create big db",
    model: "gemini-4-neon",
    effort: "high",
    cwd: dir,
    spawnOverride,
  });
  assert.equal(readSqlitePageSize(bigDbPath), 32_768);
  await driverBig.close("shutdown");
  assert.equal(
    readSqlitePageSize(bigDbPath),
    32_768,
    "shutdown must skip synchronous VACUUM when DB exceeds shutdownOptimizeMaxBytes",
  );
});
