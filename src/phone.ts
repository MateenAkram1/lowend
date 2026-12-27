/** Connects to the Chrome of a real Android phone plugged in over USB. */

import { findAdb, forwardChrome, isAwake, phoneInfo, reversePort, selectDevice, type PhoneInfo } from './adb.js';
import type { Cdp, Session } from './cdp.js';
import { connectToPort, openPage } from './chrome.js';
import type { Viewport } from './profiles.js';
import { UserError, round } from './util.js';

export interface ConnectedPhone {
  /** For example "TECNO KG5k". */
  name: string;
  serial: string;
  info: PhoneInfo;
  cdp: Cdp;
  /** For example "Chrome/158.0.7000.99". */
  product: string;
  majorVersion: number;
  /** The size of a page in the phone's Chrome, in CSS pixels. */
  viewport: Viewport;
  /** A tab kept open for small measurements. */
  probe: Session;
  /** Closes the tabs lowend opened and removes the port forwards. */
  close(): Promise<void>;
}

export interface ConnectOptions {
  serial?: string;
  /** The page that will be loaded; a localhost address gets forwarded to this computer. */
  url?: string;
  log: (message: string) => void;
}

export function isLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || /^127(\.\d+){3}$/.test(host);
}

export function phoneName(info: PhoneInfo, fallback: string): string {
  const brand = info.brand.trim();
  const model = info.model.trim();
  if (!model) return fallback || 'Android phone';
  if (!brand || model.toLowerCase().startsWith(brand.toLowerCase())) return model;
  return `${brand.charAt(0).toUpperCase()}${brand.slice(1)} ${model}`;
}

const VIEWPORT_PAGE = '<meta name="viewport" content="width=device-width,initial-scale=1"><title>lowend</title>';
const FALLBACK_VIEWPORT: Viewport = { width: 360, height: 640, deviceScaleFactor: 2 };

/** Loads an empty page that asks for the device width, and reads how large a page is on this phone. */
async function readViewport(session: Session): Promise<Viewport> {
  await session.send('Page.enable');
  const loaded = session.waitFor('Page.loadEventFired', 10_000).catch(() => null);
  await session.send('Page.navigate', { url: `data:text/html,${encodeURIComponent(VIEWPORT_PAGE)}` });
  await loaded;
  const text = await session.evaluate<string>(
    'JSON.stringify({ width: innerWidth, height: innerHeight, deviceScaleFactor: devicePixelRatio })',
    { timeoutMs: 10_000 },
  );
  const seen = JSON.parse(text) as Viewport;
  const sane =
    seen.width >= 240 && seen.width <= 1280 && seen.height >= 320 && seen.height <= 2000 && seen.deviceScaleFactor >= 1 && seen.deviceScaleFactor <= 4;
  if (!sane) return FALLBACK_VIEWPORT;
  return { width: Math.round(seen.width), height: Math.round(seen.height), deviceScaleFactor: round(seen.deviceScaleFactor, 3) };
}

export async function connectPhone(options: ConnectOptions): Promise<ConnectedPhone> {
  const adb = findAdb();
  const device = await selectDevice(adb, options.serial);
  const info = await phoneInfo(adb, device.serial);
  const name = phoneName(info, device.model);
  if (!(await isAwake(adb, device.serial))) {
    throw new UserError(`The screen of the ${name} is off.`, 'Wake and unlock the phone, keep its screen on, and run lowend again.');
  }
  options.log(`Found ${name} over USB. Opening Chrome on it…`);

  const undo: (() => Promise<void>)[] = [];
  const close = async (): Promise<void> => {
    for (const step of undo.reverse()) await step().catch(() => {});
    undo.length = 0;
  };
  try {
    const forward = await forwardChrome(adb, device.serial);
    undo.push(forward.dispose);

    if (options.url) {
      const target = new URL(options.url);
      if (isLocalHost(target.hostname)) {
        if (!target.port) {
          throw new UserError(
            'The phone cannot reach this computer\'s "localhost" without a port number.',
            'Serve the page on a port, for example http://localhost:3000, so lowend can forward it to the phone.',
          );
        }
        undo.push(await reversePort(adb, device.serial, Number(target.port)));
        options.log(`Forwarding localhost:${target.port} on the phone to this computer.`);
      }
    }

    const chrome = await connectToPort(forward.port);
    undo.push(async () => chrome.cdp.close());
    // Chrome on Android has one profile; lowend opens its own tabs in it and closes them again.
    const probe = await openPage(chrome.cdp, { isolated: false });
    undo.push(() => probe.close());
    const viewport = await readViewport(probe.session);

    return {
      name,
      serial: device.serial,
      info,
      cdp: chrome.cdp,
      product: chrome.product,
      majorVersion: chrome.majorVersion,
      viewport,
      probe: probe.session,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
