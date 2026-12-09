import assert from "node:assert/strict";
import { test } from "node:test";
import btwExtension, {
  IMAGE_COMPRESS_COLLECT_DRAFTS_EVENT,
  IMAGE_COMPRESS_TRANSFORM_INPUT_EVENT,
  resolveBtwPromptImages,
  type ImageCompressTransformInputPayload,
} from "../extensions/btw.ts";

test("/btw image bridge: resolveBtwPromptImages resolves [imageN] via pi-img-compress event and degrades gracefully when absent or failing", async () => {
  const listeners = new Map<string, Array<(payload: unknown) => void>>();
  const events = {
    on(channel: string, fn: (payload: unknown) => void) {
      const list = listeners.get(channel) ?? [];
      list.push(fn);
      listeners.set(channel, list);
      return () => {
        const cur = listeners.get(channel);
        if (!cur) return;
        const idx = cur.indexOf(fn);
        if (idx >= 0) cur.splice(idx, 1);
      };
    },
    emit(channel: string, payload: unknown) {
      for (const fn of [...(listeners.get(channel) ?? [])]) {
        fn(payload);
      }
    },
  };

  // 1. Without pi-img-compress installed, prompt passes through untouched.
  const passthrough = await resolveBtwPromptImages(events, "check [image1]", "/repo");
  assert.deepEqual(passthrough, { text: "check [image1]" });

  // 2. With pi-img-compress listener registered, [image1] resolves to markdown link + ImageContent.
  const unsub = events.on(IMAGE_COMPRESS_TRANSFORM_INPUT_EVENT, (raw) => {
    const payload = raw as ImageCompressTransformInputPayload;
    assert.equal(payload.cwd, "/repo");
    payload.promise = Promise.resolve({
      changed: true,
      text: "check [[image1]](file:///tmp/orca-paste-1.png)",
      images: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }],
    });
  });
  const resolved = await resolveBtwPromptImages(events, "check [image1]", "/repo");
  assert.equal(resolved.text, "check [[image1]](file:///tmp/orca-paste-1.png)");
  assert.equal(resolved.images?.length, 1);
  assert.equal(resolved.images?.[0]?.mimeType, "image/png");
  unsub();

  // 3. If transformer rejects, fall back to original text cleanly without throwing.
  events.on(IMAGE_COMPRESS_TRANSFORM_INPUT_EVENT, (raw) => {
    const payload = raw as ImageCompressTransformInputPayload;
    payload.promise = Promise.reject(new Error("boom"));
  });
  const fallback = await resolveBtwPromptImages(events, "check [image1]", "/repo");
  assert.deepEqual(fallback, { text: "check [image1]" });
});

test("/btw image bridge: extension registers pi-img-compress:collect-drafts listener on pi.events", () => {
  const registeredChannels = new Set<string>();
  const listeners = new Map<string, Array<(payload: unknown) => void>>();
  const fakePi = {
    on() {},
    registerCommand() {},
    registerShortcut() {},
    registerMessageRenderer() {},
    events: {
      on(channel: string, fn: (payload: unknown) => void) {
        registeredChannels.add(channel);
        const list = listeners.get(channel) ?? [];
        list.push(fn);
        listeners.set(channel, list);
        return () => {};
      },
      emit(channel: string, payload: unknown) {
        for (const fn of listeners.get(channel) ?? []) fn(payload);
      },
    },
  };

  btwExtension(fakePi as any);
  assert.equal(registeredChannels.has(IMAGE_COMPRESS_COLLECT_DRAFTS_EVENT), true);

  // Emitting collect-drafts with empty draft is a safe no-op.
  const drafts: string[] = [];
  fakePi.events.emit(IMAGE_COMPRESS_COLLECT_DRAFTS_EVENT, { drafts });
  assert.deepEqual(drafts, []);
});
