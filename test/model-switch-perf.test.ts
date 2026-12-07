import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createFooterContextMemo } from "../lib/footer.ts";
import { createPiToolsAgent } from "../lib/pi-tools-agent.ts";

test("createPiToolsAgent.prepare skips redundant disk writes when bridge config is unchanged", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-tools-memo-"));
  const agent = createPiToolsAgent(dir);
  const agentMdPath = path.join(dir, agent.name, "agent.md");
  try {
    await agent.prepare(
      { serverName: "pi", url: "http://127.0.0.1:4000/mcp", token: "tok-1" },
      { includeUpdateSteps: true },
    );
    const st1 = await stat(agentMdPath);
    await new Promise((r) => setTimeout(r, 20));

    // Identical config: should be a 0-I/O no-op
    await agent.prepare(
      { serverName: "pi", url: "http://127.0.0.1:4000/mcp", token: "tok-1" },
      { includeUpdateSteps: true },
    );
    const st2 = await stat(agentMdPath);
    assert.equal(st2.mtimeMs, st1.mtimeMs);

    // Changed config: rewrites file
    await agent.prepare(
      { serverName: "pi", url: "http://127.0.0.1:4001/mcp", token: "tok-1" },
      { includeUpdateSteps: false },
    );
    const st3 = await stat(agentMdPath);
    assert.notEqual(st3.mtimeMs, st1.mtimeMs);
  } finally {
    await agent.remove();
    await rm(dir, { recursive: true, force: true });
  }
});

test("createFooterContextMemo avoids re-walking transcript on model switch and memoizes non-agy getContextUsage across render frames", () => {
  let getBranchCalls = 0;
  let getEntriesCalls = 0;
  let getContextUsageCalls = 0;

  const branchData = [
    {
      type: "message",
      message: {
        role: "assistant",
        provider: "antigravity",
        usage: { input: 1200, output: 300, cacheRead: 800, cacheWrite: 0, cost: { total: 0.05 } },
      },
    },
  ];

  const memo = createFooterContextMemo();
  const readFrame = (
    model: { provider: string; id: string; contextWindow?: number },
    entryCount = 1,
    leafId = "leaf-1",
  ) =>
    memo.read({
      sessionId: "sess-1",
      leafId,
      entryCount,
      getBranch: () => {
        getBranchCalls += 1;
        return branchData;
      },
      getEntries: () => {
        getEntriesCalls += 1;
        return branchData;
      },
      model,
      observedAgyContextTokens: 2000,
      getContextUsage: () => {
        getContextUsageCalls += 1;
        return { tokens: 4500, contextWindow: model.contextWindow ?? 200_000, percent: 2.25 };
      },
    });

  // Frame 1 on Antigravity: walks transcript once, never calls getContextUsage
  const f1 = readFrame({ provider: "antigravity", id: "gemini-4-neon", contextWindow: 1_000_000 });
  assert.equal(getBranchCalls, 1);
  assert.equal(getEntriesCalls, 1);
  assert.equal(getContextUsageCalls, 0);
  assert.equal(f1.snapshot.usageTotals.input, 1200);

  // Frame 2 on ANOTHER Antigravity model (/model switch!): ZERO transcript walks, ZERO getContextUsage
  readFrame({ provider: "antigravity", id: "gemini-4-carbon", contextWindow: 1_000_000 });
  assert.equal(getBranchCalls, 1);
  assert.equal(getEntriesCalls, 1);
  assert.equal(getContextUsageCalls, 0);

  // Frame 3 switching to Kiro (/model switch!): ZERO transcript walks, calls getContextUsage ONCE
  const fk1 = readFrame({ provider: "kiro", id: "claude-sonnet-5-5", contextWindow: 200_000 });
  assert.equal(getBranchCalls, 1);
  assert.equal(getEntriesCalls, 1);
  assert.equal(getContextUsageCalls, 1);
  assert.equal(fk1.contextUsage?.tokens, 4500);

  // Frames 4 & 5 (keystrokes / cursor blinks on Kiro): ZERO transcript walks, ZERO getContextUsage!
  readFrame({ provider: "kiro", id: "claude-sonnet-5-5", contextWindow: 200_000 });
  readFrame({ provider: "kiro", id: "claude-sonnet-5-5", contextWindow: 200_000 });
  assert.equal(getBranchCalls, 1);
  assert.equal(getEntriesCalls, 1);
  assert.equal(getContextUsageCalls, 1);

  // New turn appended (entryCount = 2): refreshes transcript & contextUsage once
  readFrame({ provider: "kiro", id: "claude-sonnet-5-5", contextWindow: 200_000 }, 2, "leaf-2");
  assert.equal(getBranchCalls, 2);
  assert.equal(getEntriesCalls, 2);
  assert.equal(getContextUsageCalls, 2);

  // Pi appends a `model_change` entry on `/model` (entryCount = 3, leaf-3 -> parent leaf-2):
  // metadata-only tail advance must NOT re-walk `getBranch()`!
  const entriesWithModelChange = [
    ...branchData,
    { id: "leaf-2", parentId: null, type: "message", message: branchData[0]!.message },
    { id: "leaf-3", parentId: "leaf-2", type: "model_change", provider: "antigravity", modelId: "gemini-4-neon" },
  ];
  memo.read({
    sessionId: "sess-1",
    leafId: "leaf-3",
    entryCount: 3,
    getBranch: () => {
      getBranchCalls += 1;
      return entriesWithModelChange;
    },
    getEntries: () => {
      getEntriesCalls += 1;
      return entriesWithModelChange;
    },
    model: { provider: "antigravity", id: "gemini-4-neon", contextWindow: 1_000_000 },
    observedAgyContextTokens: 2000,
    getContextUsage: () => {
      getContextUsageCalls += 1;
      return { tokens: 4500, contextWindow: 1_000_000, percent: 0.45 };
    },
  });
  assert.equal(getBranchCalls, 2, "Expected zero getBranch() calls on model_change entry");
  assert.equal(getContextUsageCalls, 2, "Expected zero getContextUsage() calls on Antigravity model_change");
});
