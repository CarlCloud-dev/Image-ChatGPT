"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { GeminiDriver, imageFormat } = require("../../electron/geminiDriver");

function pngBytes() {
  const chunk = (name, data) => {
    const bytes = Buffer.alloc(12 + data.length);
    bytes.writeUInt32BE(data.length, 0);
    bytes.write(name, 4, "ascii");
    data.copy(bytes, 8);
    return bytes;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", Buffer.from([0x78, 0x9c, 0x63, 0x00, 0x02, 0x00, 0x01])),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function webpBytes() {
  const bytes = Buffer.alloc(30);
  bytes.write("RIFF", 0, "ascii");
  bytes.writeUInt32LE(22, 4);
  bytes.write("WEBP", 8, "ascii");
  bytes.write("VP8X", 12, "ascii");
  bytes.writeUInt32LE(10, 16);
  return bytes;
}

function makeDriver(outputDir, bytes, contentType) {
  const driver = Object.create(GeminiDriver.prototype);
  driver.outputDirValue = outputDir;
  driver.evaluate = async () => ({ b64: bytes.toString("base64"), contentType, status: 200 });
  driver.assertTaskActive = () => {};
  return driver;
}

function makeSaveDriver(outputDir, { downloadBytes = null, domBytes = null } = {}) {
  const driver = Object.create(GeminiDriver.prototype);
  driver.outputDirValue = outputDir;
  driver.sendDevToolsCommand = async () => {};
  driver.assertTaskActive = () => {};
  driver.withInputLock = operation => operation();
  const button = {
    first() { return this; },
    count: async () => downloadBytes ? 1 : 0,
    isVisible: async () => true,
    click: async () => {},
  };
  driver.page = {
    locator: () => ({ nth: () => ({ locator: () => button }) }),
    waitForEvent: async () => ({
      suggestedFilename: () => "result.png",
      saveAs: async file => fs.writeFileSync(file, downloadBytes),
    }),
  };
  driver.downloadImageFromDom = async (_index, file) => {
    if (!domBytes) throw new Error("DOM image unavailable");
    fs.writeFileSync(file, domBytes);
    return file;
  };
  return driver;
}

test("Gemini network save rejects URL text instead of recording a successful image", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-image-text-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const driver = makeDriver(dir, Buffer.from("https://lh3.googleusercontent.com/generated-image"), "text/plain");
  await assert.rejects(driver.saveFullImageFromUrl("https://example.invalid/image", "job", "prompt"), /不是有效图片/);
  const files = fs.readdirSync(path.join(dir, new Date().toISOString().slice(0, 10)));
  assert.deepEqual(files, []);
});

test("Gemini network save chooses the real WebP extension from the bytes", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-image-webp-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bytes = webpBytes();
  const driver = makeDriver(dir, bytes, "image/png");
  const file = await driver.saveFullImageFromUrl("https://example.invalid/image", "job", "prompt");
  assert.equal(path.extname(file), ".webp");
  assert.deepEqual(fs.readFileSync(file), bytes);
});

test("Gemini full-size download uses the actual image format extension", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-image-download-webp-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bytes = webpBytes();
  const driver = makeSaveDriver(dir, { downloadBytes: bytes });
  const file = await driver.saveFullImage(0, "job", "prompt");
  assert.equal(path.extname(file), ".webp");
  assert.deepEqual(fs.readFileSync(file), bytes);
});

test("Gemini DOM fallback validates bytes and uses the actual image format extension", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-image-dom-webp-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bytes = webpBytes();
  const driver = makeSaveDriver(dir, { domBytes: bytes });
  const file = await driver.saveFullImage(0, "job", "prompt");
  assert.equal(path.extname(file), ".webp");
  assert.deepEqual(fs.readFileSync(file), bytes);
});

test("Gemini full-size download cannot report URL text as a successful image", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-image-download-text-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const text = Buffer.from("https://lh3.googleusercontent.com/generated-image");
  const driver = makeSaveDriver(dir, { downloadBytes: text, domBytes: text });
  await assert.rejects(driver.saveFullImage(0, "job", "prompt"), /不是有效图片/);
  const output = path.join(dir, new Date().toISOString().slice(0, 10));
  assert.deepEqual(fs.readdirSync(output), []);
});

test("Gemini image format detection accepts PNG signatures and rejects arbitrary RIFF data", () => {
  assert.deepEqual(imageFormat(pngBytes()), { extension: ".png", contentType: "image/png" });
  const invalid = Buffer.alloc(20);
  invalid.write("RIFF", 0, "ascii");
  invalid.writeUInt32LE(12, 4);
  invalid.write("WEBP", 8, "ascii");
  invalid.write("TEXT", 12, "ascii");
  assert.equal(imageFormat(invalid), null);
  assert.deepEqual(imageFormat(webpBytes()), { extension: ".webp", contentType: "image/webp" });
});
