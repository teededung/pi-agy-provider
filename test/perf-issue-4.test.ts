import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import antigravityExtension from "../index.ts";
import { AgyAcpDriverSession, DEFAULT_SHUTDOWN_OPTIMIZE_MAX_BYTES } from "../lib/agy-acp-driver.ts";
import { touchAgyAuthEpoch } from "../lib/auth-watch.ts";
import {
  SessionTitleSyncGate,
  attachAgyConversationBridgeMetadata,
  detachAgyConversationBridgeMetadata,
  scheduleBackgroundPiToolsSweep,
  sweepStalePiToolsConversationsDetailed,
  syncAgyConversationTitle,
} from "../lib/conversation-metadata.ts";
import {
  clearAgyReloadHandoff,
  commitAgyReloadHandoff,
  computeReloadHandoffFingerprint,
  peekAgyReloadHandoff,
  stashAgyReloadHandoff,
  type AgyReloadHandoffPayload,
} from "../lib/reload-handoff.ts";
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

interface FakePiOptions {
  activeTools?: string[];
  allTools?: Array<{ name: string; description?: string; parameters?: unknown }>;
  flags?: Record<string, string | undefined>;
}

function createFakePi(options?: FakePiOptions) {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> | void }>();
  const providers = new Map<string, any>();
  const appended: Array<{ customType: string; data: unknown }> = [];
  const activeTools = options?.activeTools ?? ["read", "bash"];
  const allTools = options?.allTools ?? [
    { name: "read", description: "Read file", parameters: { type: "object", properties: {} } },
    { name: "bash", description: "Run shell", parameters: { type: "object", properties: {} } },
  ];
  const flags: Record<string, string | undefined> = { ...(options?.flags ?? {}) };

  const pi = {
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
    setFlag(name: string, value: string | undefined) {
      flags[name] = value;
    },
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
      return [...activeTools];
    },
    getAllTools() {
      return [...allTools];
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
    async runCommand(name: string, args: string, ctx: any) {
      const cmd = commands.get(name);
      assert.ok(cmd, `expected command /${name} to be registered`);
      await cmd.handler(args, ctx);
    },
    appended,
    providers,
    commands,
  };
  return pi;
}

interface IsolatedEnv {
  homeDir: string;
  agentDir: string;
  cwd: string;
  writeSettings: (settings: Record<string, unknown>) => Promise<void>;
}

/**
 * Fully isolate HOME, USERPROFILE, PI_CODING_AGENT_DIR, and AGY_BINARY so no
 * extension test ever reads or mutates the developer's real `~/.gemini`,
 * `~/.pi`, or spawns the real `agy` CLI.
 */
async function setupIsolatedExtensionEnv(
  t: TestContext,
  initialSettings?: Record<string, unknown>,
): Promise<IsolatedEnv> {
  await clearAgyReloadHandoff();
  const root = await mkdtemp(path.join(tmpdir(), "pi-agy-iso-"));
  const homeDir = path.join(root, "home");
  const agentDir = path.join(root, "pi-agent");
  const cwd = path.join(root, "cwd");
  await mkdir(path.join(homeDir, ".gemini", "antigravity-cli", "conversations"), { recursive: true });
  await mkdir(path.join(homeDir, ".gemini", "antigravity-cli", "cache"), { recursive: true });
  await mkdir(path.join(agentDir, "antigravity"), { recursive: true });
  await mkdir(cwd, { recursive: true });

  // Seed fresh caches so startup never tries to invoke external `agy models` / `agy usage`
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
    JSON.stringify({
      fetchedAt: Date.now(),
      buckets: [],
      accountEmailChecked: true,
    }),
  );

  const writeSettings = async (settings: Record<string, unknown>) => {
    await writeFile(path.join(agentDir, "settings.json"), JSON.stringify(settings, null, 2));
  };
  if (initialSettings) {
    await writeSettings(initialSettings);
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
    await clearAgyReloadHandoff();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });

  return { homeDir, agentDir, cwd, writeSettings };
}

function makeFakeCtx(
  cwd: string,
  options?: {
    provider?: string;
    modelId?: string;
    sessionId?: string;
    sessionName?: () => string | undefined;
    leafId?: () => string | null;
    entryCount?: () => number;
    entries?: () => unknown[];
    branch?: () => unknown[];
    notifications?: string[];
  },
) {
  const notifications = options?.notifications ?? [];
  return {
    cwd,
    hasUI: false,
    model: {
      provider: options?.provider ?? "antigravity",
      id: options?.modelId ?? "gemini-4-neon",
    },
    sessionManager: {
      getSessionId: () => options?.sessionId ?? "sess-iso",
      getSessionName: () => (options?.sessionName ? options.sessionName() : "Isolated Session"),
      getSessionFile: () => path.join(cwd, "sess.jsonl"),
      getLeafId: () => (options?.leafId ? options.leafId() : "m-1"),
      getEntryCount: () => (options?.entryCount ? options.entryCount() : 2),
      getEntries: () => (options?.entries ? options.entries() : []),
      getBranch: () => (options?.branch ? options.branch() : []),
    },
    ui: {
      notify(msg: string) {
        notifications.push(msg);
      },
      setStatus() {},
      setWidget() {},
      setFooter() {},
      setWorkingMessage() {},
    },
    modelRegistry: { getAvailable: () => [] },
    notifications,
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

// ---------------------------------------------------------------------------
// Part A + Finding #12: SessionTitleSyncGate + cached getSessionName() O(1)
// ---------------------------------------------------------------------------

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

  // Explicit `/name` change MUST bust the skip gate immediately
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

  // Snapshot/restore preserves gate state across `/reload`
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

  const pi = createFakePi();
  t.after(async () => {
    await pi.emit("session_shutdown", { reason: "exit" }, ctx).catch(() => {});
  });
  antigravityExtension(pi as any);
  const ctx = makeFakeCtx(env.cwd, {
    sessionId: "sess-title-cache",
    sessionName: () => {
      getSessionNameCalls += 1;
      return currentName;
    },
    leafId: () => leafId,
    entryCount: () => entryCount,
    entries: () => {
      getEntriesCalls += 1;
      return branchEntries.slice();
    },
    branch: () => branchEntries.slice(),
  });

  await pi.emit("session_start", { reason: "startup" }, ctx);
  assert.equal(getEntriesCalls, 1, "session_start must scan getEntries() at most once");
  assert.equal(getSessionNameCalls, 1, "session_start must read getSessionName() once");

  // Clean exit with unchanged (sessionId, leafId, entryCount) hits the cached
  // sessionName + titleSyncGate -> 0 additional getSessionName() and 0 getEntries() scans!
  await pi.emit("session_shutdown", { reason: "exit" }, ctx);
  assert.equal(getSessionNameCalls, 1, "unchanged exit must reuse cached getSessionName() without rescanning");
  assert.equal(getEntriesCalls, 1, "unchanged exit must not rescan getEntries()");

  // Now simulate a rename advancing leafId + entryCount -> cache busts and re-reads getSessionName()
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

  // 1. Real rename updates conversation_summaries, raw_summary, and conversations_fts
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

  // 2. Install write-guard trigger: a no-op sync with the SAME title must NOT run any UPDATE
  //    (avoiding ~300ms FTS5 re-indexing and SSD WAL churn on large sessions).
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

// ---------------------------------------------------------------------------
// Finding #1: `--agy-tools` CLI flag must NOT be cached prematurely in factory
// ---------------------------------------------------------------------------

test("review #1: --agy-tools CLI flag populated after extension factory overrides saved toolMode on startup and /reload", async (t) => {
  // Case 1: Saved `native`, CLI flag `--agy-tools pi` populated AFTER factory runs
  {
    const env = await setupIsolatedExtensionEnv(t, { antigravity: { toolMode: "native" } });
    const pi = createFakePi();
    antigravityExtension(pi as any);
    // Pi populates CLI flags AFTER factory finishes!
    pi.setFlag("agy-tools", "pi");

    const ctx = makeFakeCtx(env.cwd);
    t.after(async () => {
      await pi.emit("session_shutdown", { reason: "exit" }, ctx).catch(() => {});
    });
    await pi.emit("session_start", { reason: "startup" }, ctx);
    await pi.runCommand("agy", "", ctx);
    const statusOut = ctx.notifications.join("\n");
    assert.match(statusOut, /tools:\s*pi\b/, `expected CLI override to pi mode, got:\n${statusOut}`);
    await pi.emit("session_shutdown", { reason: "exit" }, ctx);
  }

  // Case 2: Saved `pi`, CLI flag `--agy-tools native` populated AFTER factory runs
  {
    const env = await setupIsolatedExtensionEnv(t, { antigravity: { toolMode: "pi" } });
    const pi = createFakePi();
    antigravityExtension(pi as any);
    pi.setFlag("agy-tools", "native");

    const ctx = makeFakeCtx(env.cwd);
    t.after(async () => {
      await pi.emit("session_shutdown", { reason: "exit" }, ctx).catch(() => {});
    });
    await pi.emit("session_start", { reason: "startup" }, ctx);
    await pi.runCommand("agy", "", ctx);
    const statusOut = ctx.notifications.join("\n");
    assert.match(statusOut, /tools:\s*native\b/, `expected CLI override to native mode, got:\n${statusOut}`);

    // Now `/reload` into a new instance with `--agy-tools pi` -> must detect toolMode mismatch
    // and adopt the new CLI flag instead of sticking to `native`!
    await pi.emit("session_shutdown", { reason: "reload" }, ctx);
    const pi2 = createFakePi();
    antigravityExtension(pi2 as any);
    pi2.setFlag("agy-tools", "pi");
    const ctx2 = makeFakeCtx(env.cwd);
    t.after(async () => {
      await pi2.emit("session_shutdown", { reason: "exit" }, ctx2).catch(() => {});
    });
    await pi2.emit("session_start", { reason: "reload" }, ctx2);
    await pi2.runCommand("agy", "", ctx2);
    const statusOut2 = ctx2.notifications.join("\n");
    assert.match(statusOut2, /tools:\s*pi\b/, `expected reload to switch to pi mode, got:\n${statusOut2}`);
    await pi2.emit("session_shutdown", { reason: "exit" }, ctx2);
  }
});

// ---------------------------------------------------------------------------
// Finding #10: Reload handoff peek/commit ownership + mid-reload exit/throw
// ---------------------------------------------------------------------------

test("review #10: reload handoff preserves TTL + exit safety until commit, cleans up on factory throw or mismatch", async (t) => {
  await clearAgyReloadHandoff();
  t.after(async () => {
    await clearAgyReloadHandoff();
  });

  const fp = computeReloadHandoffFingerprint();
  assert.ok(fp.length > 0);

  let disposedCount = 0;
  let syncExitCount = 0;
  const makePayload = (fingerprint = fp): AgyReloadHandoffPayload =>
    ({
      fingerprint,
      runtime: { id: "rt-1" },
      service: { id: "svc-1" },
      bridge: { id: "bridge-1" },
      bridgeToken: "tok-1",
      bridgeManager: { id: "bm-1" },
      mcpConfig: { id: "mcp-1" },
      piToolsAgent: { id: "agent-1" },
      authSignalTracker: { id: "auth-1" },
      toolMode: "pi",
      driverMode: "acp",
      bridgeEnabled: true,
      trackedConversationId: "33333333-3333-4333-8333-333333333333",
      liveActivitySink: { current: () => {} },
      notifyWarningSink: { current: () => {} },
      syncExitCleanup: () => {
        syncExitCount += 1;
      },
      dispose: async () => {
        disposedCount += 1;
      },
    }) as unknown as AgyReloadHandoffPayload;

  // 1. Peek WITHOUT commit (simulating factory throwing mid-init): TTL STILL fires and disposes!
  const p1 = makePayload();
  stashAgyReloadHandoff(p1, { ttlMs: 30 });
  const peeked = peekAgyReloadHandoff(fp);
  assert.equal(peeked.adopted, p1);
  assert.equal(disposedCount, 0);
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(disposedCount, 1, "uncommitted peek must still auto-dispose on TTL if factory throws");
  assert.equal(commitAgyReloadHandoff(p1), false);

  // 2. Peek + commit transfers ownership cleanly and cancels TTL without disposing
  const p2 = makePayload();
  stashAgyReloadHandoff(p2, { ttlMs: 30 });
  const peeked2 = peekAgyReloadHandoff(fp);
  assert.equal(peeked2.adopted, p2);
  assert.equal(commitAgyReloadHandoff(p2), true);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(disposedCount, 1, "committed handoff must NOT be disposed by TTL");
  assert.equal(peekAgyReloadHandoff(fp).adopted, undefined);

  // 3. Fingerprint mismatch rejects and disposes stale payload
  const p3 = makePayload();
  stashAgyReloadHandoff(p3, { ttlMs: 5_000 });
  const mismatch = peekAgyReloadHandoff(`${fp}:changed`);
  assert.equal(mismatch.adopted, undefined);
  assert.ok(mismatch.staleDispose);
  await mismatch.staleDispose;
  assert.equal(disposedCount, 2);

  // 4. Stashed slot keeps a live process 'exit' listener until committed
  const listenersBefore = process.listenerCount("exit");
  const p4 = makePayload();
  stashAgyReloadHandoff(p4, { ttlMs: 5_000 });
  assert.equal(
    process.listenerCount("exit"),
    listenersBefore + 1,
    "stashed handoff must register synchronous process exit cleanup",
  );
  // Simulate exiting between stash and commit -> syncExitCleanup removes mcp_config.json
  const exitListeners = process.rawListeners("exit");
  const registeredExit = exitListeners[exitListeners.length - 1] as () => void;
  registeredExit();
  assert.equal(syncExitCount, 1);
  assert.equal(process.listenerCount("exit"), listenersBefore);
});

// ---------------------------------------------------------------------------
// Finding #5 & #6 & #7: Isolated warm reload, non-agy bridge teardown,
// pendingLeaveAgyPromise guard, driver change, auth change
// ---------------------------------------------------------------------------

test("issue #4 (part B) + review #7: isolated /reload preserves warm bridge, rebinds toolSource, and avoids redundant scans", async (t) => {
  const env = await setupIsolatedExtensionEnv(t, { antigravity: { toolMode: "pi" } });

  let activePi: ReturnType<typeof createFakePi> | undefined;
  let activeCtx: ReturnType<typeof makeFakeCtx> | undefined;
  t.after(async () => {
    if (activePi && activeCtx) {
      await activePi.emit("session_shutdown", { reason: "exit" }, activeCtx).catch(() => {});
    }
  });

  const pi1 = createFakePi({
    activeTools: ["read"],
    allTools: [{ name: "read", description: "Read", parameters: { type: "object", properties: {} } }],
  });
  activePi = pi1;
  activeCtx = makeFakeCtx(env.cwd);
  antigravityExtension(pi1 as any);
  await pi1.emit("session_start", { reason: "startup" }, activeCtx);

  const bridgesRoot = path.join(env.agentDir, "antigravity", "bridges");
  const dirs1 = await readdir(bridgesRoot);
  assert.equal(dirs1.length, 1, "expected 1 live bridge dir before reload");
  const cfg1 = JSON.parse(
    await readFile(path.join(bridgesRoot, dirs1[0]!, ".agents", "mcp_config.json"), "utf8"),
  );
  const serverEntry1 = Object.values(cfg1.mcpServers)[0] as { serverUrl: string; headers: Record<string, string> };
  assert.ok(serverEntry1.serverUrl.startsWith("http://127.0.0.1:"));

  const reloadStart = Date.now();
  await pi1.emit("session_shutdown", { reason: "reload" }, activeCtx);

  const pi2 = createFakePi({
    activeTools: ["read", "edit", "custom_reloaded_tool"],
    allTools: [
      { name: "read", description: "Read", parameters: { type: "object", properties: {} } },
      { name: "edit", description: "Edit", parameters: { type: "object", properties: {} } },
      { name: "custom_reloaded_tool", description: "New after reload", parameters: { type: "object", properties: {} } },
    ],
  });
  activePi = pi2;
  activeCtx = makeFakeCtx(env.cwd);
  antigravityExtension(pi2 as any);
  await pi2.emit("session_start", { reason: "reload" }, activeCtx);
  const reloadMs = Date.now() - reloadStart;

  const dirs2 = await readdir(bridgesRoot);
  assert.deepEqual(dirs2, dirs1, "warm /reload must preserve the same bridge directory without recreating it");

  const resp = await fetch(serverEntry1.serverUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      connection: "close",
      ...serverEntry1.headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(resp.status, 200);
  const payload = (await resp.json()) as { result: { tools: Array<{ name: string }> } };
  const toolNames = payload.result.tools.map((tool) => tool.name);
  assert.ok(toolNames.includes("pi__custom_reloaded_tool"), `expected rebound pi2 tool, got: ${toolNames.join(", ")}`);
  assert.ok(reloadMs < 2_000, `warm /reload should finish quickly, took ${reloadMs}ms`);

  await pi2.emit("session_shutdown", { reason: "exit" }, activeCtx);
  activePi = undefined;
  const dirsAfterExit = await readdir(bridgesRoot).catch(() => []);
  assert.equal(dirsAfterExit.length, 0, "real exit must tear down the preserved bridge directory");
});

test("review #5: leaving Antigravity to non-agy tears down bridge on /reload and refuses handoff while pendingLeaveAgyPromise is in-flight", async (t) => {
  const env = await setupIsolatedExtensionEnv(t, { antigravity: { toolMode: "pi" } });
  const bridgesRoot = path.join(env.agentDir, "antigravity", "bridges");

  // Case A: Switch Antigravity -> OpenAI then `/reload` must tear down bridge directory & TCP server
  {
    const pi1 = createFakePi();
    const agyCtx = makeFakeCtx(env.cwd, { provider: "antigravity", modelId: "gemini-4-neon" });
    const openaiCtx = makeFakeCtx(env.cwd, { provider: "openai", modelId: "gpt-5" });
    t.after(async () => {
      await pi1.emit("session_shutdown", { reason: "exit" }, openaiCtx).catch(() => {});
    });

    antigravityExtension(pi1 as any);
    await pi1.emit("session_start", { reason: "startup" }, agyCtx);
    assert.equal((await readdir(bridgesRoot)).length, 1);

    await pi1.emit("model_select", { model: openaiCtx.model }, openaiCtx);
    await pi1.emit("session_shutdown", { reason: "reload" }, openaiCtx);

    const dirsAfterReloadShutdown = await readdir(bridgesRoot).catch(() => []);
    assert.equal(
      dirsAfterReloadShutdown.length,
      0,
      "switching to non-agy then /reload must not leave Antigravity bridge directory alive",
    );
    assert.equal(
      peekAgyReloadHandoff(computeReloadHandoffFingerprint()).adopted,
      undefined,
      "non-agy reload must not keep a stashed Antigravity handoff",
    );
  }

  // Case B: Bounce Antigravity -> OpenAI -> Antigravity while pendingLeaveAgyPromise is in flight,
  // then immediately emit session_shutdown(reload) -> must refuse warm handoff and await leave!
  {
    const pi1 = createFakePi();
    const agyCtx = makeFakeCtx(env.cwd, { provider: "antigravity", modelId: "gemini-4-neon" });
    const openaiCtx = makeFakeCtx(env.cwd, { provider: "openai", modelId: "gpt-5" });
    t.after(async () => {
      await pi1.emit("session_shutdown", { reason: "exit" }, agyCtx).catch(() => {});
    });

    antigravityExtension(pi1 as any);
    await pi1.emit("session_start", { reason: "startup" }, agyCtx);

    // Fire leave (starts async pendingLeaveAgyPromise), bounce back synchronously before awaiting,
    // then immediately trigger reload shutdown.
    const leavePromise = pi1.emit("model_select", { model: openaiCtx.model }, openaiCtx);
    const bouncePromise = pi1.emit("model_select", { model: agyCtx.model }, agyCtx);
    await pi1.emit("session_shutdown", { reason: "reload" }, agyCtx);
    await Promise.all([leavePromise, bouncePromise]);

    assert.equal(
      peekAgyReloadHandoff(computeReloadHandoffFingerprint()).adopted,
      undefined,
      "in-flight pendingLeaveAgyPromise must force cold reload instead of handing off a mutating runtime",
    );
  }
});

test("review #6: warm /reload detects driver change (acp -> one-shot) and preserves authSignalTracker baseline across reload", async (t) => {
  const env = await setupIsolatedExtensionEnv(t, {
    antigravity: { toolMode: "native", driver: "acp" },
  });

  const pi1 = createFakePi();
  const ctx1 = makeFakeCtx(env.cwd);
  t.after(async () => {
    await pi1.emit("session_shutdown", { reason: "exit" }, ctx1).catch(() => {});
  });

  antigravityExtension(pi1 as any);
  await pi1.emit("session_start", { reason: "startup" }, ctx1);
  await pi1.runCommand("agy", "", ctx1);
  assert.match(ctx1.notifications.join("\n"), /driver:\s*acp\//, "initial driver should be acp");

  // Mutate settings.json (`acp` -> `one-shot`) AND auth-epoch BEFORE `/reload`!
  await env.writeSettings({ antigravity: { toolMode: "native", driver: "one-shot" } });
  touchAgyAuthEpoch(env.agentDir);

  await pi1.emit("session_shutdown", { reason: "reload" }, ctx1);

  // Verify the stashed handoff carries the original authSignalTracker whose baseline predates auth-epoch
  const peeked = peekAgyReloadHandoff(computeReloadHandoffFingerprint());
  assert.ok(peeked.adopted, "expected warm handoff payload before pi2 init");
  assert.equal(peeked.adopted.driverMode, "acp", "stashed driverMode must reflect live runtime mode before reload");

  const pi2 = createFakePi();
  const ctx2 = makeFakeCtx(env.cwd);
  t.after(async () => {
    await pi2.emit("session_shutdown", { reason: "exit" }, ctx2).catch(() => {});
  });
  antigravityExtension(pi2 as any);
  await pi2.emit("session_start", { reason: "reload" }, ctx2);

  // 1. Driver mode MUST have switched to `one-shot`
  await pi2.runCommand("agy", "", ctx2);
  assert.match(
    ctx2.notifications.join("\n"),
    /driver:\s*one-shot\//,
    `warm reload must apply settings.json driver change to one-shot, got:\n${ctx2.notifications.join("\n")}`,
  );

  // 2. Preserved authSignalTracker detected and consumed the auth-epoch change during session_start(reload)
  assert.equal(
    await peeked.adopted.authSignalTracker.detectExternalChange(),
    false,
    "session_start(reload) should have already detected and advanced authSignalTracker baseline",
  );

  // 3. A subsequent auth change is still detected by the same preserved tracker
  await new Promise((resolve) => setTimeout(resolve, 15));
  await writeFile(path.join(env.agentDir, "antigravity", "auth-epoch"), `${Date.now()}-changed-2\n`);
  assert.equal(
    await peeked.adopted.authSignalTracker.detectExternalChange(),
    true,
    "preserved authSignalTracker must remain live after reload",
  );

  await pi2.emit("session_shutdown", { reason: "exit" }, ctx2);
});

// ---------------------------------------------------------------------------
// Finding #2, #3, #4, #8: Pure-JS worker in node_modules, live-owner race,
// SQLite lock + rollback retry, and worker.unref() exit behavior
// ---------------------------------------------------------------------------

test("review #2 + #8: background sweep worker runs from node_modules/pi-agy-provider layout, writes marker only on success, surfaces errors, and unrefs cleanly", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "agy-nm-worker-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const home = path.join(root, "home");
  await mkdir(path.join(home, ".gemini", "antigravity-cli", "conversations"), { recursive: true });
  await mkdir(path.join(home, ".gemini", "antigravity-cli", "cache"), { recursive: true });

  // Replicate an npm install under `node_modules/pi-agy-provider/lib/`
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

  // 1. Failing worker URL must report error via onError and MUST NOT write last-full-sweep.json
  const reportedErrors: string[] = [];
  const brokenResult = await scheduleBackgroundPiToolsSweep(home, process.pid, {
    throttleMs: 0,
    workerUrl: pathToFileURL(path.join(nmLibDir, "does-not-exist.mjs")),
    onError: (msg) => reportedErrors.push(msg),
  });
  assert.ok(brokenResult?.error, "broken worker must report error");
  assert.equal(reportedErrors.length, 1, "broken worker must invoke onError instead of silent discard");
  assert.equal(existsSync(markerPath), false, "failed worker must NOT write 12h throttle marker");

  // 2. Real pure-JS worker located under `node_modules/pi-agy-provider/lib/` succeeds on Node 22/24/26!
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

  // 3. Subsequent call within throttle window skips immediately
  const throttled = scheduleBackgroundPiToolsSweep(home, process.pid, {
    throttleMs: 60_000,
    workerUrl: nmWorkerUrl,
  });
  assert.equal(throttled, undefined);

  // 4. Finding #8: worker.unref() AFTER attaching listeners must NOT hold Node process open
  const sleepyWorkerPath = path.join(root, "sleepy-worker.mjs");
  await writeFile(
    sleepyWorkerPath,
    `setTimeout(() => {}, 15_000);\n`,
    "utf8",
  );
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

  // --- Finding #3 Race B: Summary still holds dead PID, trajectory was re-attached by LIVE Pi! ---
  const liveCid = "d3000000-0000-4000-8000-000000000001";
  seedDeadConversation(home, liveCid, liveAgent, liveBridgeUri, projectUri, {
    summaryAgentName: deadAgent,
  });

  const liveRes = sweepStalePiToolsConversationsDetailed(home, process.pid, { busyTimeoutMs: 100 });
  assert.equal(liveRes.cleaned, 0, "must NEVER strip a conversation with a live owner in trajectory DB");
  assert.equal(liveRes.skippedLive, 1);
  assert.equal(liveRes.failed, 0);

  // Confirm live trajectory metadata is 100% intact
  const liveTrajDb = new DatabaseSync(path.join(baseDir, "conversations", `${liveCid}.db`), { readOnly: true });
  const liveRow = liveTrajDb.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get() as {
    data: Uint8Array;
  };
  liveTrajDb.close();
  assert.ok(
    Buffer.from(liveRow.data).includes(Buffer.from(liveAgent, "utf8")),
    "live agent metadata must remain present after sweep",
  );

  // --- Finding #4 Case 1: Trajectory DB locked -> summary row MUST stay intact for retry ---
  const lockedTrajCid = "d4000000-0000-4000-8000-000000000002";
  seedDeadConversation(home, lockedTrajCid, deadAgent, bridgeUri, projectUri);

  const trajLock = new DatabaseSync(path.join(baseDir, "conversations", `${lockedTrajCid}.db`));
  trajLock.exec("BEGIN EXCLUSIVE;");
  const lockedTrajRes = sweepStalePiToolsConversationsDetailed(home, process.pid, { busyTimeoutMs: 25 });
  trajLock.exec("ROLLBACK;");
  trajLock.close();

  assert.equal(lockedTrajRes.cleaned, 0, "locked trajectory DB must not be counted as cleaned");
  assert.equal(lockedTrajRes.failed, 1, "locked trajectory DB must increment failed");

  // Summary row MUST still have deadAgent so next sweep finds and cleans BOTH DBs
  const sumCheck1 = new DatabaseSync(path.join(baseDir, "conversation_summaries.db"), { readOnly: true });
  const sumRow1 = sumCheck1
    .prepare("SELECT agent_name FROM conversation_summaries WHERE conversation_id = ?")
    .get(lockedTrajCid) as { agent_name: string };
  sumCheck1.close();
  assert.equal(sumRow1.agent_name, deadAgent, "summary must stay intact while trajectory DB failed");

  // --- Finding #4 Case 2: Trigger forces transaction rollback -> cleaned MUST be 0, failed >= 1 ---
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

  // Drop trigger and lock summary DB -> background sweep must fail fast AND NOT write marker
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

  // Now unlocked: retry cleans lockedTrajCid cleanly!
  const retryRes = sweepStalePiToolsConversationsDetailed(home, process.pid, { busyTimeoutMs: 100 });
  assert.equal(retryRes.cleaned, 1);
  assert.equal(retryRes.failed, 0);
  assert.equal(retryRes.skippedLive, 1);

  // detachAgyConversationBridgeMetadata accepts short busyTimeoutMs cleanly
  assert.equal(detachAgyConversationBridgeMetadata(lockedTrajCid, home, { busyTimeoutMs: 50 }), false);
  // attachAgyConversationBridgeMetadata still works for live re-attach
  assert.equal(attachAgyConversationBridgeMetadata(lockedTrajCid, liveAgent, undefined, home), true);
});

// ---------------------------------------------------------------------------
// Finding #11: Exit does not block on other processes' locked trajectory DBs
// ---------------------------------------------------------------------------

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

  // Seed 5 foreign dead-PID conversations and hold EXCLUSIVE locks on all 5!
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

// ---------------------------------------------------------------------------
// Finding #9: WeakRef + --expose-gc proves old pi instances are NOT retained
// ---------------------------------------------------------------------------

test("review #9: sequential warm reloads do not retain the first Pi instance in memory (WeakRef + --expose-gc)", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "agy-gc-reload-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const scriptPath = path.join(root, "gc-reload-check.mjs");
  const homeDir = path.join(root, "home");
  const agentDir = path.join(root, "pi-agent");
  const cwd = path.join(root, "cwd");
  await mkdir(path.join(homeDir, ".gemini", "antigravity-cli", "conversations"), { recursive: true });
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
  await writeFile(path.join(agentDir, "settings.json"), JSON.stringify({ antigravity: { toolMode: "pi" } }));

  await writeFile(
    scriptPath,
    `
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import antigravityExtension from ${JSON.stringify(pathToFileURL(path.join(repoRoot, "index.ts")).href)};

const cwd = ${JSON.stringify(cwd)};
function makePi(idx) {
  const handlers = new Map();
  return {
    idx,
    bigSentinel: Buffer.alloc(64 * 1024, idx),
    on(e, h) { (handlers.get(e) ?? handlers.set(e, []).get(e)).push(h); },
    registerProvider() {},
    registerCommand() {},
    registerShortcut() {},
    registerFlag() {},
    registerTool() {},
    registerToolRenderer() {},
    registerMessageRenderer() {},
    registerEntryRenderer() {},
    registerMarkdownTransformer() {},
    getFlag() { return undefined; },
    getThinkingLevel() { return "high"; },
    setThinkingLevel() {},
    setModel: () => Promise.resolve(true),
    getActiveTools: () => ["read"],
    getAllTools: () => [{ name: "read", description: "Read", parameters: { type: "object", properties: {} } }],
    setActiveTools() {},
    getCommands: () => [],
    appendEntry() {},
    setSessionName() {},
    sendUserMessage() {},
    events: { on() {}, emit() {} },
    async emit(e, p, ctx) { for (const h of handlers.get(e) ?? []) await h(p, ctx); },
  };
}
function makeCtx() {
  return {
    cwd,
    hasUI: false,
    model: { provider: "antigravity", id: "gemini-4-neon" },
    sessionManager: {
      getSessionId: () => "sess-gc",
      getSessionName: () => "GC Session",
      getSessionFile: () => cwd + "/s.jsonl",
      getLeafId: () => "m-1",
      getEntryCount: () => 2,
      getEntries: () => [],
      getBranch: () => [],
    },
    ui: { notify() {}, setStatus() {}, setWidget() {}, setFooter() {}, setWorkingMessage() {} },
    modelRegistry: { getAvailable: () => [] },
  };
}

const refs = [];
let holder = null;
async function runStep(i) {
  if (holder) {
    await holder.pi.emit("session_shutdown", { reason: "reload" }, holder.ctx);
    holder = null;
  }
  const pi = makePi(i);
  const ctx = makeCtx();
  refs.push(new WeakRef(pi));
  antigravityExtension(pi);
  await pi.emit("session_start", { reason: i === 0 ? "startup" : "reload" }, ctx);
  holder = { pi, ctx };
}
for (let i = 0; i < 7; i += 1) {
  await runStep(i);
}

for (let round = 0; round < 5; round += 1) {
  globalThis.gc();
  await new Promise((r) => setTimeout(r, 20));
}
const aliveAfterReloads = refs.map((r, i) => (r.deref() ? i : "-"));
console.log("AFTER_RELOADS:" + JSON.stringify(aliveAfterReloads));

async function exitLast() {
  await holder.pi.emit("session_shutdown", { reason: "exit" }, holder.ctx);
  holder = null;
}
await exitLast();
for (let round = 0; round < 5; round += 1) {
  globalThis.gc();
  await new Promise((r) => setTimeout(r, 20));
}
const aliveAfterExit = refs.map((r, i) => (r.deref() ? i : "-"));
console.log("AFTER_EXIT:" + JSON.stringify(aliveAfterExit));

assert.deepEqual(aliveAfterReloads, ["-", "-", "-", "-", "-", "-", 6], "instance #0..#5 must all be GC'd after reloads");
assert.deepEqual(aliveAfterExit, ["-", "-", "-", "-", "-", "-", "-"], "all instances must be GC'd after exit");
`,
    "utf8",
  );

  const res = spawnSync(
    process.execPath,
    ["--expose-gc", "--experimental-strip-types", scriptPath],
    {
      env: {
        ...process.env,
        HOME: homeDir,
        USERPROFILE: homeDir,
        PI_CODING_AGENT_DIR: agentDir,
        AGY_BINARY: path.join(root, "no-real-agy"),
      },
      timeout: 15_000,
      encoding: "utf8",
    },
  );
  assert.equal(res.status, 0, `GC retention test failed:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);
});

// ---------------------------------------------------------------------------
// Part C: Shutdown VACUUM cap (8 MB)
// ---------------------------------------------------------------------------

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
