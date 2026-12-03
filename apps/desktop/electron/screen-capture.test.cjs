const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createScreenCaptureService } = require("./screen-capture.cjs");

function source(id, displayId = "") {
  return {
    id,
    display_id: displayId,
    name: `Source ${id}`,
    thumbnail: {
      isEmpty: () => false,
      toDataURL: () => `data:image/png;base64,${id}`,
      toPNG: () => Buffer.from(`synthetic-${id}`),
      toJPEG: () => Buffer.from(`synthetic-${id}`),
    },
  };
}

function fixture() {
  const state = {
    sources: [
      source("screen:second", "2"),
      source("screen:primary", "1"),
      source("window:question"),
    ],
  };
  const service = createScreenCaptureService(
    {
      getSources: async ({ types }) =>
        state.sources.filter((item) =>
          types.some((type) => item.id.startsWith(type)),
        ),
    },
    {
      getPrimaryDisplay: () => ({ id: 1 }),
    },
  );
  return { state, service };
}

test("screenshots default to the primary monitor even when another screen is listed first", async () => {
  const { service } = fixture();
  const image = await service.captureSnapshot();
  assert.match(image.image_data, /^data:image\/png;base64,/);
  assert.equal(image.source_id, "screen:primary");
  assert.equal(
    Buffer.from(image.image_data.split(",")[1], "base64").toString(),
    "synthetic-screen:primary",
  );
  const choices = await service.listSources();
  assert.deepEqual(
    choices.filter((item) => item.selected).map((item) => item.id),
    ["screen:primary"],
  );
});

test("manual window selection overrides the screenshot default without changing system audio", async () => {
  const { service } = fixture();
  await service.selectSource("window:question");
  const before = Date.now();
  const image = await service.captureSnapshot();
  assert.equal(image.source_id, "window:question");
  assert(Date.parse(image.captured_at) >= before);
  assert(Date.parse(image.captured_at) <= Date.now());
  assert.equal(
    Buffer.from(image.image_data.split(",")[1], "base64").toString(),
    "synthetic-window:question",
  );
  assert.equal((await service.getAudioCaptureSource()).id, "screen:primary");
});

test("a vanished selection fails instead of silently sending another screen", async () => {
  const { state, service } = fixture();
  await service.selectSource("window:question");
  state.sources = state.sources.filter((item) => item.id !== "window:question");
  await assert.rejects(service.captureSnapshot(), /无法截图/);
  await assert.rejects(service.selectSource("window:untrusted"), /不可用/);
  assert((await service.listSources()).every((item) => !item.selected));
  await assert.rejects(service.captureSnapshot(), /无法截图/);
});

test("default never picks a window or an ambiguous secondary monitor", async () => {
  const { state, service } = fixture();
  state.sources = [
    source("window:question"),
    source("screen:second", "2"),
    source("screen:third", "3"),
  ];
  await assert.rejects(service.captureSnapshot(), /无法截图/);
  state.sources = [source("window:question"), source("screen:only")];
  assert.equal((await service.captureSnapshot()).source_id, "screen:only");
  state.sources = [source("window:question")];
  await assert.rejects(service.captureSnapshot(), /无法截图/);
});

test("a source change while capture is pending invalidates the old image", async () => {
  let finish;
  const sources = [source("screen:a", "1"), source("screen:b", "2")];
  const service = createScreenCaptureService(
    {
      getSources: async ({ thumbnailSize }) => {
        if (thumbnailSize.width > 1000)
          return new Promise((resolve) => {
            finish = resolve;
          });
        return sources;
      },
    },
    { getPrimaryDisplay: () => ({ id: 1 }) },
  );
  await service.selectSource("screen:a");
  const pending = service.captureSnapshot();
  await service.selectSource("screen:b");
  finish(sources);
  await assert.rejects(pending, /来源已改变/);
});

test("capture keeps fitting PNGs and automatically encodes oversized screens as a whole image", async () => {
  const native = source("screen:primary", "1"),
    sizes = [],
    qualities = [];
  native.thumbnail.toJPEG = (quality) => {
    qualities.push(quality);
    return Buffer.from("jpeg-fallback");
  };
  const service = createScreenCaptureService(
    {
      getSources: async ({ thumbnailSize }) => {
        sizes.push(thumbnailSize);
        return [native];
      },
    },
    { getPrimaryDisplay: () => ({ id: 1 }) },
  );
  assert.match(
    (await service.captureSnapshot()).image_data,
    /^data:image\/png;/,
  );
  assert.deepEqual(qualities, []);
  assert.deepEqual(sizes[0], { width: 1920, height: 1920 });
  native.thumbnail.toPNG = () => Buffer.alloc(2_621_441);
  assert.match(
    (await service.captureSnapshot()).image_data,
    /^data:image\/jpeg;/,
  );
  assert.deepEqual(qualities, [92]);
  native.thumbnail.toJPEG = (quality) =>
    Buffer.alloc(quality > 72 ? 2_621_441 : 2000000);
  assert.equal(
    Buffer.from(
      (await service.captureSnapshot()).image_data.split(",")[1],
      "base64",
    ).length,
    2000000,
  );
  native.thumbnail.toJPEG = () => Buffer.alloc(2_621_441);
  native.thumbnail.getSize = () => ({ width: 1920, height: 1080 });
  native.thumbnail.resize = (options) => {
    assert.equal(options.width, 1536);
    return { toPNG: () => Buffer.from("resized-whole-image") };
  };
  assert.equal(
    Buffer.from(
      (await service.captureSnapshot()).image_data.split(",")[1],
      "base64",
    ).toString(),
    "resized-whole-image",
  );
});

function ownWindow(id, initiallyProtected = false) {
  return {
    protected: initiallyProtected,
    changes: [],
    isDestroyed: () => false,
    getMediaSourceId: () => id,
    isContentProtected() {
      return this.protected;
    },
    setContentProtection(value) {
      this.protected = value;
      this.changes.push(value);
    },
  };
}

test("Cue is excluded from choices and cannot be explicitly selected", async () => {
  const window = ownWindow("window:cue");
  const service = createScreenCaptureService(
    {
      getSources: async () => [
        source("screen:primary", "1"),
        source("window:cue"),
        source("window:question"),
      ],
    },
    { getPrimaryDisplay: () => ({ id: 1 }) },
    () => [window],
  );
  assert.deepEqual(
    (await service.listSources()).map((item) => item.id),
    ["screen:primary", "window:question"],
  );
  await assert.rejects(service.selectSource("window:cue"), /不可用/);
  await service.selectSource("window:question");
  assert.equal((await service.captureSnapshot()).source_id, "window:question");
  assert.equal(window.protected, false);
});

test(
  "overlapping screenshot and source preview restore protection after the last capture",
  { skip: process.platform !== "win32" },
  async () => {
    const window = ownWindow("window:cue");
    const alreadyProtected = ownWindow("window:protected", true);
    const pending = new Map();
    let started;
    const bothStarted = new Promise((resolve) => {
      started = resolve;
    });
    const service = createScreenCaptureService(
      {
        getSources: async ({ thumbnailSize }) => {
          if (!thumbnailSize.width) return [source("screen:primary", "1")];
          assert.equal(window.protected, true);
          return new Promise((resolve, reject) => {
            pending.set(thumbnailSize.width, { resolve, reject });
            if (pending.size === 2) started();
          });
        },
      },
      { getPrimaryDisplay: () => ({ id: 1 }) },
      () => [window, alreadyProtected],
    );
    const snapshot = service.captureSnapshot();
    const preview = service.listSources();
    await bothStarted;
    pending.get(320).resolve([source("screen:primary", "1")]);
    await preview;
    assert.equal(window.protected, true);
    assert.equal((await service.getAudioCaptureSource()).id, "screen:primary");
    pending.get(1920).reject(new Error("native capture failed"));
    await assert.rejects(snapshot, /native capture failed/);
    assert.deepEqual(window.changes, [true, false]);
    assert.equal(alreadyProtected.protected, true);
    assert.deepEqual(alreadyProtected.changes, []);
  },
);

test("audio source discovery never changes window capture settings", async () => {
  const window = ownWindow("window:cue");
  const service = createScreenCaptureService(
    { getSources: async () => [source("screen:primary", "1")] },
    { getPrimaryDisplay: () => ({ id: 1 }) },
    () => [window],
  );
  assert.equal((await service.getAudioCaptureSource()).id, "screen:primary");
  assert.deepEqual(window.changes, []);
});

test("primary display and manual source selection are independent of enumeration order", async () => {
  const { state, service } = fixture();
  const originals = state.sources.slice();
  for (const a of originals)
    for (const b of originals.filter((s) => s !== a)) {
      state.sources = [a, b, originals.find((s) => s !== a && s !== b)];
      // A fresh service starts with the default selection for each permutation.
      const fresh = createScreenCaptureService(
        {
          getSources: async ({ types }) =>
            state.sources.filter((s) => types.some((t) => s.id.startsWith(t))),
        },
        { getPrimaryDisplay: () => ({ id: 1 }) },
      );
      assert.equal((await fresh.captureSnapshot()).source_id, "screen:primary");
      for (const s of state.sources) {
        await service.selectSource(s.id);
        assert.equal((await service.captureSnapshot()).source_id, s.id);
        assert.equal(
          (await service.getAudioCaptureSource()).id,
          "screen:primary",
        );
      }
    }
});
