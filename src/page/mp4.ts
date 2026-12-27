/**
 * Writes H.264 video into an MP4 file (ISO base media file format), with the
 * index before the video data so that the file can start playing while it downloads.
 *
 * No dependencies and nothing browser-specific: this module runs in the page
 * that composes the video and in Node for the tests.
 */

export interface Mp4Options {
  width: number;
  height: number;
  /** The AVCDecoderConfigurationRecord: what WebCodecs returns as `decoderConfig.description`. */
  avcC: Uint8Array;
  /** Ticks per second for timestamps. */
  timescale?: number;
}

interface Sample {
  data: Uint8Array;
  /** Start time, in ticks. */
  time: number;
  key: boolean;
}

const SAMPLES_PER_CHUNK = 30;

function concat(parts: readonly Uint8Array[]): Uint8Array {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function u16(value: number): Uint8Array {
  return new Uint8Array([(value >>> 8) & 0xff, value & 0xff]);
}

function u32(value: number): Uint8Array {
  return new Uint8Array([(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]);
}

function u32s(values: readonly number[]): Uint8Array {
  const out = new Uint8Array(values.length * 4);
  const view = new DataView(out.buffer);
  values.forEach((value, i) => view.setUint32(i * 4, value));
  return out;
}

function ascii(text: string): Uint8Array {
  return Uint8Array.from(text, (char) => char.charCodeAt(0));
}

function zeros(count: number): Uint8Array {
  return new Uint8Array(count);
}

function box(type: string, ...payload: Uint8Array[]): Uint8Array {
  const body = concat(payload);
  return concat([u32(body.length + 8), ascii(type), body]);
}

function fullBox(type: string, version: number, flags: number, ...payload: Uint8Array[]): Uint8Array {
  return box(type, u32(((version & 0xff) << 24) | (flags & 0xffffff)), ...payload);
}

/** The identity transformation matrix that the format asks for in two places. */
const MATRIX = u32s([0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000]);

export class Mp4Muxer {
  private readonly options: Required<Mp4Options>;
  private readonly samples: Sample[] = [];
  private lastDuration = 0;

  constructor(options: Mp4Options) {
    if (options.width % 2 !== 0 || options.height % 2 !== 0) throw new Error('H.264 needs an even width and height');
    if (options.avcC.length < 7) throw new Error('missing H.264 decoder configuration');
    this.options = { timescale: 90_000, ...options };
  }

  /**
   * Adds one encoded frame, in presentation order.
   * `data` is length-prefixed NAL units (WebCodecs' "avc" format), not Annex B.
   */
  addSample(data: Uint8Array, timestampUs: number, durationUs: number, isKey: boolean): void {
    const time = Math.round((timestampUs * this.options.timescale) / 1_000_000);
    const previous = this.samples[this.samples.length - 1];
    if (!previous && !isKey) throw new Error('the first frame of a video must be a key frame');
    if (previous && time <= previous.time) throw new Error('video frames must be added in order of time');
    this.samples.push({ data, time, key: isKey });
    this.lastDuration = Math.max(1, Math.round((durationUs * this.options.timescale) / 1_000_000));
  }

  get sampleCount(): number {
    return this.samples.length;
  }

  finish(): Uint8Array {
    const samples = this.samples;
    if (samples.length === 0) throw new Error('no video frames were encoded');
    const { width, height, timescale, avcC } = this.options;

    const durations = samples.map((sample, i) => (i + 1 < samples.length ? samples[i + 1]!.time - sample.time : this.lastDuration));
    const totalDuration = durations.reduce((total, duration) => total + duration, 0);

    // Time to sample: runs of frames that last equally long.
    const runs: number[] = [];
    let runCount = 0;
    for (let i = 0; i < durations.length; i++) {
      runCount++;
      if (i + 1 === durations.length || durations[i + 1] !== durations[i]) {
        runs.push(runCount, durations[i]!);
        runCount = 0;
      }
    }
    const stts = fullBox('stts', 0, 0, u32(runs.length / 2), u32s(runs));

    // Sync samples: the frames a player can seek to.
    const keyNumbers = samples.flatMap((sample, i) => (sample.key ? [i + 1] : []));
    const stss = keyNumbers.length === samples.length ? zeros(0) : fullBox('stss', 0, 0, u32(keyNumbers.length), u32s(keyNumbers));

    // Samples are stored in chunks of SAMPLES_PER_CHUNK; the last chunk may be shorter.
    const chunkCount = Math.ceil(samples.length / SAMPLES_PER_CHUNK);
    const remainder = samples.length % SAMPLES_PER_CHUNK;
    const chunkRuns: number[] = [];
    if (chunkCount > 1 || remainder === 0) chunkRuns.push(1, SAMPLES_PER_CHUNK, 1);
    if (remainder !== 0) chunkRuns.push(chunkCount, remainder, 1);
    const stsc = fullBox('stsc', 0, 0, u32(chunkRuns.length / 3), u32s(chunkRuns));

    const stsz = fullBox('stsz', 0, 0, u32(0), u32(samples.length), u32s(samples.map((sample) => sample.data.length)));

    const chunkStarts: number[] = [];
    let position = 0;
    samples.forEach((sample, i) => {
      if (i % SAMPLES_PER_CHUNK === 0) chunkStarts.push(position);
      position += sample.data.length;
    });
    const mediaBytes = position;

    const compressorName = zeros(32);
    const avc1 = box(
      'avc1',
      zeros(6),
      u16(1), // data reference index
      zeros(16),
      u16(width),
      u16(height),
      u32(0x00480000), // 72 dpi
      u32(0x00480000),
      zeros(4),
      u16(1), // frames per sample
      compressorName,
      u16(0x0018), // colour depth
      u16(0xffff),
      box('avcC', avcC),
    );
    const stsd = fullBox('stsd', 0, 0, u32(1), avc1);

    const buildMoov = (mediaStart: number): Uint8Array => {
      const stco = fullBox('stco', 0, 0, u32(chunkStarts.length), u32s(chunkStarts.map((start) => mediaStart + start)));
      const stbl = box('stbl', stsd, stts, stss, stsc, stsz, stco);
      const dinf = box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1)));
      const minf = box('minf', fullBox('vmhd', 0, 1, zeros(8)), dinf, stbl);
      const hdlr = fullBox('hdlr', 0, 0, zeros(4), ascii('vide'), zeros(12), ascii('VideoHandler\0'));
      const mdhd = fullBox('mdhd', 0, 0, u32(0), u32(0), u32(timescale), u32(totalDuration), u16(0x55c4), u16(0));
      const mdia = box('mdia', mdhd, hdlr, minf);
      const tkhd = fullBox(
        'tkhd',
        0,
        3, // enabled, in the movie
        u32(0),
        u32(0),
        u32(1), // track id
        zeros(4),
        u32(totalDuration),
        zeros(8),
        u16(0), // layer
        u16(0), // alternate group
        u16(0), // volume: none, this is video
        zeros(2),
        MATRIX,
        u32(width << 16),
        u32(height << 16),
      );
      const mvhd = fullBox(
        'mvhd',
        0,
        0,
        u32(0),
        u32(0),
        u32(timescale),
        u32(totalDuration),
        u32(0x00010000), // normal speed
        u16(0x0100), // full volume
        zeros(10),
        MATRIX,
        zeros(24),
        u32(2), // next track id
      );
      return box('moov', mvhd, box('trak', tkhd, mdia));
    };

    const ftyp = box('ftyp', ascii('isom'), u32(0x200), ascii('isom'), ascii('iso2'), ascii('avc1'), ascii('mp41'));
    // The index holds file offsets, and its own length shifts them. Its length does not depend on their values.
    const moovLength = buildMoov(0).length;
    const mediaStart = ftyp.length + moovLength + 8;
    if (mediaStart + mediaBytes > 0xffffffff) throw new Error('the video is too large for this MP4 writer (4 GB limit)');
    const moov = buildMoov(mediaStart);
    const mdatHeader = concat([u32(mediaBytes + 8), ascii('mdat')]);
    return concat([ftyp, moov, mdatHeader, ...samples.map((sample) => sample.data)]);
  }
}
