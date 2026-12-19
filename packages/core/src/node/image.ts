/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// nativeImage: PNG and JPEG images read, resized, cropped and written in the app's own process, as Electron's are. PNG
// is read and written here with Node's zlib; JPEG through jpeg-js. Pixels are kept as 8-bit RGBA, decoded only when
// something asks for them, so an icon handed on by its path is never read.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync, inflateSync } from "node:zlib";

import jpeg from "jpeg-js";

interface Bitmap {
  width: number;
  height: number;
  // RGBA, 4 bytes a pixel, rows top to bottom.
  data: Buffer;
}

export interface Size {
  width: number;
  height: number;
}

export interface Rectangle extends Size {
  x: number;
  y: number;
}

export interface ResizeOptions {
  width?: number;
  height?: number;
  quality?: string;
}

const empty: Bitmap = { width: 0, height: 0, data: Buffer.alloc(0) };

// ============================================================================
// PNG
// ============================================================================

const png_signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Adam7's passes: first column and row, then the steps between them.
const adam7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const;

const channels_of: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

// Undoes each row's filter in place; `rows` holds one filter byte before each row.
function unfilter(rows: Buffer, offset: number, height: number, stride: number, bpp: number): Buffer {
  const out = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = rows[offset + y * (stride + 1)];
    const source = offset + y * (stride + 1) + 1;
    const row = y * stride;
    const above = row - stride;
    for (let x = 0; x < stride; x++) {
      const left = x >= bpp ? out[row + x - bpp] : 0;
      const up = y > 0 ? out[above + x] : 0;
      const corner = y > 0 && x >= bpp ? out[above + x - bpp] : 0;
      const value = rows[source + x];
      let predicted = 0;
      if (filter === 1) predicted = left;
      else if (filter === 2) predicted = up;
      else if (filter === 3) predicted = (left + up) >> 1;
      else if (filter === 4) predicted = paeth(left, up, corner);
      else if (filter !== 0) throw new Error(`PNG row filter ${filter} is not one PNG defines`);
      out[row + x] = (value + predicted) & 0xff;
    }
  }
  return out;
}

function read_sample(row: Buffer, start: number, index: number, depth: number): number {
  if (depth === 8) return row[start + index];
  if (depth === 16) return row.readUInt16BE(start + index * 2);
  const bit = index * depth;
  const byte = row[start + (bit >> 3)];
  return (byte >> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
}

export function decode_png(file: Buffer): Bitmap {
  if (file.length < 8 || !file.subarray(0, 8).equals(png_signature)) throw new Error("Not a PNG");
  let width = 0;
  let height = 0;
  let depth = 0;
  let color = 0;
  let interlaced = false;
  let palette: Buffer | undefined;
  let transparency: Buffer | undefined;
  const data: Buffer[] = [];
  for (let at = 8; at + 8 <= file.length; ) {
    const length = file.readUInt32BE(at);
    const type = file.toString("latin1", at + 4, at + 8);
    const body = file.subarray(at + 8, at + 8 + length);
    at += 12 + length;
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      depth = body[8];
      color = body[9];
      interlaced = body[12] === 1;
    } else if (type === "PLTE") palette = body;
    else if (type === "tRNS") transparency = body;
    else if (type === "IDAT") data.push(body);
    else if (type === "IEND") break;
  }
  const channels = channels_of[color];
  if (!width || !height || !channels || ![1, 2, 4, 8, 16].includes(depth)) throw new Error("Unsupported PNG");
  if (color === 3 && !palette) throw new Error("PNG has no palette");

  const raw = inflateSync(Buffer.concat(data));
  const out = Buffer.alloc(width * height * 4);
  const bpp = Math.max(1, (channels * depth) >> 3);
  const scale = depth === 16 ? (v: number) => v >> 8 : depth === 8 ? (v: number) => v : (v: number) => Math.round((v * 255) / ((1 << depth) - 1));
  const transparent_gray = color === 0 && transparency && transparency.length >= 2 ? transparency.readUInt16BE(0) : -1;
  const transparent_rgb = color === 2 && transparency && transparency.length >= 6 ? [transparency.readUInt16BE(0), transparency.readUInt16BE(2), transparency.readUInt16BE(4)] : null;

  const passes = interlaced ? adam7 : ([[0, 0, 1, 1]] as const);
  let offset = 0;
  for (const [x0, y0, dx, dy] of passes) {
    const pass_width = Math.ceil((width - x0) / dx);
    const pass_height = Math.ceil((height - y0) / dy);
    if (pass_width <= 0 || pass_height <= 0) continue;
    const stride = Math.ceil((pass_width * channels * depth) / 8);
    const rows = unfilter(raw, offset, pass_height, stride, bpp);
    offset += pass_height * (stride + 1);
    for (let y = 0; y < pass_height; y++) {
      const start = y * stride;
      for (let x = 0; x < pass_width; x++) {
        const target = ((y0 + y * dy) * width + x0 + x * dx) * 4;
        const sample = (n: number) => read_sample(rows, start, x * channels + n, depth);
        let r: number, g: number, b: number;
        let a = 255;
        if (color === 3) {
          const index = sample(0);
          r = palette![index * 3] ?? 0;
          g = palette![index * 3 + 1] ?? 0;
          b = palette![index * 3 + 2] ?? 0;
          a = transparency && index < transparency.length ? transparency[index] : 255;
        } else if (color === 0 || color === 4) {
          const gray = sample(0);
          r = g = b = scale(gray);
          if (color === 4) a = scale(sample(1));
          else if (gray === transparent_gray) a = 0;
        } else {
          const [rs, gs, bs] = [sample(0), sample(1), sample(2)];
          r = scale(rs);
          g = scale(gs);
          b = scale(bs);
          if (color === 6) a = scale(sample(3));
          else if (transparent_rgb && rs === transparent_rgb[0] && gs === transparent_rgb[1] && bs === transparent_rgb[2]) a = 0;
        }
        out[target] = r;
        out[target + 1] = g;
        out[target + 2] = b;
        out[target + 3] = a;
      }
    }
  }
  return { width, height, data: out };
}

function chunk(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
  return Buffer.concat([head, body, crc]);
}

// RGBA, each row with the filter that leaves the smallest sum of differences, the usual guess at what deflates best.
export function encode_png(bitmap: Bitmap): Buffer {
  const { width, height, data } = bitmap;
  const stride = width * 4;
  const rows = Buffer.alloc(height * (stride + 1));
  const candidate = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    let best = Infinity;
    for (let filter = 0; filter <= 4; filter++) {
      let sum = 0;
      for (let x = 0; x < stride; x++) {
        const left = x >= 4 ? data[row + x - 4] : 0;
        const up = y > 0 ? data[row - stride + x] : 0;
        const corner = y > 0 && x >= 4 ? data[row - stride + x - 4] : 0;
        const predicted = filter === 1 ? left : filter === 2 ? up : filter === 3 ? (left + up) >> 1 : filter === 4 ? paeth(left, up, corner) : 0;
        const value = (data[row + x] - predicted) & 0xff;
        candidate[x] = value;
        sum += value < 128 ? value : 256 - value;
      }
      if (sum < best) {
        best = sum;
        rows[y * (stride + 1)] = filter;
        candidate.copy(rows, y * (stride + 1) + 1);
      }
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([png_signature, chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

// ============================================================================
// Decoding any of them
// ============================================================================

function decode(file: Buffer): Bitmap {
  if (file.length >= 8 && file.subarray(0, 8).equals(png_signature)) return decode_png(file);
  if (file.length >= 3 && file[0] === 0xff && file[1] === 0xd8 && file[2] === 0xff) {
    const image = jpeg.decode(file, { formatAsRGBA: true, maxMemoryUsageInMB: 1024 });
    return { width: image.width, height: image.height, data: Buffer.from(image.data.buffer, image.data.byteOffset, image.data.length) };
  }
  throw new Error("Not a PNG or JPEG image");
}

// ============================================================================
// Resizing
// ============================================================================

// For each target pixel along one axis, the source pixels it takes and their weights: the area each covers when
// shrinking, a straight line between the two nearest when growing.
function axis_weights(source: number, target: number): { first: number; weights: number[] }[] {
  const out: { first: number; weights: number[] }[] = [];
  const scale = source / target;
  for (let i = 0; i < target; i++) {
    if (scale >= 1) {
      const start = i * scale;
      const end = start + scale;
      const first = Math.floor(start);
      const weights: number[] = [];
      for (let j = first; j < Math.min(source, Math.ceil(end)); j++) weights.push((Math.min(end, j + 1) - Math.max(start, j)) / scale);
      out.push({ first, weights });
    } else {
      const center = Math.max(0, (i + 0.5) * scale - 0.5);
      const first = Math.min(Math.floor(center), source - 1);
      const fraction = center - first;
      out.push(first + 1 < source ? { first, weights: [1 - fraction, fraction] } : { first, weights: [1] });
    }
  }
  return out;
}

// Weighs colors by their alpha, so transparent pixels lend no color to their neighbours.
function resample(bitmap: Bitmap, width: number, height: number): Bitmap {
  const { width: sw, height: sh, data } = bitmap;
  const premultiplied = new Float64Array(sw * sh * 4);
  for (let i = 0; i < sw * sh; i++) {
    const a = data[i * 4 + 3] / 255;
    premultiplied[i * 4] = data[i * 4] * a;
    premultiplied[i * 4 + 1] = data[i * 4 + 1] * a;
    premultiplied[i * 4 + 2] = data[i * 4 + 2] * a;
    premultiplied[i * 4 + 3] = data[i * 4 + 3];
  }
  const across = axis_weights(sw, width);
  const down = axis_weights(sh, height);
  const wide = new Float64Array(width * sh * 4);
  for (let y = 0; y < sh; y++)
    for (let x = 0; x < width; x++) {
      const { first, weights } = across[x];
      for (let c = 0; c < 4; c++) {
        let sum = 0;
        for (let k = 0; k < weights.length; k++) sum += premultiplied[(y * sw + first + k) * 4 + c] * weights[k];
        wide[(y * width + x) * 4 + c] = sum;
      }
    }
  const out = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    const { first, weights } = down[y];
    for (let x = 0; x < width; x++) {
      const pixel = [0, 0, 0, 0];
      for (let c = 0; c < 4; c++)
        for (let k = 0; k < weights.length; k++) pixel[c] += wide[((first + k) * width + x) * 4 + c] * weights[k];
      const a = pixel[3];
      const target = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) out[target + c] = a > 0 ? Math.min(255, Math.round((pixel[c] * 255) / a)) : 0;
      out[target + 3] = Math.min(255, Math.round(a));
    }
  }
  return { width, height, data: out };
}

// ============================================================================
// NativeImage
// ============================================================================

let temporary_directory: string | undefined;

// A PNG file of the image for those that take a path (a tray item, a window icon), named by its content so the same
// image is written once.
function written(png: Buffer): string {
  temporary_directory ??= join(tmpdir(), `wpe-node-images-${process.getuid?.() ?? "user"}`);
  mkdirSync(temporary_directory, { recursive: true, mode: 0o700 });
  const file = join(temporary_directory, `${createHash("sha256").update(png).digest("hex").slice(0, 32)}.png`);
  writeFileSync(file, png, { mode: 0o600 });
  return file;
}

export class NativeImage {
  #source_path: string | undefined;
  #file: Buffer | undefined;
  #bitmap: Bitmap | undefined;
  #written: string | undefined;
  #template = false;

  // Made by nativeImage's functions: from a file, from encoded bytes or from pixels.
  constructor(source?: { path?: string; file?: Buffer; bitmap?: Bitmap }) {
    this.#source_path = source?.path;
    this.#file = source?.file;
    this.#bitmap = source?.bitmap;
  }

  #pixels(): Bitmap {
    if (this.#bitmap) return this.#bitmap;
    try {
      const file = this.#file ?? (this.#source_path ? readFileSync(this.#source_path) : undefined);
      this.#bitmap = file?.length ? decode(file) : empty;
    } catch {
      this.#bitmap = empty;
    }
    return this.#bitmap;
  }

  // A file holding the image: the one it was read from, or a PNG written for it.
  get path(): string | undefined {
    if (this.#source_path) return this.#source_path;
    if (this.isEmpty()) return undefined;
    this.#written ??= written(this.toPNG());
    return this.#written;
  }

  isEmpty(): boolean {
    return this.#pixels().width === 0;
  }

  getSize(): Size {
    const { width, height } = this.#pixels();
    return { width, height };
  }

  getAspectRatio(): number {
    const { width, height } = this.#pixels();
    return height ? width / height : 1;
  }

  getScaleFactors(): number[] {
    return [1];
  }

  resize(options: ResizeOptions = {}): NativeImage {
    const bitmap = this.#pixels();
    if (bitmap.width === 0) return new NativeImage();
    const ratio = bitmap.width / bitmap.height;
    const width = Math.max(1, Math.round(options.width ?? (options.height !== undefined ? options.height * ratio : bitmap.width)));
    const height = Math.max(1, Math.round(options.height ?? (options.width !== undefined ? options.width / ratio : bitmap.height)));
    if (width === bitmap.width && height === bitmap.height) return new NativeImage({ path: this.#source_path, file: this.#file, bitmap });
    return new NativeImage({ bitmap: resample(bitmap, width, height) });
  }

  crop(rect: Rectangle): NativeImage {
    const bitmap = this.#pixels();
    const x = Math.max(0, Math.round(rect.x));
    const y = Math.max(0, Math.round(rect.y));
    const width = Math.min(bitmap.width - x, Math.round(rect.width));
    const height = Math.min(bitmap.height - y, Math.round(rect.height));
    if (width <= 0 || height <= 0) return new NativeImage();
    const data = Buffer.alloc(width * height * 4);
    for (let row = 0; row < height; row++) bitmap.data.copy(data, row * width * 4, ((y + row) * bitmap.width + x) * 4, ((y + row) * bitmap.width + x + width) * 4);
    return new NativeImage({ bitmap: { width, height, data } });
  }

  toPNG(): Buffer {
    if (this.#file && this.#file.subarray(0, 8).equals(png_signature) && !this.isEmpty()) return Buffer.from(this.#file);
    if (this.#source_path && !this.#file && !this.isEmpty()) {
      try {
        const file = readFileSync(this.#source_path);
        if (file.subarray(0, 8).equals(png_signature)) return file;
      } catch {
        // Read already, so only a file changed since lands here; the pixels decoded earlier serve.
      }
    }
    const bitmap = this.#pixels();
    return bitmap.width ? encode_png(bitmap) : Buffer.alloc(0);
  }

  toJPEG(quality: number): Buffer {
    const bitmap = this.#pixels();
    return bitmap.width ? Buffer.from(jpeg.encode(bitmap, quality).data) : Buffer.alloc(0);
  }

  // Electron's raw pixels on Linux: BGRA.
  toBitmap(): Buffer {
    const { data } = this.#pixels();
    const out = Buffer.from(data);
    for (let i = 0; i < out.length; i += 4) [out[i], out[i + 2]] = [out[i + 2], out[i]];
    return out;
  }

  getBitmap(): Buffer {
    return this.toBitmap();
  }

  toDataURL(): string {
    return `data:image/png;base64,${this.toPNG().toString("base64")}`;
  }

  // Images for other scale factors; one scale is all a WPE window draws.
  addRepresentation(): void {}

  setTemplateImage(template: boolean): void {
    this.#template = template;
  }

  isTemplateImage(): boolean {
    return this.#template;
  }
}

function from_bitmap(buffer: Buffer, options: { width: number; height: number }): NativeImage {
  const { width, height } = options;
  if (!width || !height || buffer.length < width * height * 4) return new NativeImage();
  const data = Buffer.from(buffer.subarray(0, width * height * 4));
  for (let i = 0; i < data.length; i += 4) [data[i], data[i + 2]] = [data[i + 2], data[i]];
  return new NativeImage({ bitmap: { width, height, data } });
}

export const nativeImage = {
  createFromPath: (path: string): NativeImage => new NativeImage({ path }),
  createEmpty: (): NativeImage => new NativeImage(),
  createFromBuffer: (buffer: Buffer, options?: { width?: number; height?: number }): NativeImage => {
    // Raw pixels, when the bytes are neither a PNG nor a JPEG and the size is given.
    const is_encoded = buffer.subarray(0, 8).equals(png_signature) || (buffer[0] === 0xff && buffer[1] === 0xd8);
    if (!is_encoded && options?.width && options.height) return from_bitmap(buffer, { width: options.width, height: options.height });
    return new NativeImage({ file: Buffer.from(buffer) });
  },
  createFromBitmap: from_bitmap,
  createFromDataURL: (url: string): NativeImage => {
    const match = /^data:image\/[\w.+-]+(;[^,]*)?,(.*)$/s.exec(url);
    if (!match) return new NativeImage();
    const base64 = match[1]?.includes(";base64") ?? false;
    return new NativeImage({ file: base64 ? Buffer.from(match[2], "base64") : Buffer.from(decodeURIComponent(match[2]), "latin1") });
  },
};
