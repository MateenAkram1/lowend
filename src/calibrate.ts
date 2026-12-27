/**
 * `lowend calibrate`: shows how this computer compares with the phone profiles,
 * or, with a real phone plugged in, measures the phone and writes a profile for it.
 */

import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { findThrottleRate, measureScore } from './benchmark.js';
import { launchChrome, openPage } from './chrome.js';
import { connectPhone } from './phone.js';
import { loadBundledProfiles, validateProfile, type DeviceProfile } from './profiles.js';
import { toolVersion } from './report.js';
import { UserError, slugify } from './util.js';

export interface HostCalibration {
  chrome: string;
  hostScore: number;
  samples: number[];
  profiles: {
    id: string;
    name: string;
    targetScore: number;
    /** CPU throttling rate at which this computer matches the profile. */
    rate: number;
    achievedScore: number;
    hostTooSlow: boolean;
  }[];
}

export async function calibrateHost(options: { chromePath?: string; log: (message: string) => void }): Promise<HostCalibration> {
  options.log('Starting Chrome…');
  const browser = await launchChrome(options.chromePath ? { chromePath: options.chromePath } : {});
  try {
    const page = await openPage(browser.cdp);
    options.log('Measuring this computer…');
    const host = await measureScore(page.session, 5);
    const profiles: HostCalibration['profiles'] = [];
    for (const profile of loadBundledProfiles()) {
      options.log(`Finding the CPU slowdown that matches the ${profile.name}…`);
      const plan = await findThrottleRate(page.session, profile.benchmarkIndex);
      profiles.push({
        id: profile.id,
        name: profile.name,
        targetScore: profile.benchmarkIndex,
        rate: plan.rate,
        achievedScore: plan.achievedScore,
        hostTooSlow: plan.hostTooSlow,
      });
    }
    await page.close();
    return { chrome: browser.product, hostScore: host.score, samples: host.samples, profiles };
  } finally {
    await browser.close();
  }
}

export function renderHostCalibration(result: HostCalibration): string {
  const lines = ['', `  This computer scores ${Math.round(result.hostScore).toLocaleString('en-US')} (${result.chrome}).`, ''];
  const nameWidth = Math.max(...result.profiles.map((profile) => profile.id.length), 'phone'.length);
  lines.push(`  ${'phone'.padEnd(nameWidth)}   score   CPU slowdown that matches it`);
  for (const profile of result.profiles) {
    const match = profile.hostTooSlow
      ? 'this computer is slower than this phone'
      : profile.rate <= 1
        ? 'none: about as fast as this computer'
        : `${profile.rate}×  (scored ${Math.round(profile.achievedScore)} when slowed)`;
    lines.push(`  ${profile.id.padEnd(nameWidth)}   ${String(profile.targetScore).padStart(5)}   ${match}`);
  }
  lines.push('');
  lines.push('  The score is Lighthouse\'s BenchmarkIndex, the one Chrome DevTools calibrates with. Higher is faster.');
  lines.push('  It changes with what else the computer is doing; lowend measures it again before every race.');
  lines.push('');
  return lines.join('\n');
}

export function tierOf(score: number): DeviceProfile['tier'] {
  if (score < 500) return 'low';
  if (score < 1300) return 'mid';
  return 'high';
}

export interface DeviceCalibration {
  profile: DeviceProfile;
  samples: number[];
  /** Where the profile was written. */
  path: string;
}

export async function calibrateDevice(options: { serial?: string; out?: string; log: (message: string) => void }): Promise<DeviceCalibration> {
  const phone = await connectPhone({ ...(options.serial ? { serial: options.serial } : {}), log: options.log });
  try {
    options.log('Measuring the phone (keep its screen on)…');
    const measured = await measureScore(phone.probe, 5);
    const score = Math.round(measured.score);
    const { info } = phone;
    const id = slugify(phone.name);
    const today = new Date().toISOString().slice(0, 10);
    const profile = validateProfile(
      {
        id,
        name: phone.name,
        tier: tierOf(score),
        benchmarkIndex: score,
        measured: true,
        basis: `Measured with lowend ${toolVersion()} on ${today}: the median of ${measured.samples.length} runs in ${phone.product} on the phone.`,
        viewport: phone.viewport,
        network: '4g',
        details: {
          brand: info.brand,
          model: info.model,
          chip: info.soc,
          memoryGb: info.ramGb,
          android: info.androidVersion,
          chrome: phone.product,
          measuredOn: today,
          samples: measured.samples,
        },
      },
      'the measured phone',
    );
    const path = resolve(options.out ?? `${id}.json`);
    if (existsSync(path) && !options.out) {
      throw new UserError(`${path} already exists.`, 'Move it away, or choose another file with --out.');
    }
    writeFileSync(path, `${JSON.stringify(profile, null, 2)}\n`);
    return { profile, samples: measured.samples, path };
  } finally {
    await phone.close();
  }
}

export function renderDeviceCalibration(result: DeviceCalibration): string {
  const { profile } = result;
  return [
    '',
    `  ${profile.name} scores ${profile.benchmarkIndex} (runs: ${result.samples.map((sample) => Math.round(sample)).join(', ')}).`,
    `  That puts it in the "${profile.tier}" tier. Profile written to ${result.path}`,
    '',
    `  Race against it without the phone:   lowend race <url> --phone ${result.path}`,
    '  Share it so others can too:          see docs/add-a-device.md',
    '',
  ].join('\n');
}
