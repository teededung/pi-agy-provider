import assert from "node:assert/strict";
import { test } from "node:test";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { acpEmptyTurnApiFailure, formatAcpStopError } from "../lib/agy-acp-client.ts";
import { RECOMMENDED_AGY_VERSION } from "../lib/agy-diagnostics.ts";
import { mapAgyToolToNative } from "../lib/native-tools.ts";
import { PI_BRIDGE_ROUTING_NOTES, piToolsAgentPrompt } from "../lib/prompt.ts";
import {
  formatAgyCall,
} from "../lib/render.ts";
import {
  getAgyConsultCompletions,
  resolveAgyConsultSpec,
  type AgyModelInfo,
} from "../lib/models.ts";
import {
  getBtwCommandFlagCompletions,
  getBtwModelCompletions,
  parseBtwModelArgs,
} from "../extensions/btw.ts";
import { classifyAgyErrorMessage } from "../src/provider.ts";

const mockTheme = {
  fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
  bold: (text: string) => `<b>${text}</b>`,
} as unknown as Parameters<typeof formatAgyCall>[2];

test("agy 1.6.1: RECOMMENDED_AGY_VERSION is 1.6.6", () => {
  assert.equal(RECOMMENDED_AGY_VERSION, "1.6.6");
});

test("agy 1.6.1: mapAgyToolToNative keeps multimodal read_file extensions on agy replay instead of Pi text read", () => {
  for (const filePath of [
    "/tmp/spec.pdf",
    "/tmp/report.DOCX",
    "/tmp/deck.pptx",
    "/tmp/notes.odt",
    "/tmp/budget.xlsx",
    "/tmp/sheet.ods",
    "/tmp/voice.mp3",
    "/tmp/call.wav",
    "/tmp/demo.mp4",
    "/tmp/clip.webm",
    "/tmp/photo.heic",
    "/tmp/photo.heif",
  ]) {
    assert.equal(
      mapAgyToolToNative("read_file", { Path: filePath }),
      undefined,
      `expected ${filePath} to stay on agy replay`,
    );
  }

  // Plain text/code and Pi-supported standard images without ImageOptions still map cleanly.
  assert.deepEqual(mapAgyToolToNative("read_file", { Path: "/tmp/app.ts", StartLine: 1, EndLine: 20 }), {
    tool: "read",
    args: { path: "/tmp/app.ts", offset: 1, limit: 20 },
  });
  assert.deepEqual(mapAgyToolToNative("read_file", { Path: "/tmp/screen.png" }), {
    tool: "read",
    args: { path: "/tmp/screen.png" },
  });
  // Explicit ImageOptions stays on agy replay.
  assert.equal(
    mapAgyToolToNative("read_file", { Path: "/tmp/screen.png", ImageOptions: { MediaResolution: "high" } }),
    undefined,
  );
});

test("agy 1.6.1: pi-tools routing prompts direct PDF, Office/OpenDocument, audio, and video to native read_file", () => {
  const agentPrompt = piToolsAgentPrompt("pi-test161");
  for (const text of [agentPrompt, PI_BRIDGE_ROUTING_NOTES]) {
    assert.match(text, /read_file/);
    assert.match(text, /PDF/i);
    assert.match(text, /Office\/OpenDocument/i);
    assert.match(text, /audio/i);
    assert.match(text, /video/i);
  }
});

test("agy 1.6.1: formatAgyCall renders multimodal read_file options and ByteOffset concisely", () => {
  assert.equal(
    formatAgyCall(
      "read_file",
      {
        Path: "/tmp/spec.pdf",
        DocumentOptions: {
          StartPage: 1,
          EndPage: 10,
          ContentLayers: ["page_text", "page_image"],
          MediaResolution: "high",
        },
      },
      mockTheme,
    ),
    "<toolTitle><b>read</b></toolTitle> <accent>/tmp/spec.pdf</accent> <muted>(p.1-10, page_text+page_image, high)</muted>",
  );

  assert.equal(
    formatAgyCall(
      "read_file",
      {
        Path: "/tmp/budget.xlsx",
        SpreadsheetOptions: {
          SheetIndex: 2,
          VisibleCells: "A1:D10",
          ContentLayers: ["formulas"],
        },
      },
      mockTheme,
    ),
    "<toolTitle><b>read</b></toolTitle> <accent>/tmp/budget.xlsx</accent> <muted>(sheet 2, A1:D10, formulas)</muted>",
  );

  assert.equal(
    formatAgyCall(
      "read_file",
      {
        Path: "/tmp/demo.mp4",
        VideoOptions: {
          StartTime: 0,
          EndTime: 300_000,
          FPS: 0.2,
          ContentLayers: ["transcript"],
        },
      },
      mockTheme,
    ),
    "<toolTitle><b>read</b></toolTitle> <accent>/tmp/demo.mp4</accent> <muted>(0:00-5:00, 0.2fps, transcript)</muted>",
  );

  assert.equal(
    formatAgyCall(
      "read_file",
      {
        Path: "/tmp/voice.mp3",
        AudioOptions: { StartTime: 30_000, EndTime: 330_000 },
      },
      mockTheme,
    ),
    "<toolTitle><b>read</b></toolTitle> <accent>/tmp/voice.mp3</accent> <muted>(0:30-5:30)</muted>",
  );

  assert.equal(
    formatAgyCall(
      "read_file",
      {
        Path: "/tmp/shot.png",
        ImageOptions: { MediaResolution: "low" },
      },
      mockTheme,
    ),
    "<toolTitle><b>read</b></toolTitle> <accent>/tmp/shot.png</accent> <muted>(low)</muted>",
  );

  assert.equal(
    formatAgyCall(
      "read_file",
      {
        Path: "/tmp/huge.log",
        StartLine: 1,
        EndLine: 200,
        ByteOffset: 46080,
      },
      mockTheme,
    ),
    "<toolTitle><b>read</b></toolTitle> <accent>/tmp/huge.log</accent><warning>:1-200</warning> <muted>(+46080B)</muted>",
  );
});

test("agy 1.6.1: quota and AI credits exhaustion messages fail fast without retries", () => {
  for (const raw of ["Quota limit reached for your plan.", "Out of AI credits"]) {
    const classified = classifyAgyErrorMessage(raw, {
      ultraFallbackModel: "google-ai-ultra/gemini-4-neon",
    });
    assert.equal(isRetryableAssistantError({ stopReason: "error", errorMessage: classified }), false);
    assert.match(classified, /^Quota exceeded:/);
    assert.match(classified, /\/agy-usage/);
  }

  const emptyTurnErr = acpEmptyTurnApiFailure("end_turn", "", "Out of AI credits");
  assert.match(emptyTurnErr ?? "", /^Antigravity quota exceeded:/);

  const refusalErr = formatAcpStopError("refusal", "Out of AI credits", "");
  assert.match(refusalErr, /^Antigravity quota exceeded:/);
});

test("live catalog filtering: /m completions hide retired argon/flash, show helium, and strictCatalog rejects retired aliases", () => {
  const liveModels: AgyModelInfo[] = [
    { id: "gemini-4-neon", name: "Gemini Neon", supportedEfforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high" },
    { id: "gemini-4-carbon", name: "Gemini Carbon", supportedEfforts: ["low", "medium", "high"], defaultEffort: "medium" },
    { id: "gemini-helium", name: "Gemini Helium", supportedEfforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high" },
    { id: "gemini-4-hydrogen", name: "Gemini Hydrogen", supportedEfforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high" },
    { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", supportedEfforts: [] },
    { id: "claude-opus-5-5", name: "Claude Opus 5.5", supportedEfforts: ["low", "medium", "high"], defaultEffort: "low" },
    { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", supportedEfforts: ["low", "medium", "high"], defaultEffort: "low" },
  ];

  const allItems = getAgyConsultCompletions("", liveModels, "gemini-4-neon", "xhigh") ?? [];
  const labels = allItems.map((i) => i.label);
  assert.ok(labels.includes("helium"), "expected helium in live /m completions");
  assert.ok(labels.includes("helium4"), "expected helium4 in live /m completions");
  assert.ok(labels.includes("carbon3"), "expected carbon3 in live /m completions");
  assert.equal(labels.some((l) => l.startsWith("argon")), false, `did not expect argon in live completions: ${labels.join(", ")}`);
  assert.equal(labels.some((l) => l.startsWith("flash")), false, `did not expect flash in live completions: ${labels.join(", ")}`);

  // If a catalog DOES include argon or flash, they still appear automatically.
  const withArgon = getAgyConsultCompletions("argon", [
    ...liveModels,
    { id: "gemini-4-argon", name: "Gemini 4 Argon", supportedEfforts: ["low", "medium", "high"], defaultEffort: "medium" },
  ]) ?? [];
  assert.ok(withArgon.some((i) => i.label === "argon3"));

  // strictCatalog rejects retired aliases with a clear unavailability error instead of forwarding to agy.
  const retiredArgon = resolveAgyConsultSpec("argon3 check this", liveModels, { strictCatalog: true });
  assert.equal(retiredArgon.ok, false);
  if (!retiredArgon.ok) {
    assert.match(retiredArgon.error, /gemini-4-argon/i);
    assert.match(retiredArgon.error, /not.*available/i);
  }
  const retiredFlash = resolveAgyConsultSpec("flash", liveModels, {
    allowEmptyPrompt: true,
    strictCatalog: true,
  });
  assert.equal(retiredFlash.ok, false);
  if (!retiredFlash.ok) {
    assert.match(retiredFlash.error, /gemini-3\.8-flash/i);
  }
  // Available model still resolves under strictCatalog.
  const activeHelium = resolveAgyConsultSpec("helium4 check this", liveModels, { strictCatalog: true });
  assert.equal(activeHelium.ok, true);
  if (activeHelium.ok) {
    assert.equal(activeHelium.model.id, "gemini-helium");
    assert.equal(activeHelium.effort, "xhigh");
  }
});

test("live catalog filtering: /btw:model supports helium/hydrogen/carbon and hides unregistered argon/flash", () => {
  assert.deepEqual(parseBtwModelArgs("helium4"), {
    action: "lookup",
    query: "helium",
    thinkingLevel: "xhigh",
  });
  assert.deepEqual(parseBtwModelArgs("hydrogen3"), {
    action: "lookup",
    query: "hydrogen",
    thinkingLevel: "high",
  });
  assert.deepEqual(parseBtwModelArgs("carbon2"), {
    action: "lookup",
    query: "carbon",
    thinkingLevel: "medium",
  });

  const heliumOnly = getBtwModelCompletions("helium").map((i) => i.value);
  assert.deepEqual(heliumOnly, ["helium", "helium1", "helium2", "helium3", "helium4"]);

  const registered = [
    { provider: "antigravity", id: "gemini-4-neon", name: "Gemini Neon", api: "antigravity-cli" },
    { provider: "antigravity", id: "gemini-helium", name: "Gemini Helium", api: "antigravity-cli" },
    { provider: "antigravity", id: "gemini-4-carbon", name: "Gemini Carbon", api: "antigravity-cli" },
    { provider: "antigravity", id: "claude-opus-5-5", name: "Claude Opus 5.5", api: "antigravity-cli" },
  ];
  const mockCtx = {
    modelRegistry: {
      getAvailable: () => registered,
      getAll: () => registered,
      find: (provider: string, id: string) =>
        registered.find((m) => m.provider === provider && m.id === id),
    },
  } as unknown as Parameters<typeof getBtwModelCompletions>[1];

  const liveBtwValues = getBtwModelCompletions("", mockCtx).map((i) => i.value);
  assert.ok(liveBtwValues.includes("helium4"));
  assert.ok(liveBtwValues.includes("carbon3"));
  assert.equal(liveBtwValues.some((v) => v.startsWith("argon")), false);
  assert.equal(liveBtwValues.some((v) => v.startsWith("flash")), false);
  assert.equal(liveBtwValues.some((v) => v.startsWith("grok")), false);
});

test("live catalog parity: /btw -m matches /m on shared aliases, getAvailable-only filtering, cross-provider IDs, dynamic efforts, and -m=", () => {
  // 1. Shared aliases from lib/models.ts (orch, :max) parse cleanly.
  assert.deepEqual(parseBtwModelArgs("orch"), {
    action: "lookup",
    query: "orch",
    thinkingLevel: undefined,
  });
  assert.deepEqual(parseBtwModelArgs("neon:max"), {
    action: "lookup",
    query: "neon",
    thinkingLevel: "max",
  });

  // 2. getAvailable-only filtering + cross-provider same-ID preservation + dynamic thinkingLevelMap.
  const available = [
    {
      provider: "antigravity",
      id: "gemini-4-neon",
      name: "Gemini Neon",
      api: "antigravity-cli",
      reasoning: true,
      thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
    },
    {
      provider: "antigravity",
      id: "gemini-helium",
      name: "Gemini Helium",
      api: "antigravity-cli",
      reasoning: true,
      thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null },
    },
    {
      provider: "antigravity",
      id: "gemini-pro-orchestrator-neon",
      name: "Orchestrator (Neon)",
      api: "antigravity-cli",
      reasoning: false,
    },
    {
      provider: "antigravity",
      id: "claude-opus-5-5",
      name: "Claude Opus 5.5",
      api: "antigravity-cli",
      reasoning: true,
      thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null },
    },
    {
      provider: "kiro",
      id: "claude-opus-5-5",
      name: "Claude Opus 5.5",
      api: "kiro-api",
      reasoning: true,
    },
  ];
  // Unauthenticated models exist in getAll() only (not getAvailable()).
  const all = [
    ...available,
    { provider: "google", id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", api: "google" },
    { provider: "xai-oauth", id: "grok-4.7", name: "Grok 4.7", api: "xai" },
  ];
  const mockCtx = {
    modelRegistry: {
      getAvailable: () => available,
      getAll: () => all,
      find: (provider: string, id: string) =>
        all.find((m) => m.provider === provider && m.id === id),
    },
  } as unknown as Parameters<typeof getBtwModelCompletions>[1];

  const items = getBtwModelCompletions("", mockCtx).map((i) => i.value);
  // Dynamic max effort on neon + orch without fake effort digits.
  assert.ok(items.includes("neon:max"), `expected neon:max in ${items.join(", ")}`);
  assert.ok(items.includes("orch"), `expected orch in ${items.join(", ")}`);
  assert.equal(items.includes("orch1"), false, "orch should not emit numeric effort digits");
  // Same-ID model on another provider (kiro/claude-opus-5-5) must NOT be hidden by antigravity's opus alias.
  assert.ok(items.includes("opus3"));
  assert.ok(items.includes("kiro/claude-opus-5-5"), `expected kiro/claude-opus-5-5 in ${items.join(", ")}`);
  // Unauthenticated getAll()-only models (flash, grok) must stay hidden.
  assert.equal(items.some((v) => v.startsWith("flash")), false);
  assert.equal(items.some((v) => v.startsWith("grok")), false);

  // 3. `/btw -m he` AND `/btw -m=he` / `--save --model=he` both complete cleanly without `clear`.
  const spaceFlag = getBtwCommandFlagCompletions("-m he", mockCtx) ?? [];
  assert.deepEqual(
    spaceFlag.map((i) => i.value),
    ["-m helium ", "-m helium1 ", "-m helium2 ", "-m helium3 ", "-m helium4 "],
  );
  const equalsFlag = getBtwCommandFlagCompletions("-s --model=he", mockCtx) ?? [];
  assert.deepEqual(
    equalsFlag.map((i) => i.value),
    ["-s --model=helium ", "-s --model=helium1 ", "-s --model=helium2 ", "-s --model=helium3 ", "-s --model=helium4 "],
  );
});
