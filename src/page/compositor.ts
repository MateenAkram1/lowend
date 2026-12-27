/**
 * Runs inside a headless Chrome page. It draws the race frame by frame on a
 * canvas and encodes it: H.264 through the browser's own encoder (WebCodecs)
 * into an MP4, plus a GIF and a still image. Nothing else is needed, so lowend
 * works on machines without ffmpeg.
 *
 * The page gets the screen captures from, and posts its results to, the local
 * server in src/compose.ts.
 */

import { GifEncoder } from './gif.js';
import { Mp4Muxer } from './mp4.js';

export interface SideConfig {
  label: string;
  sublabel: string;
  /** When each captured frame appeared, in ms since the navigation started. */
  frameTimes: number[];
  /** When the main content was on screen; null if it never was. */
  visibleMs: number | null;
  /** When the page was usable; null if it was still busy when lowend stopped watching. */
  usableMs: number | null;
  /** How long this side was watched. */
  endMs: number;
}

export interface ComposeConfig {
  title: string;
  brand: string;
  footerLeft: string;
  footerRight: string;
  sides: [SideConfig, SideConfig];
  /** The result, shown when both sides have finished. */
  headline: string;
  subline: string;
  fps: number;
  /** How long to keep showing the result. */
  holdMs: number;
  mp4: boolean;
  gif: boolean;
  gifWidth: number;
  gifFps: number;
  /** Extra still images at these times (ms), for checking the layout. */
  stillsMs: number[];
}

export interface ComposeResult {
  durationMs: number;
  videoFrames: number;
  /** The H.264 flavour used, or null when this browser cannot encode H.264. */
  codec: string | null;
  mp4Bytes: number;
  gifBytes: number;
  gifFrames: number;
}

const W = 1080;
const H = 1080;
const PAD = 40;
const CELL_W = 480;
const CELL_H = 854;
const CELL_Y = 190;
const CELL_X: readonly [number, number] = [PAD, PAD + CELL_W + PAD];

const SANS = 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
const MONO = 'ui-monospace, "SF Mono", Menlo, Consolas, "DejaVu Sans Mono", monospace';

const COLOR = {
  background: '#0d1117',
  border: '#30363d',
  text: '#f0f6fc',
  dim: '#8b949e',
  green: '#3fb950',
  red: '#f85149',
  bars: '#05070a',
};

interface SideState {
  index: number;
  bitmap: ImageBitmap | null;
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

/** Index of the last frame at or before `t`, or -1. */
function frameAt(times: readonly number[], t: number): number {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid]! <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

function toBytes(source: AllowSharedBufferSource): Uint8Array<ArrayBuffer> {
  const view = source instanceof ArrayBuffer || !ArrayBuffer.isView(source)
    ? new Uint8Array(source as ArrayBuffer)
    : new Uint8Array(source.buffer as ArrayBuffer, source.byteOffset, source.byteLength);
  return view.slice();
}

async function upload(name: string, data: Blob): Promise<void> {
  const response = await fetch(`out/${name}`, { method: 'POST', body: data });
  if (!response.ok) throw new Error(`could not save ${name} (${response.status})`);
}

async function pickEncoderConfig(fps: number): Promise<VideoEncoderConfig | null> {
  if (typeof VideoEncoder === 'undefined') return null;
  for (const hardwareAcceleration of ['prefer-software', 'no-preference'] as const) {
    // High, Main, then Baseline profile, all at level 4.0.
    for (const codec of ['avc1.640028', 'avc1.4d0028', 'avc1.420028']) {
      const config: VideoEncoderConfig = {
        codec,
        width: W,
        height: H,
        framerate: fps,
        bitrate: 6_000_000,
        bitrateMode: 'variable',
        latencyMode: 'quality',
        hardwareAcceleration,
        avc: { format: 'avc' },
      };
      try {
        if ((await VideoEncoder.isConfigSupported(config)).supported) return config;
      } catch {
        // Try the next one.
      }
    }
  }
  return null;
}

async function compose(config: ComposeConfig): Promise<ComposeResult> {
  const canvas = document.querySelector('canvas')!;
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d', { alpha: false })!;
  ctx.textBaseline = 'alphabetic';

  const sides = config.sides;
  const states: [SideState, SideState] = [
    { index: -1, bitmap: null },
    { index: -1, bitmap: null },
  ];
  const finishTimes = sides.map((side) => side.usableMs ?? side.endMs);
  const raceEndMs = Math.max(...finishTimes);
  const durationMs = raceEndMs + config.holdMs;

  const fit = (text: string, maxWidth: number): string => {
    if (ctx.measureText(text).width <= maxWidth) return text;
    let cut = text.length;
    while (cut > 1 && ctx.measureText(`${text.slice(0, cut)}…`).width > maxWidth) cut--;
    return `${text.slice(0, cut)}…`;
  };

  const showFrames = async (t: number): Promise<void> => {
    for (let i = 0; i < 2; i++) {
      const state = states[i]!;
      const index = frameAt(sides[i]!.frameTimes, t);
      if (index === state.index) continue;
      state.bitmap?.close();
      state.bitmap = null;
      state.index = index;
      if (index >= 0) {
        const response = await fetch(`frame/${i}/${index}`);
        if (!response.ok) throw new Error(`missing screen frame ${i}/${index}`);
        state.bitmap = await createImageBitmap(await response.blob());
      }
    }
  };

  const drawSide = (i: number, t: number): void => {
    const side = sides[i]!;
    const x = CELL_X[i]!;
    const finished = side.usableMs !== null && t >= side.usableMs;
    const gaveUp = side.usableMs === null && t >= side.endMs;

    ctx.textAlign = 'left';
    ctx.font = `600 28px ${SANS}`;
    ctx.fillStyle = COLOR.text;
    ctx.fillText(fit(side.label, CELL_W - 190), x, 112);
    ctx.font = `400 19px ${SANS}`;
    ctx.fillStyle = COLOR.dim;
    ctx.fillText(fit(side.sublabel, CELL_W), x, 142);

    // The clock stops when this side is usable.
    ctx.textAlign = 'right';
    ctx.font = `700 44px ${MONO}`;
    ctx.fillStyle = finished ? COLOR.green : gaveUp ? COLOR.red : COLOR.text;
    const shown = finished ? side.usableMs! : gaveUp ? side.endMs : t;
    ctx.fillText(gaveUp ? `${seconds(shown)}+` : seconds(shown), x + CELL_W, 116);

    const milestone = (left: number, name: string, at: number | null): void => {
      const reached = at !== null && t >= at;
      ctx.fillStyle = reached ? COLOR.green : COLOR.border;
      ctx.beginPath();
      ctx.arc(left + 7, 166, 6, 0, Math.PI * 2);
      ctx.fill();
      ctx.textAlign = 'left';
      ctx.font = `500 19px ${SANS}`;
      ctx.fillStyle = reached ? COLOR.text : COLOR.dim;
      ctx.fillText(reached ? `${name} ${seconds(at)}` : name, left + 22, 172);
    };
    milestone(x, 'visible', side.visibleMs);
    if (gaveUp) {
      ctx.textAlign = 'left';
      ctx.font = `500 19px ${SANS}`;
      ctx.fillStyle = COLOR.red;
      ctx.fillText(`still busy after ${Math.round(side.endMs / 1000)} s`, x + 230, 172);
    } else {
      milestone(x + 230, 'usable', side.usableMs);
    }

    // The phone's screen: white until the first picture arrives, as on the phone.
    const bitmap = states[i]!.bitmap;
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(x, CELL_Y, CELL_W, CELL_H, 16);
    ctx.clip();
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(x, CELL_Y, CELL_W, CELL_H);
    if (bitmap) {
      const scale = Math.min(CELL_W / bitmap.width, CELL_H / bitmap.height);
      const w = bitmap.width * scale;
      const h = bitmap.height * scale;
      if (w < CELL_W - 1 || h < CELL_H - 1) {
        ctx.fillStyle = COLOR.bars;
        ctx.fillRect(x, CELL_Y, CELL_W, CELL_H);
      }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bitmap, x + (CELL_W - w) / 2, CELL_Y, w, h);
    }
    ctx.restore();
    ctx.strokeStyle = COLOR.border;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(x + 1, CELL_Y + 1, CELL_W - 2, CELL_H - 2, 16);
    ctx.stroke();
  };

  const drawResult = (t: number): void => {
    if (t < raceEndMs) return;
    const cardX = PAD + 20;
    const cardW = W - 2 * PAD - 40;
    const cardH = 170;
    const cardY = CELL_Y + CELL_H - cardH - 30;
    ctx.save();
    ctx.globalAlpha = Math.min(1, (t - raceEndMs) / 300);
    ctx.fillStyle = 'rgba(13, 17, 23, 0.95)';
    ctx.beginPath();
    ctx.roundRect(cardX, cardY, cardW, cardH, 18);
    ctx.fill();
    ctx.strokeStyle = COLOR.border;
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.textAlign = 'center';
    ctx.fillStyle = COLOR.text;
    let size = 46;
    ctx.font = `700 ${size}px ${SANS}`;
    while (size > 26 && ctx.measureText(config.headline).width > cardW - 60) {
      size -= 2;
      ctx.font = `700 ${size}px ${SANS}`;
    }
    ctx.fillText(config.headline, W / 2, cardY + 78);
    ctx.font = `400 22px ${SANS}`;
    ctx.fillStyle = COLOR.dim;
    ctx.fillText(fit(config.subline, cardW - 60), W / 2, cardY + 124);
    ctx.restore();
  };

  const draw = (t: number): void => {
    ctx.fillStyle = COLOR.background;
    ctx.fillRect(0, 0, W, H);

    ctx.textAlign = 'right';
    ctx.font = `700 24px ${SANS}`;
    ctx.fillStyle = COLOR.green;
    ctx.fillText(config.brand, W - PAD, 54);
    const brandWidth = ctx.measureText(config.brand).width;
    ctx.textAlign = 'left';
    ctx.font = `700 34px ${SANS}`;
    ctx.fillStyle = COLOR.text;
    ctx.fillText(fit(config.title, W - 2 * PAD - brandWidth - 30), PAD, 56);

    drawSide(0, t);
    drawSide(1, t);
    drawResult(t);

    ctx.font = `400 17px ${SANS}`;
    ctx.fillStyle = COLOR.dim;
    ctx.textAlign = 'right';
    ctx.fillText(config.footerRight, W - PAD, 1068);
    const rightWidth = ctx.measureText(config.footerRight).width;
    ctx.textAlign = 'left';
    ctx.fillText(fit(config.footerLeft, W - 2 * PAD - rightWidth - 30), PAD, 1068);
  };

  const toPng = (): Promise<Blob> =>
    new Promise((resolve, reject) => {
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('could not render the still image'))), 'image/png');
    });

  for (const stillMs of config.stillsMs) {
    await showFrames(stillMs);
    draw(stillMs);
    await upload(`still-${Math.round(stillMs)}.png`, await toPng());
  }

  // Video.
  const encoderConfig = config.mp4 ? await pickEncoderConfig(config.fps) : null;
  const samples: { data: Uint8Array<ArrayBuffer>; timestamp: number; key: boolean }[] = [];
  let avcC: Uint8Array<ArrayBuffer> | null = null;
  let encodeError: Error | null = null;
  let encoder: VideoEncoder | null = null;
  if (encoderConfig) {
    encoder = new VideoEncoder({
      output: (chunk, metadata) => {
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        samples.push({ data, timestamp: chunk.timestamp, key: chunk.type === 'key' });
        const description = metadata?.decoderConfig?.description;
        if (description && !avcC) avcC = toBytes(description);
      },
      error: (error) => {
        encodeError = error;
      },
    });
    encoder.configure(encoderConfig);
  }

  // GIF: a smaller copy of every few video frames.
  const gifEvery = Math.max(1, Math.round(config.fps / config.gifFps));
  const gifWidth = config.gifWidth;
  const gifHeight = Math.round((gifWidth * H) / W);
  const gifCanvas = document.createElement('canvas');
  gifCanvas.width = gifWidth;
  gifCanvas.height = gifHeight;
  const gifCtx = gifCanvas.getContext('2d', { alpha: false, willReadFrequently: true })!;
  gifCtx.imageSmoothingQuality = 'high';
  const gif = config.gif ? new GifEncoder(gifWidth, gifHeight) : null;

  const frameUs = 1_000_000 / config.fps;
  const totalFrames = Math.max(1, Math.ceil((durationMs / 1000) * config.fps));
  // With no video and no GIF to make, only the last frame is needed, for the still image.
  const firstFrame = encoder || gif ? 0 : totalFrames - 1;
  for (let i = firstFrame; i < totalFrames; i++) {
    const t = (i * 1000) / config.fps;
    await showFrames(t);
    draw(t);
    if (encoder) {
      if (encodeError) throw encodeError;
      const frame = new VideoFrame(canvas, { timestamp: Math.round(i * frameUs), duration: Math.round(frameUs) });
      encoder.encode(frame, { keyFrame: i % (config.fps * 2) === 0 });
      frame.close();
      if (encoder.encodeQueueSize > 8) {
        const busy = encoder;
        await new Promise<void>((resolve) => busy.addEventListener('dequeue', () => resolve(), { once: true }));
      }
    }
    if (gif && i % gifEvery === 0) {
      gifCtx.drawImage(canvas, 0, 0, gifWidth, gifHeight);
      gif.addFrame(gifCtx.getImageData(0, 0, gifWidth, gifHeight).data, (gifEvery * 100) / config.fps);
    }
  }

  // The canvas now shows the final frame, with the result on it.
  await upload('race.png', await toPng());

  let mp4Bytes = 0;
  if (encoder) {
    await encoder.flush();
    encoder.close();
    if (encodeError) throw encodeError;
    if (!avcC) throw new Error('the video encoder did not describe its output');
    const muxer = new Mp4Muxer({ width: W, height: H, avcC });
    samples.sort((a, b) => a.timestamp - b.timestamp);
    for (const sample of samples) muxer.addSample(sample.data, sample.timestamp, frameUs, sample.key);
    const file = muxer.finish() as Uint8Array<ArrayBuffer>;
    mp4Bytes = file.length;
    await upload('race.mp4', new Blob([file], { type: 'video/mp4' }));
  }

  let gifBytes = 0;
  if (gif) {
    const file = gif.finish();
    gifBytes = file.length;
    await upload('race.gif', new Blob([file], { type: 'image/gif' }));
  }

  for (const state of states) state.bitmap?.close();
  return {
    durationMs,
    videoFrames: totalFrames,
    codec: encoderConfig?.codec ?? null,
    mp4Bytes,
    gifBytes,
    gifFrames: gif?.frames ?? 0,
  };
}

(window as unknown as { lowendCompose: typeof compose }).lowendCompose = compose;
