import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Mp4Muxer } from '../src/page/mp4.js';

interface Box {
  type: string;
  /** Offset of the box in the file. */
  start: number;
  body: Uint8Array;
  /** Offset of the body in the file. */
  bodyStart: number;
}

function readBoxes(file: Uint8Array, start: number, end: number): Box[] {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const boxes: Box[] = [];
  let p = start;
  while (p < end) {
    const size = view.getUint32(p);
    assert.ok(size >= 8 && p + size <= end, `box at ${p} has a bad size ${size}`);
    boxes.push({
      type: String.fromCharCode(...file.subarray(p + 4, p + 8)),
      start: p,
      body: file.subarray(p + 8, p + size),
      bodyStart: p + 8,
    });
    p += size;
  }
  assert.equal(p, end);
  return boxes;
}

/** Follows a path of box types down from the top of the file. */
function find(file: Uint8Array, ...path: string[]): Box {
  let boxes = readBoxes(file, 0, file.length);
  let found: Box | undefined;
  for (const type of path) {
    found = boxes.find((each) => each.type === type);
    assert.ok(found, `no ${type} box`);
    boxes = type === path[path.length - 1] ? [] : readBoxes(file, found.bodyStart, found.bodyStart + found.body.length);
  }
  return found!;
}

function children(file: Uint8Array, ...path: string[]): string[] {
  const parent = find(file, ...path);
  return readBoxes(file, parent.bodyStart, parent.bodyStart + parent.body.length).map((each) => each.type);
}

/** The 32-bit numbers of a table box, after its version/flags word. */
function numbers(box: Box): number[] {
  const view = new DataView(box.body.buffer, box.body.byteOffset, box.body.byteLength);
  const out: number[] = [];
  for (let p = 4; p + 4 <= box.body.length; p += 4) out.push(view.getUint32(p));
  return out;
}

const AVCC = Uint8Array.from([1, 0x64, 0, 0x28, 0xff, 0xe1, 0, 4, 0x67, 0x64, 0, 0x28, 1, 0, 2, 0x68, 0xee]);
const STBL = ['moov', 'trak', 'mdia', 'minf', 'stbl'] as const;
const FRAME_US = 1_000_000 / 30;

function sample(index: number, length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => (index * 31 + i) & 0xff);
}

function build(count: number, keyEvery: number): { file: Uint8Array; samples: Uint8Array[] } {
  const muxer = new Mp4Muxer({ width: 1080, height: 1080, avcC: AVCC });
  const samples: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
    const data = sample(i, 20 + (i % 7) * 5);
    samples.push(data);
    muxer.addSample(data, Math.round(i * FRAME_US), FRAME_US, i % keyEvery === 0);
  }
  assert.equal(muxer.sampleCount, count);
  return { file: muxer.finish(), samples };
}

test('MP4: the index comes before the video data', () => {
  const { file } = build(3, 60);
  assert.deepEqual(
    readBoxes(file, 0, file.length).map((each) => each.type),
    ['ftyp', 'moov', 'mdat'],
  );
  assert.equal(String.fromCharCode(...find(file, 'ftyp').body.subarray(0, 4)), 'isom');
  assert.deepEqual(children(file, 'moov'), ['mvhd', 'trak']);
  assert.deepEqual(children(file, ...STBL), ['stsd', 'stts', 'stss', 'stsc', 'stsz', 'stco']);
});

test('MP4: every chunk offset points at its frames', () => {
  const { file, samples } = build(65, 60);
  const mdat = find(file, 'mdat');
  const expected = samples.flatMap((each) => [...each]);
  assert.deepEqual([...mdat.body], expected);

  const [sampleSize, sampleCount, ...sizes] = numbers(find(file, ...STBL, 'stsz'));
  assert.equal(sampleSize, 0);
  assert.equal(sampleCount, 65);
  assert.deepEqual(
    sizes,
    samples.map((each) => each.length),
  );

  // 65 frames: two chunks of 30 and one of 5.
  const [runCount, ...runs] = numbers(find(file, ...STBL, 'stsc'));
  assert.equal(runCount, 2);
  assert.deepEqual(runs, [1, 30, 1, 3, 5, 1]);
  const [chunkCount, ...offsets] = numbers(find(file, ...STBL, 'stco'));
  assert.equal(chunkCount, 3);
  for (const [chunk, offset] of offsets.entries()) {
    const first = samples[chunk * 30]!;
    assert.deepEqual([...file.subarray(offset, offset + first.length)], [...first], `chunk ${chunk + 1}`);
  }
  assert.equal(offsets[0], mdat.bodyStart);
});

test('MP4: timing and key frames', () => {
  const { file } = build(65, 60);
  // 30 frames a second on a 90,000-tick clock is 3,000 ticks a frame.
  assert.deepEqual(numbers(find(file, ...STBL, 'stts')), [1, 65, 3000]);
  assert.deepEqual(numbers(find(file, ...STBL, 'stss')), [2, 1, 61]);
  const mvhd = numbers(find(file, 'moov', 'mvhd'));
  assert.equal(mvhd[2], 90_000);
  assert.equal(mvhd[3], 65 * 3000);
  const mdhd = numbers(find(file, 'moov', 'trak', 'mdia', 'mdhd'));
  assert.equal(mdhd[2], 90_000);
  assert.equal(mdhd[3], 65 * 3000);
});

test('MP4: frames of different lengths get their own timing runs', () => {
  const muxer = new Mp4Muxer({ width: 2, height: 2, avcC: AVCC, timescale: 1000 });
  muxer.addSample(sample(0, 8), 0, 100_000, true);
  muxer.addSample(sample(1, 8), 100_000, 100_000, false);
  muxer.addSample(sample(2, 8), 200_000, 100_000, false);
  muxer.addSample(sample(3, 8), 500_000, 250_000, false);
  const file = muxer.finish();
  // Two frames of 100 ms, one of 300 ms (until the next frame), and the last one of 250 ms.
  assert.deepEqual(numbers(find(file, ...STBL, 'stts')), [3, 2, 100, 1, 300, 1, 250]);
});

test('MP4: when every frame is a key frame the key frame table is left out', () => {
  const { file } = build(4, 1);
  assert.deepEqual(children(file, ...STBL), ['stsd', 'stts', 'stsc', 'stsz', 'stco']);
  assert.deepEqual(numbers(find(file, ...STBL, 'stsc')), [1, 1, 4, 1]);
});

test('MP4: the picture size and the decoder settings are stored', () => {
  const { file } = build(2, 60);
  const stsd = find(file, ...STBL, 'stsd');
  const avc1 = readBoxes(file, stsd.bodyStart + 8, stsd.bodyStart + stsd.body.length)[0]!;
  assert.equal(avc1.type, 'avc1');
  const view = new DataView(avc1.body.buffer, avc1.body.byteOffset, avc1.body.byteLength);
  assert.equal(view.getUint16(24), 1080);
  assert.equal(view.getUint16(26), 1080);
  const avcC = readBoxes(file, avc1.bodyStart + 78, avc1.bodyStart + avc1.body.length)[0]!;
  assert.equal(avcC.type, 'avcC');
  assert.deepEqual([...avcC.body], [...AVCC]);
});

test('MP4: refuses bad input', () => {
  assert.throws(() => new Mp4Muxer({ width: 1079, height: 1080, avcC: AVCC }), /even/);
  assert.throws(() => new Mp4Muxer({ width: 1080, height: 1080, avcC: new Uint8Array(2) }), /configuration/);
  const muxer = new Mp4Muxer({ width: 1080, height: 1080, avcC: AVCC });
  assert.throws(() => muxer.finish(), /no video frames/);
  assert.throws(() => muxer.addSample(sample(0, 4), 0, FRAME_US, false), /key frame/);
  muxer.addSample(sample(0, 4), 0, FRAME_US, true);
  assert.throws(() => muxer.addSample(sample(1, 4), 0, FRAME_US, false), /order/);
});
