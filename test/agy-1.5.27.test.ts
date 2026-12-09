import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { ACP_INVALID_PARAMS_CODE, AgyAcpClient } from "../lib/agy-acp-client.ts";
import { AgyAcpDriverSession } from "../lib/agy-acp-driver.ts";
import {
  RECOMMENDED_AGY_VERSION,
  supportsAgyAcpMultimodal,
} from "../lib/agy-diagnostics.ts";
import { extractReferencedPromptMedia } from "../src/provider.ts";

function createMultimodalFakeAcpSpawn(options?: {
  audioCap?: boolean;
  embeddedContextCap?: boolean;
  failFirstPromptWithInvalidParams?: boolean;
}) {
  const audioCap = options?.audioCap ?? true;
  const embeddedContextCap = options?.embeddedContextCap ?? true;
  const rpcLog: Array<{ method: string; params: any }> = [];
  let promptCalls = 0;

  const spawnOverride = () => {
    const child = new EventEmitter() as any;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    child.stdin = stdin;
    child.stdout = stdout;
    child.stderr = stderr;
    child.pid = 42527;
    child.killed = false;
    child.exitCode = null;
    child.kill = () => {
      if (!child.killed) {
        child.killed = true;
        child.exitCode = 0;
        setImmediate(() => child.emit("close", 0, null));
      }
      return true;
    };

    let buf = "";
    stdin.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      while (true) {
        const nl = buf.indexOf("\n");
        if (nl < 0) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        rpcLog.push({ method: msg.method, params: msg.params });
        const reply = (result: unknown) =>
          stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n");
        const replyError = (code: number, message: string) =>
          stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code, message } }) + "\n");

        if (msg.method === "initialize") {
          reply({
            protocolVersion: 1,
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: {
                image: true,
                ...(audioCap ? { audio: true } : {}),
                ...(embeddedContextCap ? { embeddedContext: true } : {}),
              },
              sessionCapabilities: { resume: {}, close: {}, fork: {} },
              mcpCapabilities: { http: true },
              _meta: { antigravity: { systemPrompt: { append: true } } },
            },
            agentInfo: { name: "Antigravity ACP Server", version: audioCap ? "1.5.27" : "1.5.26" },
          });
        } else if (msg.method === "session/new") {
          reply({
            sessionId: "11111111-1111-4111-8111-111111111527",
            models: { availableModels: [{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon" }] },
          });
        } else if (msg.method === "session/prompt") {
          promptCalls += 1;
          if (options?.failFirstPromptWithInvalidParams && promptCalls === 1) {
            replyError(ACP_INVALID_PARAMS_CODE, "Invalid prompt: prompt[0]: media exceeds 20MB limit");
            continue;
          }
          stdout.write(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: msg.params.sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "received" },
                },
              },
            }) + "\n",
          );
          reply({ stopReason: "end_turn" });
        } else if (msg.id !== undefined) {
          reply({});
        }
      }
    });

    return child;
  };

  return { rpcLog, spawnOverride };
}

test("agy 1.5.27: RECOMMENDED_AGY_VERSION and supportsAgyAcpMultimodal gate", () => {
  assert.equal(RECOMMENDED_AGY_VERSION, "1.5.27");
  assert.equal(supportsAgyAcpMultimodal("1.5.26"), false);
  assert.equal(supportsAgyAcpMultimodal("1.5.27"), true);
  assert.equal(supportsAgyAcpMultimodal("1.6.0"), true);
  assert.equal(supportsAgyAcpMultimodal(undefined), false);
  assert.equal(ACP_INVALID_PARAMS_CODE, -32602);
});

test("agy 1.5.27: AgyAcpClient gates promptCapabilities.audio and embedded media resources properly", async () => {
  const fake27 = createMultimodalFakeAcpSpawn({ audioCap: true, embeddedContextCap: true });
  const child27 = fake27.spawnOverride();
  const client27 = new AgyAcpClient({ stdin: child27.stdin, stdout: child27.stdout });
  try {
    await client27.initialize();
    assert.equal(client27.supportsPromptImages(), true);
    assert.equal(client27.supportsPromptAudio(), true);
    assert.equal(client27.supportsEmbeddedContext(), true);
    assert.equal(client27.supportsPromptMediaResources(), true);
  } finally {
    child27.stdin.end();
    child27.stdout.end();
  }

  // agy 1.5.26 advertised embeddedContext: true for text resources only (no audio: true).
  const fake26 = createMultimodalFakeAcpSpawn({ audioCap: false, embeddedContextCap: true });
  const child26 = fake26.spawnOverride();
  const client26 = new AgyAcpClient({ stdin: child26.stdin, stdout: child26.stdout });
  try {
    await client26.initialize();
    assert.equal(client26.supportsPromptImages(), true);
    assert.equal(client26.supportsPromptAudio(), false);
    assert.equal(client26.supportsEmbeddedContext(), true);
    assert.equal(client26.supportsPromptMediaResources(), false);
  } finally {
    child26.stdin.end();
    child26.stdout.end();
  }
});

test("agy 1.5.27: extractReferencedPromptMedia attaches valid audio, video, and PDF files and skips corrupt or duplicate files", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-agy-media-1527-"));
  try {
    const pdfPath = path.join(dir, "spec.pdf");
    const wavPath = path.join(dir, "clip.wav");
    const mp4Path = path.join(dir, "demo.mp4");
    const fakePdfPath = path.join(dir, "fake.pdf");
    const dupPdfPath = path.join(dir, "spec-copy.pdf");

    const pdfBytes = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n", "ascii");
    const wavBytes = Buffer.concat([
      Buffer.from("RIFF", "ascii"),
      Buffer.from([0x24, 0x00, 0x00, 0x00]),
      Buffer.from("WAVEfmt ", "ascii"),
    ]);
    const mp4Bytes = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from("ftypisom", "ascii"),
      Buffer.alloc(12),
    ]);

    writeFileSync(pdfPath, pdfBytes);
    writeFileSync(dupPdfPath, pdfBytes);
    writeFileSync(wavPath, wavBytes);
    writeFileSync(mp4Path, mp4Bytes);
    writeFileSync(fakePdfPath, "not actually a pdf");

    const prompt = `Inspect @spec.pdf, ${wavPath}, "${mp4Path}", @fake.pdf, and @spec-copy.pdf`;
    const attached = extractReferencedPromptMedia(prompt, dir);

    assert.equal(attached.length, 3);
    assert.deepEqual(
      attached.map((m) => ({ kind: m.kind, mimeType: m.mimeType, uri: m.uri })),
      [
        { kind: "pdf", mimeType: "application/pdf", uri: pathToFileURL(pdfPath).href },
        { kind: "audio", mimeType: "audio/wav", uri: pathToFileURL(wavPath).href },
        { kind: "video", mimeType: "video/mp4", uri: pathToFileURL(mp4Path).href },
      ],
    );
    assert.equal(attached[0]!.data, pdfBytes.toString("base64"));
    assert.equal(attached[1]!.data, wavBytes.toString("base64"));
    assert.equal(attached[2]!.data, mp4Bytes.toString("base64"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agy 1.5.27: AgyAcpDriverSession sends audio + embedded PDF/video blocks, skips them on 1.5.26, and retries without media on -32602", async (t) => {
  const media = [
    { kind: "audio" as const, data: Buffer.from("RIFF1234WAVE").toString("base64"), mimeType: "audio/wav", uri: "file:///tmp/a.wav" },
    { kind: "pdf" as const, data: Buffer.from("%PDF-1.4\n").toString("base64"), mimeType: "application/pdf", uri: "file:///tmp/b.pdf" },
    { kind: "video" as const, data: Buffer.from("\x00\x00\x00\x18ftypisom").toString("base64"), mimeType: "video/mp4", uri: "file:///tmp/c.mp4" },
  ];

  // 1. agy 1.5.27 sends inline audio block + embedded resource blocks for PDF and video.
  const fake27 = createMultimodalFakeAcpSpawn({ audioCap: true, embeddedContextCap: true });
  const driver27 = new AgyAcpDriverSession();
  t.after(() => driver27.close("shutdown"));
  const outcome27 = await driver27.run({
    prompt: "Analyze these files",
    model: "gemini-4-neon",
    effort: "high",
    cwd: "/tmp",
    media,
    spawnOverride: fake27.spawnOverride as any,
  });
  assert.equal(outcome27.status, "OK");
  const promptCall27 = fake27.rpcLog.find((r) => r.method === "session/prompt");
  assert.ok(promptCall27);
  assert.deepEqual(
    promptCall27.params.prompt.map((b: any) => b.type),
    ["audio", "resource", "resource", "text"],
  );
  assert.equal(promptCall27.params.prompt[0].mimeType, "audio/wav");
  assert.equal(promptCall27.params.prompt[1].resource.mimeType, "application/pdf");
  assert.equal(promptCall27.params.prompt[1].resource.uri, "file:///tmp/b.pdf");
  assert.equal(promptCall27.params.prompt[2].resource.mimeType, "video/mp4");

  // 2. agy 1.5.26 (no audio capability) sends only text (and images if any), never audio/media resource blobs.
  const fake26 = createMultimodalFakeAcpSpawn({ audioCap: false, embeddedContextCap: true });
  const driver26 = new AgyAcpDriverSession();
  t.after(() => driver26.close("shutdown"));
  const outcome26 = await driver26.run({
    prompt: "Analyze these files",
    model: "gemini-4-neon",
    effort: "high",
    cwd: "/tmp",
    media,
    spawnOverride: fake26.spawnOverride as any,
  });
  assert.equal(outcome26.status, "OK");
  const promptCall26 = fake26.rpcLog.find((r) => r.method === "session/prompt");
  assert.ok(promptCall26);
  assert.deepEqual(
    promptCall26.params.prompt.map((b: any) => b.type),
    ["text"],
  );

  // 3. When agy 1.5.27 rejects attached media up front with JSON-RPC -32602, retry once without audio/resource blocks.
  const fakeFallback = createMultimodalFakeAcpSpawn({
    audioCap: true,
    embeddedContextCap: true,
    failFirstPromptWithInvalidParams: true,
  });
  const driverFallback = new AgyAcpDriverSession();
  t.after(() => driverFallback.close("shutdown"));
  const outcomeFallback = await driverFallback.run({
    prompt: "Analyze /tmp/a.wav",
    model: "gemini-4-neon",
    effort: "high",
    cwd: "/tmp",
    images: [{ data: "iVBORw0KGgo=", mimeType: "image/png" }],
    media,
    spawnOverride: fakeFallback.spawnOverride as any,
  });
  assert.equal(outcomeFallback.status, "OK");
  const fallbackPromptCalls = fakeFallback.rpcLog.filter((r) => r.method === "session/prompt");
  assert.equal(fallbackPromptCalls.length, 2);
  assert.deepEqual(
    fallbackPromptCalls[0]!.params.prompt.map((b: any) => b.type),
    ["image", "audio", "resource", "resource", "text"],
  );
  assert.deepEqual(
    fallbackPromptCalls[1]!.params.prompt.map((b: any) => b.type),
    ["image", "text"],
  );

  // 4. Text-only prompt failing with -32602 (no media attached) fails fast without retrying.
  const fakeNoRetry = createMultimodalFakeAcpSpawn({
    audioCap: true,
    embeddedContextCap: true,
    failFirstPromptWithInvalidParams: true,
  });
  const driverNoRetry = new AgyAcpDriverSession();
  t.after(() => driverNoRetry.close("shutdown"));
  await assert.rejects(
    driverNoRetry.run({
      prompt: "Plain text only",
      model: "gemini-4-neon",
      effort: "high",
      cwd: "/tmp",
      spawnOverride: fakeNoRetry.spawnOverride as any,
    }),
    /-32602/,
  );
  assert.equal(fakeNoRetry.rpcLog.filter((r) => r.method === "session/prompt").length, 1);
});
