/** Talks to a real Android phone through adb: finds it, reads its specs, reaches its Chrome. */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

import { UserError, sleep } from './util.js';

const CHROME_PACKAGE = 'com.android.chrome';
const CHROME_ACTIVITY = 'com.google.android.apps.chrome.Main';
const DEVTOOLS_SOCKET = 'chrome_devtools_remote';

export interface AdbDevice {
  serial: string;
  /** "device" when ready; otherwise "unauthorized", "offline", ... */
  state: string;
  model: string;
}

export interface PhoneInfo {
  brand: string;
  model: string;
  /** The chip, as the phone reports it. */
  soc: string;
  androidVersion: string;
  /** Advertised memory size in GB, rounded up from what the kernel reports. */
  ramGb: number | null;
  /** Physical screen in pixels and dots per inch. */
  screen: { width: number; height: number; density: number } | null;
}

/** Finds the adb executable: on the PATH, or inside an Android SDK. */
export function findAdb(): string {
  const exe = process.platform === 'win32' ? 'adb.exe' : 'adb';
  const sdkRoots = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    join(homedir(), 'Library', 'Android', 'sdk'),
    join(homedir(), 'Android', 'Sdk'),
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Android', 'Sdk') : undefined,
  ].filter((root): root is string => Boolean(root));
  const candidates = [
    ...(process.env.PATH ?? '').split(delimiter).filter(Boolean).map((dir) => join(dir, exe)),
    ...sdkRoots.map((root) => join(root, 'platform-tools', exe)),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found) return found;
  throw new UserError(
    'Could not find adb, the tool that talks to Android phones.',
    'Install Android platform-tools (https://developer.android.com/tools/releases/platform-tools) and try again.',
  );
}

function run(adb: string, args: string[], timeoutMs = 15_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(adb, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`adb ${args.join(' ')} failed: ${(stderr || error.message).trim()}`));
      else resolve(stdout);
    });
  });
}

export function parseDeviceList(output: string): AdbDevice[] {
  return output
    .split('\n')
    .map((line) => line.trim())
    // Skip the heading, and the notes adb prints (before the heading) when it has to start its server.
    .filter((line) => line !== '' && !line.startsWith('*') && !line.startsWith('List of devices'))
    .map((line) => {
      const [serial = '', state = '', ...rest] = line.split(/\s+/);
      const model = rest.find((part) => part.startsWith('model:'))?.slice('model:'.length) ?? '';
      return { serial, state, model: model.replaceAll('_', ' ') };
    });
}

export async function listDevices(adb: string): Promise<AdbDevice[]> {
  return parseDeviceList(await run(adb, ['devices', '-l']));
}

/** Picks the phone to use, or explains what the person needs to do on the phone. */
export async function selectDevice(adb: string, serial?: string): Promise<AdbDevice> {
  const devices = await listDevices(adb);
  if (devices.length === 0) {
    throw new UserError(
      'No Android phone found.',
      'Plug the phone in with a cable that carries data, turn on USB debugging (Settings → Developer options), and accept the prompt on the phone.',
    );
  }
  let device: AdbDevice | undefined;
  if (serial) {
    device = devices.find((candidate) => candidate.serial === serial);
    if (!device) {
      throw new UserError(`No phone with serial ${serial}.`, `Connected: ${devices.map((d) => d.serial).join(', ')}.`);
    }
  } else {
    if (devices.length > 1) {
      const list = devices.map((d) => `${d.serial}${d.model ? ` (${d.model})` : ''}`).join(', ');
      throw new UserError('More than one phone is connected.', `Pick one with --serial. Connected: ${list}.`);
    }
    device = devices[0]!;
  }
  if (device.state === 'unauthorized') {
    throw new UserError('The phone has not authorised this computer.', 'Unlock the phone and accept the "Allow USB debugging" prompt.');
  }
  if (device.state !== 'device') {
    throw new UserError(`The phone is not ready (adb reports "${device.state}").`, 'Unplug it, plug it back in, and unlock it.');
  }
  return device;
}

export function parseProps(output: string): Record<string, string> {
  const props: Record<string, string> = {};
  for (const match of output.matchAll(/^\[([^\]]+)\]: \[([^\]]*)\]/gm)) props[match[1]!] = match[2]!;
  return props;
}

/** Rounds what the kernel reports (always a little under) up to the size on the box. */
export function advertisedRamGb(memTotalKb: number): number {
  const gb = memTotalKb / 1024 / 1024;
  return [1, 2, 3, 4, 6, 8, 12, 16, 24, 32].find((size) => size >= gb * 0.98) ?? Math.round(gb);
}

export async function phoneInfo(adb: string, serial: string): Promise<PhoneInfo> {
  const shell = (...command: string[]) => run(adb, ['-s', serial, 'shell', ...command]).catch(() => '');
  const [propsText, memText, sizeText, densityText] = await Promise.all([
    shell('getprop'),
    shell('cat', '/proc/meminfo'),
    shell('wm', 'size'),
    shell('wm', 'density'),
  ]);
  const props = parseProps(propsText);
  const memTotal = /MemTotal:\s+(\d+) kB/.exec(memText);
  const size = /Physical size: (\d+)x(\d+)/.exec(sizeText);
  const density = /Physical density: (\d+)/.exec(densityText);
  const socParts = [props['ro.soc.manufacturer'], props['ro.soc.model']].filter(Boolean);
  return {
    brand: props['ro.product.brand'] ?? '',
    model: props['ro.product.model'] ?? '',
    soc: socParts.length > 0 ? socParts.join(' ') : (props['ro.board.platform'] ?? props['ro.hardware'] ?? ''),
    androidVersion: props['ro.build.version.release'] ?? '',
    ramGb: memTotal ? advertisedRamGb(Number(memTotal[1])) : null,
    screen: size && density ? { width: Number(size[1]), height: Number(size[2]), density: Number(density[1]) } : null,
  };
}

/** False when the screen is off; Chrome does not paint then. */
export async function isAwake(adb: string, serial: string): Promise<boolean> {
  const power = await run(adb, ['-s', serial, 'shell', 'dumpsys', 'power']).catch(() => '');
  const match = /mWakefulness=(\w+)/.exec(power);
  return match ? match[1] === 'Awake' : true;
}

async function chromeAnswers(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Brings Chrome to the front on the phone (a tab in the background is not
 * painted) and forwards a local port to its debugging socket. Call dispose()
 * to remove the forward.
 */
export async function forwardChrome(adb: string, serial: string): Promise<{ port: number; dispose(): Promise<void> }> {
  await run(adb, ['-s', serial, 'shell', 'am', 'start', '-n', `${CHROME_PACKAGE}/${CHROME_ACTIVITY}`]).catch(() => {});
  const output = await run(adb, ['-s', serial, 'forward', 'tcp:0', `localabstract:${DEVTOOLS_SOCKET}`]);
  const port = Number(output.trim());
  if (!Number.isInteger(port) || port <= 0) throw new Error(`adb did not report a forwarded port (got "${output.trim()}")`);
  const dispose = async (): Promise<void> => {
    await run(adb, ['-s', serial, 'forward', '--remove', `tcp:${port}`]).catch(() => {});
  };

  let ready = await chromeAnswers(port);
  for (let attempt = 0; attempt < 20 && !ready; attempt++) {
    await sleep(500);
    ready = await chromeAnswers(port);
  }
  if (!ready) {
    await dispose();
    throw new UserError(
      'Chrome on the phone is not answering.',
      'Open Chrome on the phone, finish its welcome screen if it shows one, keep the screen on, and try again.',
    );
  }
  return { port, dispose };
}

/**
 * Makes localhost:<port> on the phone reach the same port on this computer, so
 * a page served by a local dev server can be loaded on the phone. Returns a
 * function that removes the link again.
 */
export async function reversePort(adb: string, serial: string, port: number): Promise<() => Promise<void>> {
  await run(adb, ['-s', serial, 'reverse', `tcp:${port}`, `tcp:${port}`]);
  return async () => {
    await run(adb, ['-s', serial, 'reverse', '--remove', `tcp:${port}`]).catch(() => {});
  };
}
