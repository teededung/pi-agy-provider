import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { Effect } from "effect";
import { AgyAcpClient, AgyAcpRpcError } from "../lib/agy-acp-client.ts";
import { AgyAcpDriverSession } from "../lib/agy-acp-driver.ts";
import {
  SwitchableAgyTurnExecutor,
  type AgyExecutorCloseReason,
  type AgyRecycleCause,
  type AgyTurnExecutor,
} from "../lib/agy-driver.ts";
import {
  AgyAuthSignalTracker,
  defaultAgyAuthSignalPaths,
  statAgyAuthSignals,
  touchAgyAuthEpoch,
} from "../lib/auth-watch.ts";
import { newTurnOutcome } from "../lib/reducer.ts";
import { AntigravityRuntime, createAntigravityRuntime } from "../src/runtime.ts";

test("defaultAgyAuthSignalPaths resolves macOS, Windows, and Linux app_storage, credential-user-scope, and auth-epoch locations", async () => {
  const mac = defaultAgyAuthSignalPaths("/Users/alice", "darwin", {});
  assert.ok(
    mac.includes("/Users/alice/Library/Application Support/Antigravity/app_storage.json"),
  );
  assert.ok(
    mac.includes("/Users/alice/Library/Application Support/Antigravity/credential-user-scope"),
  );
  assert.ok(mac.includes("/Users/alice/.gemini/antigravity-cli/antigravity-oauth-token"));
  assert.ok(mac.includes("/Users/alice/.gemini/antigravity-cli/credential-user-scope"));
  assert.ok(mac.includes("/Users/alice/.gemini/antigravity-cli/cache/acp-auth-state.json"));
  assert.ok(mac.includes("/Users/alice/.pi/agent/antigravity/auth-epoch"));

  const win = defaultAgyAuthSignalPaths("C:\\Users\\alice", "win32", {
    APPDATA: "C:\\Users\\alice\\AppData\\Roaming",
    PI_CODING_AGENT_DIR: "C:\\Users\\alice\\.custom-pi",
  });
  assert.ok(win.some((p) => p.includes("Antigravity") && p.endsWith("app_storage.json")));
  assert.ok(win.some((p) => p.includes("Antigravity") && p.endsWith("credential-user-scope")));
  assert.ok(win.includes("C:\\Users\\alice\\.custom-pi\\antigravity\\auth-epoch"));

  const linux = defaultAgyAuthSignalPaths("/home/alice", "linux", {
    XDG_CONFIG_HOME: "/home/alice/.xdg",
  });
  assert.ok(linux.includes("/home/alice/.xdg/Antigravity/app_storage.json"));
  assert.ok(linux.includes("/home/alice/.xdg/Antigravity/credential-user-scope"));

  // touchAgyAuthEpoch notifies sibling Pi processes via zero-secret timestamp marker
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-epoch-"));
  try {
    const epochFile = path.join(dir, "antigravity", "auth-epoch");
    const tracker = new AgyAuthSignalTracker([epochFile]);
    await tracker.syncBaseline();
    assert.equal(await tracker.detectExternalChange(), false);
    touchAgyAuthEpoch(dir);
    assert.equal(await tracker.detectExternalChange(), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("AgyAuthSignalTracker detects external stat changes without reading file contents (even mode 0o000)", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-agy-auth-stat-"));
  const tokenFile = path.join(dir, "antigravity-oauth-token");
  try {
    await writeFile(tokenFile, "opaque-initial", { mode: 0o600 });
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      // Remove all read permissions to prove zero bytes of credential content are ever read.
      await chmod(tokenFile, 0o000);
    }

    const sig1 = await statAgyAuthSignals([tokenFile]);
    assert.ok(!sig1.includes("opaque-initial"));

    const tracker = new AgyAuthSignalTracker([tokenFile]);
    await tracker.syncBaseline();
    assert.equal(await tracker.detectExternalChange(), false);

    // Update mtime only (simulating credential rewrite of identical or new size)
    const future = new Date(Date.now() + 10_000);
    await utimes(tokenFile, future, future);
    assert.equal(await tracker.detectExternalChange(), true);
    // Subsequent check without further changes stays false
    assert.equal(await tracker.detectExternalChange(), false);
  } finally {
    await chmod(tokenFile, 0o600).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

test("AntigravityRuntime.recycleIdle closes idle warm process while preserving conversationId and skips live turns", async () => {
  let state: "idle" | "ready" | "running" = "ready";
  const closes: Array<{ reason: AgyExecutorCloseReason; cause?: AgyRecycleCause }> = [];
  let releaseTurn: (() => void) | undefined;
  let resumeCalls = 0;

  const fakeExecutor: AgyTurnExecutor = {
    async run(request) {
      state = "running";
      if (releaseTurn) {
        await new Promise<void>((resolve) => {
          releaseTurn = resolve;
        });
      }
      state = "ready";
      if (request.conversationId === "conv-account-a" && resumeCalls === 0) {
        resumeCalls += 1;
        // Simulate Account B rejecting Account A's conversation on session/load
        throw new AgyAcpRpcError("session/load", -32603, "permission denied for session");
      }
      const out = newTurnOutcome();
      out.finished = true;
      out.status = "OK";
      out.conversationId = request.conversationId ?? "conv-account-b";
      out.response = `ok:${out.conversationId}:${request.prompt}`;
      request.onConversation?.(out.conversationId);
      request.onActivity?.({
        type: "result",
        status: "OK",
        response: out.response,
        conversationId: out.conversationId,
      });
      return out;
    },
    snapshot() {
      return { mode: "acp", state, lifecycle: [] };
    },
    async close(reason, cause) {
      closes.push({ reason, cause });
      state = "idle";
    },
  };

  const rt = createAntigravityRuntime(fakeExecutor);
  try {
    await rt.runPromise(
      Effect.gen(function* () {
        const svc = yield* AntigravityRuntime;
        yield* svc.restoreConversation({
          conversationId: "conv-account-a",
          modelId: "gemini-4-carbon",
          cwd: process.cwd(),
          turns: 2,
          usage: {},
        });
      }),
    );
    state = "ready";
    closes.length = 0;

    // 1. Idle recycle closes warm executor with cause "auth-change" WITHOUT clearing conversationId
    const recycled = await rt.runPromise(
      Effect.gen(function* () {
        const svc = yield* AntigravityRuntime;
        return yield* svc.recycleIdle("auth-change");
      }),
    );
    assert.equal(recycled, true);
    assert.deepEqual(closes, [{ reason: "recycle", cause: "auth-change" }]);

    const snapAfterRecycle = await rt.runPromise(
      Effect.gen(function* () {
        const svc = yield* AntigravityRuntime;
        return yield* svc.snapshot;
      }),
    );
    assert.equal(snapAfterRecycle.conversationId, "conv-account-a");

    // Second recycle when already state === "idle" is a no-op
    const recycledAgain = await rt.runPromise(
      Effect.gen(function* () {
        const svc = yield* AntigravityRuntime;
        return yield* svc.recycleIdle("idle");
      }),
    );
    assert.equal(recycledAgain, false);

    // 2. While a turn is in-flight, recycleIdle returns false and never kills the turn
    let resumeGateResolve: (() => void) | undefined;
    const origRun = fakeExecutor.run.bind(fakeExecutor);
    fakeExecutor.run = async (req) => {
      state = "running";
      if (!resumeGateResolve) {
        await new Promise<void>((r) => {
          resumeGateResolve = r;
        });
      }
      return origRun({ ...req });
    };
    releaseTurn = undefined;

    const controller = await rt.runPromise(
      Effect.gen(function* () {
        const svc = yield* AntigravityRuntime;
        return yield* svc.beginStreamTurn({
          prompt: "hello on account B",
          historyBootstrap: "<pi_history>prior turn</pi_history>",
          modelId: "gemini-4-carbon",
        });
      }),
    );

    const duringTurn = await rt.runPromise(
      Effect.gen(function* () {
        const svc = yield* AntigravityRuntime;
        return yield* svc.recycleIdle("auth-change");
      }),
    );
    assert.equal(duringTurn, false);

    // Release turn: first attempt fails session/load permission denied on conv-account-a,
    // runtime automatically falls back to conv-account-b with historyBootstrap!
    resumeGateResolve?.();
    const activities: any[] = [];
    for (;;) {
      const item = await controller.next();
      if (!item) break;
      activities.push(item);
    }
    await rt.runPromise(
      Effect.gen(function* () {
        const svc = yield* AntigravityRuntime;
        yield* svc.finishTurn;
      }),
    );
    assert.ok(activities.some((a) => a.type === "conversation_fallback"));
    const finalResult = activities.find((a) => a.type === "result");
    assert.equal(finalResult?.conversationId, "conv-account-b");
    assert.match(finalResult?.response ?? "", /<pi_history>prior turn<\/pi_history>/);
  } finally {
    await rt.dispose();
  }
});

test("AgyAcpClient.supportsLogout and logout send official ACP logout RPC and handle already-logged-out", async () => {
  const toServer = new PassThrough();
  const fromServer = new PassThrough();
  const client = new AgyAcpClient({ stdin: toServer, stdout: fromServer });

  let buf = "";
  let logoutCount = 0;
  toServer.setEncoding("utf8");
  toServer.on("data", (chunk: string) => {
    buf += chunk;
    let nl = buf.indexOf("\n");
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          fromServer.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentCapabilities: { auth: { logout: {} } },
              },
            }) + "\n",
          );
        } else if (msg.method === "logout") {
          logoutCount += 1;
          if (logoutCount === 1) {
            fromServer.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\n");
          } else {
            fromServer.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32000, message: "Not logged in" },
              }) + "\n",
            );
          }
        }
      }
      nl = buf.indexOf("\n");
    }
  });

  try {
    await client.initialize();
    assert.equal(client.supportsLogout(), true);
    assert.deepEqual(await client.logout(), { alreadyLoggedOut: false });
    assert.deepEqual(await client.logout(), { alreadyLoggedOut: true });
  } finally {
    toServer.end();
    fromServer.end();
  }
});

test("SwitchableAgyTurnExecutor delegates authenticate and logout via temporary ACP executor in stream-json mode", async () => {
  const events: string[] = [];
  const sw = new SwitchableAgyTurnExecutor("stream-json", {
    createExecutor(mode) {
      if (mode === "stream-json") {
        return {
          async run() {
            return newTurnOutcome();
          },
          snapshot: () => ({ mode: "persistent", state: "ready", lifecycle: [] }),
          async close(reason, cause) {
            events.push(`stream-close:${reason}:${cause ?? ""}`);
          },
        };
      }
      return {
        async run() {
          return newTurnOutcome();
        },
        snapshot: () => ({ mode: "acp", state: "ready", lifecycle: [] }),
        async close(reason) {
          events.push(`temp-acp-close:${reason}`);
        },
        async authenticate(opts) {
          events.push(`acp-auth:${opts?.methodId ?? "default"}`);
          return { methodId: opts?.methodId ?? "oauth-personal", authMethods: [] };
        },
        async logout() {
          events.push("acp-logout");
          return { alreadyLoggedOut: false };
        },
      };
    },
  });

  const out = await sw.logout();
  assert.deepEqual(out, { alreadyLoggedOut: false });
  const auth = await sw.authenticate({ methodId: "oauth-business" });
  assert.equal(auth.methodId, "oauth-business");
  assert.deepEqual(events, [
    "acp-logout",
    "stream-close:recycle:auth-change",
    "temp-acp-close:shutdown",
    "acp-auth:oauth-business",
    "stream-close:recycle:auth-change",
    "temp-acp-close:shutdown",
  ]);
});

test("SwitchableAgyTurnExecutor reflects warm orchestratorDelegate state so recycleIdle closes it", async () => {
  let acpState: "idle" | "ready" = "idle";
  let streamState: "idle" | "ready" = "idle";
  const closes: string[] = [];

  const sw = new SwitchableAgyTurnExecutor("acp", {
    createExecutor(mode) {
      if (mode === "acp") {
        return {
          async run() {
            acpState = "ready";
            return newTurnOutcome();
          },
          snapshot: () => ({ mode: "acp", state: acpState, lifecycle: [] }),
          async close(reason, cause) {
            closes.push(`acp:${reason}:${cause ?? ""}`);
            acpState = "idle";
          },
        };
      }
      return {
        async run() {
          streamState = "ready";
          return newTurnOutcome();
        },
        snapshot: () => ({ mode: "persistent", state: streamState, pid: 4242, lifecycle: [] }),
        async close(reason, cause) {
          closes.push(`delegate:${reason}:${cause ?? ""}`);
          streamState = "idle";
        },
      };
    },
  });

  // Run an orchestrator turn so #orchestratorDelegate becomes warm while #current (acp) stays idle
  await sw.run({
    prompt: "plan",
    orchestrator: { planner: "gemini-4-neon-high" },
  });
  assert.equal(acpState, "idle");
  assert.equal(streamState, "ready");

  const rt = createAntigravityRuntime(sw);
  try {
    const recycled = await rt.runPromise(
      Effect.gen(function* () {
        const svc = yield* AntigravityRuntime;
        return yield* svc.recycleIdle("idle");
      }),
    );
    assert.equal(recycled, true);
    assert.equal(streamState, "idle");
    assert.ok(closes.includes("delegate:recycle:idle"));
  } finally {
    await rt.dispose();
  }
});

test("AgyAcpDriverSession clears discoveredModels and acpQuota on auth-change recycle", async () => {
  const toServer = new PassThrough();
  const fromServer = new PassThrough();
  let buf = "";
  toServer.setEncoding("utf8");
  toServer.on("data", (chunk: string) => {
    buf += chunk;
    let nl = buf.indexOf("\n");
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          fromServer.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { protocolVersion: 1 },
            }) + "\n",
          );
        } else if (msg.method === "session/new") {
          fromServer.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                sessionId: "s-pro",
                models: {
                  currentModelId: "claude-opus-5-5",
                  availableModels: [{ modelId: "claude-opus-5-5", name: "Claude Opus 5.5" }],
                },
              },
            }) + "\n",
          );
        } else if (msg.method === "session/prompt") {
          fromServer.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                stopReason: "end_turn",
                _meta: { quota: { remaining: 90, limit: 100 } },
              },
            }) + "\n",
          );
        }
      }
      nl = buf.indexOf("\n");
    }
  });

  const driver = new AgyAcpDriverSession();
  const spawnOverride = () =>
    ({
      pid: 99999,
      stdin: toServer,
      stdout: fromServer,
      stderr: new PassThrough(),
      exitCode: 0,
      signalCode: null,
      on() {
        return this;
      },
      once(ev: string, cb: () => void) {
        if (ev === "close") setImmediate(cb);
        return this;
      },
      off() {
        return this;
      },
      kill() {
        return true;
      },
    }) as any;

  try {
    await driver.run({
      prompt: "hi",
      binary: "agy",
      cwd: process.cwd(),
      spawnOverride,
    });
    assert.equal(driver.snapshot().pid, 99999);
    assert.ok((driver.snapshot().discoveredModels?.length ?? 0) > 0);
    assert.ok(driver.snapshot().acpQuota !== undefined);

    // Idle recycle kills the warm ACP child process while keeping discoveredModels warm
    await driver.close("recycle", "idle");
    assert.equal(driver.snapshot().pid, undefined);
    assert.equal(driver.snapshot().state, "idle");
    assert.ok((driver.snapshot().discoveredModels?.length ?? 0) > 0);

    // Auth-change recycle purges old account's discoveredModels and acpQuota
    await driver.close("recycle", "auth-change");
    assert.equal(driver.snapshot().discoveredModels, undefined);
    assert.equal(driver.snapshot().acpQuota, undefined);
  } finally {
    toServer.end();
    fromServer.end();
    await driver.close("shutdown");
  }
});
