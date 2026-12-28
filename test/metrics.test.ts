import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  blockedTime,
  blockingDownloads,
  computeMetrics,
  isNetworkUrl,
  isThirdParty,
  quietAt,
  siteOf,
  type CaptureFacts,
  type PageObservation,
  type RequestRecord,
} from '../src/metrics.js';

const WINDOW = 2000;

function quiet(tasks: [number, number][], downloads: [number, number | null][], observedUntilMs: number, fromMs = 1000): number | null {
  return quietAt({ fromMs, tasks, downloads, observedUntilMs, windowMs: WINDOW });
}

test('quietAt: a page with no work is quiet from the start', () => {
  assert.equal(quiet([], [], 5000), 1000);
});

test('quietAt: needs a whole window of observed time', () => {
  assert.equal(quiet([], [], 2999), null);
  assert.equal(quiet([], [], 3000), 1000);
});

test('quietAt: quiet begins when the last long task ends', () => {
  const tasks: [number, number][] = [
    [1200, 400],
    [1700, 900],
    [2800, 300],
  ];
  assert.equal(quiet(tasks, [], 6000), 3100);
  assert.equal(quiet(tasks, [], 5000), null, 'the window after the last task was not fully observed');
});

test('quietAt: a gap shorter than the window is not quiet', () => {
  const tasks: [number, number][] = [
    [1100, 200],
    [3000, 500],
  ];
  // 1300 to 3000 is only 1.7 s.
  assert.equal(quiet(tasks, [], 9000), 3500);
});

test('quietAt: the start itself can fall inside a long task', () => {
  assert.equal(quiet([[800, 600]], [], 9000), 1400);
});

test('quietAt: a short task now and then does not keep the page busy for ever', () => {
  // A 60 ms task every 1.5 s blocks 10 ms each time: within the budget.
  const ticking: [number, number][] = Array.from({ length: 20 }, (_, i) => [1500 + i * 1500, 60]);
  assert.equal(quiet(ticking, [], 40_000), 1000);
  // Back-to-back 60 ms tasks are real work. Each blocks 10 ms, so the page is quiet
  // only once no more than five of them are left: that is all the 50 ms budget allows.
  const busy: [number, number][] = Array.from({ length: 100 }, (_, i) => [1000 + i * 61, 60]);
  const endOfTask = (index: number): number => 1000 + index * 61 + 60;
  assert.equal(quiet(busy, [], 40_000), endOfTask(94));
});

test('quietAt: a long task that starts at the end of the window still counts', () => {
  const tasks: [number, number][] = [[2990, 4000]];
  assert.equal(quiet(tasks, [], 20_000), 6990);
});

test('quietAt: a script that is still downloading is work to come', () => {
  // First paint at 1 s, one big bundle downloads until 8 s, then runs for 3 s.
  const tasks: [number, number][] = [[8000, 3000]];
  const downloads: [number, number | null][] = [[500, 8000]];
  assert.equal(quiet(tasks, downloads, 20_000), 11_000);
  // Without the download rule the page would be called quiet at first paint.
  assert.equal(quiet(tasks, [], 20_000), 1000);
});

test('quietAt: a script that arrives and runs quickly ends the wait when it arrives', () => {
  assert.equal(quiet([], [[500, 4000]], 20_000), 4000);
});

test('quietAt: a download that never finishes means never quiet', () => {
  assert.equal(quiet([], [[500, null]], 60_000), null);
});

test('quietAt: a script that starts inside the window pushes quiet back', () => {
  const downloads: [number, number | null][] = [[2500, 2600]];
  assert.equal(quiet([], downloads, 20_000), 2600);
});

test('isNetworkUrl: only http and https are fetched over the network', () => {
  assert.equal(isNetworkUrl('https://example.com/app.js'), true);
  assert.equal(isNetworkUrl('HTTP://example.com/'), true);
  assert.equal(isNetworkUrl('blob:https://example.com/0fc6e46d-93a2'), false);
  assert.equal(isNetworkUrl('data:text/javascript,1'), false);
  assert.equal(isNetworkUrl('about:blank'), false);
});

test('blockingDownloads: scripts and the page itself', () => {
  const request = (type: string, isPage: boolean, startMs: number, endMs: number | null, url = 'https://example.com/x'): RequestRecord => ({
    url,
    type,
    isPage,
    mimeType: '',
    status: 200,
    startMs,
    endMs,
    transferBytes: 0,
    decodedBytes: 0,
    failed: false,
    fromCache: false,
  });
  const downloads = blockingDownloads([
    request('Document', true, 0, 300),
    request('Document', false, 400, 900),
    request('Image', false, 350, 5000),
    request('Script', false, 320, 1200),
    request('Script', false, 1300, null),
    // A worker started from a blob: Chrome reports the request and never reports its end.
    request('Script', false, 1400, null, 'blob:https://example.com/0fc6e46d-93a2'),
  ]);
  assert.deepEqual(downloads, [
    [0, 300],
    [320, 1200],
    [1300, null],
  ]);
});

test('blockedTime: counts the part of each task beyond 50 ms, inside the range', () => {
  const tasks: [number, number][] = [
    [0, 100],
    [1000, 250],
    [2000, 40],
  ];
  assert.equal(blockedTime(tasks, 0, 5000), 50 + 200);
  assert.equal(blockedTime(tasks, 1100, 5000), 100, 'only 150 ms of the second task is inside the range');
  assert.equal(blockedTime(tasks, 0, 1100), 50 + 50);
});

test('siteOf: registrable domain, approximately', () => {
  assert.equal(siteOf('www.example.com'), 'example.com');
  assert.equal(siteOf('a.b.example.com'), 'example.com');
  assert.equal(siteOf('www.bbc.co.uk'), 'bbc.co.uk');
  assert.equal(siteOf('shop.example.com.au'), 'example.com.au');
  assert.equal(siteOf('someone.github.io'), 'someone.github.io');
  assert.equal(siteOf('localhost'), 'localhost');
  assert.equal(siteOf('127.0.0.1'), '127.0.0.1');
});

test('isThirdParty', () => {
  const page = 'https://www.example.com/pricing';
  assert.equal(isThirdParty('https://cdn.example.com/app.js', page), false);
  assert.equal(isThirdParty('https://www.googletagmanager.com/gtm.js', page), true);
  assert.equal(isThirdParty('data:text/javascript,1', page), false);
  assert.equal(isThirdParty('not a url', page), false);
});

function facts(overrides: Partial<CaptureFacts> & { page: PageObservation }): CaptureFacts {
  return {
    pageUrl: 'https://www.example.com/',
    pageOffsetMs: 100,
    requests: [],
    loadEventMs: 900,
    domContentLoadedMs: 700,
    observedMs: 10_000,
    timedOut: false,
    quietWindowMs: WINDOW,
    ...overrides,
  };
}

const observation: PageObservation = {
  url: 'https://www.example.com/',
  title: 'Example',
  timeOrigin: 1_700_000_000_000,
  now: 9900,
  fcp: 400,
  lcp: 900,
  lcpElement: 'img.hero',
  lcpUrl: 'https://www.example.com/hero.jpg',
  lcpSize: 90_000,
  cls: 0.02,
  tasks: [
    [500, 300],
    [1500, 1200],
  ],
  scripts: {
    'https://www.example.com/app.js': [900, 3],
    'https://tags.example.net/t.js': [300, 2],
  },
  ttfb: 120,
  domContentLoaded: 600,
  load: 800,
  domNodes: 420,
};

test('computeMetrics: the --ready element, and the wait after a scroll', () => {
  assert.equal(computeMetrics(facts({ page: observation })).ready, null, 'nothing was named');

  const seen = { selector: '#search', scrollTo: null, matched: true, readyMs: 3499.6, scrolledMs: null, watchedUntilMs: 3812.2 };
  assert.deepEqual(computeMetrics(facts({ page: observation, ready: seen })).ready, {
    selector: '#search',
    scrollTo: null,
    matched: true,
    readyMs: 3500,
    scrolledMs: null,
    watchedUntilMs: 3812,
    waitAfterScrollMs: null,
  });

  const scrolled = { ...seen, scrollTo: '#stores', scrolledMs: 3600.2 };
  assert.equal(computeMetrics(facts({ page: observation, ready: { ...scrolled, readyMs: 6100.4 } })).ready!.waitAfterScrollMs, 2500);
  assert.equal(computeMetrics(facts({ page: observation, ready: scrolled })).ready!.waitAfterScrollMs, 0, 'ready before the scroll: no wait');
  assert.equal(computeMetrics(facts({ page: observation, ready: { ...scrolled, readyMs: null } })).ready!.waitAfterScrollMs, null, 'never ready');
});

test('computeMetrics: times are shifted to the start of the navigation', () => {
  const metrics = computeMetrics(facts({ page: observation }));
  assert.equal(metrics.firstPaintMs, 500);
  assert.equal(metrics.visibleMs, 1000);
  assert.equal(metrics.usableMs, 2800);
  assert.deepEqual(metrics.settledBy, { kind: 'task', url: '' });
  assert.equal(metrics.stillBusy, null);
  assert.equal(metrics.ttfbMs, 220);
  assert.equal(metrics.longTaskCount, 2);
  assert.equal(metrics.longestTaskMs, 1200);
  // From first paint (500): 300 ms task from 600 gives 250, 1200 ms task gives 1150.
  assert.equal(metrics.blockedMs, 250 + 1150);
  assert.equal(metrics.scriptMs, 1200);
  assert.equal(metrics.thirdPartyScriptShare, 0.25);
  assert.equal(metrics.topScripts[0]!.url, 'https://www.example.com/app.js');
  assert.equal(metrics.topScripts[1]!.thirdParty, true);
  assert.deepEqual(metrics.scriptSites, [
    { site: 'example.com', ms: 900, thirdParty: false },
    { site: 'example.net', ms: 300, thirdParty: true },
  ]);
});

test('computeMetrics: with no work going on, a page is usable when its main content appears', () => {
  const metrics = computeMetrics(facts({ page: { ...observation, tasks: [], lcp: 3000 } }));
  assert.equal(metrics.usableMs, 3100);
  assert.deepEqual(metrics.settledBy, { kind: 'content', url: '' });
});

test('computeMetrics: work after the main content appears counts, even after an idle stretch', () => {
  // A placeholder is painted at 0.5 s, the page then waits for data with nothing to do,
  // shows the content at 4.1 s and works on it until 5.1 s.
  const metrics = computeMetrics(facts({ page: { ...observation, lcp: 4000, tasks: [[4200, 800]] } }));
  assert.equal(metrics.firstPaintMs, 500);
  assert.equal(metrics.visibleMs, 4100);
  assert.equal(metrics.usableMs, 5100);
  assert.equal(metrics.blockedMs, 750);
});

test('computeMetrics: a page that never settles has no usable time', () => {
  const tasks: [number, number][] = Array.from({ length: 95 }, (_, i) => [400 + i * 100, 95]);
  const metrics = computeMetrics(facts({ page: { ...observation, tasks }, timedOut: true }));
  assert.equal(metrics.usableMs, null);
  assert.equal(metrics.visibleMs, 1000);
  assert.equal(metrics.timedOut, true);
  assert.deepEqual(metrics.stillBusy, { openScripts: [], recentLongTasks: 95 });
});

test('computeMetrics: a script that never arrives keeps the page busy and is named', () => {
  const script = (url: string, endMs: number | null): RequestRecord => ({
    url,
    type: 'Script',
    isPage: false,
    mimeType: '',
    status: 0,
    startMs: 700,
    endMs,
    transferBytes: 0,
    decodedBytes: 0,
    failed: false,
    fromCache: false,
  });
  const page = { ...observation, tasks: [] as [number, number][] };
  const hung = computeMetrics(facts({ page, requests: [script('https://tags.example.net/t.js', null)], timedOut: true }));
  assert.equal(hung.usableMs, null);
  assert.deepEqual(hung.stillBusy, { openScripts: ['https://tags.example.net/t.js'], recentLongTasks: 0 });

  // The same request to a blob: address is not a download at all.
  const worker = computeMetrics(facts({ page, requests: [script('blob:https://www.example.com/0fc6e46d', null)] }));
  assert.equal(worker.usableMs, 1000);
  assert.equal(worker.stillBusy, null);

  // And a script that does arrive only delays the page until it has.
  const late = computeMetrics(facts({ page, requests: [script('https://www.example.com/app.js', 4200)] }));
  assert.equal(late.usableMs, 4200);
  assert.deepEqual(late.settledBy, { kind: 'script', url: 'https://www.example.com/app.js' });
  assert.equal(hung.settledBy, null);

  // Script time in inline scripts belongs to the page's own domain.
  const inline = computeMetrics(facts({ page: { ...page, scripts: { '(inline)': [400, 2], 'https://cdn.example.com/a.js': [100, 1] } } }));
  assert.deepEqual(inline.scriptSites, [{ site: 'example.com', ms: 500, thirdParty: false }]);
});

test('computeMetrics: nothing observed', () => {
  const metrics = computeMetrics(facts({ page: null as unknown as PageObservation }));
  assert.equal(metrics.firstPaintMs, null);
  assert.equal(metrics.usableMs, null);
  assert.equal(metrics.blockedMs, 0);
});

test('computeMetrics: request totals and JavaScript shares', () => {
  const request = (url: string, type: string, transferBytes: number, decodedBytes: number, failed = false): RequestRecord => ({
    url,
    type,
    isPage: type === 'Document',
    mimeType: '',
    status: failed ? 0 : 200,
    startMs: 0,
    endMs: 100,
    transferBytes,
    decodedBytes,
    failed,
    fromCache: false,
  });
  const metrics = computeMetrics(
    facts({
      page: { ...observation, tasks: [] },
      requests: [
        request('https://www.example.com/', 'Document', 5000, 20_000),
        request('https://www.example.com/app.js', 'Script', 100_000, 300_000),
        request('https://tags.example.net/t.js', 'Script', 40_000, 100_000),
        request('https://www.example.com/hero.jpg', 'Image', 250_000, 250_000),
        request('https://ads.example.org/pixel', 'Image', 0, 0, true),
      ],
    }),
  );
  assert.equal(metrics.requestCount, 5);
  assert.equal(metrics.failedRequests, 1);
  assert.equal(metrics.transferBytes, 395_000);
  assert.equal(metrics.jsTransferBytes, 140_000);
  assert.equal(metrics.jsDecodedBytes, 400_000);
  assert.equal(metrics.thirdPartyJsShare, 0.25);
  assert.equal(metrics.imageTransferBytes, 250_000);
  assert.equal(metrics.largestRequests[0]!.url, 'https://www.example.com/hero.jpg');
});
