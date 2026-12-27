/** Finds, launches and attaches to Chrome. */

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { Cdp, type Session } from './cdp.js';
import { UserError, sleep } from './util.js';

export interface Browser {
  cdp: Cdp;
  /** For example "Chrome/159.0.8154.113". */
  product: string;
  majorVersion: number;
  close(): Promise<void>;
}

export interface Page {
  session: Session;
  targetId: string;
  close(): Promise<void>;
}

function onPath(names: string[]): string[] {
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  return names.flatMap((name) => dirs.map((dir) => join(dir, name)));
}

function chromeCandidates(): string[] {
  if (process.platform === 'darwin') {
    const apps = ['Google Chrome', 'Google Chrome Beta', 'Google Chrome Canary', 'Chromium', 'Microsoft Edge', 'Brave Browser'];
    return ['/Applications', join(homedir(), 'Applications')].flatMap((root) =>
      apps.map((app) => join(root, `${app}.app`, 'Contents', 'MacOS', app)),
    );
  }
  if (process.platform === 'win32') {
    const roots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(
      (root): root is string => Boolean(root),
    );
    const tails = [
      ['Google', 'Chrome', 'Application', 'chrome.exe'],
      ['Chromium', 'Application', 'chrome.exe'],
      ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
    ];
    return roots.flatMap((root) => tails.map((tail) => join(root, ...tail)));
  }
  return onPath(['google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser', 'microsoft-edge', 'brave-browser']);
}

/** Returns the path to a Chromium-based browser, or explains how to point lowend at one. */
export function findChrome(explicit?: string): string {
  const requested = explicit ?? process.env.CHROME_PATH;
  if (requested) {
    if (existsSync(requested)) return requested;
    throw new UserError(`No browser found at ${requested}.`, 'Check the --chrome option or the CHROME_PATH variable.');
  }
  const found = chromeCandidates().find((candidate) => existsSync(candidate));
  if (found) return found;
  throw new UserError(
    'Could not find Chrome on this computer.',
    'Install Google Chrome, or pass --chrome <path> (or set CHROME_PATH) to any Chromium-based browser.',
  );
}

/** Every Chrome this process started that may still be running, with its throwaway profile folder. */
const live = new Map<ChildProcess, string>();
let exitHookInstalled = false;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** When each Chrome that has exited did so. */
const exitedAt = new WeakMap<ChildProcess, number>();

/** Stops Chrome and the helper processes it started. */
function killTree(child: ChildProcess): void {
  // Chrome leads its own process group (see launchChrome), so one signal reaches its helpers too.
  // Long after Chrome has exited, though, the number of that group may belong to something else.
  const exited = exitedAt.get(child);
  const groupIsOurs = exited === undefined || Date.now() - exited < 2000;
  if (process.platform !== 'win32' && child.pid !== undefined && groupIsOurs) {
    try {
      process.kill(-child.pid, 'SIGKILL');
      return;
    } catch {
      // Nothing is left in the group, or it cannot be signalled. Fall back to Chrome itself.
    }
  }
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
}

/** Stops one Chrome and removes its throwaway profile. Runs while the process exits, so it cannot be async. */
function stop(child: ChildProcess, profileDir: string): void {
  live.delete(child);
  // Chrome's helpers outlive it for a moment and keep writing into the profile, so they go first.
  killTree(child);
  // A helper that was in the middle of writing can still add a file while the folder is being
  // removed. rmSync's own retries do not get past that (measured on Node 22 and 24), so every
  // attempt here starts over, for up to two seconds.
  const deadline = Date.now() + 2000;
  for (;;) {
    try {
      rmSync(profileDir, { recursive: true, force: true });
    } catch {
      // Something was written in the meantime.
    }
    // After two seconds, give up: a leftover temporary profile is harmless.
    if (!existsSync(profileDir) || Date.now() >= deadline) return;
    sleepSync(50);
  }
}

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on('exit', () => {
    for (const [child, profileDir] of live) stop(child, profileDir);
  });
  // Node dies at once on these signals unless something listens, and Chrome would be left
  // running. Leaving through process.exit runs the hook above. The codes are the usual 128 + signal.
  const signals = [
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ] as const;
  for (const [signal, code] of signals) process.once(signal, () => process.exit(code));
}

export interface LaunchOptions {
  chromePath?: string;
  /** Pixels per CSS pixel of the headless screen; screen frames are captured at this density. */
  screenScale?: number;
}

/** Starts a private, headless Chrome with a throwaway profile. */
export async function launchChrome(options: LaunchOptions = {}): Promise<Browser> {
  const executable = findChrome(options.chromePath);
  // First, so that a signal that arrives while Chrome is starting already finds the hook in place.
  installExitHook();
  // The process id in the name says which lowend a profile belongs to.
  const profileDir = mkdtempSync(join(tmpdir(), `lowend-chrome-${process.pid}-`));
  const args = [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    `--force-device-scale-factor=${options.screenScale ?? 2}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-extensions',
    '--disable-sync',
    '--disable-search-engine-choice-screen',
    '--disable-features=Translate,OptimizationHints,MediaRouter',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-background-timer-throttling',
    '--password-store=basic',
    '--use-mock-keychain',
    '--mute-audio',
    '--hide-scrollbars',
    'about:blank',
  ];
  if (process.platform === 'linux' && (process.getuid?.() === 0 || process.env.CI)) {
    // Chrome's sandbox cannot start as root or inside most CI containers.
    args.unshift('--no-sandbox');
  }

  const child = spawn(executable, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    // Its own process group, so that stopping Chrome also stops its helper processes.
    // Not on Windows, where a detached child gets a console window of its own.
    detached: process.platform !== 'win32',
  });
  live.set(child, profileDir);
  child.once('exit', () => exitedAt.set(child, Date.now()));
  const cleanUp = (): void => stop(child, profileDir);

  let wsUrl: string;
  try {
    wsUrl = await new Promise<string>((resolve, reject) => {
      let stderr = '';
      const timer = setTimeout(() => reject(new UserError('Chrome did not start within 20 seconds.', stderr.slice(-600))), 20_000);
      child.stderr!.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
        const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderr);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]!);
        }
      });
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(new UserError(`Could not start ${executable}: ${error.message}`));
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new UserError(`Chrome exited before it was ready (code ${code}).`, stderr.slice(-600)));
      });
    });
  } catch (error) {
    cleanUp();
    throw error;
  }

  let cdp: Cdp;
  try {
    cdp = await Cdp.connect(wsUrl);
  } catch (error) {
    cleanUp();
    throw error;
  }
  const version = await cdp.send('Browser.getVersion');

  return {
    cdp,
    product: version.product,
    majorVersion: parseMajorVersion(version.product),
    async close() {
      try {
        await Promise.race([cdp.send('Browser.close'), sleep(1500)]);
      } catch {
        // The socket may close before the reply arrives.
      }
      cdp.close();
      for (let i = 0; i < 20 && child.exitCode === null && child.signalCode === null; i++) await sleep(50);
      cleanUp();
    },
  };
}

/** Attaches to a browser that already listens on a local debugging port (a phone forwarded by adb). */
export async function connectToPort(port: number): Promise<{ cdp: Cdp; product: string; majorVersion: number }> {
  const response = await fetch(`http://127.0.0.1:${port}/json/version`);
  if (!response.ok) throw new Error(`the browser on port ${port} answered ${response.status}`);
  const version = (await response.json()) as { Browser: string; webSocketDebuggerUrl: string };
  const cdp = await Cdp.connect(version.webSocketDebuggerUrl);
  return { cdp, product: version.Browser, majorVersion: parseMajorVersion(version.Browser) };
}

export function parseMajorVersion(product: string): number {
  const match = /(\d+)\.\d+\.\d+\.\d+/.exec(product);
  return match ? Number(match[1]) : 0;
}

/**
 * Opens a blank tab and attaches to it. With `isolated`, the tab gets its own
 * cookie jar and cache, so every load is a first visit. Chrome on Android does
 * not support that; pass `isolated: false` there.
 */
export async function openPage(cdp: Cdp, options: { isolated?: boolean } = {}): Promise<Page> {
  let browserContextId: string | undefined;
  if (options.isolated ?? true) {
    browserContextId = (await cdp.send('Target.createBrowserContext')).browserContextId;
  }
  const { targetId } = await cdp.send('Target.createTarget', {
    url: 'about:blank',
    ...(browserContextId ? { browserContextId } : {}),
  });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  return {
    session: cdp.session(sessionId),
    targetId,
    async close() {
      await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
      if (browserContextId) await cdp.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
    },
  };
}
