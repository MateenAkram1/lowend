/**
 * Processor calibration.
 *
 * Chrome's CPU throttling is relative to the machine it runs on: "4x slower"
 * means something different on every laptop. To aim at a specific phone, lowend
 * measures a benchmark score, then searches for the throttling rate at which
 * this machine scores the same as the phone. Chrome DevTools calibrates its
 * own "Low-tier mobile" and "Mid-tier mobile" presets the same way, with the
 * same benchmark:
 * https://github.com/ChromeDevTools/devtools-frontend/blob/main/front_end/panels/mobile_throttling/CalibrationController.ts
 */

import type { Session } from './cdp.js';
import { median, round } from './util.js';

/**
 * Computes a memory/CPU performance benchmark index to determine rough device class.
 *
 * Adapted from Lighthouse (core/lib/page-functions.js), Copyright 2018 Google LLC,
 * licensed under the Apache License 2.0; see THIRD_PARTY_NOTICES.md. Changes: a
 * `duration` parameter and Date.now(), as in the copy Chrome DevTools ships, and
 * TypeScript annotations. The function is sent to the page as source text, so it
 * must not refer to anything outside its own body.
 *
 * The score is the average of two loops: one that builds strings (and so
 * exercises the garbage collector) and one that copies arrays.
 */
export function computeBenchmarkIndex(duration = 1000): number {
  const halfTime = duration / 2;

  function benchmarkIndexGC(): number {
    const start = Date.now();
    let iterations = 0;

    while (Date.now() - start < halfTime) {
      let s = '';
      for (let j = 0; j < 10000; j++) {
        s += 'a';
      }
      if (s.length === 1) {
        throw new Error('will never happen, but prevents compiler optimizations');
      }

      iterations++;
    }

    const durationInSeconds = (Date.now() - start) / 1000;
    return Math.round(iterations / 10 / durationInSeconds);
  }

  function benchmarkIndexNoGC(): number {
    const arrA: number[] = [];
    const arrB: number[] = [];
    for (let i = 0; i < 100000; i++) {
      arrA[i] = arrB[i] = i;
    }

    const start = Date.now();
    let iterations = 0;

    // Checking the clock only every tenth pass avoids a performance cliff on some Intel CPUs.
    while (iterations % 10 !== 0 || Date.now() - start < halfTime) {
      const src = iterations % 2 === 0 ? arrA : arrB;
      const tgt = iterations % 2 === 0 ? arrB : arrA;

      for (let j = 0; j < src.length; j++) {
        tgt[j] = src[j]!;
      }

      iterations++;
    }

    const durationInSeconds = (Date.now() - start) / 1000;
    return Math.round(iterations / 10 / durationInSeconds);
  }

  return (benchmarkIndexGC() + benchmarkIndexNoGC()) / 2;
}

/** DevTools runs each benchmark pass for 250 ms; its published targets assume that length. */
export const BENCHMARK_DURATION_MS = 250;

/** Largest rate lowend will ask Chrome for. Beyond this the emulation says little. */
export const MAX_RATE = 100;

export interface Score {
  /** Median of the samples. */
  score: number;
  samples: number[];
}

export function runBenchmarkOnce(session: Session, durationMs = BENCHMARK_DURATION_MS): Promise<number> {
  return session.evaluate<number>(`(${computeBenchmarkIndex.toString()})(${durationMs})`, { timeoutMs: 60_000 });
}

/** One warm-up pass, then `runs` measured passes. */
export async function measureScore(session: Session, runs = 3): Promise<Score> {
  await runBenchmarkOnce(session);
  const samples: number[] = [];
  for (let i = 0; i < runs; i++) samples.push(await runBenchmarkOnce(session));
  return { score: median(samples), samples };
}

export interface ThrottlePlan {
  /** Rate to pass to Emulation.setCPUThrottlingRate; 1 means no throttling. */
  rate: number;
  hostScore: number;
  targetScore: number;
  /** What this machine scored at `rate`. */
  achievedScore: number;
  /** True when this machine is not faster than the phone, so the phone cannot be emulated. */
  hostTooSlow: boolean;
}

/** Throttling is close to linear, so scale the rate by how far the last attempt missed. */
export function nextRate(rate: number, measuredScore: number, targetScore: number): number {
  return Math.min(MAX_RATE, Math.max(1, round((rate * measuredScore) / targetScore, 2)));
}

/**
 * Finds the CPU throttling rate at which this page's benchmark score matches `targetScore`.
 * When no attempt comes close enough, returns the closest one: always a rate that was measured.
 * Leaves the page unthrottled when it returns.
 */
export async function findThrottleRate(session: Session, targetScore: number): Promise<ThrottlePlan> {
  await session.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const host = await measureScore(session);
  if (host.score <= targetScore * 1.05) {
    return { rate: 1, hostScore: host.score, targetScore, achievedScore: host.score, hostTooSlow: host.score < targetScore * 0.9 };
  }

  let rate = nextRate(1, host.score, targetScore);
  let best = { rate: 1, score: host.score };
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      await session.send('Emulation.setCPUThrottlingRate', { rate });
      const achieved = median([await runBenchmarkOnce(session), await runBenchmarkOnce(session)]);
      if (Math.abs(achieved - targetScore) < Math.abs(best.score - targetScore)) best = { rate, score: achieved };
      if (Math.abs(achieved - targetScore) / targetScore <= 0.025) break;
      const adjusted = nextRate(rate, achieved, targetScore);
      if (adjusted === rate) break;
      rate = adjusted;
    }
  } finally {
    await session.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => {});
  }
  return { rate: best.rate, hostScore: host.score, targetScore, achievedScore: best.score, hostTooSlow: false };
}
