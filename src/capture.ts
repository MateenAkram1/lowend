/** Loads one page once and records what the screen showed and what the page did. */

import type { Cdp, Json, Session } from './cdp.js';
import { openPage } from './chrome.js';
import { isNetworkUrl, quietAt, type PageObservation, type ReadyObservation, type RequestRecord } from './metrics.js';
import type { NetworkConditions, Viewport } from './profiles.js';
import { UserError, sleep } from './util.js';

/** One picture of the screen. `t` is milliseconds since the navigation started. */
export interface Frame {
  t: number;
  jpeg: Buffer;
}

export interface CaptureOptions {
  url: string;
  /** Emulate a phone screen and identify as Chrome on Android. Leave out on a real phone. */
  emulate?: { viewport: Viewport; chromeMajor: number };
  /** CPU throttling rate; 1 means none. */
  cpuRate: number;
  network: NetworkConditions | null;
  /** Skip the HTTP cache and service workers, for a first-visit load in a profile that has history. */
  disableCache: boolean;
  /** Give up after this long. */
  timeoutMs: number;
  /** How long the network and the main thread must stay quiet before the load counts as settled. */
  quietWindowMs: number;
  /**
   * An element to time: when it is first on the page, drawn and not disabled.
   * With `scrollTo`, lowend scrolls that element into view once the page has
   * settled, as a visitor who jumps there would, and goes on watching.
   */
  ready?: { selector: string; scrollTo: string | null };
}

export interface Capture {
  url: string;
  finalUrl: string;
  /** HTTP status of the page itself; 0 when unknown. */
  documentStatus: number;
  frames: Frame[];
  /** Pixel size of the frames. */
  frameWidth: number;
  frameHeight: number;
  page: PageObservation | null;
  /** The page clock's zero, in ms since the navigation started. */
  pageOffsetMs: number;
  requests: RequestRecord[];
  loadEventMs: number | null;
  domContentLoadedMs: number | null;
  observedMs: number;
  timedOut: boolean;
  /** What became of the element named in `ready`; null when none was named. */
  ready: ReadyObservation | null;
}

/** Once the page has settled, lowend watches this much longer for the `ready` element. */
export const READY_WAIT_MS = 15_000;
const READY_POLL_EVERY_MS = 100;

/** Keep at most 30 frames a second: the video has no more. */
const MIN_FRAME_GAP_MS = 1000 / 30;
/**
 * A page that never stops moving (a video, a carousel) would otherwise fill
 * the memory with pictures. Past this many, lowend keeps every other one and
 * takes half as many from then on.
 */
const MAX_FRAMES = 600;
const MIN_CAPTURE_MS = 1000;
const POLL_EVERY_MS = 250;
/** A status question that takes longer than this to answer means the main thread was busy. */
const SLOW_ANSWER_MS = 300;
/** A page that has loaded but painted nothing is given this long before lowend stops waiting. */
const NO_PAINT_GRACE_MS = 5000;
/** Downloads that can change what is on screen or what the page does. lowend waits for every one of them. */
const SHAPES_THE_PAGE = new Set(['Document', 'Stylesheet', 'Script', 'Image', 'Font']);
/** Requests of other kinds (data, analytics) may stay open, up to this many, without holding lowend up. */
const QUIET_NETWORK_REQUESTS = 2;
/**
 * A request that shows no sign of life for this long is treated as hung and is
 * no longer waited for. Tracking pixels that never answer and responses nobody
 * reads would otherwise keep every load going until the time runs out.
 */
const HUNG_AFTER_MS = 10_000;
const MAX_FRAME_WIDTH = 720;
const MAX_FRAME_HEIGHT = 1600;

/**
 * Runs inside the page before any of its own scripts. It is sent as source
 * text, so it must not refer to anything outside its own body.
 */
export function observe(): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const w = window as any;
  if (w !== w.top || w.__lowend) return;
  const state = {
    fcp: null as number | null,
    lcp: null as number | null,
    lcpElement: '',
    lcpUrl: '',
    lcpSize: 0,
    cls: 0,
    tasks: [] as number[][],
    scripts: {} as Record<string, number[]>,
    flush: () => {},
  };
  Object.defineProperty(w, '__lowend', { value: state });

  // Entries are delivered a little after they are recorded. flush() collects the
  // ones still waiting, so that a task which has only just ended is not missed.
  const flushers: (() => void)[] = [];
  state.flush = () => {
    for (const flush of flushers) flush();
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const watch = (type: string, handle: (entry: any) => void): void => {
    try {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) handle(entry);
      });
      observer.observe({ type, buffered: true });
      flushers.push(() => {
        for (const entry of observer.takeRecords()) handle(entry);
      });
    } catch {
      // This browser does not report that entry type.
    }
  };

  watch('paint', (entry) => {
    if (entry.name === 'first-contentful-paint') state.fcp = entry.startTime;
  });
  watch('largest-contentful-paint', (entry) => {
    state.lcp = entry.startTime;
    state.lcpSize = entry.size;
    state.lcpUrl = entry.url || '';
    const element = entry.element;
    if (element) {
      let text = String(element.tagName).toLowerCase();
      if (element.id) text += '#' + element.id;
      if (typeof element.className === 'string' && element.className.trim()) {
        text += '.' + element.className.trim().split(/\s+/).slice(0, 3).join('.');
      }
      state.lcpElement = text.slice(0, 120);
    }
  });
  watch('layout-shift', (entry) => {
    if (!entry.hadRecentInput) state.cls += entry.value;
  });
  watch('longtask', (entry) => {
    if (state.tasks.length < 5000) state.tasks.push([entry.startTime, entry.duration]);
  });
  watch('long-animation-frame', (entry) => {
    for (const script of entry.scripts || []) {
      const key = script.sourceURL || '(inline)';
      const cost = state.scripts[key] || (state.scripts[key] = [0, 0]);
      cost[0] += script.duration;
      cost[1] += 1;
    }
  });
}

/**
 * Runs inside the page before any of its own scripts, when an element is to
 * be timed. Twenty times a second it looks whether the element is ready: on
 * the page, drawn and not disabled. It is sent as source text, so it must not
 * refer to anything outside its own body.
 */
export function watchReady(selector: string): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const w = window as any;
  if (w !== w.top || w.__lowendReady) return;
  const state = { matched: false, readyAt: null as number | null, check: () => {} };
  Object.defineProperty(w, '__lowendReady', { value: state });
  let timer = 0;
  state.check = () => {
    if (state.readyAt !== null) return;
    const element = w.document.querySelector(selector);
    if (!element) return;
    state.matched = true;
    if (element.matches(':disabled') || element.getAttribute('aria-disabled') === 'true') return;
    // Drawn: it takes up room on the page and is not hidden.
    if (element.getClientRects().length === 0 || w.getComputedStyle(element).visibility === 'hidden') return;
    state.readyAt = w.performance.now();
    w.clearInterval(timer);
  };
  timer = w.setInterval(state.check, 50);
  state.check();
}

/** Asks the page what it has seen of the element so far. */
const READY_EXPRESSION = `(() => {
  const s = window.__lowendReady;
  if (!s) return null;
  s.check();
  return JSON.stringify({ matched: s.matched, readyAt: s.readyAt, now: performance.now(), timeOrigin: performance.timeOrigin });
})()`;

/** Scrolls the first element that matches into view and says when; null when nothing matches. */
function scrollExpression(selector: string): string {
  return `(() => {
  const element = document.querySelector(${JSON.stringify(selector)});
  if (!element) return null;
  element.scrollIntoView({ block: 'start', behavior: 'instant' });
  return performance.now();
})()`;
}

function validSelectorExpression(selector: string): string {
  return `(() => { try { document.querySelector(${JSON.stringify(selector)}); return true; } catch { return false; } })()`;
}

/** What the page said about the element. Times are on the page's own clock. */
interface ReadySeen {
  matched: boolean;
  readyAt: number | null;
  now: number;
  timeOrigin: number;
}

/**
 * Watches for the element after the load has been recorded. On a page that
 * settled: scrolls if asked to, then waits until the element is ready or
 * READY_WAIT_MS have passed. On a page that never settled, the time is already
 * used up, so it only reads what the page saw.
 */
async function followReady(
  session: Session,
  ready: { selector: string; scrollTo: string | null },
  settled: boolean,
): Promise<{ seen: ReadySeen | null; scrolledAt: number | null }> {
  const read = async (): Promise<ReadySeen | null> => {
    try {
      const text = await session.evaluate<string | null>(READY_EXPRESSION, { timeoutMs: 20_000 });
      return text ? (JSON.parse(text) as ReadySeen) : null;
    } catch {
      return null;
    }
  };
  let scrolledAt: number | null = null;
  if (!settled) return { seen: await read(), scrolledAt };
  if (ready.scrollTo !== null) {
    scrolledAt = await session.evaluate<number | null>(scrollExpression(ready.scrollTo), { timeoutMs: 20_000 }).catch(() => null);
  }
  const deadline = Date.now() + READY_WAIT_MS;
  let seen = await read();
  while ((seen === null || seen.readyAt === null) && Date.now() < deadline) {
    await sleep(READY_POLL_EVERY_MS);
    seen = (await read()) ?? seen;
  }
  return { seen, scrolledAt };
}

/** Asks the page for its paint times and for the long tasks lowend has not seen yet. */
function pollExpression(knownOrigin: number, knownTasks: number): string {
  return `(() => {
  const s = window.__lowend;
  if (!s) return null;
  s.flush();
  const same = performance.timeOrigin === ${knownOrigin};
  return JSON.stringify({
    fcp: s.fcp,
    lcp: s.lcp,
    now: performance.now(),
    timeOrigin: performance.timeOrigin,
    same,
    tasks: same ? s.tasks.slice(${knownTasks}) : s.tasks,
  });
})()`;
}

const FINAL_EXPRESSION = `(() => {
  const s = window.__lowend;
  if (!s) return null;
  s.flush();
  const nav = performance.getEntriesByType('navigation')[0];
  return JSON.stringify({
    url: location.href,
    title: document.title,
    timeOrigin: performance.timeOrigin,
    now: performance.now(),
    fcp: s.fcp,
    lcp: s.lcp,
    lcpElement: s.lcpElement,
    lcpUrl: s.lcpUrl,
    lcpSize: s.lcpSize,
    cls: s.cls,
    tasks: s.tasks,
    scripts: s.scripts,
    ttfb: nav ? nav.responseStart : null,
    domContentLoaded: nav ? nav.domContentLoadedEventEnd : null,
    load: nav ? nav.loadEventEnd : null,
    domNodes: document.getElementsByTagName('*').length,
  });
})()`;

interface Poll {
  fcp: number | null;
  lcp: number | null;
  now: number;
  timeOrigin: number;
  /** False when the page is a different document from the one the previous poll saw. */
  same: boolean;
  tasks: [number, number][];
}

interface LiveRequest {
  url: string;
  type: string;
  mimeType: string;
  status: number;
  startTs: number;
  endTs: number | null;
  /** When Chrome last reported anything about this request, on this computer's clock. */
  heardAt: number;
  transferBytes: number;
  decodedBytes: number;
  failed: boolean;
  fromCache: boolean;
}

interface RawFrame {
  wallMs: number;
  jpeg: Buffer;
}

/**
 * Adds a frame so that the kept frames end up about `gapMs` apart. The newest
 * kept frame is provisional: while new frames arrive within the gap of the one
 * before it, they replace it. So the last picture of a burst is never lost.
 */
export function keepFrame(frames: RawFrame[], frame: RawFrame, gapMs: number): void {
  const count = frames.length;
  // A little more than the gap, so that a frame arriving exactly one gap later still counts as inside it.
  if (count >= 2 && frame.wallMs - frames[count - 2]!.wallMs < gapMs * 1.15) frames[count - 1] = frame;
  else frames.push(frame);
}

/** What Chrome on Android sends, with this Chrome's version number. */
export function androidUserAgent(chromeMajor: number): Json {
  return {
    userAgent: `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeMajor}.0.0.0 Mobile Safari/537.36`,
    platform: 'Linux armv81',
    userAgentMetadata: {
      brands: [
        { brand: 'Chromium', version: String(chromeMajor) },
        { brand: 'Google Chrome', version: String(chromeMajor) },
        { brand: 'Not_A Brand', version: '24' },
      ],
      platform: 'Android',
      platformVersion: '10.0.0',
      architecture: '',
      model: '',
      mobile: true,
    },
  };
}

/** Reads the pixel size from a JPEG's frame header. */
export function jpegSize(jpeg: Uint8Array): { width: number; height: number } | null {
  let i = 2;
  while (i + 9 < jpeg.length) {
    if (jpeg[i] !== 0xff) return null;
    const marker = jpeg[i + 1]!;
    const length = (jpeg[i + 2]! << 8) | jpeg[i + 3]!;
    const isFrameHeader = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrameHeader) {
      return { height: (jpeg[i + 5]! << 8) | jpeg[i + 6]!, width: (jpeg[i + 7]! << 8) | jpeg[i + 8]! };
    }
    i += 2 + length;
  }
  return null;
}

async function applyNetwork(session: Session, conditions: NetworkConditions): Promise<void> {
  try {
    await session.send('Network.emulateNetworkConditions', { offline: false, ...conditions });
  } catch {
    // Chrome marks that command as deprecated; this is its replacement.
    await session.send('Network.emulateNetworkConditionsByRule', {
      matchedNetworkConditions: [{ urlPattern: '', ...conditions }],
    });
  }
}

/**
 * Loads a small page once so that the browser's drawing pipeline is running
 * before anything is measured. Without it, the first paint of the first load
 * can be reported late.
 */
export async function warmUp(cdp: Cdp): Promise<void> {
  const page = await openPage(cdp);
  try {
    await page.session.send('Page.enable');
    const painted = page.session.waitFor('Page.screencastFrame', 3000).catch(() => null);
    await page.session.send('Page.startScreencast', { format: 'jpeg', quality: 50 });
    await page.session.send('Page.navigate', { url: 'data:text/html,<h1>lowend</h1>' });
    await painted;
    await sleep(100);
  } finally {
    await page.close();
  }
}

/** Loads `options.url` in the attached page and records it until the page settles or the time runs out. */
export async function capturePage(session: Session, options: CaptureOptions): Promise<Capture> {
  const offs: (() => void)[] = [];
  const quiet = options.quietWindowMs;

  await session.send('Page.enable');
  await session.send('Network.enable');
  if (options.emulate) {
    const { viewport, chromeMajor } = options.emulate;
    await session.send('Emulation.setDeviceMetricsOverride', {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: viewport.deviceScaleFactor,
      mobile: true,
      screenWidth: viewport.width,
      screenHeight: viewport.height,
    });
    await session.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await session.send('Emulation.setUserAgentOverride', androidUserAgent(chromeMajor));
    // Light mode with a white page, whatever this computer's theme is, so results do not depend on it.
    await session.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
    await session.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 255, g: 255, b: 255, a: 1 } }).catch(() => {});
  }
  if (options.disableCache) {
    await session.send('Network.setCacheDisabled', { cacheDisabled: true });
    await session.send('Network.setBypassServiceWorker', { bypass: true }).catch(() => {});
  }
  if (options.network) await applyNetwork(session, options.network);
  await session.send('Page.addScriptToEvaluateOnNewDocument', { source: `(${observe.toString()})()` });
  if (options.ready) {
    for (const [flag, selector] of [['--ready', options.ready.selector], ['--scroll-to', options.ready.scrollTo]] as const) {
      if (selector === null) continue;
      if (!(await session.evaluate<boolean>(validSelectorExpression(selector)))) {
        throw new UserError(`${flag}: ${JSON.stringify(selector)} is not a CSS selector.`, 'Give a selector such as "#search" or ".results li".');
      }
    }
    const source = `(${watchReady.toString()})(${JSON.stringify(options.ready.selector)})`;
    await session.send('Page.addScriptToEvaluateOnNewDocument', { source });
  }
  const mainFrameId: string = (await session.send('Page.getFrameTree')).frameTree.frame.id;

  // Screen frames. Chrome sends one whenever the picture changes and waits for an acknowledgement.
  let rawFrames: RawFrame[] = [];
  let frameGapMs = MIN_FRAME_GAP_MS;
  offs.push(
    session.on('Page.screencastFrame', (params) => {
      void session.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {});
      const frame = { wallMs: (params.metadata?.timestamp ?? Date.now() / 1000) * 1000, jpeg: Buffer.from(params.data, 'base64') };
      keepFrame(rawFrames, frame, frameGapMs);
      if (rawFrames.length > MAX_FRAMES) {
        frameGapMs *= 2;
        const thinned: RawFrame[] = [];
        for (const kept of rawFrames) keepFrame(thinned, kept, frameGapMs);
        rawFrames = thinned;
      }
    }),
  );

  // Network. Event times are on Chrome's monotonic clock; the first request tells us how to map them to wall time.
  const requests = new Map<string, LiveRequest>();
  const inFlight = new Set<string>();
  let wallMinusMonotonic: number | null = null;
  let navigationWallMs: number | null = null;
  let documentRequestId: string | null = null;
  let documentStatus = 0;
  let finalUrl = options.url;
  let loadTs: number | null = null;
  let loadSeenAt: number | null = null;
  let domContentLoadedTs: number | null = null;

  offs.push(
    session.on('Network.requestWillBeSent', (params) => {
      if (wallMinusMonotonic === null) wallMinusMonotonic = params.wallTime - params.timestamp;
      if (params.type === 'Document' && params.frameId === mainFrameId) {
        if (navigationWallMs === null) navigationWallMs = params.wallTime * 1000;
        documentRequestId = params.requestId;
      }
      const previous = requests.get(params.requestId);
      if (previous && params.redirectResponse) {
        // A redirect continues under the same id: keep the start time, add the bytes of the hop.
        previous.url = params.request.url;
        previous.transferBytes += params.redirectResponse.encodedDataLength ?? 0;
        previous.heardAt = Date.now();
        return;
      }
      // blob: and data: addresses never touch the network, and Chrome does not always say when they are done.
      if (!isNetworkUrl(params.request.url)) return;
      requests.set(params.requestId, {
        url: params.request.url,
        type: params.type ?? 'Other',
        mimeType: '',
        status: 0,
        startTs: params.timestamp,
        endTs: null,
        heardAt: Date.now(),
        transferBytes: 0,
        decodedBytes: 0,
        failed: false,
        fromCache: false,
      });
      inFlight.add(params.requestId);
    }),
    session.on('Network.responseReceived', (params) => {
      const request = requests.get(params.requestId);
      if (!request) return;
      request.heardAt = Date.now();
      request.status = params.response.status;
      request.mimeType = params.response.mimeType ?? '';
      request.type = params.type ?? request.type;
      if (params.response.fromDiskCache) request.fromCache = true;
      if (params.type !== 'Document') return;
      if (params.frameId === mainFrameId) {
        documentStatus = params.response.status;
      } else {
        // A frame from another site moves to a process of its own once its response arrives, and this
        // session hears no more of it. Count the response as the end unless Chrome reports a later one.
        request.endTs ??= params.timestamp;
        inFlight.delete(params.requestId);
      }
    }),
    session.on('Network.requestServedFromCache', (params) => {
      const request = requests.get(params.requestId);
      if (request) request.fromCache = true;
    }),
    session.on('Network.dataReceived', (params) => {
      const request = requests.get(params.requestId);
      if (!request) return;
      request.heardAt = Date.now();
      request.decodedBytes += params.dataLength;
    }),
    session.on('Network.loadingFinished', (params) => {
      const request = requests.get(params.requestId);
      inFlight.delete(params.requestId);
      if (!request) return;
      request.endTs = params.timestamp;
      request.transferBytes += params.encodedDataLength ?? 0;
    }),
    session.on('Network.loadingFailed', (params) => {
      const request = requests.get(params.requestId);
      inFlight.delete(params.requestId);
      if (!request) return;
      request.endTs = params.timestamp;
      request.failed = !params.canceled;
    }),
    session.on('Page.loadEventFired', (params) => {
      loadTs = params.timestamp;
      loadSeenAt = Date.now();
    }),
    session.on('Page.domContentEventFired', (params) => {
      domContentLoadedTs = params.timestamp;
    }),
    session.on('Page.frameNavigated', (params) => {
      if (!params.frame.parentId) finalUrl = params.frame.url;
    }),
    // A page that opens an alert would otherwise freeze until someone answers it.
    session.on('Page.javascriptDialogOpening', () => {
      void session.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
    }),
  );

  let timedOut = false;
  let settled = false;
  let lastPoll: Poll | null = null;
  let lastPollAt = 0;
  let pollStartedAt = 0;
  let slowAnswerAt = 0;
  let polling = false;
  let polledTasks: [number, number][] = [];
  const poll = async (): Promise<void> => {
    if (polling || Date.now() - pollStartedAt < POLL_EVERY_MS) return;
    polling = true;
    pollStartedAt = Date.now();
    try {
      const expression = pollExpression(lastPoll?.timeOrigin ?? 0, polledTasks.length);
      const text = await session.evaluate<string | null>(expression, { timeoutMs: 20_000 });
      // A question this small is answered at once unless the main thread is busy.
      if (Date.now() - pollStartedAt > SLOW_ANSWER_MS) slowAnswerAt = Date.now();
      if (text) {
        const answer = JSON.parse(text) as Poll;
        polledTasks = answer.same ? polledTasks.concat(answer.tasks) : answer.tasks;
        lastPoll = answer;
        lastPollAt = Date.now();
      }
    } catch {
      // The page is between documents, or too busy to answer. Both count as "not quiet yet".
      slowAnswerAt = Date.now();
    } finally {
      polling = false;
    }
  };

  /** Script and page downloads so far, on the page's own clock, for quietAt(). */
  const downloadsOnPageClock = (timeOrigin: number): [number, number | null][] => {
    const offset = wallMinusMonotonic;
    if (offset === null) return [];
    const toPageClock = (monotonicSeconds: number): number => (monotonicSeconds + offset) * 1000 - timeOrigin;
    const downloads: [number, number | null][] = [];
    for (const [id, request] of requests) {
      if (request.type !== 'Script' && id !== documentRequestId) continue;
      downloads.push([toPageClock(request.startTs), request.endTs === null ? null : toPageClock(request.endTs)]);
    }
    return downloads;
  };

  /** True while something that shapes the page is downloading, or more than a couple of other requests are open. */
  const networkBusy = (now: number): boolean => {
    let others = 0;
    for (const id of inFlight) {
      const request = requests.get(id);
      if (!request || now - request.heardAt > HUNG_AFTER_MS) continue;
      if (SHAPES_THE_PAGE.has(request.type)) return true;
      others += 1;
    }
    return others > QUIET_NETWORK_REQUESTS;
  };

  let page: PageObservation | null = null;
  const startedAt = Date.now();
  try {
    await session.send('Emulation.setCPUThrottlingRate', { rate: options.cpuRate });
    await session.send('Page.startScreencast', {
      format: 'jpeg',
      quality: 80,
      maxWidth: MAX_FRAME_WIDTH,
      maxHeight: MAX_FRAME_HEIGHT,
      everyNthFrame: 1,
    });
    await session.send('Page.bringToFront').catch(() => {});

    const navigation = await session.send('Page.navigate', { url: options.url });
    if (navigation.errorText) {
      throw new UserError(`Could not load ${options.url}: ${navigation.errorText}.`, 'Check the address and your connection.');
    }

    let networkBusyAt = Date.now();
    for (;;) {
      await sleep(100);
      const now = Date.now();
      if (networkBusy(now)) networkBusyAt = now;
      if (now - startedAt >= options.timeoutMs) {
        timedOut = true;
        break;
      }
      void poll();
      if (now - startedAt < MIN_CAPTURE_MS) continue;
      if (now - networkBusyAt < quiet || now - slowAnswerAt < quiet) continue;
      const latest = lastPoll as Poll | null;
      if (!latest || now - lastPollAt > 1500) continue;
      if (latest.fcp === null) {
        // Nothing on screen. Once the page says it has loaded, give it a little longer, then stop waiting.
        if (loadSeenAt !== null && now - loadSeenAt > NO_PAINT_GRACE_MS) break;
        continue;
      }
      // The same rule the report uses: stop once a whole quiet window has been seen.
      // The load event is not required: one tracking pixel that never answers holds it back for ever.
      const quietSince = quietAt({
        fromMs: latest.lcp ?? latest.fcp,
        tasks: polledTasks,
        downloads: downloadsOnPageClock(latest.timeOrigin),
        observedUntilMs: latest.now,
        windowMs: quiet,
      });
      if (quietSince !== null) {
        settled = true;
        break;
      }
    }

    await session.send('Page.stopScreencast').catch(() => {});
    try {
      const text = await session.evaluate<string | null>(FINAL_EXPRESSION, { timeoutMs: 10_000 });
      if (text) page = JSON.parse(text) as PageObservation;
    } catch {
      // The page never became responsive; report what the last poll saw.
    }
  } finally {
    for (const off of offs) off();
  }

  const latest = lastPoll as Poll | null;
  if (!page && latest) {
    page = {
      url: finalUrl,
      title: '',
      timeOrigin: latest.timeOrigin,
      now: latest.now,
      fcp: latest.fcp,
      lcp: latest.lcp,
      lcpElement: '',
      lcpUrl: '',
      lcpSize: 0,
      cls: 0,
      tasks: polledTasks,
      scripts: {},
      ttfb: null,
      domContentLoaded: null,
      load: null,
      domNodes: 0,
    };
  }

  // Time zero is the moment Chrome sent the request for the page.
  const zeroWallMs: number = navigationWallMs ?? page?.timeOrigin ?? startedAt;
  const pageOffsetMs = page ? page.timeOrigin - zeroWallMs : 0;
  const offsetSeconds: number = wallMinusMonotonic ?? 0;
  const relative = (monotonicSeconds: number | null): number | null =>
    monotonicSeconds === null || wallMinusMonotonic === null ? null : (monotonicSeconds + offsetSeconds) * 1000 - zeroWallMs;

  const frames: Frame[] = rawFrames
    .map((frame) => ({ t: Math.max(0, frame.wallMs - zeroWallMs), jpeg: frame.jpeg }))
    .sort((a, b) => a.t - b.t);
  const size = frames.length > 0 ? jpegSize(frames[frames.length - 1]!.jpeg) : null;
  const observedMs = page ? page.now + pageOffsetMs : Date.now() - startedAt;

  // The load is recorded and its listeners are gone, so nothing from here on reaches
  // the film or the load's numbers: neither the scroll nor what the page loads because of it.
  let ready: ReadyObservation | null = null;
  if (options.ready) {
    const { seen, scrolledAt } = await followReady(session, options.ready, settled && page !== null);
    const sinceNavigation = (pageClockMs: number | null): number | null =>
      pageClockMs === null || seen === null ? null : pageClockMs + seen.timeOrigin - zeroWallMs;
    ready = {
      selector: options.ready.selector,
      scrollTo: options.ready.scrollTo,
      matched: seen?.matched ?? false,
      readyMs: sinceNavigation(seen?.readyAt ?? null),
      scrolledMs: sinceNavigation(scrolledAt),
      watchedUntilMs: sinceNavigation(seen?.now ?? null) ?? observedMs,
    };
  }

  return {
    url: options.url,
    finalUrl: page?.url ?? finalUrl,
    documentStatus,
    frames,
    frameWidth: size?.width ?? 0,
    frameHeight: size?.height ?? 0,
    page,
    pageOffsetMs,
    requests: [...requests].map(([id, request]) => ({
      url: request.url,
      type: request.type,
      isPage: id === documentRequestId,
      mimeType: request.mimeType,
      status: request.status,
      startMs: relative(request.startTs) ?? 0,
      endMs: relative(request.endTs),
      transferBytes: request.transferBytes,
      decodedBytes: request.decodedBytes,
      failed: request.failed,
      fromCache: request.fromCache,
    })),
    loadEventMs: relative(loadTs),
    domContentLoadedMs: relative(domContentLoadedTs),
    observedMs,
    timedOut,
    ready,
  };
}
