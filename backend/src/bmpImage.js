import sharp from "sharp";
import { decode as decodeBmp } from "bmp-ts";

// BMP 只在落盘前存在一次。sharp 的预编译包不带 BMP 解码器（它的输入格式表里没有 bmp），
// 而平台又不接受把原始字节直接内联回源的类型，所以服务端自己解一遍像素，再重编码成 JPEG。
// 库里存的永远是 image/jpeg：卡片图、分享海报、下载包、终端读图这几条下游
// 都不用知道用户传上来的是 BMP。

// 重编码后的长边上限。与网页端选图压图的档位（SHRINK_MAX_EDGE）一致：
// 卡片显示图 1280、分享海报 1080，2048 已经盖住两倍屏。BMP 普遍是未压缩位图，
// 按这里收一次，磁盘占用和出口流量才是「压过」的样子。
export const BMP_MAX_EDGE = 2048;
export const BMP_JPEG_QUALITY = 85;
// 解码前先按文件头核像素数。解码器会一次开出 width*height*4 的缓冲，
// 头里写 60000×60000 就是 14GB——尺寸必须在解码这一步之前挡住，
// 等解出来再看就已经晚了。4000 万像素（约 8000×5000）盖住截图与照片的常见尺寸，
// 而默认 16MB 的单张上限下，24 位 BMP 最多也就 560 万像素；这条只挡那些
// 每像素只占几个比特、却声明了巨大画布的文件。
export const BMP_MAX_PIXELS = 40_000_000;

// bmp-ts 认的头部尺寸：BITMAPINFOHEADER 与 V2/V3/V4/V5。OS/2 的 12 字节头不在内，
// 这里也就不把它当 BMP，交给 sharp 按不认识的格式拒掉。
const BMP_HEADER_SIZES = new Set([40, 52, 56, 108, 124]);
// 认头要读到压缩方式那一项（第 30 字节起的 4 字节），所以至少要 34 字节。
const BMP_HEAD_BYTES = 34;
const BMP_COMPRESSION_AT = 30;

/**
 * 从文件头认 BMP 并取出宽高。只看前 34 字节，不读整份文件。
 * @param {Buffer} head
 * @returns {{ width: number, height: number, compression: number } | null}
 */
export function bmpSizeFromHead(head) {
  if (!head || head.length < BMP_HEAD_BYTES) return null;
  if (head[0] !== 0x42 || head[1] !== 0x4d) return null; // "BM"
  if (!BMP_HEADER_SIZES.has(head.readUInt32LE(14))) return null;
  const width = head.readInt32LE(18);
  // 负高度表示自上而下存，尺寸取绝对值。
  const height = Math.abs(head.readInt32LE(22));
  if (width <= 0 || height <= 0) return null;
  return { width, height, compression: head.readUInt32LE(BMP_COMPRESSION_AT) };
}

function bmpError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

/**
 * BMP 字节 → JPEG 字节。像素交给 sharp 编码，与头像、卡片图同一套压缩参数。
 * @param {Buffer} buffer 整份 BMP（调用方已按上传上限收过体积）
 * @returns {Promise<Buffer>}
 */
export async function bmpToJpeg(buffer) {
  const size = bmpSizeFromHead(buffer);
  if (!size) throw bmpError("bad_mime");
  if (size.width * size.height > BMP_MAX_PIXELS) throw bmpError("image_too_large");
  // RLE4/RLE8 不放进来：解码器把这类像素写回同一个字节，解出来颜色是错的，
  // 与其存一张错位的图，不如当场说不支持。这种压缩在老式图标里才有。
  if (size.compression === 1 || size.compression === 2) throw bmpError("bad_mime");

  let image;
  try {
    image = decodeBmp(buffer);
  } catch {
    throw bmpError("bad_mime");
  }
  const width = Number(image.width) || 0;
  const height = Number(image.height) || 0;
  if (!width || !height) throw bmpError("bad_mime");
  return sharp(bgraToRgb(image.data, width, height), { raw: { width, height, channels: 3 } })
    .resize({ width: BMP_MAX_EDGE, height: BMP_MAX_EDGE, fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: BMP_JPEG_QUALITY })
    .toBuffer();
}

// 解码器给的是 [A, B, G, R] 四字节一组，JPEG 只要 RGB。
// 不用 alpha：24 位的 BMP 解出来 alpha 恒为 0，32 位的多数写入器也把它留成 0，
// 按 alpha 垫白底会把整张不透明的图洗成白色。BMP 一律按不透明处理。
function bgraToRgb(data, width, height) {
  const pixels = width * height;
  if (!data || data.length < pixels * 4) throw bmpError("bad_mime");
  const rgb = Buffer.allocUnsafe(pixels * 3);
  for (let i = 0, j = 0; i < pixels; i += 1, j += 3) {
    const at = i * 4;
    rgb[j] = data[at + 3];
    rgb[j + 1] = data[at + 2];
    rgb[j + 2] = data[at + 1];
  }
  return rgb;
}
