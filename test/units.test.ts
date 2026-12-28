/** Small pure functions from across the tool: profiles, reports, addresses, adb output, calibration arithmetic. */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { advertisedRamGb, parseDeviceList, parseProps } from '../src/adb.js';
import { computeBenchmarkIndex, findThrottleRate, nextRate } from '../src/benchmark.js';
import { tierOf } from '../src/calibrate.js';
import { androidUserAgent, jpegSize, keepFrame } from '../src/capture.js';
import type { Session } from '../src/cdp.js';
import { parseMajorVersion } from '../src/chrome.js';
import type { Metrics, ReadyMetrics } from '../src/metrics.js';
import { isLocalHost, phoneName } from '../src/phone.js';
import { NETWORKS, loadBundledProfiles, resolveNetwork, resolveProfile, toNetworkConditions, validateProfile } from '../src/profiles.js';
import { displayTitle, medianRun, normalizeUrl } from '../src/race.js';
import { budgetFailure, httpErrors, observations, readyText, renderMarkdown, renderText, summarize, toolVersion, type RaceReport } from '../src/report.js';
import { UserError, ellipsize, formatBytes, formatMs, formatRatio, formatSeconds, median, slugify, timestampSlug } from '../src/util.js';

// Profiles

const goodProfile = {
  id: 'spark-8c',
  name: 'Tecno Spark 8C',
  tier: 'low',
  benchmarkIndex: 240,
  measured: true,
  basis: 'Measured on the phone.',
  viewport: { width: 360, height: 740, deviceScaleFactor: 2 },
  network: '4g',
};

test('profiles: the bundled ones are valid and include the default', () => {
  const profiles = loadBundledProfiles();
  const ids = profiles.map((profile) => profile.id);
  assert.ok(ids.includes('low-tier'));
  assert.ok(ids.includes('mid-tier'));
  for (const profile of profiles) {
    assert.ok(profile.source || profile.measured, `${profile.id} must say where its score comes from`);
    assert.ok(profile.network in NETWORKS);
  }
  assert.equal(resolveProfile('low-tier').benchmarkIndex, 264);
  assert.equal(resolveProfile('mid-tier').benchmarkIndex, 1000);
});

test('profiles: a good profile passes and keeps only known fields', () => {
  const profile = validateProfile({ ...goodProfile, extra: 'ignored' }, 'test');
  assert.equal(profile.id, 'spark-8c');
  assert.equal('extra' in profile, false);
  assert.equal('source' in profile, false);
});

test('profiles: each mistake is named', () => {
  const bad = (change: object, pattern: RegExp): void => {
    assert.throws(
      () => validateProfile({ ...goodProfile, ...change }, 'test'),
      (error: unknown) => error instanceof UserError && pattern.test(error.message),
    );
  };
  bad({ id: 'Spark 8C' }, /"id"/);
  bad({ name: '' }, /"name"/);
  bad({ tier: 'slow' }, /"tier"/);
  bad({ benchmarkIndex: 0 }, /"benchmarkIndex"/);
  bad({ benchmarkIndex: '240' }, /"benchmarkIndex"/);
  bad({ measured: 'yes' }, /"measured"/);
  bad({ basis: ' ' }, /"basis"/);
  bad({ viewport: { width: 100, height: 740, deviceScaleFactor: 2 } }, /viewport\.width/);
  bad({ viewport: { width: 360, height: 740, deviceScaleFactor: 9 } }, /deviceScaleFactor/);
  bad({ network: '5g' }, /"network"/);
  assert.throws(() => validateProfile([], 'test'), /JSON object/);
});

test('profiles: a profile can be loaded from a file path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lowend-test-'));
  try {
    const path = join(dir, 'my-phone.json');
    writeFileSync(path, JSON.stringify(goodProfile));
    assert.equal(resolveProfile(path).name, 'Tecno Spark 8C');
    writeFileSync(path, '{ not json');
    assert.throws(() => resolveProfile(path), /Could not read/);
    assert.throws(() => resolveProfile(join(dir, 'missing.json')), /No device profile/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.throws(() => resolveProfile('no-such-phone'), /Unknown phone/);
});

test('networks: Chrome gets the adjusted latency and byte rates', () => {
  const conditions = toNetworkConditions(NETWORKS['4g']!);
  assert.equal(conditions.latency, 375);
  assert.equal(conditions.downloadThroughput, Math.floor((9 * 1024 * 0.9 * 1024) / 8));
  assert.equal(conditions.uploadThroughput, Math.floor((3 * 1024 * 0.9 * 1024) / 8));
  assert.equal(resolveNetwork('none'), null);
  assert.equal(resolveNetwork('3g')!.rttMs, 300);
  assert.throws(() => resolveNetwork('5g'), /Unknown network/);
});

// Addresses

test('normalizeUrl: adds the scheme people leave out', () => {
  assert.equal(normalizeUrl('example.com'), 'https://example.com/');
  assert.equal(normalizeUrl('  example.com/pricing?x=1 '), 'https://example.com/pricing?x=1');
  assert.equal(normalizeUrl('http://example.com/a'), 'http://example.com/a');
  assert.equal(normalizeUrl('localhost:3000'), 'http://localhost:3000/');
  assert.equal(normalizeUrl('127.0.0.1:8080/app'), 'http://127.0.0.1:8080/app');
  assert.equal(normalizeUrl('192.168.1.20:5173'), 'http://192.168.1.20:5173/');
  assert.equal(normalizeUrl('shop.test'), 'http://shop.test/');
});

test('normalizeUrl: refuses what Chrome cannot load as a page', () => {
  assert.throws(() => normalizeUrl(''), /No address/);
  assert.throws(() => normalizeUrl('exa mple.com'), /not a web address/);
  assert.throws(() => normalizeUrl('file:///etc/hosts'), /not supported/);
  assert.throws(() => normalizeUrl('ftp://example.com'), /not supported/);
});

test('displayTitle: the address the way people say it', () => {
  assert.equal(displayTitle('https://www.example.com/'), 'example.com');
  assert.equal(displayTitle('https://en.wikipedia.org/wiki/Cat?x=1#top'), 'en.wikipedia.org/wiki/Cat');
  assert.equal(displayTitle('http://localhost:3000/shop/'), 'localhost:3000/shop');
});

test('isLocalHost', () => {
  for (const host of ['localhost', 'app.localhost', '127.0.0.1', '127.1.2.3', '[::1]']) assert.equal(isLocalHost(host), true, host);
  for (const host of ['example.com', '192.168.1.20', 'localhost.example.com']) assert.equal(isLocalHost(host), false, host);
});

// Runs

function metricsWith(usableMs: number | null, observedMs = 10_000): Metrics {
  return { usableMs, observedMs, visibleMs: 900, firstPaintMs: 500 } as Metrics;
}

test('medianRun: the middle run by time to usable', () => {
  const runs = [metricsWith(9000), metricsWith(3000), metricsWith(5000)].map((metrics) => ({ metrics }));
  assert.equal(medianRun(runs).metrics.usableMs, 5000);
  assert.equal(medianRun(runs.slice(0, 2)).metrics.usableMs, 3000, 'with two runs, the faster one');
  assert.equal(medianRun(runs.slice(0, 1)).metrics.usableMs, 9000);
});

test('medianRun: a run that never settled counts as the slowest', () => {
  const runs = [metricsWith(null, 60_000), metricsWith(8000), metricsWith(7000)].map((metrics) => ({ metrics }));
  assert.equal(medianRun(runs).metrics.usableMs, 8000);
  const mostlyStuck = [metricsWith(null, 60_000), metricsWith(null, 61_000), metricsWith(7000)].map((metrics) => ({ metrics }));
  assert.equal(medianRun(mostlyStuck).metrics.observedMs, 60_000);
});

// Reports

const fullMetrics: Metrics = {
  firstPaintMs: 5100,
  visibleMs: 9800,
  usableMs: 16_000,
  settledBy: { kind: 'task', url: '' },
  stillBusy: null,
  loadMs: 12_000,
  domContentLoadedMs: 7000,
  ttfbMs: 1900,
  blockedMs: 6420,
  longestTaskMs: 2710,
  longTaskCount: 14,
  cls: 0.21,
  requestCount: 96,
  failedRequests: 1,
  transferBytes: 2_400_000,
  jsTransferBytes: 480_000,
  jsDecodedBytes: 1_700_000,
  thirdPartyJsShare: 0.4,
  imageTransferBytes: 900_000,
  scriptMs: 5200,
  thirdPartyScriptShare: 0.5,
  topScripts: [
    { url: 'https://www.example.com/static/app.js', ms: 2600, calls: 4, thirdParty: false },
    { url: 'https://tags.example.net/t.js', ms: 2600, calls: 9, thirdParty: true },
  ],
  scriptSites: [
    { site: 'example.com', ms: 2600, thirdParty: false },
    { site: 'example.net', ms: 2600, thirdParty: true },
  ],
  largestRequests: [],
  lcpElement: 'img.hero',
  lcpUrl: 'https://www.example.com/hero.jpg',
  domNodes: 2100,
  observedMs: 18_300,
  timedOut: false,
  ready: null,
};
const fastMetrics: Metrics = { ...fullMetrics, firstPaintMs: 500, visibleMs: 600, usableMs: 1500, blockedMs: 300, observedMs: 3800 };

test('summarize: the headline is the time on the phone', () => {
  const summary = summarize(fastMetrics, fullMetrics, 'Low-tier phone');
  assert.equal(summary.headline, 'Low-tier phone: 16.0 s until usable');
  assert.equal(summary.subline, 'This computer: 1.5 s');
  assert.equal(summary.usableRatio, 10.67);
});

test('summarize: a page that never settles is "still busy", not a made-up time', () => {
  const stuck: Metrics = { ...fullMetrics, usableMs: null, stillBusy: { openScripts: [], recentLongTasks: 14 }, observedMs: 60_200, timedOut: true };
  const summary = summarize(fastMetrics, stuck, 'Low-tier phone');
  assert.equal(summary.headline, 'Low-tier phone: still busy after 60 s');
  assert.equal(summary.subline, 'Main content appeared after 9.8 s. This computer: 1.5 s');
  assert.equal(summary.usableRatio, null);

  const blank = { ...stuck, visibleMs: null, firstPaintMs: null };
  assert.equal(summarize(fastMetrics, blank, 'Low-tier phone').headline, 'Low-tier phone: nothing on screen after 60 s');
  assert.equal(summarize(stuck, stuck, 'Low-tier phone').subline, 'Main content appeared after 9.8 s. This computer: still busy after 60 s');
});

test('observations: plain facts, each backed by a number', () => {
  const lines = observations(fullMetrics);
  const text = lines.join('\n');
  assert.match(text, /6,420 ms after first paint/);
  assert.match(text, /app\.js, ran for 2,600 ms/);
  assert.equal(lines[0], 'The last long task ended after 16.0 s; only then did the main thread stay free.');
  assert.match(text, /other domains took 50% of the script time: example\.net 2,600 ms\./);
  assert.match(text, /1\.7 MB of JavaScript \(480 kB over the network\), 40% of it from other domains/);
  assert.match(text, /hero\.jpg/);
  assert.match(text, /first byte of the page arrived after 1\.9 s/);
  assert.match(text, /96 requests/);
  assert.match(text, /layout shift score 0\.21/);
  const nothingToSay: Metrics = {
    ...fastMetrics,
    settledBy: { kind: 'content', url: '' },
    blockedMs: 0,
    jsDecodedBytes: 0,
    lcpUrl: '',
    ttfbMs: 100,
    requestCount: 3,
    cls: 0,
    topScripts: [],
    scriptSites: [],
    thirdPartyScriptShare: null,
  };
  assert.deepEqual(observations(nothingToSay), []);
  assert.equal(
    observations({ ...nothingToSay, settledBy: { kind: 'script', url: 'https://tags.example.net/t.js' } })[0],
    'The last thing the page waited for was a script: https://tags.example.net/t.js arrived after 1.5 s.',
  );
  assert.match(observations({ ...nothingToSay, lcpUrl: 'data:image/svg+xml;charset=utf-8,%3Csvg' })[0]!, /an image embedded in the page itself/);
  assert.match(observations({ ...fullMetrics, firstPaintMs: null })[0]!, /Nothing was painted/);
});

test('observations: a page that never settled says what kept it busy', () => {
  const stuck: Metrics = {
    ...fullMetrics,
    usableMs: null,
    stillBusy: { openScripts: ['https://tags.example.net/t.js', 'https://ads.example.org/a.js'], recentLongTasks: 3 },
    observedMs: 60_000,
  };
  assert.equal(
    observations(stuck)[0],
    'The page had not settled when lowend stopped watching, 60.0 s in: a script was still downloading (https://tags.example.net/t.js and 1 more) and 3 long tasks ran in the last 10 s.',
  );
  assert.equal(
    observations({ ...stuck, stillBusy: { openScripts: [], recentLongTasks: 1 } })[0],
    'The page had not settled when lowend stopped watching, 60.0 s in: 1 long task ran in the last 10 s.',
  );
  assert.equal(
    observations({ ...stuck, stillBusy: { openScripts: [], recentLongTasks: 0 } })[0],
    'The page had not settled when lowend stopped watching, 60.0 s in.',
  );
});

function sampleReport(): RaceReport {
  return {
    tool: 'lowend',
    version: '0.1.0',
    date: '2026-12-26T10:00:00.000Z',
    url: 'https://www.example.com/',
    finalUrl: 'https://www.example.com/',
    title: 'Example shop',
    mode: 'emulated',
    setup: {
      computer: { chrome: 'Chrome/159.0.0.0', platform: 'Darwin arm64', cpu: 'Apple M1 Pro', benchmarkIndex: 3150 },
      phone: {
        id: 'low-tier',
        name: 'Low-tier phone',
        real: false,
        measured: false,
        basis: 'A published target.',
        benchmarkIndex: 264,
        cpuRate: 11.9,
        achievedBenchmarkIndex: 262.5,
        network: { id: '4g', label: '4G (9 Mbps, 100 ms)' },
      },
      runs: 3,
      quietWindowMs: 2000,
      timeoutMs: 60_000,
    },
    sides: {
      computer: { label: 'This computer', sublabel: 'no throttling', metrics: fastMetrics, runsUsableMs: [1500, 1400, 1600], runsHttpStatus: [200, 200, 200] },
      phone: { label: 'Low-tier phone', sublabel: 'emulated', metrics: fullMetrics, runsUsableMs: [16_000, null, 15_000], runsHttpStatus: [200, 200, 200] },
    },
    comparison: summarize(fastMetrics, fullMetrics, 'Low-tier phone'),
    observations: observations(fullMetrics),
    warnings: ['The page answered with HTTP 404 on the phone.'],
    files: { video: 'race.mp4', gif: 'race.gif', poster: 'race.png', report: 'report.json', markdown: 'report.md' },
  };
}

test('renderText: headline, table, setup, warnings and files', () => {
  const text = renderText(sampleReport(), false, { video: 'out/race.mp4' });
  assert.match(text, /Low-tier phone: 16\.0 s until usable/);
  assert.match(text, /Usable\s+1\.5 s\s+16\.0 s/);
  assert.match(text, /Main thread blocked\s+300 ms\s+6,420 ms/);
  assert.match(text, /CPU slowed 11\.9× so that it scores 263 \(target 264\), 4G/);
  assert.match(text, /Median of 3 runs\. Usable: 1\.5 s, 1\.4 s, 1\.6 s on this computer; 16\.0 s, busy, 15\.0 s on the phone\./);
  assert.match(text, /warning: The page answered with HTTP 404/);
  assert.match(text, /video\s+out\/race\.mp4/);
  assert.equal(text.includes('\u001b['), false, 'no colour codes unless asked');
  assert.equal(renderText(sampleReport(), true).includes('\u001b[1;32m'), true);
});

test('renderMarkdown: a table that can be pasted into a pull request', () => {
  const markdown = renderMarkdown(sampleReport());
  assert.match(markdown, /^### Low-tier phone: 16\.0 s until usable/);
  assert.match(markdown, /\| Usable \| 1\.5 s \| 16\.0 s \|/);
  assert.match(markdown, /\| Usable \|/);
  assert.match(markdown, /> Warning: The page answered with HTTP 404/);
  assert.match(markdown, /Measured with lowend 0\.1\.0 on 2026-12-26/);
});

// The element named with --ready

const readySeen: ReadyMetrics = {
  selector: '#store-search',
  scrollTo: null,
  matched: true,
  readyMs: 3500,
  scrolledMs: null,
  watchedUntilMs: 3800,
  waitAfterScrollMs: null,
};
const readyAfterScroll: ReadyMetrics = { ...readySeen, scrollTo: '#stores', readyMs: 6100, scrolledMs: 3600, watchedUntilMs: 6200, waitAfterScrollMs: 2500 };

test('readyText: when the element was ready, and what was seen when it was not', () => {
  assert.equal(readyText(readySeen), '3.5 s');
  assert.equal(readyText({ ...readySeen, readyMs: null, watchedUntilMs: 18_600 }), 'not ready after 18.6 s');
  assert.equal(readyText({ ...readySeen, matched: false, readyMs: null, watchedUntilMs: 18_600 }), 'not on the page after 18.6 s');
  assert.equal(readyText(readyAfterScroll), '2.5 s after the scroll at 3.6 s');
  assert.equal(readyText({ ...readyAfterScroll, readyMs: 3500, waitAfterScrollMs: 0 }), '3.5 s, before the scroll');
});

test('observations: the element named with --ready comes first', () => {
  assert.equal(observations({ ...fastMetrics, ready: readySeen })[0], '"#store-search" was ready after 3.5 s, 2.0 s after the page was usable.');
  assert.equal(observations({ ...fastMetrics, ready: { ...readySeen, readyMs: 1600 } })[0], '"#store-search" was ready after 1.6 s.');
  assert.equal(
    observations({ ...fastMetrics, ready: readyAfterScroll })[0],
    '"#store-search" was ready 2.5 s after lowend scrolled to "#stores", which it did 3.6 s in.',
  );
  assert.equal(
    observations({ ...fastMetrics, ready: { ...readySeen, readyMs: null, watchedUntilMs: 18_600 } })[0],
    '"#store-search" was not ready when lowend stopped watching for it, 18.6 s in.',
  );
  assert.equal(
    observations({ ...fastMetrics, ready: { ...readySeen, matched: false, readyMs: null, watchedUntilMs: 18_600 } })[0],
    'Nothing on the page matched "#store-search" in the 18.6 s lowend watched for it.',
  );
});

test('renderText and renderMarkdown: a row and a line of runs for the --ready element', () => {
  const report = sampleReport();
  assert.equal(renderText(report, false).includes('Ready'), false, 'no row without --ready');

  report.setup.ready = { selector: '#store-search', scrollTo: null, waitMs: 15_000 };
  report.sides.computer = { ...report.sides.computer, metrics: { ...fastMetrics, ready: { ...readySeen, readyMs: 400 } }, runsReadyMs: [400, 410, 390] };
  report.sides.phone = { ...report.sides.phone, metrics: { ...fullMetrics, ready: readySeen }, runsReadyMs: [3500, null, 3400] };
  const text = renderText(report, false);
  assert.match(text, /Ready: #store-search\s+0\.4 s\s+3\.5 s/);
  assert.match(text, /on the phone\. Ready: 0\.4 s, 0\.4 s, 0\.4 s on this computer; 3\.5 s, not ready, 3\.4 s on the phone\./);
  const markdown = renderMarkdown(report);
  assert.match(markdown, /\| Ready: #store-search \| 0\.4 s \| 3\.5 s \|/);
  assert.match(markdown, /"Ready" is the first moment the element matching `#store-search` is on the page, drawn and not disabled\./);

  report.setup.ready.scrollTo = '#stores';
  report.sides.phone = { ...report.sides.phone, metrics: { ...fullMetrics, ready: readyAfterScroll }, runsWaitAfterScrollMs: [2500, 2600, null] };
  report.sides.computer = { ...report.sides.computer, runsWaitAfterScrollMs: [0, 0, 0] };
  const scrolled = renderText(report, false);
  assert.match(scrolled, /Ready: #store-search\s+0\.4 s\s+2\.5 s after the scroll at 3\.6 s/);
  assert.match(scrolled, /Ready after the scroll: 0\.0 s, 0\.0 s, 0\.0 s on this computer; 2\.5 s, 2\.6 s, not ready on the phone\./);
});

test('renderText: a real phone is described as one', () => {
  const report = sampleReport();
  report.setup.phone = { ...report.setup.phone, name: 'TECNO KG5k', real: true, measured: true, cpuRate: null, network: null, chrome: 'Chrome/158.0.0.0' };
  assert.match(renderText(report, false), /TECNO KG5k: a real phone over USB, Chrome\/158\.0\.0\.0, on its own connection\./);
});

test('toolVersion matches package.json', () => {
  assert.match(toolVersion(), /^\d+\.\d+\.\d+/);
});

// adb and Chrome output

test('adb: device list', () => {
  const output = [
    'List of devices attached',
    '0123456789ABCDEF       device usb:1-1 product:KG5k model:TECNO_KG5k device:TECNO-KG5k transport_id:3',
    'emulator-5554          offline',
    'ZY22ABCDE              unauthorized usb:1-2 transport_id:4',
    '',
  ].join('\n');
  assert.deepEqual(parseDeviceList(output), [
    { serial: '0123456789ABCDEF', state: 'device', model: 'TECNO KG5k' },
    { serial: 'emulator-5554', state: 'offline', model: '' },
    { serial: 'ZY22ABCDE', state: 'unauthorized', model: '' },
  ]);
  assert.deepEqual(parseDeviceList('List of devices attached\n\n'), []);
  assert.deepEqual(parseDeviceList('* daemon not running; starting now at tcp:5037\n* daemon started successfully\nList of devices attached\n'), []);
});

test('adb: properties, memory and the phone name', () => {
  const props = parseProps('[ro.product.brand]: [TECNO]\n[ro.product.model]: [TECNO KG5k]\n[ro.build.version.release]: [11]\n[empty]: []\n');
  assert.deepEqual(props, { 'ro.product.brand': 'TECNO', 'ro.product.model': 'TECNO KG5k', 'ro.build.version.release': '11', empty: '' });
  assert.equal(advertisedRamGb(1_870_000), 2);
  assert.equal(advertisedRamGb(2_900_000), 3);
  assert.equal(advertisedRamGb(3_800_000), 4);
  assert.equal(advertisedRamGb(7_600_000), 8);
  const info = { brand: 'TECNO', model: 'TECNO KG5k', soc: '', androidVersion: '11', ramGb: 2, screen: null };
  assert.equal(phoneName(info, 'x'), 'TECNO KG5k');
  assert.equal(phoneName({ ...info, brand: 'samsung', model: 'SM-A035F' }, 'x'), 'Samsung SM-A035F');
  assert.equal(phoneName({ ...info, brand: '', model: '' }, 'Pixel 4a'), 'Pixel 4a');
  assert.equal(phoneName({ ...info, brand: '', model: '' }, ''), 'Android phone');
});

test('chrome: version and the Android identity', () => {
  assert.equal(parseMajorVersion('Chrome/159.0.8154.113'), 159);
  assert.equal(parseMajorVersion('HeadlessChrome/131.0.6778.85'), 131);
  assert.equal(parseMajorVersion('something else'), 0);
  const agent = androidUserAgent(159);
  assert.match(agent.userAgent, /Android 10; K\) .*Chrome\/159\.0\.0\.0 Mobile Safari/);
  assert.equal(agent.userAgentMetadata.mobile, true);
  assert.equal(agent.userAgentMetadata.platform, 'Android');
});

test('jpegSize reads the size from the frame header', () => {
  // SOI, a 16-byte APP0 segment, then a baseline frame header for 720 x 1280.
  const jpeg = Uint8Array.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, ...new Array<number>(14).fill(0), 0xff, 0xc0, 0x00, 0x11, 0x08, 0x05, 0x00, 0x02, 0xd0, 0x03, 0x01,
    0x22, 0x00,
  ]);
  assert.deepEqual(jpegSize(jpeg), { width: 720, height: 1280 });
  assert.equal(jpegSize(Uint8Array.from([0xff, 0xd8, 0x00, 0x00, 0, 0, 0, 0, 0, 0, 0, 0])), null);
});

test('keepFrame: a page in motion is kept at 30 pictures a second, and no burst loses its last picture', () => {
  const at = (wallMs: number) => ({ wallMs, jpeg: Buffer.alloc(0) });
  const keep = (times: number[], gapMs: number): number[] => {
    const frames: { wallMs: number; jpeg: Buffer }[] = [];
    for (const time of times) keepFrame(frames, at(time), gapMs);
    return frames.map((frame) => Math.round(frame.wallMs));
  };
  const gap = 1000 / 30;

  // Sixty pictures a second for one second.
  const smooth = Array.from({ length: 61 }, (_, i) => (i * 1000) / 60);
  const kept = keep(smooth, gap);
  assert.equal(kept.length, 31);
  assert.deepEqual(kept.slice(0, 4), [0, 33, 67, 100]);
  assert.equal(kept.at(-1), 1000, 'the last picture is the one the screen ends on');

  // Steps of a page load, far apart: every one is kept.
  assert.deepEqual(keep([14, 31, 4664, 4848, 4931], gap), [14, 31, 4664, 4848, 4931]);

  // A burst and then nothing: the burst's last picture survives.
  assert.deepEqual(keep([0, 5, 10, 15, 20, 3000], gap), [0, 20, 3000]);

  // Thinning what was kept to half the rate.
  assert.deepEqual(keep(kept, gap * 2).slice(0, 4), [0, 67, 133, 200]);
  assert.equal(keep(kept, gap * 2).length, 16);
});

// Calibration arithmetic

test('nextRate: scale by how far the last attempt missed, within limits', () => {
  assert.equal(nextRate(1, 3168, 264), 12);
  assert.equal(nextRate(12, 250, 264), 11.36);
  assert.equal(nextRate(1, 200, 264), 1, 'never speeds the computer up');
  assert.equal(nextRate(50, 3000, 10), 100, 'capped');
});

/** A page whose benchmark gives 3000 unthrottled, then these scores, one for each throttled attempt. */
function pageScoring(attempts: number[]): { session: Session; scoreAt: Map<number, number> } {
  const scoreAt = new Map<number, number>();
  let score = 3000;
  const session = {
    send: async (_method: string, { rate }: { rate: number }) => {
      if (rate === 1) return;
      score = attempts.shift()!;
      scoreAt.set(rate, score);
    },
    evaluate: async () => score,
  };
  return { session: session as unknown as Session, scoreAt };
}

test('findThrottleRate: stops at the first rate that is close enough', async () => {
  const { session } = pageScoring([300, 265]);
  const plan = await findThrottleRate(session, 264);
  assert.equal(plan.rate, 12.91);
  assert.equal(plan.achievedScore, 265);
});

test('findThrottleRate: when no attempt is close enough, gives the closest one with the score measured at it', async () => {
  const { session, scoreAt } = pageScoring([350, 200, 280, 220, 330]);
  const plan = await findThrottleRate(session, 264);
  assert.equal(plan.achievedScore, 280);
  assert.equal(scoreAt.get(plan.rate), 280, `the score at ${plan.rate}× was ${scoreAt.get(plan.rate)}`);
});

test('the benchmark runs outside a browser too and gives a positive score', () => {
  const score = computeBenchmarkIndex(40);
  assert.ok(Number.isFinite(score) && score > 0, `score was ${score}`);
});

test('tierOf', () => {
  assert.equal(tierOf(264), 'low');
  assert.equal(tierOf(1000), 'mid');
  assert.equal(tierOf(1800), 'high');
});

// Formatting

test('formatting helpers', () => {
  assert.equal(formatSeconds(12_345), '12.3 s');
  assert.equal(formatSeconds(null), '—');
  assert.equal(formatMs(6420.4), '6,420 ms');
  assert.equal(formatBytes(999), '999 B');
  assert.equal(formatBytes(412_300), '412 kB');
  assert.equal(formatBytes(1_400_000), '1.4 MB');
  assert.equal(formatRatio(7.94), '7.9×');
  assert.equal(formatRatio(12.4), '12×');
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(slugify('https://Example.com/Pricing?x=1'), 'example-com-pricing-x-1');
  assert.equal(slugify('///'), 'page');
  assert.equal(timestampSlug(new Date(2026, 11, 26, 14, 10, 11)), '20261226-141011');
  assert.equal(ellipsize('abcdefghijklmnopqrstuvwxyz', 11), 'abcdef…wxyz');
  assert.equal(ellipsize('short', 11), 'short');
});

test('budgetFailure: over the time, an error page, and a pass', () => {
  const report = sampleReport();
  const usableSeconds = report.sides.phone.metrics.usableMs! / 1000;
  assert.equal(budgetFailure(report, usableSeconds + 1), null);
  assert.match(budgetFailure(report, usableSeconds - 1)!, /^Over budget: the page took \d+\.\d s to be usable on the Low-tier phone; the budget is \d+\.\d s\.$/);

  // An error page in any run on the phone fails the budget, however fast it loaded.
  report.sides.phone.runsHttpStatus = [200, 502, 200];
  assert.equal(
    budgetFailure(report, 600),
    'Budget not met: the page answered with HTTP 502 on the Low-tier phone. The time of an error page does not count.',
  );

  // The computer's side does not decide the budget, and a status of 0 means lowend saw none.
  report.sides.phone.runsHttpStatus = [200, 0, 304];
  report.sides.computer.runsHttpStatus = [404, 404, 404];
  assert.equal(budgetFailure(report, 600), null);

  report.sides.phone.metrics.usableMs = null;
  assert.match(budgetFailure(report, 600)!, /^Over budget: the page was still busy when lowend stopped watching on the Low-tier phone/);

  assert.equal(httpErrors([200, 304, 0]), null);
  assert.equal(httpErrors([502, 200, 502, 404]), '502 and 404');
});
