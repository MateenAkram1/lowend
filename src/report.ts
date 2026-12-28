/** The race report: one JSON structure, rendered as terminal text and as Markdown. */

import { readFileSync } from 'node:fs';

import type { Metrics, ReadyMetrics } from './metrics.js';
import { ellipsize, formatBytes, formatMs, formatPercent, formatSeconds, round } from './util.js';

export function toolVersion(): string {
  try {
    const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: string };
    return manifest.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export interface SideReport {
  label: string;
  sublabel: string;
  metrics: Metrics;
  /** The usable time of every run on this side; null where the page was still busy at the end. */
  runsUsableMs: (number | null)[];
  /** The HTTP status the page itself answered with in every run; 0 where lowend saw none. */
  runsHttpStatus: number[];
  /** With `--ready`: when the element was ready in every run; null where it never was. */
  runsReadyMs?: (number | null)[];
  /** With `--scroll-to`: the wait from the scroll until the element was ready, in every run. */
  runsWaitAfterScrollMs?: (number | null)[];
}

export interface PhoneSetup {
  id: string;
  name: string;
  /** True for a real phone over USB, false for emulation. */
  real: boolean;
  /** True when the processor score was measured on the real phone. */
  measured: boolean;
  /** Where the processor score comes from. */
  basis: string;
  benchmarkIndex: number | null;
  /** Emulation only: the CPU throttling rate used, and the score this computer reached at that rate. */
  cpuRate: number | null;
  achievedBenchmarkIndex: number | null;
  network: { id: string; label: string } | null;
  chrome?: string;
  details?: Record<string, unknown>;
}

export interface RaceReport {
  tool: 'lowend';
  version: string;
  /** ISO 8601. */
  date: string;
  url: string;
  finalUrl: string;
  title: string;
  mode: 'emulated' | 'device';
  setup: {
    computer: { chrome: string; platform: string; cpu: string; benchmarkIndex: number | null };
    phone: PhoneSetup;
    runs: number;
    quietWindowMs: number;
    timeoutMs: number;
    /** With `--ready`: the element that was timed, and how long lowend watched for it after the page settled. */
    ready?: { selector: string; scrollTo: string | null; waitMs: number };
  };
  sides: { computer: SideReport; phone: SideReport };
  comparison: {
    /** Phone time divided by computer time; null when either side has no value. */
    usableRatio: number | null;
    visibleRatio: number | null;
    headline: string;
    subline: string;
  };
  /** Plain facts about the phone-side load, most important first. */
  observations: string[];
  warnings: string[];
  /** File names, next to report.json. */
  files: { video?: string; gif?: string; poster?: string; report?: string; markdown?: string };
}

function ratio(phone: number | null, computer: number | null): number | null {
  return phone !== null && computer !== null && computer > 0 ? round(phone / computer, 2) : null;
}

function wholeSeconds(ms: number): string {
  return `${Math.round(ms / 1000)} s`;
}

/** The one-line result and the sentence under it. */
export function summarize(computer: Metrics, phone: Metrics, phoneName: string): RaceReport['comparison'] {
  const onComputer =
    computer.usableMs === null
      ? `This computer: still busy after ${wholeSeconds(computer.observedMs)}`
      : `This computer: ${formatSeconds(computer.usableMs)}`;
  let headline: string;
  let subline: string;
  if (phone.usableMs !== null) {
    headline = `${phoneName}: ${formatSeconds(phone.usableMs)} until usable`;
    subline = onComputer;
  } else if (phone.visibleMs !== null) {
    headline = `${phoneName}: still busy after ${wholeSeconds(phone.observedMs)}`;
    subline = `Main content appeared after ${formatSeconds(phone.visibleMs)}. ${onComputer}`;
  } else {
    headline = `${phoneName}: nothing on screen after ${wholeSeconds(phone.observedMs)}`;
    subline = onComputer;
  }
  return {
    usableRatio: ratio(phone.usableMs, computer.usableMs),
    visibleRatio: ratio(phone.visibleMs, computer.visibleMs),
    headline,
    subline,
  };
}

/** When the `--ready` element was ready, in a few words, for a table cell or a progress line. */
/** The HTTP error statuses (400 and up) among these, each once, e.g. "502" or "502 and 404"; null when there is none. */
export function httpErrors(statuses: number[]): string | null {
  const errors = [...new Set(statuses.filter((status) => status >= 400))];
  return errors.length > 0 ? errors.join(' and ') : null;
}

/**
 * With `--budget`: why this race fails it, or null when it passes.
 * An error page is small and loads fast, so a run that got one fails whatever its time.
 */
export function budgetFailure(report: RaceReport, budgetSeconds: number): string | null {
  const phone = report.sides.phone;
  const errors = httpErrors(phone.runsHttpStatus);
  if (errors !== null) {
    return `Budget not met: the page answered with HTTP ${errors} on the ${phone.label}. The time of an error page does not count.`;
  }
  const usableMs = phone.metrics.usableMs;
  if (usableMs === null || usableMs > budgetSeconds * 1000) {
    const took = usableMs === null ? 'was still busy when lowend stopped watching' : `took ${formatSeconds(usableMs)} to be usable`;
    return `Over budget: the page ${took} on the ${phone.label}; the budget is ${formatSeconds(budgetSeconds * 1000)}.`;
  }
  return null;
}

export function readyText(ready: ReadyMetrics): string {
  if (ready.readyMs === null) {
    return `${ready.matched ? 'not ready' : 'not on the page'} after ${formatSeconds(ready.watchedUntilMs)}`;
  }
  if (ready.scrolledMs === null) return formatSeconds(ready.readyMs);
  if (ready.readyMs <= ready.scrolledMs) return `${formatSeconds(ready.readyMs)}, before the scroll`;
  return `${formatSeconds(ready.waitAfterScrollMs)} after the scroll at ${formatSeconds(ready.scrolledMs)}`;
}

/** The same as one sentence. */
function readySentence(phone: Metrics, ready: ReadyMetrics): string {
  const name = `"${ellipsize(ready.selector, 60)}"`;
  const watched = formatSeconds(ready.watchedUntilMs);
  if (ready.readyMs === null) {
    return ready.matched
      ? `${name} was not ready when lowend stopped watching for it, ${watched} in.`
      : `Nothing on the page matched ${name} in the ${watched} lowend watched for it.`;
  }
  if (ready.scrolledMs !== null && ready.readyMs > ready.scrolledMs) {
    const target = `"${ellipsize(ready.scrollTo ?? '', 60)}"`;
    return `${name} was ready ${formatSeconds(ready.waitAfterScrollMs)} after lowend scrolled to ${target}, which it did ${formatSeconds(ready.scrolledMs)} in.`;
  }
  const late = phone.usableMs !== null && ready.readyMs - phone.usableMs >= 500;
  const after = late ? `, ${formatSeconds(ready.readyMs - phone.usableMs!)} after the page was usable` : '';
  return `${name} was ready after ${formatSeconds(ready.readyMs)}${after}.`;
}

/** Plain, checkable facts about the phone-side load. The skill's playbook turns them into fixes. */
export function observations(phone: Metrics): string[] {
  const out: string[] = [];
  if (phone.firstPaintMs === null) {
    out.push(`Nothing was painted in the ${formatSeconds(phone.observedMs)} lowend watched.`);
    return out;
  }
  if (phone.ready) out.push(readySentence(phone, phone.ready));
  if (phone.usableMs === null) {
    const reasons: string[] = [];
    const scripts = phone.stillBusy?.openScripts ?? [];
    const tasks = phone.stillBusy?.recentLongTasks ?? 0;
    if (scripts.length > 0) {
      const more = scripts.length > 1 ? ` and ${scripts.length - 1} more` : '';
      reasons.push(`a script was still downloading (${ellipsize(scripts[0]!, 90)}${more})`);
    }
    if (tasks > 0) reasons.push(`${tasks} long ${tasks === 1 ? 'task' : 'tasks'} ran in the last 10 s`);
    const why = reasons.length > 0 ? `: ${reasons.join(' and ')}` : '';
    out.push(`The page had not settled when lowend stopped watching, ${formatSeconds(phone.observedMs)} in${why}.`);
  }
  const settled = phone.settledBy;
  if (phone.usableMs !== null && settled && settled.kind !== 'content' && phone.usableMs - (phone.visibleMs ?? 0) >= 500) {
    const at = formatSeconds(phone.usableMs);
    if (settled.kind === 'script') out.push(`The last thing the page waited for was a script: ${ellipsize(settled.url, 90)} arrived after ${at}.`);
    else if (settled.kind === 'page') out.push(`The page itself was still arriving until ${at}.`);
    else out.push(`The last long task ended after ${at}; only then did the main thread stay free.`);
  }
  if (phone.blockedMs >= 200) {
    out.push(
      `Long tasks held the main thread for ${formatMs(phone.blockedMs)} after first paint; the longest single task took ${formatMs(phone.longestTaskMs)}.`,
    );
  }
  const top = phone.topScripts[0];
  if (top && top.ms >= 200) {
    out.push(`The most expensive script, ${ellipsize(top.url, 90)}, ran for ${formatMs(top.ms)}${top.thirdParty ? ' and comes from another domain' : ''}.`);
  }
  if (phone.thirdPartyScriptShare !== null && phone.thirdPartyScriptShare >= 0.25) {
    const sites = phone.scriptSites
      .filter((site) => site.thirdParty && site.ms >= 50)
      .slice(0, 3)
      .map((site) => `${site.site} ${formatMs(site.ms)}`);
    const list = sites.length > 0 ? `: ${sites.join(', ')}` : '';
    out.push(`Scripts from other domains took ${formatPercent(phone.thirdPartyScriptShare)} of the script time${list}.`);
  }
  if (phone.jsDecodedBytes >= 300_000) {
    const share = phone.thirdPartyJsShare !== null && phone.thirdPartyJsShare >= 0.25 ? `, ${formatPercent(phone.thirdPartyJsShare)} of it from other domains` : '';
    out.push(`The page loaded ${formatBytes(phone.jsDecodedBytes)} of JavaScript (${formatBytes(phone.jsTransferBytes)} over the network)${share}.`);
  }
  if (phone.lcpUrl.startsWith('data:')) {
    out.push(
      'The largest thing painted is an image embedded in the page itself (a data: address). If it is a placeholder, the real picture arrived later than "main content visible" says: check the video.',
    );
  } else if (phone.lcpUrl) {
    out.push(`The main content is an image or video: ${ellipsize(phone.lcpUrl, 90)}.`);
  }
  if (phone.ttfbMs !== null && phone.ttfbMs >= 1500) {
    out.push(`The first byte of the page arrived after ${formatSeconds(phone.ttfbMs)}.`);
  }
  if (phone.requestCount >= 80) {
    out.push(`The page made ${phone.requestCount} requests, ${formatBytes(phone.transferBytes)} in total.`);
  }
  if (phone.cls >= 0.1) {
    out.push(`Content moved around while loading (layout shift score ${phone.cls.toFixed(2)}).`);
  }
  return out;
}

interface Row {
  name: string;
  computer: string;
  phone: string;
}

function rows(report: RaceReport): Row[] {
  const c = report.sides.computer.metrics;
  const p = report.sides.phone.metrics;
  const usable = (m: Metrics): string => (m.usableMs === null ? `still busy at ${formatSeconds(m.observedMs)}` : formatSeconds(m.usableMs));
  const javascript = (m: Metrics): string =>
    m.jsDecodedBytes === 0 ? 'none' : `${formatBytes(m.jsDecodedBytes)} (${formatBytes(m.jsTransferBytes)} sent)`;
  const ready: Row[] =
    c.ready && p.ready ? [{ name: `Ready: ${ellipsize(p.ready.selector, 30)}`, computer: readyText(c.ready), phone: readyText(p.ready) }] : [];
  return [
    { name: 'First paint', computer: formatSeconds(c.firstPaintMs), phone: formatSeconds(p.firstPaintMs) },
    { name: 'Main content visible', computer: formatSeconds(c.visibleMs), phone: formatSeconds(p.visibleMs) },
    { name: 'Usable', computer: usable(c), phone: usable(p) },
    ...ready,
    { name: 'Main thread blocked', computer: formatMs(c.blockedMs), phone: formatMs(p.blockedMs) },
    { name: 'Longest task', computer: formatMs(c.longestTaskMs), phone: formatMs(p.longestTaskMs) },
    { name: 'Page load event', computer: formatSeconds(c.loadMs), phone: formatSeconds(p.loadMs) },
    { name: 'JavaScript', computer: javascript(c), phone: javascript(p) },
    {
      name: 'Requests',
      computer: `${c.requestCount} (${formatBytes(c.transferBytes)})`,
      phone: `${p.requestCount} (${formatBytes(p.transferBytes)})`,
    },
  ];
}

/** What the phone side was: one sentence on the setup, and for an emulated phone one on where its score comes from. */
export function phoneSentences(report: RaceReport): string[] {
  const phone = report.setup.phone;
  if (phone.real) {
    const chrome = phone.chrome ? `, ${phone.chrome}` : '';
    return [`${phone.name}: a real phone over USB${chrome}, ${phone.network ? `network shaped to ${phone.network.label}` : 'on its own connection'}.`];
  }
  const network = phone.network ? phone.network.label : 'no network shaping';
  const cpu =
    phone.cpuRate !== null && phone.cpuRate > 1
      ? `CPU slowed ${phone.cpuRate}× so that it scores ${Math.round(phone.achievedBenchmarkIndex ?? 0)} (target ${phone.benchmarkIndex})`
      : 'CPU not slowed';
  return [`${phone.name}: emulated on this computer, ${cpu}, ${network}.`, phone.basis];
}

function runsLine(report: RaceReport): string | null {
  if (report.setup.runs <= 1) return null;
  const list = (side: SideReport): string => side.runsUsableMs.map((ms) => (ms === null ? 'busy' : formatSeconds(ms))).join(', ');
  const usable = `Median of ${report.setup.runs} runs. Usable: ${list(report.sides.computer)} on this computer; ${list(report.sides.phone)} on the phone.`;
  // After a scroll the wait is the number to compare; without one, the moment itself.
  const scrolled = report.setup.ready?.scrollTo != null;
  const times = (side: SideReport): (number | null)[] | undefined => (scrolled ? side.runsWaitAfterScrollMs : side.runsReadyMs);
  const computer = times(report.sides.computer);
  const phone = times(report.sides.phone);
  if (!report.setup.ready || !computer || !phone) return usable;
  const each = (runs: (number | null)[]): string => runs.map((ms) => (ms === null ? 'not ready' : formatSeconds(ms))).join(', ');
  return `${usable} ${scrolled ? 'Ready after the scroll' : 'Ready'}: ${each(computer)} on this computer; ${each(phone)} on the phone.`;
}

export function renderText(report: RaceReport, color: boolean, paths: Record<string, string> = {}): string {
  const paint = (code: string, text: string): string => (color ? `\u001b[${code}m${text}\u001b[0m` : text);
  const table = rows(report);
  const nameWidth = Math.max(...table.map((row) => row.name.length));
  const computerLabel = report.sides.computer.label;
  const computerWidth = Math.max(computerLabel.length, ...table.map((row) => row.computer.length));
  const lines: string[] = [];

  lines.push('');
  lines.push(`  ${paint('1', report.title || report.finalUrl)}`);
  lines.push(`  ${paint('2', report.finalUrl)}`);
  lines.push('');
  lines.push(`  ${paint('1;32', report.comparison.headline)}`);
  lines.push(`  ${report.comparison.subline}`);
  lines.push('');
  lines.push(`  ${''.padEnd(nameWidth)}   ${paint('1', computerLabel.padEnd(computerWidth))}   ${paint('1', report.sides.phone.label)}`);
  for (const row of table) {
    lines.push(`  ${paint('2', row.name.padEnd(nameWidth))}   ${row.computer.padEnd(computerWidth)}   ${row.phone}`);
  }
  lines.push('');
  for (const sentence of phoneSentences(report)) lines.push(`  ${paint('2', sentence)}`);
  const runs = runsLine(report);
  if (runs) lines.push(`  ${paint('2', runs)}`);

  if (report.observations.length > 0) {
    lines.push('');
    lines.push(`  ${paint('1', 'On the phone')}`);
    for (const observation of report.observations) lines.push(`   - ${observation}`);
  }
  const scripts = report.sides.phone.metrics.topScripts.filter((script) => script.ms >= 50).slice(0, 5);
  if (scripts.length > 0) {
    lines.push('');
    lines.push(`  ${paint('1', 'Scripts that held the main thread on the phone')}`);
    for (const script of scripts) {
      lines.push(`   ${formatMs(script.ms).padStart(10)}  ${ellipsize(script.url, 80)}${script.thirdParty ? paint('2', '  (other domain)') : ''}`);
    }
  }
  if (report.warnings.length > 0) {
    lines.push('');
    for (const warning of report.warnings) lines.push(`  ${paint('33', `warning: ${warning}`)}`);
  }
  const files = Object.entries(paths);
  if (files.length > 0) {
    lines.push('');
    lines.push(`  ${paint('1', 'Files')}`);
    for (const [kind, path] of files) lines.push(`   ${kind.padEnd(9)} ${path}`);
  }
  lines.push('');
  return lines.join('\n');
}

/** For pull requests and issues. Attach the video or GIF next to it. */
export function renderMarkdown(report: RaceReport): string {
  const lines: string[] = [];
  lines.push(`### ${report.comparison.headline}`);
  lines.push('');
  lines.push(`${report.comparison.subline}. Page: ${report.finalUrl}`);
  lines.push('');
  lines.push(`| | ${report.sides.computer.label} | ${report.sides.phone.label} |`);
  lines.push('|---|---|---|');
  for (const row of rows(report)) lines.push(`| ${row.name} | ${row.computer} | ${row.phone} |`);
  lines.push('');
  lines.push(phoneSentences(report).join(' '));
  const runs = runsLine(report);
  if (runs) {
    lines.push('');
    lines.push(runs);
  }
  if (report.observations.length > 0) {
    lines.push('');
    lines.push('**On the phone**');
    lines.push('');
    for (const observation of report.observations) lines.push(`- ${observation}`);
  }
  if (report.warnings.length > 0) {
    lines.push('');
    for (const warning of report.warnings) lines.push(`> Warning: ${warning}`);
  }
  lines.push('');
  const readyNote = report.setup.ready
    ? ` "Ready" is the first moment the element matching \`${report.setup.ready.selector}\` is on the page, drawn and not disabled.`
    : '';
  lines.push(
    `<sub>Measured with lowend ${report.version} on ${report.date.slice(0, 10)}. "Usable" is the first moment from which the main content is on screen, no script is still downloading, and the main thread stays free for ${report.setup.quietWindowMs / 1000} s.${readyNote}</sub>`,
  );
  lines.push('');
  return lines.join('\n');
}
