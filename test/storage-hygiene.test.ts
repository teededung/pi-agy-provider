import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { AgyAcpDriverSession } from "../lib/agy-acp-driver.ts";
import { RECOMMENDED_AGY_VERSION } from "../lib/agy-diagnostics.ts";
import { deleteDisposableAgyConversation } from "../lib/conversation-metadata.ts";
import {
  formatAgyStorageHealthLines,
  inspectAgyStorageHealth,
  optimizeAgyConversationPageSize,
  optimizeAgyStorage,
  readSqlitePageSize,
  removeIdsFromSummaryProto,
  stripOrphanedSummaryProtoEntries,
} from "../lib/storage-hygiene.ts";

function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function encodeLengthDelimited(fieldNumber: number, payload: Buffer): Buffer {
  return Buffer.concat([encodeVarint((fieldNumber << 3) | 2), encodeVarint(payload.length), payload]);
}

function buildSummaryProto(entries: Array<{ id: string; payload: string }>, extraField?: Buffer): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const inner = Buffer.concat([
      encodeLengthDelimited(1, Buffer.from(entry.id, "utf-8")),
      encodeLengthDelimited(2, Buffer.from(entry.payload, "utf-8")),
    ]);
    chunks.push(encodeLengthDelimited(1, inner));
  }
  if (extraField) chunks.push(extraField);
  return Buffer.concat(chunks);
}

function createConversationDb(dbPath: string, pageSize: 4096 | 32768, stepCount = 5): void {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA page_size = ${pageSize};`);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(`
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, status INTEGER, step_type INTEGER, payload TEXT);
    CREATE INDEX idx_steps_status ON steps(status);
    CREATE INDEX idx_steps_step_type ON steps(step_type);
  `);
  const ins = db.prepare("INSERT INTO steps(idx, status, step_type, payload) VALUES (?, ?, ?, ?)");
  for (let i = 0; i < stepCount; i++) {
    ins.run(i, 1, 2, `step-payload-${i}-${"x".repeat(256)}`);
  }
  db.close();
}

function createSummariesDb(
  dbPath: string,
  rows: Array<{ id: string; title: string }>,
  ftsOnlyOrphans: Array<{ id: string; content: string }> = [],
): void {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(`
    CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, parent_conversation_id TEXT);
    CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED, content);
    CREATE TABLE conversation_parents (conversation_id TEXT, parent_id TEXT);
  `);
  const ins = db.prepare(
    "INSERT INTO conversation_summaries(conversation_id, title, parent_conversation_id) VALUES (?, ?, ?)",
  );
  const insFts = db.prepare("INSERT INTO conversations_fts(conversation_id, content) VALUES (?, ?)");
  for (const r of rows) {
    ins.run(r.id, r.title, "");
    insFts.run(r.id, `${r.title} ${"token ".repeat(50)}`);
  }
  for (const o of ftsOnlyOrphans) {
    insFts.run(o.id, o.content);
  }
  db.close();
}

test("storage-hygiene: optimizeAgyConversationPageSize downgrades 32KB WAL DB to 4KB, preserves data, and cuts WAL growth by ~8x", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-hygiene-pg-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const convDir = path.join(dir, "conversations");

  const cid32 = "11111111-1111-4111-8111-111111111111";
  const cid4 = "22222222-2222-4222-8222-222222222222";
  const db32 = path.join(convDir, `${cid32}.db`);
  const db4 = path.join(convDir, `${cid4}.db`);
  createConversationDb(db32, 32768, 20);
  createConversationDb(db4, 32768, 20);

  assert.equal(readSqlitePageSize(db4), 32768);
  const originalMtime = new Date("2026-10-15T08:30:00Z");
  utimesSync(db4, originalMtime, originalMtime);
  const res = optimizeAgyConversationPageSize(cid4, { conversationsDir: convDir });
  assert.equal(res.status, "optimized");
  assert.equal(res.beforePageSize, 32768);
  assert.equal(res.afterPageSize, 4096);
  assert.equal(readSqlitePageSize(db4), 4096);
  assert.ok(
    Math.abs(statSync(db4).mtimeMs - originalMtime.getTime()) < 1000,
    `expected mtime preserved (${originalMtime.toISOString()}), got ${new Date(statSync(db4).mtimeMs).toISOString()}`,
  );

  // Already-optimal fast path does not touch the file.
  const mtimeBefore = statSync(db4).mtimeMs;
  const second = optimizeAgyConversationPageSize(cid4, { conversationsDir: convDir });
  assert.equal(second.status, "already-optimal");
  assert.equal(statSync(db4).mtimeMs, mtimeBefore);

  // Verify data integrity + simulated agy reopen (`PRAGMA page_size = 32768; PRAGMA journal_mode = WAL;`) WAL reduction.
  const measureWalAfterCommits = (dbPath: string) => {
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA page_size = 32768; PRAGMA journal_mode = WAL;");
    const ps = (db.prepare("PRAGMA page_size").get() as { page_size: number }).page_size;
    const count = (db.prepare("SELECT COUNT(*) AS c FROM steps").get() as { c: number }).c;
    const upd = db.prepare("UPDATE steps SET status = ? WHERE idx = 19");
    for (let i = 0; i < 40; i++) {
      upd.run(i % 3);
    }
    const walBytes = existsSync(`${dbPath}-wal`) ? statSync(`${dbPath}-wal`).size : 0;
    const integrity = (db.prepare("PRAGMA integrity_check").get() as { integrity_check: string })
      .integrity_check;
    db.close();
    return { ps, count, walBytes, integrity };
  };

  const m32 = measureWalAfterCommits(db32);
  const m4 = measureWalAfterCommits(db4);
  assert.equal(m32.ps, 32768);
  assert.equal(m4.ps, 4096);
  assert.equal(m4.count, 20);
  assert.equal(m4.integrity, "ok");
  assert.ok(
    m32.walBytes >= m4.walBytes * 6,
    `expected >=6x WAL reduction, got 32KB=${m32.walBytes} vs 4KB=${m4.walBytes}`,
  );
});

test("storage-hygiene: optimizeAgyConversationPageSize skips busy/locked DBs and oversized DBs safely", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-hygiene-busy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const convDir = path.join(dir, "conversations");

  const cid = "33333333-3333-4333-8333-333333333333";
  const dbPath = path.join(convDir, `${cid}.db`);
  createConversationDb(dbPath, 32768, 5);

  // Oversized guard
  const tooLarge = optimizeAgyConversationPageSize(cid, {
    conversationsDir: convDir,
    maxBytes: 1024,
  });
  assert.equal(tooLarge.status, "skipped-too-large");
  assert.equal(readSqlitePageSize(dbPath), 32768);

  // Concurrent WAL reader/holder causes clean "busy" skip with zero corruption.
  const holder = new DatabaseSync(dbPath);
  holder.exec("PRAGMA journal_mode = WAL;");
  holder.prepare("SELECT COUNT(*) FROM steps").get();
  try {
    const busy = optimizeAgyConversationPageSize(cid, { conversationsDir: convDir });
    assert.equal(busy.status, "busy");
    assert.equal(readSqlitePageSize(dbPath), 32768);
    assert.equal(
      (holder.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check,
      "ok",
    );
  } finally {
    holder.close();
  }
});

test("storage-hygiene: proto orphan stripping and deleteDisposableAgyConversation clean jetbox_summaries_proto.pb cleanly", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "pi-agy-hygiene-proto-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const baseDir = path.join(home, ".gemini", "antigravity-cli");
  mkdirSync(baseDir, { recursive: true });
  const liveId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const orphanId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const deleteId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const protoPath = path.join(baseDir, "jetbox_summaries_proto.pb");

  // Include an unknown top-level field (field 9 varint = 42) to prove verbatim preservation.
  const extraUnknown = Buffer.concat([encodeVarint((9 << 3) | 0), encodeVarint(42)]);
  writeFileSync(
    protoPath,
    buildSummaryProto(
      [
        { id: liveId, payload: "live-summary-data" },
        { id: orphanId, payload: "orphan-summary-data-" + "z".repeat(400) },
        { id: deleteId, payload: "disposable-summary-data" },
      ],
      extraUnknown,
    ),
  );

  const stripped = stripOrphanedSummaryProtoEntries(protoPath, new Set([liveId, deleteId]));
  assert.equal(stripped.removed, 1);
  assert.ok(stripped.afterBytes < stripped.beforeBytes);
  const afterStripBuf = readFileSync(protoPath);
  assert.ok(afterStripBuf.includes(liveId));
  assert.ok(afterStripBuf.includes(deleteId));
  assert.ok(!afterStripBuf.includes(orphanId));
  assert.ok(afterStripBuf.subarray(afterStripBuf.length - extraUnknown.length).equals(extraUnknown));

  // No-op when nothing to remove.
  const noop = removeIdsFromSummaryProto(protoPath, new Set(["dddddddd-dddd-4ddd-8ddd-dddddddddddd"]));
  assert.equal(noop.removed, 0);

  // deleteDisposableAgyConversation removes deleted conversation from jetbox_summaries_proto.pb too.
  createConversationDb(path.join(baseDir, "conversations", `${deleteId}.db`), 32768, 2);
  createSummariesDb(path.join(baseDir, "conversation_summaries.db"), [
    { id: liveId, title: "Live" },
    { id: deleteId, title: "Disposable" },
  ]);
  await deleteDisposableAgyConversation(deleteId, home);
  const afterDeleteBuf = readFileSync(protoPath);
  assert.ok(afterDeleteBuf.includes(liveId));
  assert.ok(!afterDeleteBuf.includes(deleteId));
});

test("storage-hygiene: inspectAgyStorageHealth and optimizeAgyStorage report and remediate orphans, 32KB pages, and large task logs", async (t) => {
  const baseDir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-hygiene-all-"));
  t.after(() => rm(baseDir, { recursive: true, force: true }));

  const live1 = "11111111-1111-4111-8111-111111111111";
  const liveProtected = "22222222-2222-4222-8222-222222222222";
  const orphan1 = "33333333-3333-4333-8333-333333333333";
  const ftsOnlyOrphan = "66666666-6666-4666-8666-666666666666";

  createConversationDb(path.join(baseDir, "conversations", `${live1}.db`), 32768, 10);
  createConversationDb(path.join(baseDir, "conversations", `${liveProtected}.db`), 32768, 10);
  createSummariesDb(
    path.join(baseDir, "conversation_summaries.db"),
    [
      { id: live1, title: "Live 1" },
      { id: liveProtected, title: "Protected" },
      { id: orphan1, title: "Orphan" },
    ],
    [{ id: ftsOnlyOrphan, content: `orphan fts payload ${"deadword ".repeat(200)}` }],
  );
  writeFileSync(
    path.join(baseDir, "jetbox_summaries_proto.pb"),
    buildSummaryProto([
      { id: live1, payload: "live1" },
      { id: liveProtected, payload: "live2" },
      { id: orphan1, payload: "orphan-blob" },
    ]),
  );

  // Orphaned brain UUID dir + non-UUID dir (must NOT be removed) + large task log alert
  const orphanBrain = path.join(baseDir, "brain", orphan1);
  mkdirSync(orphanBrain, { recursive: true });
  writeFileSync(path.join(orphanBrain, "notes.txt"), "stale");
  const nonUuidBrain = path.join(baseDir, "brain", "custom-keep");
  mkdirSync(nonUuidBrain, { recursive: true });
  writeFileSync(path.join(nonUuidBrain, "keep.txt"), "keep");
  const bigLogDir = path.join(baseDir, "brain", live1, ".system_generated", "tasks");
  mkdirSync(bigLogDir, { recursive: true });
  writeFileSync(path.join(bigLogDir, "task-99.log"), "a".repeat(2048));

  const health = inspectAgyStorageHealth(baseDir, { largeTaskLogBytes: 1024 });
  assert.equal(health.conversations.count, 2);
  assert.equal(health.conversations.page32kCount, 2);
  assert.equal(health.conversations.page4kCount, 0);
  assert.equal(health.summariesDb.totalRows, 3);
  assert.equal(health.summariesDb.orphanedRows, 1);
  assert.equal(health.summariesDb.orphanedFtsChunks, 2);
  assert.equal(health.summariesProto.totalEntries, 3);
  assert.equal(health.summariesProto.orphanedEntries, 1);
  assert.equal(health.orphanedBrainDirs.count, 1);
  assert.equal(health.largeTaskLogsCount, 1);
  assert.ok(health.largestTaskLog?.path.endsWith("task-99.log"));

  const doctorLinesLegacy = formatAgyStorageHealthLines(health, { agyVersion: "1.5.30" }).join("\n");
  assert.match(doctorLinesLegacy, /2x32KB/);
  assert.match(doctorLinesLegacy, /1 orphan/);
  assert.match(doctorLinesLegacy, /LogProgress O\(N\^2\) rewrite risk/);

  const doctorLinesFixed = formatAgyStorageHealthLines(health, { agyVersion: "1.5.31" }).join("\n");
  assert.match(doctorLinesFixed, /task log\(s\) >=/);
  assert.doesNotMatch(doctorLinesFixed, /LogProgress O\(N\^2\)/);
  assert.equal(RECOMMENDED_AGY_VERSION, "1.5.31");

  // Dry-run makes zero modifications.
  const dry = optimizeAgyStorage(baseDir, { dryRun: true, protectIds: new Set([liveProtected]) });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.pagesCandidates, 1);
  assert.equal(dry.pagesOptimized, 0);
  assert.equal(dry.orphanedSummaryRows, 1);
  assert.equal(dry.orphanedFtsChunks, 2);
  assert.equal(dry.orphanedProtoEntries, 1);
  assert.equal(dry.orphanedBrainDirs, 1);
  assert.equal(readSqlitePageSize(path.join(baseDir, "conversations", `${live1}.db`)), 32768);
  assert.equal(existsSync(orphanBrain), true);

  // Real apply optimizes live1 (skips liveProtected), prunes orphan summary/proto/brain, keeps nonUuidBrain.
  const applied = optimizeAgyStorage(baseDir, { dryRun: false, protectIds: new Set([liveProtected]) });
  assert.equal(applied.dryRun, false);
  assert.equal(applied.pagesOptimized, 1);
  assert.equal(applied.orphanedFtsChunks, 2);
  assert.equal(readSqlitePageSize(path.join(baseDir, "conversations", `${live1}.db`)), 4096);
  assert.equal(readSqlitePageSize(path.join(baseDir, "conversations", `${liveProtected}.db`)), 32768);
  assert.equal(existsSync(orphanBrain), false);
  assert.equal(existsSync(nonUuidBrain), true);

  const after = inspectAgyStorageHealth(baseDir, { largeTaskLogBytes: 1024 });
  assert.equal(after.conversations.page4kCount, 1);
  assert.equal(after.conversations.page32kCount, 1);
  assert.equal(after.summariesDb.orphanedRows, 0);
  assert.equal(after.summariesDb.orphanedFtsChunks, 0);
  assert.equal(after.summariesProto.orphanedEntries, 0);
  assert.equal(after.orphanedBrainDirs.count, 0);
});

test("storage-hygiene: AgyAcpDriverSession downgrades 32KB DB before session/resume and on shutdown close", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-hygiene-driver-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const convDir = path.join(dir, "conversations");

  const resumedCid = "44444444-4444-4444-8444-444444444444";
  const createdCid = "55555555-5555-4555-8555-555555555555";
  const resumedDbPath = path.join(convDir, `${resumedCid}.db`);
  const createdDbPath = path.join(convDir, `${createdCid}.db`);
  createConversationDb(resumedDbPath, 32768, 4);

  const observedPageSizeOnResumeFile = path.join(dir, "observed-ps.txt");
  const scriptPath = path.join(dir, "fake-acp-hygiene.cjs");
  await writeFile(
    scriptPath,
    `
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { DatabaseSync } = require("node:sqlite");
const rl = readline.createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const reply = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const convDir = ${JSON.stringify(convDir)};
const obsFile = ${JSON.stringify(observedPageSizeOnResumeFile)};
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    reply({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "Antigravity ACP Server", version: "1.5.30" },
        agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } },
      },
    });
    return;
  }
  if (req.method === "session/resume") {
    const dbPath = path.join(convDir, req.params.sessionId + ".db");
    const buf = fs.readFileSync(dbPath);
    const ps = buf.readUInt16BE(16);
    fs.writeFileSync(obsFile, String(ps), "utf8");
    reply({ jsonrpc: "2.0", id: req.id, result: { sessionId: req.params.sessionId } });
    return;
  }
  if (req.method === "session/new") {
    const cid = ${JSON.stringify(createdCid)};
    const dbPath = path.join(convDir, cid + ".db");
    fs.mkdirSync(convDir, { recursive: true });
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA page_size = 32768; PRAGMA journal_mode = WAL; CREATE TABLE steps(idx INTEGER PRIMARY KEY);");
    db.close();
    reply({ jsonrpc: "2.0", id: req.id, result: { sessionId: cid } });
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
    spawn(process.execPath, [scriptPath], {
      cwd: opts?.cwd ?? dir,
      stdio: ["pipe", "pipe", "pipe"],
      detached: opts?.detached,
    })) as unknown as typeof spawn;

  // 1. Pre-resume optimization: fake ACP observes page_size === 4096 when session/resume arrives!
  const driver1 = new AgyAcpDriverSession({ conversationsDir: convDir });
  t.after(() => driver1.close("shutdown"));
  await driver1.run({
    prompt: "resume me",
    conversationId: resumedCid,
    model: "gemini-4-neon",
    effort: "high",
    cwd: dir,
    spawnOverride,
  });
  assert.equal(readFileSync(observedPageSizeOnResumeFile, "utf8"), "4096");
  assert.equal(readSqlitePageSize(resumedDbPath), 4096);

  // 2. Post-shutdown optimization: brand-new 32KB conversation is downgraded to 4KB on close("shutdown")!
  const driver2 = new AgyAcpDriverSession({ conversationsDir: convDir });
  await driver2.run({
    prompt: "new chat",
    model: "gemini-4-neon",
    effort: "high",
    cwd: dir,
    spawnOverride,
  });
  assert.equal(readSqlitePageSize(createdDbPath), 32768);
  await driver2.close("shutdown");
  assert.equal(readSqlitePageSize(createdDbPath), 4096);
});
