/** Device profiles (how fast a phone's processor is) and network profiles (how fast its connection is). */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { UserError } from './util.js';

export interface Viewport {
  /** CSS pixels. */
  width: number;
  height: number;
  deviceScaleFactor: number;
}

export interface NetworkProfile {
  id: string;
  label: string;
  /** Round-trip time of the real link, in milliseconds. */
  rttMs: number;
  /** Download speed of the real link, in kilobits per second. */
  downKbps: number;
  upKbps: number;
  source: string;
}

/** What Chrome's network shaping takes: per-request latency and byte rates. */
export interface NetworkConditions {
  latency: number;
  downloadThroughput: number;
  uploadThroughput: number;
}

export const NETWORKS: Readonly<Record<string, NetworkProfile>> = {
  '4g': {
    id: '4g',
    label: '4G (9 Mbps, 100 ms)',
    rttMs: 100,
    downKbps: 9 * 1024,
    upKbps: 3 * 1024,
    source: 'https://infrequently.org/2025/11/performance-inequality-gap-2026/',
  },
  'slow-4g': {
    id: 'slow-4g',
    label: 'slow 4G (1.6 Mbps, 150 ms)',
    rttMs: 150,
    downKbps: 1.6 * 1024,
    upKbps: 750,
    source: 'Lighthouse "mobileSlow4G"',
  },
  '3g': {
    id: '3g',
    label: '3G (700 kbps, 300 ms)',
    rttMs: 300,
    downKbps: 700,
    upKbps: 700,
    source: 'Lighthouse "mobileRegular3G"',
  },
};

/**
 * Chrome shapes traffic per request, not per packet, so it misses the round trips
 * a real connection spends on DNS, TCP and TLS. Lighthouse compensates with these
 * two factors; lowend uses the same ones so the numbers are comparable.
 * https://github.com/ChromeDevTools/devtools-frontend/blob/main/front_end/models/trace/lantern/simulation/Constants.ts
 */
export const DEVTOOLS_RTT_ADJUSTMENT_FACTOR = 3.75;
export const DEVTOOLS_THROUGHPUT_ADJUSTMENT_FACTOR = 0.9;

export function toNetworkConditions(profile: NetworkProfile): NetworkConditions {
  const bytesPerSecond = (kbps: number) => Math.floor((kbps * DEVTOOLS_THROUGHPUT_ADJUSTMENT_FACTOR * 1024) / 8);
  return {
    latency: profile.rttMs * DEVTOOLS_RTT_ADJUSTMENT_FACTOR,
    downloadThroughput: bytesPerSecond(profile.downKbps),
    uploadThroughput: bytesPerSecond(profile.upKbps),
  };
}

/** Resolves `--network`; "none" means no shaping. */
export function resolveNetwork(id: string): NetworkProfile | null {
  if (id === 'none') return null;
  const profile = NETWORKS[id];
  if (!profile) {
    throw new UserError(`Unknown network "${id}".`, `Choose one of: ${[...Object.keys(NETWORKS), 'none'].join(', ')}.`);
  }
  return profile;
}

export interface DeviceProfile {
  id: string;
  name: string;
  tier: 'low' | 'mid' | 'high';
  /** Lighthouse BenchmarkIndex of the phone's Chrome, 250 ms runs. Higher is faster. */
  benchmarkIndex: number;
  /** True when the score was measured on the real phone; false for a published target. */
  measured: boolean;
  /** One sentence on where the score comes from. */
  basis: string;
  source?: string;
  viewport: Viewport;
  /** Default network for this phone: a key of NETWORKS. */
  network: string;
  /** Free-form facts about a measured phone: brand, model, chip, memory, Android version, price, date. */
  details?: Record<string, unknown>;
}

function fail(origin: string, problem: string): never {
  throw new UserError(`Invalid device profile (${origin}): ${problem}.`, 'See docs/add-a-device.md for the format.');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Checks a parsed JSON value and returns it as a DeviceProfile, or throws a UserError that names the problem. */
export function validateProfile(value: unknown, origin: string): DeviceProfile {
  if (!isRecord(value)) fail(origin, 'expected a JSON object');
  const { id, name, tier, benchmarkIndex, measured, basis, source, viewport, network, details } = value;

  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(id)) fail(origin, '"id" must be lowercase letters, digits and dashes');
  if (typeof name !== 'string' || name.trim() === '') fail(origin, '"name" must be a non-empty string');
  if (tier !== 'low' && tier !== 'mid' && tier !== 'high') fail(origin, '"tier" must be "low", "mid" or "high"');
  if (typeof benchmarkIndex !== 'number' || !(benchmarkIndex >= 10 && benchmarkIndex <= 10_000)) {
    fail(origin, '"benchmarkIndex" must be a number between 10 and 10000');
  }
  if (typeof measured !== 'boolean') fail(origin, '"measured" must be true or false');
  if (typeof basis !== 'string' || basis.trim() === '') fail(origin, '"basis" must say where the score comes from');
  if (source !== undefined && typeof source !== 'string') fail(origin, '"source" must be a string');
  if (!isRecord(viewport)) fail(origin, '"viewport" must be an object');
  const { width, height, deviceScaleFactor } = viewport;
  if (typeof width !== 'number' || !(width >= 240 && width <= 1280)) fail(origin, '"viewport.width" must be between 240 and 1280');
  if (typeof height !== 'number' || !(height >= 320 && height <= 2000)) fail(origin, '"viewport.height" must be between 320 and 2000');
  if (typeof deviceScaleFactor !== 'number' || !(deviceScaleFactor >= 1 && deviceScaleFactor <= 4)) {
    fail(origin, '"viewport.deviceScaleFactor" must be between 1 and 4');
  }
  if (typeof network !== 'string' || !(network in NETWORKS)) {
    fail(origin, `"network" must be one of ${Object.keys(NETWORKS).join(', ')}`);
  }
  if (details !== undefined && !isRecord(details)) fail(origin, '"details" must be an object');

  return {
    id,
    name,
    tier,
    benchmarkIndex,
    measured,
    basis,
    ...(source !== undefined ? { source } : {}),
    viewport: { width, height, deviceScaleFactor },
    network,
    ...(details !== undefined ? { details } : {}),
  };
}

/** The devices/ folder that ships with the package. */
export function bundledDevicesDir(): string {
  return fileURLToPath(new URL('../../devices/', import.meta.url));
}

function readProfile(path: string): DeviceProfile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new UserError(`Could not read the device profile ${path}: ${(error as Error).message}`);
  }
  return validateProfile(parsed, path);
}

export function loadBundledProfiles(dir = bundledDevicesDir()): DeviceProfile[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((file) => file.endsWith('.json'))
    .sort()
    .map((file) => readProfile(join(dir, file)));
}

/** Resolves `--phone`: the id of a bundled profile, or a path to a profile file. */
export function resolveProfile(idOrPath: string, dir = bundledDevicesDir()): DeviceProfile {
  if (idOrPath.endsWith('.json') || idOrPath.includes('/') || idOrPath.includes('\\')) {
    const path = resolve(idOrPath);
    if (!existsSync(path)) throw new UserError(`No device profile at ${path}.`);
    return readProfile(path);
  }
  const profiles = loadBundledProfiles(dir);
  const found = profiles.find((profile) => profile.id === idOrPath);
  if (found) return found;
  throw new UserError(
    `Unknown phone "${idOrPath}".`,
    `Available: ${profiles.map((profile) => profile.id).join(', ') || '(none)'}. Or pass a path to a profile .json file.`,
  );
}
