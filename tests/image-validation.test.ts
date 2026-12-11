import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import {
  DEFAULT_MODEL_MAX_EDGE,
  DEFAULT_MODEL_MAX_PIXELS,
  fitImageDimensions,
  isInvalidImageError,
  isOversizedImageError,
  sanitizeImageBuffer,
} from "../server/core/image-sanitize";
import { storeAttachments } from "../server/core/attachments";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Tools } from "../server/core/tools";
import { Vault } from "../server/core/vault";
import { ProviderError } from "../server/core/provider";

/** Build a valid uncompressed 24-bit Windows BMP (BI_RGB) buffer. */
function makeBmp24(width: number, height: number, r: number, g: number, b: number): Buffer {
  const rowStride = Math.ceil((width * 3) / 4) * 4;
  const pixelBytes = rowStride * height;
  const headerSize = 54;
  const buf = Buffer.alloc(headerSize + pixelBytes);
  buf[0] = 0x42; // 'B'
  buf[1] = 0x4d; // 'M'
  buf.writeUInt32LE(buf.length, 2);
  buf.writeUInt32LE(headerSize, 10);
  buf.writeUInt32LE(40, 14); // BITMAPINFOHEADER
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26); // planes
  buf.writeUInt16LE(24, 28); // bpp
  buf.writeUInt32LE(0, 30); // BI_RGB
  buf.writeUInt32LE(pixelBytes, 34);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const off = headerSize + y * rowStride + x * 3;
      buf[off] = b;
      buf[off + 1] = g;
      buf[off + 2] = r;
    }
  }
  return buf;
}

async function makeFixture(db = ":memory:") {
  const store = await Store.open(db);
  const engine = await Engine.create(
    store,
    new Catalog(store, new Subscriptions(store, "")),
    new Chrome(store, new ChromeBridge(), ""),
  );
  engine.employee.closed = true;
  await store.put("config", {
    model: "fixture/model",
    scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"] },
    provider: {
      fixture: {
        api: "openai-completions",
        baseURL: "https://unused.test",
        models: {
          model: {
            modalities: { input: ["text", "image"] },
            limit: { context: 128000, output: 8192 },
          },
        },
      },
    },
  });
  return {
    store,
    engine,
    close: async () => {
      await engine.close();
      await store.close();
    },
  };
}

test("sanitizeImageBuffer validates supported formats, repairs truncated PNG/JPEG, transcodes BMP/TIFF, and rejects garbage", async () => {
  const validPng = await sharp({
    create: { width: 200, height: 150, channels: 3, background: { r: 30, g: 120, b: 210 } },
  })
    .png()
    .toBuffer();
  const validJpg = await sharp({
    create: { width: 200, height: 150, channels: 3, background: { r: 30, g: 120, b: 210 } },
  })
    .jpeg()
    .toBuffer();
  const validWebp = await sharp({
    create: { width: 64, height: 64, channels: 3, background: { r: 10, g: 20, b: 30 } },
  })
    .webp()
    .toBuffer();
  const validGif = await sharp({
    create: { width: 64, height: 64, channels: 3, background: { r: 10, g: 20, b: 30 } },
  })
    .gif()
    .toBuffer();

  // Valid supported formats pass through byte-for-byte unchanged.
  for (const [buf, expectedMime] of [
    [validPng, "image/png"],
    [validJpg, "image/jpeg"],
    [validWebp, "image/webp"],
    [validGif, "image/gif"],
  ] as const) {
    const res = await sanitizeImageBuffer(buf);
    assert.equal(res.mime, expectedMime);
    assert.equal(res.repaired, false);
    assert.equal(res.transcoded, false);
    assert.equal(res.data, buf);
  }

  // Truncated PNG (missing tail IDAT/IEND) is detected and repaired into a strictly valid PNG.
  const truncatedPng = validPng.subarray(0, Math.floor(validPng.length * 0.85));
  await assert.rejects(sharp(truncatedPng, { failOn: "truncated" }).stats());
  const repairedPng = await sanitizeImageBuffer(truncatedPng);
  assert.equal(repairedPng.mime, "image/png");
  assert.equal(repairedPng.repaired, true);
  assert.equal(repairedPng.width, 200);
  assert.equal(repairedPng.height, 150);
  await sharp(repairedPng.data, { failOn: "truncated" }).stats();

  // Truncated JPEG is repaired into a strictly valid JPEG.
  const truncatedJpg = validJpg.subarray(0, Math.floor(validJpg.length * 0.85));
  const repairedJpg = await sanitizeImageBuffer(truncatedJpg);
  assert.equal(repairedJpg.mime, "image/jpeg");
  assert.equal(repairedJpg.repaired, true);
  await sharp(repairedJpg.data, { failOn: "truncated" }).stats();

  // Uncompressed BMP and TIFF are transcoded into model-supported PNG.
  const bmp = makeBmp24(16, 12, 240, 80, 40);
  const fromBmp = await sanitizeImageBuffer(bmp);
  assert.equal(fromBmp.mime, "image/png");
  assert.equal(fromBmp.transcoded, true);
  assert.equal(fromBmp.width, 16);
  assert.equal(fromBmp.height, 12);
  await sharp(fromBmp.data, { failOn: "truncated" }).stats();

  const tiff = await sharp({
    create: { width: 32, height: 24, channels: 3, background: { r: 80, g: 160, b: 20 } },
  })
    .tiff()
    .toBuffer();
  const fromTiff = await sanitizeImageBuffer(tiff);
  assert.equal(fromTiff.mime, "image/png");
  assert.equal(fromTiff.transcoded, true);
  await sharp(fromTiff.data, { failOn: "truncated" }).stats();

  // Completely unreadable data and truncated WebP fail cleanly.
  await assert.rejects(sanitizeImageBuffer(Buffer.from("<html>not a png</html>")));
  await assert.rejects(sanitizeImageBuffer(validWebp.subarray(0, Math.floor(validWebp.length * 0.6))));
});

test("Tools.read repairs truncated PNGs, transcodes BMPs, and rejects corrupted fake image files", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vega-img-val-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = await Store.open(":memory:");
  t.after(async () => await store.close());
  const session = await store.newSession({ cwd: root, scene: "lightweight" });
  const engine = { store, vault: new Vault(store), mcpFor: () => ({}) } as any;
  const tools = await Tools.create(
    engine,
    session,
    { model: "", provider: {} } as any,
    new AbortController().signal,
    () => {},
  );

  const validPng = await sharp({
    create: { width: 240, height: 180, channels: 3, background: { r: 40, g: 140, b: 200 } },
  })
    .png()
    .toBuffer();
  const truncatedPng = validPng.subarray(0, Math.floor(validPng.length * 0.85));

  const truncPath = join(root, "tapd_bug_5582.png");
  const bmpPath = join(root, "legacy.bmp");
  const fakePngPath = join(root, "corrupt.png");
  await writeFile(truncPath, truncatedPng);
  await writeFile(bmpPath, makeBmp24(20, 10, 12, 34, 56));
  await writeFile(fakePngPath, "not actually a png");

  // Direct read of truncated PNG repairs it before storing as a file and warns in tool text.
  const readTrunc = await tools.read({ path: truncPath });
  assert.equal(readTrunc.value.repaired, true);
  assert.match(readTrunc.text || "", /truncated or partially corrupted/i);
  assert.equal(readTrunc.images?.length, 1);
  assert.equal(readTrunc.images![0].mime, "image/png");
  const storedTrunc = await store.readArchiveFile(readTrunc.images![0]);
  assert(storedTrunc);
  await sharp(storedTrunc.data, { failOn: "truncated" }).stats();

  // Crop on truncated PNG also succeeds cleanly with a valid output PNG.
  const croppedTrunc = await tools.read({ path: truncPath, crop: { x: 0, y: 0, width: 100, height: 80 } });
  assert.equal(croppedTrunc.value.repaired, true);
  const storedCrop = await store.readArchiveFile(croppedTrunc.images![0]);
  assert(storedCrop);
  await sharp(storedCrop.data, { failOn: "truncated" }).stats();

  // Re-reading an existing truncated legacy blob produces a repaired valid PNG file rather than reusing broken bytes.
  const badBlobId = await store.blob("image/png", truncatedPng);
  await store.grantBlob(badBlobId, session.id);
  const readBadBlob = await tools.read({ path: `sqlite:blob/${badBlobId}` });
  assert.equal(readBadBlob.value.repaired, true);
  assert.notEqual(readBadBlob.images![0].blobId, badBlobId);
  const repairedFromBlob = await store.readArchiveFile(readBadBlob.images![0]);
  await sharp(repairedFromBlob!.data, { failOn: "truncated" }).stats();

  // BMP file is transcoded to model-supported image/png.
  const readBmp = await tools.read({ path: bmpPath });
  assert.equal(readBmp.images![0].mime, "image/png");
  assert.equal(readBmp.value.transcoded, true);
  const storedBmp = await store.readArchiveFile(readBmp.images![0]);
  await sharp(storedBmp!.data, { failOn: "truncated" }).stats();

  // Completely corrupted fake PNG fails cleanly.
  await assert.rejects(tools.read({ path: fakePngPath }));
});

test("storeAttachments repairs truncated PNG, transcodes BMP, and rejects invalid image uploads", async () => {
  const store = await Store.open(":memory:");
  try {
    const session = await store.newSession();
    const validPng = await sharp({
      create: { width: 120, height: 90, channels: 3, background: { r: 20, g: 80, b: 160 } },
    })
      .png()
      .toBuffer();
    const truncatedPng = validPng.subarray(0, Math.floor(validPng.length * 0.85));
    const bmp = makeBmp24(10, 10, 255, 0, 0);

    const stored = await storeAttachments(store, session.id, {
      images: [
        { mime: "image/png", data: truncatedPng.toString("base64") },
        { mime: "image/bmp", data: bmp.toString("base64") },
      ],
    });
    assert.equal(stored.images.length, 2);
    assert.equal(stored.images[0].mime, "image/png");
    assert.equal(stored.images[1].mime, "image/png");
    for (const im of stored.images) {
      const file = await store.readArchiveFile(im);
      assert(file);
      await sharp(file.data, { failOn: "truncated" }).stats();
    }

    await assert.rejects(
      storeAttachments(store, session.id, {
        images: [{ mime: "image/png", data: Buffer.from("not-an-image").toString("base64") }],
      }),
      /Invalid image/,
    );
  } finally {
    await store.close();
  }
});

test("Engine repairs the historical image once across a SQLite close/reopen and a fresh Engine", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vega-image-restart-"));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const db = join(dir, "fixture.sqlite");
  let { store, engine, close } = await makeFixture(db);
  try {
    const session = await store.newSession({ scene: "lightweight" });
    const validPng = await sharp({
      create: { width: 160, height: 120, channels: 3, background: { r: 50, g: 100, b: 150 } },
    })
      .png()
      .toBuffer();
    const truncatedPng = validPng.subarray(0, Math.floor(validPng.length * 0.85));
    const badBlobId = await store.blob("image/png", truncatedPng);
    await store.grantBlob(badBlobId, session.id);

    // Seed historical messages simulating an already-existing session containing the truncated PNG blob.
    await store.append(session.id, { role: "user", text: "Check screenshot" });
    await store.append(session.id, {
      role: "assistant",
      text: "",
      calls: [{ id: "call-read-1", name: "read", arguments: { path: "/tmp/tapd_bug_5582.png" } }],
    });
    await store.append(session.id, {
      role: "tool",
      callId: "call-read-1",
      name: "read",
      text: `Read image file [image/png] (160x120)\npath: /tmp/tapd_bug_5582.png\nurl: /api/blobs/${badBlobId}`,
      images: [{ mime: "image/png", blobId: badBlobId }],
    });

    const seenImageBytes: Buffer[] = [];
    let calls = 0;
    engine.providers.chat = (async (_model: any, _system: string, messages: any[]) => {
      calls++;
      const toolMsg = messages.find((m) => m.role === "tool" && m.callId === "call-read-1");
      assert(toolMsg?.images?.length === 1, "tool image should still be present after repair");
      const im = toolMsg.images[0];
      const rawB64 = im.data || (await engine.providers.resolveImage(im)).data;
      const buf = Buffer.from(rawB64, "base64");
      seenImageBytes.push(buf);
      try {
        await sharp(buf, { failOn: "truncated" }).stats();
      } catch {
        throw new ProviderError(
          '{"error":{"type":"invalid_request_error","message":"Upstream request failed: [invalid_request_error] .messages[38].image[0]: You have uploaded an unsupported image. Please make sure your image is valid and has one of the following formats: webp, png, jpeg, and gif."}} HTTP 400',
          400,
        );
      }
      return { role: "assistant", text: `ok-${calls}` };
    }) as any;

    // First turn hits 400 on the historical truncated blob, repairs it, and succeeds on retry.
    await engine.run(session.id, { role: "user", text: "Continue task" });
    const reply1 = (await store.messages(session.id)).findLast((m) => m.role === "assistant");
    assert.equal(reply1?.text, "ok-2");
    assert.equal(calls, 2);
    assert.equal(seenImageBytes.length, 2);
    await assert.rejects(sharp(seenImageBytes[0], { failOn: "truncated" }).stats());
    await sharp(seenImageBytes[1], { failOn: "truncated" }).stats();

    const repairs = (await store.object<any>("context-state", session.id)).sanitizedImages;
    assert.equal(Object.keys(repairs).length, 1);
    const [repair] = Object.values(repairs) as any[];
    assert.deepEqual(Object.keys(repair).sort(), ["blobId", "mime"]);
    assert.notEqual(repair.blobId, badBlobId);
    const chat = engine.providers.chat;
    await close();
    ({ store, engine, close } = await makeFixture(db));
    engine.providers.chat = chat;
    // Persisted references, not the RAM copy, must prevent another 400.
    await engine.run(session.id, { role: "user", text: "Next step" });
    const reply2 = (await store.messages(session.id)).findLast((m) => m.role === "assistant");
    assert.equal(reply2?.text, "ok-3");
    assert.equal(calls, 3);
    await sharp(seenImageBytes[2], { failOn: "truncated" }).stats();
  } finally {
    await close();
  }
});

test("Engine Stage-2 HTTP 400 invalid-image recovery strips images when upstream rejects even after re-encoding", async () => {
  const { store, engine, close } = await makeFixture();
  try {
    const session = await store.newSession({ scene: "lightweight" });
    const validPng = await sharp({
      create: { width: 32, height: 32, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .png()
      .toBuffer();

    const imageCounts: number[] = [];
    engine.providers.chat = (async (_model: any, _system: string, messages: any[]) => {
      const count = messages.reduce((n, m) => n + (m.images?.length || 0), 0);
      imageCounts.push(count);
      if (count > 0) {
        throw new ProviderError("Upstream request failed: You have uploaded an unsupported image. HTTP 400", 400);
      }
      return { role: "assistant", text: "recovered-without-images" };
    }) as any;

    await engine.run(session.id, {
      role: "user",
      text: "Check this image",
      images: [{ mime: "image/png", data: validPng.toString("base64") }],
    });
    const reply = (await store.messages(session.id)).findLast((m) => m.role === "assistant");
    assert.equal(reply?.text, "recovered-without-images");
    // Attempt 1: original image; Attempt 2 (Stage 1): sRGB re-encoded image; Attempt 3 (Stage 2): image stripped.
    assert.deepEqual(imageCounts, [1, 1, 0]);
    const state = await store.object<any>("context-state", session.id);
    assert.deepEqual(Object.values(state.sanitizedImages), [{ dropped: true }]);
    engine.providers.reset(session.id);
    await engine.run(session.id, {role: "user", text: "Continue"});
    assert.deepEqual(imageCounts, [1, 1, 0, 0]);
  } finally {
    await close();
  }
});

test("isInvalidImageError and isOversizedImageError match image-rejection 400s without matching unrelated 400s", () => {
  const pixelLimitErr =
    '{"error":{"type":"server_error","message":"Upstream request failed: [InvalidParameter] Invalid request: image exceeds maximum allowed total pixels trace_id: 90b773ef046ee0e7934f7b078ceb1ebb"}} HTTP 400';
  assert.equal(isOversizedImageError(pixelLimitErr), true);
  assert.equal(isInvalidImageError(pixelLimitErr), true);

  assert.equal(
    isOversizedImageError("At least one of the image dimensions exceed max allowed size: 8000 pixels"),
    true,
  );
  assert.equal(
    isOversizedImageError("image dimensions exceed max allowed size for many-image requests: 2000 pixels"),
    true,
  );
  assert.equal(isOversizedImageError("image exceeds 5 MB maximum: 6291456 bytes > 5242880 bytes"), true);
  assert.equal(isOversizedImageError("Image is too large"), true);

  assert.equal(
    isInvalidImageError(
      '{"error":{"message":"Upstream request failed: [invalid_request_error] .messages[38].image[0]: You have uploaded an unsupported image."}} HTTP 400',
    ),
    true,
  );
  assert.equal(isOversizedImageError("You have uploaded an unsupported image."), false);
  assert.equal(isInvalidImageError("Could not process image"), true);
  assert.equal(isInvalidImageError("Invalid base64 image data"), true);
  assert.equal(isInvalidImageError("Invalid tool call schema"), false);
  assert.equal(isInvalidImageError("context_length_exceeded"), false);
  assert.equal(isOversizedImageError("context_length_exceeded"), false);
  assert.equal(isOversizedImageError("request body too large"), false);
});

test("sanitizeImageBuffer downscales images exceeding pixel or edge limits and repairs truncated oversized JPEGs", async () => {
  assert.equal(fitImageDimensions(3840, 2160, DEFAULT_MODEL_MAX_PIXELS, DEFAULT_MODEL_MAX_EDGE), undefined);
  const fitHuge = fitImageDimensions(12120, 6412, DEFAULT_MODEL_MAX_PIXELS, DEFAULT_MODEL_MAX_EDGE);
  assert(fitHuge);
  assert.ok(fitHuge.width * fitHuge.height <= DEFAULT_MODEL_MAX_PIXELS);
  assert.ok(Math.max(fitHuge.width, fitHuge.height) <= DEFAULT_MODEL_MAX_EDGE);

  // 5000x4000 = 20M pixels (> 16M default) is resized proportionally.
  const hugeJpg = await sharp({
    create: { width: 5000, height: 4000, channels: 3, background: { r: 60, g: 120, b: 180 } },
  })
    .jpeg({ quality: 80 })
    .toBuffer();
  const shrunk = await sanitizeImageBuffer(hugeJpg);
  assert.equal(shrunk.resized, true);
  assert.equal(shrunk.repaired, false);
  assert.equal(shrunk.mime, "image/jpeg");
  assert(shrunk.width && shrunk.height);
  assert.ok(shrunk.width * shrunk.height <= DEFAULT_MODEL_MAX_PIXELS);
  await sharp(shrunk.data, { failOn: "truncated" }).stats();

  // Wide strip 9000x400 = 3.6M pixels (< 16M) still exceeds DEFAULT_MODEL_MAX_EDGE (7680) and is resized.
  const widePng = await sharp({
    create: { width: 9000, height: 400, channels: 3, background: { r: 100, g: 150, b: 200 } },
  })
    .png({ compressionLevel: 1 })
    .toBuffer();
  const shrunkWide = await sanitizeImageBuffer(widePng);
  assert.equal(shrunkWide.resized, true);
  assert(shrunkWide.width && shrunkWide.height);
  assert.ok(Math.max(shrunkWide.width, shrunkWide.height) <= DEFAULT_MODEL_MAX_EDGE);

  // Truncated + oversized JPEG is both repaired AND downscaled in one pass.
  const truncatedHugeJpg = hugeJpg.subarray(0, Math.floor(hugeJpg.length * 0.8));
  const repairedAndShrunk = await sanitizeImageBuffer(truncatedHugeJpg);
  assert.equal(repairedAndShrunk.repaired, true);
  assert.equal(repairedAndShrunk.resized, true);
  assert(repairedAndShrunk.width && repairedAndShrunk.height);
  assert.ok(repairedAndShrunk.width * repairedAndShrunk.height <= DEFAULT_MODEL_MAX_PIXELS);
  await sharp(repairedAndShrunk.data, { failOn: "truncated" }).stats();
});

test("Tools.read degrades >16M-pixel prototype images to overview and caps oversized crops", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vega-img-huge-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = await Store.open(":memory:");
  t.after(async () => await store.close());
  const session = await store.newSession({ cwd: root, scene: "lightweight" });
  const engine = { store, vault: new Vault(store), mcpFor: () => ({}) } as any;
  const tools = await Tools.create(
    engine,
    session,
    { model: "", provider: {} } as any,
    new AbortController().signal,
    () => {},
  );

  // 6000x3600 = 21.6M pixels (< 128M old limit, > 16M new limit) must degrade to overview instead of raw pass-through.
  const protoPath = join(root, "p1.png");
  await sharp({
    create: { width: 6000, height: 3600, channels: 3, background: { r: 230, g: 235, b: 245 } },
  })
    .jpeg({ quality: 80 })
    .toFile(protoPath);

  const overview = await tools.read({ path: protoPath });
  assert.equal(overview.value.overview, true);
  assert.equal(overview.value.width, 6000);
  assert.equal(overview.value.height, 3600);
  assert.ok(overview.value.overviewWidth <= 2048 && overview.value.overviewHeight <= 2048);

  // Oversized crop (6000x3600 = 21.6M pixels) is capped to safe model pixel limits.
  const hugeCrop = await tools.read({ path: protoPath, crop: { x: 0, y: 0, width: 6000, height: 3600 } });
  assert.equal(hugeCrop.value.resized, true);
  assert.ok(hugeCrop.value.outputWidth * hugeCrop.value.outputHeight <= DEFAULT_MODEL_MAX_PIXELS);
  const cropFile = await store.readArchiveFile(hugeCrop.images![0]);
  const cropMeta = await sharp(cropFile!.data).metadata();
  assert.ok((cropMeta.width || 0) * (cropMeta.height || 0) <= DEFAULT_MODEL_MAX_PIXELS);
});

test("Engine recovers from truncated oversized historical image followed by HTTP 400 total-pixel rejection by downscaling", async () => {
  const { store, engine, close } = await makeFixture();
  try {
    const session = await store.newSession({ scene: "lightweight" });
    // Create a 5000x4000 (20M pixels) truncated JPEG simulating the historical p1.png blob.
    const validHugeJpg = await sharp({
      create: { width: 5000, height: 4000, channels: 3, background: { r: 40, g: 90, b: 140 } },
    })
      .jpeg({ quality: 80 })
      .toBuffer();
    const truncatedHugeJpg = validHugeJpg.subarray(0, Math.floor(validHugeJpg.length * 0.8));
    const badBlobId = await store.blob("image/jpeg", truncatedHugeJpg);
    await store.grantBlob(badBlobId, session.id);

    await store.append(session.id, { role: "user", text: "Inspect prototype" });
    await store.append(session.id, {
      role: "assistant",
      text: "",
      calls: [{ id: "call-read-p1", name: "read", arguments: { path: "/tmp/proto/p1.png" } }],
    });
    await store.append(session.id, {
      role: "tool",
      callId: "call-read-p1",
      name: "read",
      text: `Read image file [image/jpeg] (5000x4000)\npath: /tmp/proto/p1.png\nurl: /api/blobs/${badBlobId}`,
      images: [{ mime: "image/jpeg", blobId: badBlobId }],
    });

    const seenPixels: number[] = [];
    let calls = 0;
    engine.providers.chat = (async (_model: any, _system: string, messages: any[]) => {
      calls++;
      const toolMsg = messages.find((m) => m.role === "tool" && m.callId === "call-read-p1");
      assert.equal(toolMsg?.images?.length, 1, "image should be preserved via downscaling, not dropped");
      const im = toolMsg.images[0];
      const rawB64 = im.data || (await engine.providers.resolveImage(im)).data;
      const buf = Buffer.from(rawB64, "base64");
      try {
        await sharp(buf, { failOn: "truncated" }).stats();
      } catch {
        throw new ProviderError(
          '{"error":{"type":"invalid_request_error","message":"Upstream request failed: [invalid_request_error] .messages[86].content[2]: You have uploaded an invalid image. The image data is corrupted or truncated and could not be decoded."}} HTTP 400',
          400,
        );
      }
      const meta = await sharp(buf).metadata();
      const pixels = (meta.width || 0) * (meta.height || 0);
      seenPixels.push(pixels);
      // Simulate strict upstream rejecting images over 4M total pixels.
      if (pixels > 4_000_000) {
        throw new ProviderError(
          '{"error":{"type":"server_error","message":"Upstream request failed: [InvalidParameter] Invalid request: image exceeds maximum allowed total pixels trace_id: 90b773ef046ee0e7934f7b078ceb1ebb"}} HTTP 400',
          400,
        );
      }
      return { role: "assistant", text: `ok-${calls}` };
    }) as any;

    // Attempt 1: truncated -> 400 corrupted -> repaired+capped to <=16M.
    // Attempt 2: valid <=16M -> 400 exceeds max total pixels -> downscaled to <=4M / 2000px.
    // Attempt 3: succeeds with image preserved!
    await engine.run(session.id, { role: "user", text: "Continue" });
    const reply1 = (await store.messages(session.id)).findLast((m) => m.role === "assistant");
    assert.equal(reply1?.text, "ok-3");
    assert.equal(calls, 3);
    assert.equal(seenPixels.length, 2);
    assert.ok(seenPixels[0] <= DEFAULT_MODEL_MAX_PIXELS && seenPixels[0] > 4_000_000);
    assert.ok(seenPixels[1] <= 4_000_000);

    // Next turn reuses the cached downscaled image with zero retries.
    await engine.run(session.id, { role: "user", text: "Follow up" });
    const reply2 = (await store.messages(session.id)).findLast((m) => m.role === "assistant");
    assert.equal(reply2?.text, "ok-4");
    assert.equal(calls, 4);
  } finally {
    await close();
  }
});

test("Engine falls back to compact downscale and finally image stripping when upstream keeps rejecting pixel count", async () => {
  const { store, engine, close } = await makeFixture();
  try {
    const session = await store.newSession({ scene: "lightweight" });
    // 1600x1200 (1.92M pixels) is already under 2000px/4M px; tests compact fallback (1024px/1M) then drop.
    const img = await sharp({
      create: { width: 1600, height: 1200, channels: 3, background: { r: 20, g: 60, b: 100 } },
    })
      .png()
      .toBuffer();

    const observed: Array<{ count: number; maxEdge: number }> = [];
    engine.providers.chat = (async (_model: any, _system: string, messages: any[]) => {
      const imgs = messages.flatMap((m) => m.images || []);
      let maxEdge = 0;
      for (const im of imgs) {
        const rawB64 = im.data || (await engine.providers.resolveImage(im)).data;
        const meta = await sharp(Buffer.from(rawB64, "base64")).metadata();
        maxEdge = Math.max(maxEdge, meta.width || 0, meta.height || 0);
      }
      observed.push({ count: imgs.length, maxEdge });
      if (imgs.length > 0) {
        throw new ProviderError(
          '{"error":{"type":"server_error","message":"Upstream request failed: [InvalidParameter] Invalid request: image exceeds maximum allowed total pixels"}} HTTP 400',
          400,
        );
      }
      return { role: "assistant", text: "recovered-after-compact-and-drop" };
    }) as any;

    await engine.run(session.id, {
      role: "user",
      text: "Check image",
      images: [{ mime: "image/png", data: img.toString("base64") }],
    });
    const reply = (await store.messages(session.id)).findLast((m) => m.role === "assistant");
    assert.equal(reply?.text, "recovered-after-compact-and-drop");
    // Attempt 1: 1600px -> Attempt 2: compact 1024px -> Attempt 3: dropped (0 images).
    assert.deepEqual(observed, [
      { count: 1, maxEdge: 1600 },
      { count: 1, maxEdge: 1024 },
      { count: 0, maxEdge: 0 },
    ]);
  } finally {
    await close();
  }
});
