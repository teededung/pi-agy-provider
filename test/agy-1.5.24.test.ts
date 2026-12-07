import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import {
  getBtwModelCompletions,
  parseBtwModelArgs,
  resolveBtwModelQuery,
} from "../extensions/btw.ts";
import { AgyAcpClient } from "../lib/agy-acp-client.ts";
import { supportsAgyUsageSubcommand } from "../lib/agy-diagnostics.ts";
import {
  AGY_CONVERSATION_STATE_ENTRY,
  forkableAgyConversation,
} from "../lib/conversation-state.ts";
import { computeAgyToolDiff } from "../lib/diff.ts";
import { buildAgyUsageArgs } from "../lib/usage.ts";

test("agy 1.5.22: supportsAgyUsageSubcommand and buildAgyUsageArgs switch to `agy usage --json` on >= 1.5.22", () => {
  assert.equal(supportsAgyUsageSubcommand("1.5.21"), false);
  assert.equal(supportsAgyUsageSubcommand("1.5.22"), true);
  assert.equal(supportsAgyUsageSubcommand("1.5.24"), true);

  assert.deepEqual(buildAgyUsageArgs(30_000, true), ["usage", "--json"]);
  assert.deepEqual(buildAgyUsageArgs(30_000, true, "/tmp/agy.log"), [
    "--log-file",
    "/tmp/agy.log",
    "usage",
    "--json",
  ]);
  assert.deepEqual(buildAgyUsageArgs(30_000, false), [
    "--print",
    "/usage",
    "--output-format",
    "json",
    "--print-timeout",
    "30s",
  ]);
  assert.deepEqual(buildAgyUsageArgs(30_000, false, "/tmp/agy.log"), [
    "--log-file",
    "/tmp/agy.log",
    "--print",
    "/usage",
    "--output-format",
    "json",
    "--print-timeout",
    "30s",
  ]);
});

test("agy 1.5.22: computeAgyToolDiff renders multi-hunk `edit_file` calls using PascalCase `Edits` array", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "agy-multiedit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const targetFile = path.join(dir, "sample.ts");
  // Disk reflects post-edit state (`alpha = 2` and `beta = 20`).
  await writeFile(
    targetFile,
    ["const alpha = 2;", "const middle = true;", "const beta = 20;", ""].join("\n"),
    "utf8",
  );

  const diff = await computeAgyToolDiff(
    "edit_file",
    {
      Path: targetFile,
      Edits: [
        { Target: "const alpha = 1;", Replacement: "const alpha = 2;" },
        { Target: "const beta = 10;", Replacement: "const beta = 20;" },
      ],
    },
    dir,
  );
  assert.ok(diff, "expected non-empty diff for multi-edit edit_file");
  assert.ok(diff.includes("const alpha = 1;") && diff.includes("const alpha = 2;"), `missing first hunk:\n${diff}`);
  assert.ok(diff.includes("const beta = 10;") && diff.includes("const beta = 20;"), `missing second hunk:\n${diff}`);

  // Also works without file on disk (direct fallback, including empty Replacement deletion).
  const directDiff = await computeAgyToolDiff(
    "edit_file",
    {
      Path: path.join(dir, "missing.ts"),
      Edits: [
        { Target: "const dead = 1;\n", Replacement: "" },
        { Target: "let count = 0;", Replacement: "let count = 1;" },
      ],
    },
    dir,
  );
  assert.ok(directDiff, "expected direct fallback diff when file is absent");
  assert.ok(directDiff.includes("const dead = 1;"));
  assert.ok(directDiff.includes("let count = 1;"));
});

test("agy 1.5.23: forkableAgyConversation accepts tip fork with new sessionId and rejects mid-branch forks", () => {
  const markerData = {
    version: 1,
    kind: "conversation",
    sessionId: "parent-session-id",
    conversationId: "11111111-1111-4111-8111-111111111111",
    cwd: "/repo",
    modelId: "gemini-4-neon",
    toolMode: "pi",
    bridgeServer: "pi-bridge-1",
    turns: 3,
    usage: { inputTokens: 100, outputTokens: 50 },
    contextTokens: 150,
  };

  const tipBranch: any[] = [
    { type: "message", message: { role: "user", content: "hi" } },
    { type: "message", message: { role: "assistant", content: "hello" } },
    { type: "custom", customType: AGY_CONVERSATION_STATE_ENTRY, data: markerData },
  ];

  // Forked session gets a brand-new Pi sessionId while sitting at the exact tip marker.
  const forkable = forkableAgyConversation(
    tipBranch,
    "forked-session-id",
    "/repo",
    "pi",
    "pi-bridge-2",
  );
  assert.ok(forkable, "expected tip fork to be eligible for native ACP session/fork");
  assert.equal(forkable.conversationId, "11111111-1111-4111-8111-111111111111");

  // Same sessionId is a normal resume, not a fork.
  assert.equal(
    forkableAgyConversation(tipBranch, "parent-session-id", "/repo", "pi", "pi-bridge-2"),
    undefined,
  );

  // Context-changing message after marker means user branched/edited further -> reject native fork.
  const midBranch: any[] = [
    ...tipBranch,
    { type: "message", message: { role: "user", content: "extra turn not in agy marker" } },
  ];
  assert.equal(
    forkableAgyConversation(midBranch, "forked-session-id", "/repo", "pi", "pi-bridge-2"),
    undefined,
  );
});

test("agy 1.5.23: AgyAcpClient.supportsSessionFork and forkSession send `session/fork` and return forked sessionId", async () => {
  const toServer = new PassThrough();
  const fromServer = new PassThrough();
  const receivedMethods: Array<{ method: string; params: any }> = [];

  let serverBuf = "";
  toServer.on("data", (chunk) => {
    serverBuf += chunk.toString("utf8");
    let nl: number;
    while ((nl = serverBuf.indexOf("\n")) >= 0) {
      const line = serverBuf.slice(0, nl).trim();
      serverBuf = serverBuf.slice(nl + 1);
      if (!line) continue;
      const req = JSON.parse(line);
      receivedMethods.push({ method: req.method, params: req.params });
      if (req.method === "initialize") {
        fromServer.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: {
                sessionCapabilities: {
                  resume: {},
                  close: {},
                  fork: {},
                  additionalDirectories: {},
                },
              },
            },
          }) + "\n",
        );
      } else if (req.method === "session/fork") {
        fromServer.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              sessionId: "22222222-2222-4222-8222-222222222222",
              models: { availableModels: [] },
            },
          }) + "\n",
        );
      }
    }
  });

  const client = new AgyAcpClient({ stdin: toServer, stdout: fromServer });
  await client.initialize();
  assert.equal(client.supportsSessionFork(), true);

  const forked = await client.forkSession({
    sessionId: "11111111-1111-4111-8111-111111111111",
    cwd: "/repo",
    additionalDirectories: ["/extra"],
  });
  assert.equal(forked.sessionId, "22222222-2222-4222-8222-222222222222");

  const forkCall = receivedMethods.find((m) => m.method === "session/fork");
  assert.ok(forkCall);
  assert.equal(forkCall.params.sessionId, "11111111-1111-4111-8111-111111111111");
  assert.equal(forkCall.params.cwd, "/repo");
  assert.deepEqual(forkCall.params.additionalDirectories, ["/extra"]);
  toServer.end();
  fromServer.end();
});

test("/btw supports neon, neon1, neon2, neon3, and neon4 aliases and completions", () => {
  assert.deepEqual(parseBtwModelArgs("neon"), {
    action: "lookup",
    query: "neon",
    thinkingLevel: undefined,
  });
  assert.deepEqual(parseBtwModelArgs("neon1"), {
    action: "lookup",
    query: "neon",
    thinkingLevel: "low",
  });
  assert.deepEqual(parseBtwModelArgs("neon2"), {
    action: "lookup",
    query: "neon",
    thinkingLevel: "medium",
  });
  assert.deepEqual(parseBtwModelArgs("neon3"), {
    action: "lookup",
    query: "neon",
    thinkingLevel: "high",
  });
  assert.deepEqual(parseBtwModelArgs("neon4"), {
    action: "lookup",
    query: "neon",
    thinkingLevel: "xhigh",
  });

  const completions = getBtwModelCompletions("neon").map((item) => item.value);
  assert.deepEqual(completions, ["neon", "neon1", "neon2", "neon3", "neon4"]);

  const fakeModel = { provider: "antigravity", id: "gemini-4-neon", name: "Gemini 4 Neon" };
  const resolved = resolveBtwModelQuery(
    {
      modelRegistry: {
        getAvailable: () => [fakeModel],
        getAll: () => [fakeModel],
        find: (provider: string, id: string) =>
          provider === "antigravity" && id === "gemini-4-neon" ? fakeModel : undefined,
      },
    } as any,
    "neon",
  );
  assert.equal(resolved?.id, "gemini-4-neon");
});
