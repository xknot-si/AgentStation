import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { BMP_MAX_EDGE, bmpSizeFromHead, bmpToJpeg } from "./bmpImage.js";

// BMP 由平台自己解：sharp 的输入表里没有 bmp，而库里只存能安全内联回源的类型。
// 这一组测的是「认头」「重编码」两件事，以及不属于 BMP 的字节不会被当成 BMP。

const B = 30;
const G = 120;
const R = 200;

function header({ width, height, bits, compression = 0, paletteBytes = 0, topDown = false }) {
  const buffer = Buffer.alloc(54 + paletteBytes);
  buffer.write("BM", 0, "latin1");
  buffer.writeUInt32LE(buffer.length, 2);
  buffer.writeUInt32LE(54 + paletteBytes, 10);
  buffer.writeUInt32LE(40, 14);
  buffer.writeInt32LE(width, 18);
  buffer.writeInt32LE(topDown ? -height : height, 22);
  buffer.writeUInt16LE(1, 26);
  buffer.writeUInt16LE(bits, 28);
  buffer.writeUInt32LE(compression, 30);
  return buffer;
}

// 24 位、24/32 位带行尾补齐的未压缩 BMP。
function bmpBytes({ width, height, bits = 24, topDown = false }) {
  const channels = bits / 8;
  const rowBytes = Math.ceil((width * channels) / 4) * 4;
  const pixels = rowBytes * height;
  const buffer = Buffer.alloc(54 + pixels);
  header({ width, height, bits, topDown }).copy(buffer);
  buffer.writeUInt32LE(pixels, 34);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = 54 + y * rowBytes + x * channels;
      buffer[at] = B;
      buffer[at + 1] = G;
      buffer[at + 2] = R;
      if (channels === 4) buffer[at + 3] = 0; // 32 位 BMP 的 alpha 常是一片 0，不能当透明
    }
  }
  return buffer;
}

// 8 位调色板 BMP：调色板第 0 项是 B/G/R，像素值全 0。
function paletteBmp({ width, height }) {
  const palette = Buffer.alloc(256 * 4);
  palette[0] = B;
  palette[1] = G;
  palette[2] = R;
  const rowBytes = Math.ceil(width / 4) * 4;
  const pixels = rowBytes * height;
  const buffer = Buffer.alloc(54 + palette.length + pixels);
  header({ width, height, bits: 8, paletteBytes: palette.length }).copy(buffer);
  buffer.writeUInt32LE(pixels, 34);
  palette.copy(buffer, 54);
  return buffer;
}

test("a BMP head carries the canvas size, bottom-up or top-down", () => {
  assert.deepEqual(bmpSizeFromHead(bmpBytes({ width: 320, height: 240 })), { width: 320, height: 240, compression: 0 });
  assert.deepEqual(bmpSizeFromHead(bmpBytes({ width: 320, height: 240, topDown: true })), { width: 320, height: 240, compression: 0 });
});

test("anything that is not a BMP with a known header is left to sharp", () => {
  assert.equal(bmpSizeFromHead(Buffer.from("BM")), null, "header truncated");
  assert.equal(bmpSizeFromHead(Buffer.from("BM\x00\x00\x00\x00", "latin1")), null);
  assert.equal(bmpSizeFromHead(Buffer.alloc(64)), null, "no BM magic");
  assert.equal(bmpSizeFromHead(Buffer.from("<svg xmlns=")), null);
  const os2 = bmpBytes({ width: 8, height: 8 });
  os2.writeUInt32LE(12, 14); // OS/2 的 12 字节头，解码器不认
  assert.equal(bmpSizeFromHead(os2), null);
  const empty = bmpBytes({ width: 8, height: 8 });
  empty.writeInt32LE(0, 18);
  assert.equal(bmpSizeFromHead(empty), null);
});

test("a decoded BMP becomes a JPEG with the same picture", async () => {
  const jpeg = await bmpToJpeg(bmpBytes({ width: 64, height: 32 }));
  const meta = await sharp(jpeg).metadata();
  assert.equal(meta.format, "jpeg");
  assert.equal(meta.width, 64);
  assert.equal(meta.height, 32);
  const { channels } = await sharp(jpeg).stats();
  const [r, g, b] = channels.map((channel) => Math.round(channel.mean));
  assert.ok(r > 180 && g > 100 && b < 60, `colours survive the round trip: ${r}/${g}/${b}`);
});

test("a 32-bit BMP is not washed out by its zero alpha byte", async () => {
  const jpeg = await bmpToJpeg(bmpBytes({ width: 8, height: 8, bits: 32 }));
  const { channels } = await sharp(jpeg).stats();
  const [r, g, b] = channels.map((channel) => Math.round(channel.mean));
  assert.ok(r > 180 && g > 100 && b < 60, `transparent-looking pixels stay coloured: ${r}/${g}/${b}`);
});

test("a palette BMP decodes to its palette colours", async () => {
  const jpeg = await bmpToJpeg(paletteBmp({ width: 8, height: 4 }));
  const { channels } = await sharp(jpeg).stats();
  const [r, g, b] = channels.map((channel) => Math.round(channel.mean));
  assert.ok(r > 180 && g > 100 && b < 60, `palette colour survives: ${r}/${g}/${b}`);
});

test("the long edge is capped, and a small BMP is not enlarged", async () => {
  const small = await sharp(await bmpToJpeg(bmpBytes({ width: 10, height: 4 }))).metadata();
  assert.equal(small.width, 10);

  const edge = BMP_MAX_EDGE + 100;
  const big = await sharp(await bmpToJpeg(bmpBytes({ width: edge, height: edge / 2 }))).metadata();
  assert.equal(big.width, BMP_MAX_EDGE);
  assert.ok(Math.abs(big.height - BMP_MAX_EDGE / 2) <= 1);
});

test("a canvas past the pixel budget is refused before it is decoded", async () => {
  // 只给头部：真去解 60000×60000 就是 14GB，这条路径必须在解码前返回。
  const bomb = header({ width: 60000, height: 60000, bits: 24 });
  await assert.rejects(() => bmpToJpeg(bomb), (error) => error.code === "image_too_large");
});

test("RLE-compressed BMPs are refused instead of decoded with wrong colours", async () => {
  const rle = bmpBytes({ width: 8, height: 8 });
  rle.writeUInt32LE(1, 30); // BI_RLE8
  await assert.rejects(() => bmpToJpeg(rle), (error) => error.code === "bad_mime");
});

test("bytes that claim to be a BMP but do not decode are refused", async () => {
  const truncated = bmpBytes({ width: 64, height: 64 }).subarray(0, 60);
  await assert.rejects(() => bmpToJpeg(truncated), (error) => error.code === "bad_mime");
});
