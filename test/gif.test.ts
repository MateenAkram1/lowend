import assert from 'node:assert/strict';
import { test } from 'node:test';

import { GifEncoder } from '../src/page/gif.js';

interface DecodedGif {
  width: number;
  height: number;
  loops: boolean;
  /** Every frame as the whole picture after it was drawn. */
  frames: { delayCs: number; rgba: Uint8Array; rect: [number, number, number, number] }[];
}

/** Textbook GIF LZW decoding, written separately from the encoder so that it can check it. */
function lzwDecode(data: Uint8Array, minCodeSize: number, pixelCount: number): Uint8Array {
  const clearCode = 1 << minCodeSize;
  const endCode = clearCode + 1;
  const prefix = new Uint16Array(4096);
  const suffix = new Uint8Array(4096);
  for (let i = 0; i < clearCode; i++) suffix[i] = i;
  const stack = new Uint8Array(4097);
  const out = new Uint8Array(pixelCount);
  let codeSize = minCodeSize + 1;
  let nextCode = endCode + 1;
  let previous = -1;
  let firstByte = 0;
  let bits = 0;
  let bitCount = 0;
  let position = 0;
  let written = 0;
  let ended = false;
  for (;;) {
    while (bitCount < codeSize && position < data.length) {
      bits |= data[position++]! << bitCount;
      bitCount += 8;
    }
    if (bitCount < codeSize) break;
    let code = bits & ((1 << codeSize) - 1);
    bits >>>= codeSize;
    bitCount -= codeSize;
    if (code === clearCode) {
      codeSize = minCodeSize + 1;
      nextCode = endCode + 1;
      previous = -1;
      continue;
    }
    if (code === endCode) {
      ended = true;
      break;
    }
    if (previous === -1) {
      assert.ok(code < clearCode, 'the first code after a clear must be a plain pixel');
      out[written++] = code;
      previous = code;
      firstByte = code;
      continue;
    }
    const incoming = code;
    let top = 0;
    if (code >= nextCode) {
      assert.equal(code, nextCode, 'a code beyond the end of the table');
      stack[top++] = firstByte;
      code = previous;
    }
    while (code >= clearCode) {
      stack[top++] = suffix[code]!;
      code = prefix[code]!;
    }
    firstByte = code;
    stack[top++] = firstByte;
    if (nextCode < 4096) {
      prefix[nextCode] = previous;
      suffix[nextCode] = firstByte;
      nextCode++;
      if (nextCode === 1 << codeSize && codeSize < 12) codeSize++;
    }
    previous = incoming;
    while (top > 0) out[written++] = stack[--top]!;
  }
  assert.ok(ended, 'the image data must end with the end code');
  assert.equal(written, pixelCount, 'the image data must hold exactly one index per pixel');
  return out;
}

function decodeGif(bytes: Uint8Array): DecodedGif {
  let p = 0;
  const u16 = (): number => {
    const value = bytes[p]! | (bytes[p + 1]! << 8);
    p += 2;
    return value;
  };
  assert.equal(String.fromCharCode(...bytes.subarray(0, 6)), 'GIF89a');
  p = 6;
  const width = u16();
  const height = u16();
  const screenFlags = bytes[p++]!;
  p += 2;
  let globalTable: Uint8Array | null = null;
  if (screenFlags & 0x80) {
    const size = 3 * (1 << ((screenFlags & 7) + 1));
    globalTable = bytes.subarray(p, p + size);
    p += size;
  }

  const canvas = new Uint8Array(width * height * 4);
  const frames: DecodedGif['frames'] = [];
  let loops = false;
  let delayCs = 0;
  let transparent = -1;
  for (;;) {
    const kind = bytes[p++]!;
    if (kind === 0x3b) break;
    if (kind === 0x21) {
      const label = bytes[p++]!;
      if (label === 0xf9) {
        assert.equal(bytes[p], 4);
        const flags = bytes[p + 1]!;
        delayCs = bytes[p + 2]! | (bytes[p + 3]! << 8);
        transparent = flags & 1 ? bytes[p + 4]! : -1;
        assert.equal((flags >> 2) & 7, 1, 'frames must stay in place for the next one to build on');
        p += 5;
        assert.equal(bytes[p++], 0);
        continue;
      }
      if (label === 0xff) {
        const name = String.fromCharCode(...bytes.subarray(p + 1, p + 1 + bytes[p]!));
        if (name === 'NETSCAPE2.0') loops = true;
      }
      for (;;) {
        const size = bytes[p++]!;
        if (size === 0) break;
        p += size;
      }
      continue;
    }
    assert.equal(kind, 0x2c, `unexpected block 0x${kind.toString(16)} at ${p - 1}`);
    const x = u16();
    const y = u16();
    const w = u16();
    const h = u16();
    const flags = bytes[p++]!;
    assert.equal(flags & 0x40, 0, 'not interlaced');
    let table = globalTable;
    if (flags & 0x80) {
      const size = 3 * (1 << ((flags & 7) + 1));
      table = bytes.subarray(p, p + size);
      p += size;
    }
    assert.ok(table, 'a frame needs a colour table');
    assert.ok(x + w <= width && y + h <= height, 'the frame must fit on the screen');
    const minCodeSize = bytes[p++]!;
    const chunks: number[] = [];
    for (;;) {
      const size = bytes[p++]!;
      if (size === 0) break;
      for (let i = 0; i < size; i++) chunks.push(bytes[p + i]!);
      p += size;
    }
    const indices = lzwDecode(Uint8Array.from(chunks), minCodeSize, w * h);
    for (let i = 0; i < indices.length; i++) {
      const index = indices[i]!;
      if (index === transparent) continue;
      assert.ok(index * 3 + 2 < table.length, 'a colour index beyond the table');
      const q = ((y + Math.floor(i / w)) * width + x + (i % w)) * 4;
      canvas[q] = table[index * 3]!;
      canvas[q + 1] = table[index * 3 + 1]!;
      canvas[q + 2] = table[index * 3 + 2]!;
      canvas[q + 3] = 255;
    }
    frames.push({ delayCs, rgba: canvas.slice(), rect: [x, y, w, h] });
  }
  assert.equal(p, bytes.length, 'nothing after the trailer');
  return { width, height, loops, frames };
}

function solid(width: number, height: number, color: [number, number, number]): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) rgba.set([...color, 255], i * 4);
  return rgba;
}

function fillRect(rgba: Uint8Array, width: number, x: number, y: number, w: number, h: number, color: [number, number, number]): void {
  for (let row = y; row < y + h; row++) {
    for (let col = x; col < x + w; col++) rgba.set([...color, 255], (row * width + col) * 4);
  }
}

/** A small repeatable random number generator. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

test('GIF: one small frame comes back exactly', () => {
  const rgba = solid(4, 4, [255, 255, 255]);
  fillRect(rgba, 4, 1, 1, 2, 2, [200, 16, 48]);
  const gif = new GifEncoder(4, 4);
  gif.addFrame(rgba, 10);
  const decoded = decodeGif(gif.finish());
  assert.equal(decoded.width, 4);
  assert.equal(decoded.height, 4);
  assert.equal(decoded.loops, true);
  assert.equal(decoded.frames.length, 1);
  assert.equal(decoded.frames[0]!.delayCs, 10);
  assert.deepEqual(decoded.frames[0]!.rgba, rgba);
});

test('GIF: a single pixel', () => {
  const gif = new GifEncoder(1, 1);
  gif.addFrame(Uint8Array.from([12, 100, 220, 255]), 5);
  const decoded = decodeGif(gif.finish());
  assert.deepEqual([...decoded.frames[0]!.rgba], [12, 100, 220, 255]);
});

test('GIF: noisy frames survive the code table filling up and starting over', () => {
  const width = 120;
  const height = 100;
  const next = random(7);
  // 200 colours that each sit alone in their bucket, so the palette can hold them exactly.
  const colors: [number, number, number][] = Array.from({ length: 200 }, (_, i) => [
    (i % 8) * 32 + 4,
    (Math.floor(i / 8) % 8) * 32 + 12,
    Math.floor(i / 64) * 64 + 20,
  ]);
  const noise = (): Uint8Array => {
    const rgba = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i++) rgba.set([...colors[Math.floor(next() * colors.length)]!, 255], i * 4);
    return rgba;
  };
  const first = noise();
  const second = noise();
  const gif = new GifEncoder(width, height);
  gif.addFrame(first, 10);
  gif.addFrame(second, 10);
  const bytes = gif.finish();
  // 12,000 random pixels need far more than the 4,096 codes one table holds.
  const decoded = decodeGif(bytes);
  assert.equal(decoded.frames.length, 2);
  assert.deepEqual(decoded.frames[0]!.rgba, first);
  assert.deepEqual(decoded.frames[1]!.rgba, second);
});

test('GIF: later frames store only the rectangle that changed', () => {
  const width = 64;
  const height = 48;
  const first = solid(width, height, [16, 24, 32]);
  const second = first.slice();
  fillRect(second, width, 10, 20, 8, 4, [248, 200, 8]);
  const gif = new GifEncoder(width, height);
  gif.addFrame(first, 10);
  gif.addFrame(second, 20);
  const decoded = decodeGif(gif.finish());
  assert.equal(decoded.frames.length, 2);
  assert.deepEqual(decoded.frames[1]!.rect, [10, 20, 8, 4]);
  assert.deepEqual(decoded.frames[1]!.rgba, second);
  assert.equal(decoded.frames[1]!.delayCs, 20);
});

test('GIF: a frame that changes nothing only lengthens the one before', () => {
  const frame = solid(8, 8, [0, 128, 255]);
  const changed = solid(8, 8, [255, 128, 0]);
  const gif = new GifEncoder(8, 8);
  gif.addFrame(frame, 10);
  gif.addFrame(frame, 10);
  gif.addFrame(frame, 15);
  gif.addFrame(changed, 10);
  gif.addFrame(changed, 30);
  assert.equal(gif.frames, 2);
  const decoded = decodeGif(gif.finish());
  assert.deepEqual(
    decoded.frames.map((each) => each.delayCs),
    [35, 40],
  );
  assert.deepEqual(decoded.frames[1]!.rgba, changed);
});

test('GIF: pixels that did not change inside the rectangle stay as they were', () => {
  const width = 16;
  const height = 16;
  const first = solid(width, height, [40, 40, 40]);
  fillRect(first, width, 4, 4, 8, 8, [8, 200, 120]);
  const second = first.slice();
  // Two opposite corners change; everything between them is inside the rectangle but unchanged.
  fillRect(second, width, 0, 0, 1, 1, [255, 0, 0]);
  fillRect(second, width, 15, 15, 1, 1, [0, 0, 255]);
  const gif = new GifEncoder(width, height);
  gif.addFrame(first, 10);
  gif.addFrame(second, 10);
  const decoded = decodeGif(gif.finish());
  assert.deepEqual(decoded.frames[1]!.rect, [0, 0, 16, 16]);
  assert.deepEqual(decoded.frames[1]!.rgba, second);
});

test('GIF: more colours than a palette holds are approximated closely', () => {
  const width = 128;
  const height = 128;
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) rgba.set([x * 2, y * 2, (x + y) & 255, 255], (y * width + x) * 4);
  }
  const gif = new GifEncoder(width, height);
  gif.addFrame(rgba, 10);
  const decoded = decodeGif(gif.finish()).frames[0]!.rgba;
  let error = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    error += Math.abs(rgba[i]! - decoded[i]!) + Math.abs(rgba[i + 1]! - decoded[i + 1]!) + Math.abs(rgba[i + 2]! - decoded[i + 2]!);
  }
  const perChannel = error / (width * height * 3);
  assert.ok(perChannel < 12, `average error per channel was ${perChannel.toFixed(1)}`);
});

test('GIF: refuses bad input', () => {
  assert.throws(() => new GifEncoder(0, 10));
  const gif = new GifEncoder(2, 2);
  assert.throws(() => gif.addFrame(new Uint8Array(3), 10), /size/);
  assert.throws(() => gif.finish(), /at least one frame/);
});
