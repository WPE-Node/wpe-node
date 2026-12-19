/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { decode_png, encode_png, nativeImage } from "../src/node/image.ts";

// Images ImageMagick wrote, and the pixels it reads from each (8-bit RGBA), the reference these are checked against.
const fixture = (name: string): string => new URL(`./fixtures/images/${name}`, import.meta.url).pathname;
const pixels = (name: string): Buffer => readFileSync(fixture(name));

function largest_difference(a: Buffer, b: Buffer): number {
  expect(a.length).toBe(b.length);
  let largest = 0;
  for (let i = 0; i < a.length; i++) largest = Math.max(largest, Math.abs(a[i] - b[i]));
  return largest;
}

// RGBA from Electron's BGRA bitmap.
const rgba = (bitmap: Buffer): Buffer => {
  const out = Buffer.from(bitmap);
  for (let i = 0; i < out.length; i += 4) [out[i], out[i + 2]] = [out[i + 2], out[i]];
  return out;
};

describe("reading images", () => {
  it.each(["rgba8", "rgb16", "palette", "gray2", "interlaced"])("reads %s PNGs as ImageMagick does", (name) => {
    const image = nativeImage.createFromPath(fixture(`${name}.png`));
    expect(image.isEmpty()).toBe(false);
    expect(image.getSize()).toEqual({ width: 7, height: 5 });
    expect(largest_difference(rgba(image.toBitmap()), pixels(`${name}.rgba`))).toBeLessThanOrEqual(1);
  });

  it("reads JPEGs, within what two decoders may differ by", () => {
    const image = nativeImage.createFromBuffer(readFileSync(fixture("photo.jpg")));
    expect(image.getSize()).toEqual({ width: 7, height: 5 });
    expect(largest_difference(rgba(image.toBitmap()), pixels("photo.rgba"))).toBeLessThanOrEqual(8);
  });

  it("is empty for what it cannot read, as Electron's is", () => {
    expect(nativeImage.createFromPath("/no/such/image.png").isEmpty()).toBe(true);
    expect(nativeImage.createFromBuffer(Buffer.from("not an image")).isEmpty()).toBe(true);
    expect(nativeImage.createFromDataURL("data:text/plain,hello").isEmpty()).toBe(true);
    expect(nativeImage.createEmpty().toPNG().length).toBe(0);
    expect(nativeImage.createEmpty().getSize()).toEqual({ width: 0, height: 0 });
  });

  it("keeps a file's own path, and writes a PNG for an image made in memory", () => {
    const from_file = nativeImage.createFromPath(fixture("rgba8.png"));
    expect(from_file.path).toBe(fixture("rgba8.png"));
    const written = from_file.crop({ x: 0, y: 0, width: 2, height: 2 }).path;
    expect(written).toMatch(/\.png$/);
    expect(nativeImage.createFromPath(written!).getSize()).toEqual({ width: 2, height: 2 });
    expect(nativeImage.createEmpty().path).toBeUndefined();
  });
});

describe("changing and writing images", () => {
  it("writes PNGs that read back to the same pixels", () => {
    const bitmap = { width: 3, height: 2, data: Buffer.from([...Array(24).keys()].map((i) => (i * 37) % 256)) };
    expect(decode_png(encode_png(bitmap))).toEqual(bitmap);
    const image = nativeImage.createFromPath(fixture("interlaced.png"));
    expect(nativeImage.createFromBuffer(image.toPNG()).toBitmap()).toEqual(image.toBitmap());
    expect(nativeImage.createFromDataURL(image.toDataURL()).toBitmap()).toEqual(image.toBitmap());
  });

  it("resizes keeping the shape when one side is given", () => {
    const image = nativeImage.createFromPath(fixture("rgba8.png"));
    expect(image.resize({ width: 14 }).getSize()).toEqual({ width: 14, height: 10 });
    expect(image.resize({ height: 2 }).getSize()).toEqual({ width: 3, height: 2 });
    expect(image.resize({ width: 3, height: 3 }).getSize()).toEqual({ width: 3, height: 3 });
    expect(image.resize().path).toBe(fixture("rgba8.png"));
    expect(nativeImage.createEmpty().resize({ width: 4 }).isEmpty()).toBe(true);
  });

  it("averages when shrinking, without colour from transparent pixels", () => {
    // Two pixels: opaque red and transparent green; halved, the colour is red at half alpha.
    const image = nativeImage.createFromBitmap(Buffer.from([0, 0, 255, 255, 0, 255, 0, 0]), { width: 2, height: 1 });
    expect([...rgba(image.resize({ width: 1, height: 1 }).toBitmap())]).toEqual([255, 0, 0, 128]);
    // Growing a flat image keeps it flat.
    const flat = nativeImage.createFromBitmap(Buffer.alloc(16, 200), { width: 2, height: 2 });
    expect(new Set(flat.resize({ width: 5 }).toBitmap())).toEqual(new Set([200]));
  });

  it("crops within the image", () => {
    const image = nativeImage.createFromPath(fixture("rgba8.png"));
    const cropped = image.crop({ x: 5, y: 3, width: 10, height: 10 });
    expect(cropped.getSize()).toEqual({ width: 2, height: 2 });
    expect(cropped.toBitmap().subarray(0, 4)).toEqual(image.toBitmap().subarray((3 * 7 + 5) * 4, (3 * 7 + 5) * 4 + 4));
    expect(image.crop({ x: 9, y: 0, width: 2, height: 2 }).isEmpty()).toBe(true);
  });

  it("writes JPEGs and answers the rest of Electron's questions", () => {
    const image = nativeImage.createFromPath(fixture("rgba8.png"));
    expect(nativeImage.createFromBuffer(image.toJPEG(90)).getSize()).toEqual({ width: 7, height: 5 });
    expect(image.getAspectRatio()).toBeCloseTo(1.4);
    expect(image.getScaleFactors()).toEqual([1]);
    image.setTemplateImage(true);
    expect(image.isTemplateImage()).toBe(true);
    expect(image.getBitmap()).toEqual(image.toBitmap());
    expect(nativeImage.createFromBuffer(image.toBitmap(), { width: 7, height: 5 }).toBitmap()).toEqual(image.toBitmap());
  });
});
