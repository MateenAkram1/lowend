/** The race: load one page on this computer and on the phone, film both, write the video and the report. */

import { writeFileSync } from 'node:fs';
import { arch, cpus, type as osType } from 'node:os';
import { join, resolve } from 'node:path';

import { findThrottleRate, measureScore, type ThrottlePlan } from './benchmark.js';
import { READY_WAIT_MS, capturePage, warmUp, type Capture, type CaptureOptions } from './capture.js';
import type { Cdp } from './cdp.js';
import { launchChrome, openPage, type Browser } from './chrome.js';
import { compose } from './compose.js';
import { QUIET_WINDOW_MS, computeMetrics, type Metrics } from './metrics.js';
import type { ComposeConfig, SideConfig } from './page/compositor.js';
import { connectPhone, isLocalHost } from './phone.js';
import { resolveNetwork, resolveProfile, toNetworkConditions, type DeviceProfile, type NetworkProfile, type Viewport } from './profiles.js';
import { httpErrors, observations, readyText, renderMarkdown, summarize, toolVersion, type PhoneSetup, type RaceReport } from './report.js';
import { UserError, formatSeconds, slugify, timestampSlug } from './util.js';

export interface RaceOptions {
  url: string;
  /** The phone to emulate: the id of a bundled profile, or a path to a profile file. */
  phone: string;
  /** A network profile id, or "none". Left out: the profile's network when emulating, none on a real phone. */
  network?: string;
  /** Use a real Android phone over USB instead of emulating one. */
  device: boolean;
  serial?: string;
  outDir?: string;
  /** Loads per side; the median one is reported and filmed. */
  runs: number;
  timeoutMs: number;
  /** A CSS selector: also time when that element is on the page, drawn and not disabled. */
  ready?: string;
  /** A CSS selector, with `ready`: once the page has settled, scroll that element into view and go on watching. */
  scrollTo?: string;
  video: boolean;
  gif: boolean;
  chromePath?: string;
  /** Receives progress messages for the person waiting. */
  log: (message: string) => void;
}

export interface RaceResult {
  report: RaceReport;
  outDir: string;
}

interface Run {
  capture: Capture;
  metrics: Metrics;
}

/** The phone side of the race, emulated or real. */
interface PhoneSide {
  setup: PhoneSetup;
  label: string;
  sublabel: string;
  /** The page size the computer side copies. */
  viewport: Viewport;
  warnings: string[];
  load(): Promise<Run>;
  /** Called once, after the last load. */
  finish(): Promise<void>;
  close(): Promise<void>;
}

/** Accepts "example.com" as well as full addresses; local addresses default to http. */
export function normalizeUrl(input: string): string {
  const text = input.trim();
  if (text === '') throw new UserError('No address given.', 'Usage: lowend race <url>');
  let candidate = text;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    const host = text.split(/[/?#]/)[0]!.replace(/:\d+$/, '');
    const local = isLocalHost(host) || /^\d+(\.\d+){3}$/.test(host) || /\.(local|test|internal)$/i.test(host);
    candidate = `${local ? 'http' : 'https'}://${text}`;
  }
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw new UserError(`"${input}" is not a web address.`, 'Give an address such as https://example.com/pricing');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UserError(`lowend loads http and https pages; "${url.protocol}" addresses are not supported.`);
  }
  return url.href;
}

/** "en.wikipedia.org/wiki/Cat" */
export function displayTitle(url: string): string {
  const { hostname, port, pathname } = new URL(url);
  const path = pathname.replace(/\/+$/, '');
  return `${hostname.replace(/^www\./, '')}${port ? `:${port}` : ''}${path}`;
}

function describe(metrics: Metrics): string {
  if (metrics.visibleMs === null) return `nothing on screen after ${Math.round(metrics.observedMs / 1000)} s`;
  const visible = `visible after ${formatSeconds(metrics.visibleMs)}`;
  const usable =
    metrics.usableMs === null
      ? `${visible}, still busy after ${Math.round(metrics.observedMs / 1000)} s`
      : `${visible}, usable after ${formatSeconds(metrics.usableMs)}`;
  return metrics.ready ? `${usable}; ${metrics.ready.selector}: ${readyText(metrics.ready)}` : usable;
}

/** The options every load of a race shares. */
type SharedCaptureOptions = Pick<CaptureOptions, 'url' | 'timeoutMs' | 'quietWindowMs' | 'ready'>;

/** The run in the middle when ordered by time to usable; a run that never settled counts as slowest. */
export function medianRun<T extends { metrics: Metrics }>(runs: readonly T[]): T {
  const key = (run: T): number => run.metrics.usableMs ?? 1e12 + run.metrics.observedMs;
  const sorted = [...runs].sort((a, b) => key(a) - key(b));
  return sorted[Math.floor((sorted.length - 1) / 2)]!;
}

async function loadOnce(cdp: Cdp, options: CaptureOptions, isolated: boolean): Promise<Run> {
  const page = await openPage(cdp, { isolated });
  try {
    const capture = await capturePage(page.session, options);
    const metrics = computeMetrics({
      pageUrl: capture.finalUrl,
      page: capture.page,
      pageOffsetMs: capture.pageOffsetMs,
      requests: capture.requests,
      loadEventMs: capture.loadEventMs,
      domContentLoadedMs: capture.domContentLoadedMs,
      observedMs: capture.observedMs,
      timedOut: capture.timedOut,
      quietWindowMs: options.quietWindowMs,
      ready: capture.ready,
    });
    return { capture, metrics };
  } finally {
    await page.close();
  }
}

function emulatedPhone(
  browser: Browser,
  profile: DeviceProfile,
  network: NetworkProfile | null,
  plan: ThrottlePlan,
  base: SharedCaptureOptions,
): PhoneSide {
  const warnings: string[] = [];
  if (plan.hostTooSlow) {
    warnings.push(
      `This computer scores ${Math.round(plan.hostScore)}, below the phone profile's ${profile.benchmarkIndex}. The phone side ran without CPU throttling, so its times are too optimistic.`,
    );
  } else if (Math.abs(plan.achievedScore - plan.targetScore) / plan.targetScore > 0.1) {
    warnings.push(
      `Calibration ended at a score of ${Math.round(plan.achievedScore)} for a target of ${plan.targetScore}; treat the phone times as approximate.`,
    );
  }
  const cpu = plan.rate > 1 ? `CPU slowed ${plan.rate}×` : 'CPU not slowed';
  return {
    setup: {
      id: profile.id,
      name: profile.name,
      real: false,
      measured: profile.measured,
      basis: profile.basis,
      benchmarkIndex: profile.benchmarkIndex,
      cpuRate: plan.rate,
      achievedBenchmarkIndex: plan.achievedScore,
      network: network ? { id: network.id, label: network.label } : null,
      ...(profile.details ? { details: profile.details } : {}),
    },
    label: profile.name,
    sublabel: ['emulated', cpu, network ? network.label : 'no network shaping'].join(' · '),
    viewport: profile.viewport,
    warnings,
    load: () =>
      loadOnce(
        browser.cdp,
        {
          ...base,
          emulate: { viewport: profile.viewport, chromeMajor: browser.majorVersion },
          cpuRate: plan.rate,
          network: network ? toNetworkConditions(network) : null,
          disableCache: false,
        },
        true,
      ),
    finish: async () => {},
    close: async () => {},
  };
}

async function realPhone(
  options: RaceOptions,
  network: NetworkProfile | null,
  base: SharedCaptureOptions,
): Promise<PhoneSide> {
  const phone = await connectPhone({ ...(options.serial ? { serial: options.serial } : {}), url: base.url, log: options.log });
  const { info } = phone;
  const setup: PhoneSetup = {
    id: slugify(phone.name),
    name: phone.name,
    real: true,
    measured: true,
    basis: 'Measured on the phone itself during this run.',
    benchmarkIndex: null,
    cpuRate: null,
    achievedBenchmarkIndex: null,
    network: network ? { id: network.id, label: network.label } : null,
    chrome: phone.product,
    details: { ...info },
  };
  const facts = [
    'real phone',
    info.androidVersion ? `Android ${info.androidVersion}` : '',
    info.ramGb ? `${info.ramGb} GB` : '',
    network ? network.label : 'own connection',
  ];
  return {
    setup,
    label: phone.name,
    sublabel: facts.filter(Boolean).join(' · '),
    viewport: phone.viewport,
    warnings: [],
    load: () =>
      loadOnce(
        phone.cdp,
        {
          ...base,
          cpuRate: 1,
          network: network ? toNetworkConditions(network) : null,
          // The phone's Chrome has a history; skip its cache so every load is a first visit.
          disableCache: true,
        },
        false,
      ),
    finish: async () => {
      // After the loads, so the benchmark does not warm the phone up before them.
      setup.benchmarkIndex = Math.round((await measureScore(phone.probe)).score);
    },
    close: () => phone.close(),
  };
}

export async function race(options: RaceOptions): Promise<RaceResult> {
  const url = normalizeUrl(options.url);
  const started = new Date();
  const outDir = resolve(options.outDir ?? join('lowend-out', `${slugify(displayTitle(url))}-${timestampSlug(started)}`));
  const { log } = options;
  const ready = options.ready === undefined ? null : { selector: options.ready, scrollTo: options.scrollTo ?? null };
  const base: SharedCaptureOptions = { url, timeoutMs: options.timeoutMs, quietWindowMs: QUIET_WINDOW_MS, ...(ready ? { ready } : {}) };

  log('Starting Chrome…');
  const browser = await launchChrome(options.chromePath ? { chromePath: options.chromePath } : {});
  let phone: PhoneSide | null = null;
  try {
    await warmUp(browser.cdp);

    let computerScore: number;
    if (options.device) {
      phone = await realPhone(options, resolveNetwork(options.network ?? 'none'), base);
      const page = await openPage(browser.cdp);
      try {
        computerScore = (await measureScore(page.session)).score;
      } finally {
        await page.close();
      }
    } else {
      const profile = resolveProfile(options.phone);
      const network = resolveNetwork(options.network ?? profile.network);
      const page = await openPage(browser.cdp);
      let plan: ThrottlePlan;
      try {
        plan = await findThrottleRate(page.session, profile.benchmarkIndex);
      } finally {
        await page.close();
      }
      computerScore = plan.hostScore;
      log(
        plan.rate > 1
          ? `This computer scores ${Math.round(plan.hostScore).toLocaleString('en-US')}; slowing its CPU ${plan.rate}× to score ${profile.benchmarkIndex}, like the ${profile.name}.`
          : `This computer scores ${Math.round(plan.hostScore).toLocaleString('en-US')}, no faster than the ${profile.name} (${profile.benchmarkIndex}); not slowing its CPU.`,
      );
      phone = emulatedPhone(browser, profile, network, plan, base);
    }

    const computerRuns: Run[] = [];
    const phoneRuns: Run[] = [];
    for (let i = 0; i < options.runs; i++) {
      const suffix = options.runs > 1 ? ` (run ${i + 1} of ${options.runs})` : '';
      log(`Loading on this computer${suffix}…`);
      const fast = await loadOnce(
        browser.cdp,
        { ...base, emulate: { viewport: phone.viewport, chromeMajor: browser.majorVersion }, cpuRate: 1, network: null, disableCache: false },
        true,
      );
      if (!fast.capture.page) {
        throw new UserError(`Could not watch ${url} load.`, 'The address may be a download, or a kind of document Chrome does not show as a page.');
      }
      log(`  ${describe(fast.metrics)}`);
      computerRuns.push(fast);

      log(`Loading on the ${phone.setup.real ? '' : 'emulated '}${phone.label}${suffix}…`);
      const slow = await phone.load();
      log(`  ${describe(slow.metrics)}`);
      phoneRuns.push(slow);
    }
    await phone.finish();

    const computerRun = medianRun(computerRuns);
    const phoneRun = medianRun(phoneRuns);
    const finalUrl = phoneRun.capture.finalUrl;
    const comparison = summarize(computerRun.metrics, phoneRun.metrics, phone.label);

    const warnings = [...phone.warnings];
    for (const [where, runs] of [['this computer', computerRuns], ['the phone', phoneRuns]] as const) {
      const statuses = runs.map((run) => run.capture.documentStatus);
      const errors = httpErrors(statuses);
      if (errors === null) continue;
      const failed = statuses.filter((status) => status >= 400).length;
      const howOften = runs.length === 1 ? '' : ` in ${failed} of ${runs.length} runs`;
      const what = failed === runs.length ? 'These are the times of an error page.' : 'Those runs timed an error page.';
      warnings.push(`The page answered with HTTP ${errors} on ${where}${howOften}. ${what}`);
    }
    if (displayTitle(computerRun.capture.finalUrl) !== displayTitle(finalUrl)) {
      warnings.push(`The two sides ended on different addresses: ${computerRun.capture.finalUrl} and ${finalUrl}.`);
    }
    for (const [where, run] of [['this computer', computerRun], ['the phone', phoneRun]] as const) {
      const seen = run.metrics.ready;
      if (!seen) continue;
      if (!seen.matched) warnings.push(`Nothing on the page matched --ready "${seen.selector}" on ${where}.`);
      if (seen.scrollTo !== null && seen.scrolledMs === null) {
        const why = run.metrics.timedOut ? 'the page had not settled when lowend stopped watching' : `nothing matched "${seen.scrollTo}"`;
        warnings.push(`lowend did not scroll on ${where}: ${why}.`);
      }
    }

    const side = (label: string, sublabel: string, run: Run): SideConfig => ({
      label,
      sublabel,
      frameTimes: run.capture.frames.map((frame) => frame.t),
      visibleMs: run.metrics.visibleMs,
      usableMs: run.metrics.usableMs,
      endMs: run.metrics.observedMs,
    });
    const computerLabel = 'This computer';
    const computerSublabel = 'no throttling · your connection';
    const sides: [SideConfig, SideConfig] = [
      side(computerLabel, computerSublabel, computerRun),
      side(phone.label, phone.sublabel, phoneRun),
    ];
    const raceEndMs = Math.max(...sides.map((each) => each.usableMs ?? each.endMs));
    const config: ComposeConfig = {
      title: displayTitle(finalUrl),
      brand: 'lowend',
      footerLeft: `Usable: main content on screen, scripts loaded, main thread free for ${QUIET_WINDOW_MS / 1000} s`,
      footerRight: started.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }),
      sides,
      headline: comparison.headline,
      subline: comparison.subline,
      fps: 30,
      holdMs: 3000,
      mp4: options.video,
      gif: options.gif,
      gifWidth: 540,
      gifFps: raceEndMs > 30_000 ? 5 : 10,
      stillsMs: [],
    };

    log(options.video || options.gif ? 'Rendering the video…' : 'Rendering the picture…');
    const composed = await compose(browser.cdp, { config, frames: [computerRun.capture.frames, phoneRun.capture.frames], outDir });
    if (options.video && !composed.video) {
      warnings.push('This browser cannot encode H.264 video, so no MP4 was written. Google Chrome can; the GIF does not need it.');
    }

    // Every run's ready time, and with a scroll every run's wait after it.
    const readyRuns = (runs: Run[]): { runsReadyMs?: (number | null)[]; runsWaitAfterScrollMs?: (number | null)[] } =>
      ready
        ? {
            runsReadyMs: runs.map((run) => run.metrics.ready?.readyMs ?? null),
            ...(ready.scrollTo !== null ? { runsWaitAfterScrollMs: runs.map((run) => run.metrics.ready?.waitAfterScrollMs ?? null) } : {}),
          }
        : {};

    const report: RaceReport = {
      tool: 'lowend',
      version: toolVersion(),
      date: started.toISOString(),
      url,
      finalUrl,
      title: phoneRun.capture.page?.title || computerRun.capture.page?.title || '',
      mode: options.device ? 'device' : 'emulated',
      setup: {
        computer: {
          chrome: browser.product,
          platform: `${osType()} ${arch()}`,
          cpu: cpus()[0]?.model ?? '',
          benchmarkIndex: Math.round(computerScore),
        },
        phone: phone.setup,
        runs: options.runs,
        quietWindowMs: QUIET_WINDOW_MS,
        timeoutMs: options.timeoutMs,
        ...(ready ? { ready: { ...ready, waitMs: READY_WAIT_MS } } : {}),
      },
      sides: {
        computer: {
          label: computerLabel,
          sublabel: computerSublabel,
          metrics: computerRun.metrics,
          runsUsableMs: computerRuns.map((run) => run.metrics.usableMs),
          runsHttpStatus: computerRuns.map((run) => run.capture.documentStatus),
          ...readyRuns(computerRuns),
        },
        phone: {
          label: phone.label,
          sublabel: phone.sublabel,
          metrics: phoneRun.metrics,
          runsUsableMs: phoneRuns.map((run) => run.metrics.usableMs),
          runsHttpStatus: phoneRuns.map((run) => run.capture.documentStatus),
          ...readyRuns(phoneRuns),
        },
      },
      comparison,
      observations: observations(phoneRun.metrics),
      warnings,
      files: {
        ...(composed.video ? { video: 'race.mp4' } : {}),
        ...(composed.gif ? { gif: 'race.gif' } : {}),
        poster: 'race.png',
        report: 'report.json',
        markdown: 'report.md',
      },
    };
    writeFileSync(join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
    writeFileSync(join(outDir, 'report.md'), renderMarkdown(report));
    return { report, outDir };
  } finally {
    if (phone) await phone.close().catch(() => {});
    await browser.close();
  }
}
