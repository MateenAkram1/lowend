/**
 * End to end: a real Chrome loads a small local page on both sides, and the
 * race writes its video, GIF, picture and report. Skipped where no Chrome is installed.
 */

import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { findChrome } from '../src/chrome.js';
import { race } from '../src/race.js';
import type { RaceReport } from '../src/report.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Fixture shop</title><link rel="stylesheet" href="/slow.css"></head>
<body><header>Fixture shop</header><div class="hero">Big sale today</div>
<p>Some text so there is something to paint.</p><div id="list"></div>
<div id="far" style="margin-top:3000px;height:80px"><button id="go" disabled>Go</button></div>
<script src="/app.js"></script></body></html>`;

const STYLES = `body{font:18px system-ui;margin:0}header{background:#124;color:#fff;padding:16px;font-size:22px}
.hero{background:#fc3;height:220px;display:flex;align-items:center;justify-content:center;font-size:30px;font-weight:700}
p{margin:16px}.card{margin:10px;padding:18px;background:#eef;border-radius:8px}`;

// One burst of work while loading, then three more that each add an item to the page.
// Far below the first screen, a button that is switched on 200 ms after the visitor gets there.
const SCRIPT = `function work(n){let x=0;for(let i=0;i<n;i++){x+=Math.sqrt(i)%7}return x}
work(8e6);
let k=0;const t=setInterval(()=>{work(5e6);const d=document.createElement('div');d.className='card';
d.textContent='Item '+(++k);document.getElementById('list').appendChild(d);if(k>=3)clearInterval(t)},60);
new IntersectionObserver((seen,observer)=>{if(!seen[0].isIntersecting)return;observer.disconnect();
setTimeout(()=>{document.getElementById('go').disabled=false},200)}).observe(document.getElementById('far'));`;

/** The throwaway browser profiles that the lowend with this process id has in the temporary folder right now. */
function browserProfiles(pid: number): string[] {
  return readdirSync(tmpdir()).filter((name) => name.startsWith(`lowend-chrome-${pid}-`));
}

function hasChrome(): boolean {
  try {
    findChrome();
    return true;
  } catch {
    return false;
  }
}

interface Finished {
  code: number;
  stdout: string;
  stderr: string;
  /** Browser profiles the command left in the temporary folder. There should be none. */
  profilesLeft: string[];
}

function runCli(args: string[]): Promise<Finished> {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [CLI, ...args], { timeout: 180_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolve({ code, stdout, stderr, profilesLeft: browserProfiles(child.pid!) });
    });
  });
}

let server: Server;
let url = '';
let outDir = '';

before(async () => {
  server = createServer((request, response) => {
    if (request.url === '/') {
      response.writeHead(200, { 'content-type': 'text/html' }).end(PAGE);
    } else if (request.url === '/slow.css') {
      setTimeout(() => response.writeHead(200, { 'content-type': 'text/css' }).end(STYLES), 150);
    } else if (request.url === '/app.js') {
      response.writeHead(200, { 'content-type': 'text/javascript' }).end(SCRIPT);
    } else if (request.url === '/broken') {
      // What a proxy sends when the site behind it is down: small, and so very fast.
      response.writeHead(502, { 'content-type': 'text/html' }).end('<!doctype html><title>502</title><h1>502 Bad Gateway</h1>');
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  outDir = mkdtempSync(join(tmpdir(), 'lowend-e2e-'));
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(outDir, { recursive: true, force: true });
});

test('command line: help, version and mistakes need no browser', async () => {
  const help = await runCli(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /lowend race <url>/);

  const version = await runCli(['--version']);
  assert.equal(version.code, 0);
  assert.match(version.stdout.trim(), /^\d+\.\d+\.\d+$/);

  const devices = await runCli(['devices']);
  assert.equal(devices.code, 0);
  assert.match(devices.stdout, /low-tier\s+Low-tier phone: score 264/);

  for (const [args, message] of [
    [['race'], /No address given/],
    [['race', 'example.com', '--runs', '0'], /--runs must be a whole number/],
    [['race', 'example.com', '--speed', 'fast'], /Unknown option|--speed/],
    [['race', 'example.com', '--phone', 'no-such-phone'], /Unknown phone/],
    [['race', 'example.com', '--device', '--phone', 'low-tier'], /cannot be combined/],
    [['race', 'example.com', '--scroll-to', '#stores'], /--scroll-to goes with --ready/],
    [['race', 'example.com', '--ready', ' '], /--ready needs a CSS selector/],
    [['fly'], /Unknown command "fly"/],
  ] as const) {
    const result = await runCli([...args]);
    assert.equal(result.code, 1, args.join(' '));
    assert.match(result.stderr, message, args.join(' '));
    assert.equal(result.stderr.includes('    at '), false, 'a mistake in the command is not a crash');
  }
});

test('race: films both sides and writes every file', { skip: hasChrome() ? false : 'no Chrome on this machine', timeout: 240_000 }, async (t) => {
  const messages: string[] = [];
  const { report } = await race({
    url,
    phone: 'low-tier',
    network: 'none',
    device: false,
    outDir,
    runs: 1,
    timeoutMs: 90_000,
    ready: '#list .card:nth-child(3)',
    video: true,
    gif: true,
    log: (message) => messages.push(message),
  });

  const computer = report.sides.computer.metrics;
  const phone = report.sides.phone.metrics;
  assert.equal(report.title, 'Fixture shop');
  assert.equal(report.mode, 'emulated');
  assert.equal(report.finalUrl, url);
  assert.ok(report.setup.phone.cpuRate! >= 1);
  assert.ok(report.setup.computer.benchmarkIndex! > 0);

  // Both sides painted, settled, and saw the same page.
  for (const metrics of [computer, phone]) {
    assert.ok(metrics.firstPaintMs !== null && metrics.firstPaintMs >= 150, 'first paint waits for the slow style sheet');
    assert.ok(metrics.visibleMs !== null && metrics.usableMs !== null);
    assert.ok(metrics.usableMs >= metrics.visibleMs);
    assert.equal(metrics.timedOut, false);
    assert.ok(metrics.requestCount >= 3);
    assert.ok(metrics.jsDecodedBytes > 200);
    // The third item is added by the third round of work, at least 150 ms of style sheet and 180 ms of timer in.
    assert.ok(metrics.ready && metrics.ready.matched && metrics.ready.readyMs !== null, 'the third item was seen');
    assert.ok(metrics.ready.readyMs >= 330 && metrics.ready.readyMs <= metrics.ready.watchedUntilMs, `ready after ${metrics.ready.readyMs} ms`);
    assert.equal(metrics.ready.scrolledMs, null, 'nobody asked for a scroll');
  }
  assert.deepEqual(report.setup.ready, { selector: '#list .card:nth-child(3)', scrollTo: null, waitMs: 15_000 });
  assert.deepEqual(report.sides.phone.runsReadyMs, [phone.ready!.readyMs]);
  assert.match(report.observations[0]!, /^"#list \.card:nth-child\(3\)" was ready after \d+\.\d s/);
  if (report.setup.phone.cpuRate! > 1.5) {
    assert.ok(phone.usableMs! > computer.usableMs!, `phone ${phone.usableMs} ms, computer ${computer.usableMs} ms`);
    assert.ok(phone.longTaskCount >= 2, `saw ${phone.longTaskCount} long tasks on the phone`);
    assert.ok(phone.blockedMs > computer.blockedMs);
  }
  assert.match(report.comparison.headline, /^Low-tier phone: \d+\.\d s until usable$/);
  assert.match(report.comparison.subline, /^This computer: \d+\.\d s$/);
  assert.ok(messages.some((message) => message.startsWith('Loading on the emulated Low-tier phone')));

  // The files.
  const read = (name: string): Buffer => readFileSync(join(outDir, name));
  assert.deepEqual([...read('race.png').subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(read('race.gif').subarray(0, 6).toString('latin1'), 'GIF89a');
  assert.ok(read('race.gif').length > 5000);
  // Google Chrome carries an H.264 encoder on every platform. Other Chromium builds may not.
  const browser = findChrome();
  t.diagnostic(`browser: ${browser}; race.mp4 ${report.files.video ? 'written' : 'not written'}`);
  if (/google[-\\/ ]chrome/i.test(browser)) assert.ok(report.files.video, 'Google Chrome can encode the MP4');
  if (report.files.video) {
    const video = read('race.mp4');
    assert.equal(video.subarray(4, 8).toString('latin1'), 'ftyp');
    assert.ok(video.includes(Buffer.from('avcC')));
    assert.ok(video.length > 20_000);
  } else {
    assert.ok(report.warnings.some((warning) => warning.includes('H.264')));
  }
  assert.deepEqual(JSON.parse(read('report.json').toString('utf8')), JSON.parse(JSON.stringify(report)));
  assert.match(read('report.md').toString('utf8'), /^### Low-tier phone: /);

  // A finished race leaves no browser profile behind.
  assert.deepEqual(browserProfiles(process.pid), []);
});

test('command line: JSON output and the budget exit code', { skip: hasChrome() ? false : 'no Chrome on this machine', timeout: 240_000 }, async () => {
  const dir = join(outDir, 'cli');
  const common = ['race', url, '--phone', 'mid-tier', '--network', 'none', '--no-video', '--no-gif', '--json', '--out', dir];

  const over = await runCli([...common, '--budget', '0.1']);
  assert.equal(over.code, 2, over.stderr);
  assert.match(over.stderr, /Over budget: the page took \d+\.\d s to be usable on the Mid-tier phone; the budget is 0\.1 s\./);
  const report = JSON.parse(over.stdout) as RaceReport;
  assert.equal(report.tool, 'lowend');
  assert.equal(report.setup.phone.id, 'mid-tier');
  assert.equal(report.setup.phone.network, null);
  assert.deepEqual(report.files, { poster: 'race.png', report: 'report.json', markdown: 'report.md' });
  assert.deepEqual([...readFileSync(join(dir, 'race.png')).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  assert.deepEqual(over.profilesLeft, [], 'the command removes its browser profile');

  const within = await runCli([...common, '--budget', '120']);
  assert.equal(within.code, 0, within.stderr);
  assert.deepEqual(within.profilesLeft, []);
});

test('command line: an error page fails the budget, however fast it is', { skip: hasChrome() ? false : 'no Chrome on this machine', timeout: 240_000 }, async () => {
  const common = ['race', `${url}broken`, '--phone', 'mid-tier', '--network', 'none', '--no-video', '--no-gif', '--json'];

  // The 502 page is tiny and usable long before two minutes are up, and still it fails.
  const broken = await runCli([...common, '--out', join(outDir, 'broken'), '--budget', '120']);
  assert.equal(broken.code, 2, broken.stderr);
  assert.match(broken.stderr, /Budget not met: the page answered with HTTP 502 on the Mid-tier phone\. The time of an error page does not count\./);
  const report = JSON.parse(broken.stdout) as RaceReport;
  assert.deepEqual(report.sides.phone.runsHttpStatus, [502]);
  assert.deepEqual(report.sides.computer.runsHttpStatus, [502]);
  assert.equal(typeof report.sides.phone.metrics.usableMs, 'number', 'the error page itself was usable');
  assert.ok(report.sides.phone.metrics.usableMs! < 120_000);
  assert.ok(
    report.warnings.includes('The page answered with HTTP 502 on the phone. These are the times of an error page.'),
    report.warnings.join(' | '),
  );
  assert.deepEqual(broken.profilesLeft, []);

  // Without a budget lowend only measures, so the same page is reported with a warning.
  const measured = await runCli([...common, '--out', join(outDir, 'broken-measured')]);
  assert.equal(measured.code, 0, measured.stderr);
  assert.deepEqual(measured.profilesLeft, []);
});

test('command line: --ready with --scroll-to times what waits for the visitor', { skip: hasChrome() ? false : 'no Chrome on this machine', timeout: 240_000 }, async () => {
  const common = ['race', url, '--phone', 'mid-tier', '--network', 'none', '--no-video', '--no-gif', '--json', '--out', join(outDir, 'ready')];

  const scrolled = await runCli([...common, '--ready', '#go', '--scroll-to', '#far']);
  assert.equal(scrolled.code, 0, scrolled.stderr);
  const report = JSON.parse(scrolled.stdout) as RaceReport;
  assert.deepEqual(report.setup.ready, { selector: '#go', scrollTo: '#far', waitMs: 15_000 });
  for (const side of [report.sides.computer, report.sides.phone]) {
    const { ready, usableMs, observedMs } = side.metrics;
    // The button is off until 200 ms after the page is scrolled to it, and lowend scrolls once the page has settled.
    assert.ok(ready && ready.matched && ready.readyMs !== null && ready.scrolledMs !== null, 'scrolled, and then ready');
    assert.ok(ready.scrolledMs > usableMs!, `scrolled ${ready.scrolledMs} ms in, usable ${usableMs} ms in`);
    assert.ok(ready.waitAfterScrollMs! >= 200 && ready.waitAfterScrollMs! < 10_000, `waited ${ready.waitAfterScrollMs} ms`);
    assert.equal(ready.waitAfterScrollMs, ready.readyMs - ready.scrolledMs);
    assert.deepEqual(side.runsWaitAfterScrollMs, [ready.waitAfterScrollMs]);
    assert.ok(observedMs <= ready.scrolledMs, 'the load was recorded before the scroll, so the scroll is not part of it');
  }
  // A busy machine may add a warning about its calibration; none may be about the element or the scroll.
  assert.deepEqual(report.warnings.filter((warning) => /--ready|did not scroll/.test(warning)), []);
  assert.match(scrolled.stderr, /#go: \d+\.\d s after the scroll at \d+\.\d s/);
  assert.deepEqual(scrolled.profilesLeft, []);

  const wrong = await runCli([...common, '--ready', '##']);
  assert.equal(wrong.code, 1);
  assert.match(wrong.stderr, /--ready: "##" is not a CSS selector\./);
  assert.equal(wrong.stderr.includes('    at '), false, 'a mistake in the command is not a crash');
  assert.deepEqual(wrong.profilesLeft, []);
});

function interruptSkip(): string | false {
  if (!hasChrome()) return 'no Chrome on this machine';
  // Windows ends a process outright; there is no signal for lowend to act on.
  return process.platform === 'win32' ? 'Windows has no SIGTERM' : false;
}

test('an interrupted race takes its browser with it', { skip: interruptSkip(), timeout: 120_000 }, async () => {
  const answers = (port: number): Promise<boolean> =>
    fetch(`http://127.0.0.1:${port}/json/version`).then(
      (response) => response.ok,
      () => false,
    );

  const child = spawn(process.execPath, [CLI, 'race', url, '--network', 'none', '--no-video', '--no-gif', '--out', join(outDir, 'interrupted')], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  let port = 0;
  try {
    // Once it has calibrated, its Chrome is running.
    await new Promise<void>((resolve, reject) => {
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
        if (stderr.includes('This computer scores')) resolve();
      });
      void exited.then(() => reject(new Error(`lowend stopped by itself: ${stderr}`)));
    });
    const mine = browserProfiles(child.pid!);
    assert.equal(mine.length, 1, 'Chrome runs on one throwaway profile');
    const profile = join(tmpdir(), mine[0]!);
    // Chrome writes the port it listens on into its profile folder.
    port = Number(readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
    assert.equal(await answers(port), true, 'Chrome is running');

    child.kill('SIGTERM');
    assert.equal(await exited, 143, 'lowend exits with the usual code for SIGTERM');
    assert.equal(existsSync(profile), false, 'the throwaway profile is removed');
    let running = true;
    for (let i = 0; i < 50 && running; i++) {
      running = await answers(port);
      if (running) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(running, false, 'Chrome has stopped');
  } finally {
    child.kill('SIGKILL');
  }
});
