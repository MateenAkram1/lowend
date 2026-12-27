/**
 * Turns two captures into the race video, GIF and still image.
 *
 * The drawing and encoding happen in a headless Chrome page (src/page/). This
 * module serves that page from a short-lived server on localhost, hands it the
 * screen frames, and writes what it posts back into the output folder.
 */

import { randomBytes } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

import type { Frame } from './capture.js';
import type { Cdp } from './cdp.js';
import { openPage } from './chrome.js';
import type { ComposeConfig, ComposeResult } from './page/compositor.js';

export interface ComposeJob {
  config: ComposeConfig;
  /** The screen frames of the two sides, in the order of config.sides. */
  frames: [Frame[], Frame[]];
  outDir: string;
}

export interface ComposeOutput extends ComposeResult {
  /** Paths of the files written; a format that was not produced is absent. */
  video?: string;
  gif?: string;
  poster: string;
  stills: string[];
}

const PAGE_HTML = `<!doctype html>
<meta charset="utf-8">
<title>lowend</title>
<canvas></canvas>
<script type="module" src="./compositor.js"></script>
`;

const PAGE_MODULES = new Set(['compositor.js', 'gif.js', 'mp4.js']);
const OUTPUT_NAME = /^(race\.(mp4|gif|png)|still-\d+\.png)$/;

function pageDir(): string {
  return fileURLToPath(new URL('./page/', import.meta.url));
}

function startServer(job: ComposeJob, token: string, written: Set<string>): Promise<Server> {
  const prefix = `/${token}/`;
  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const path = (request.url ?? '').split('?')[0]!;
    if (!path.startsWith(prefix)) {
      response.writeHead(404).end();
      return;
    }
    const rest = path.slice(prefix.length);

    if (request.method === 'GET' && rest === '') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(PAGE_HTML);
      return;
    }
    if (request.method === 'GET' && PAGE_MODULES.has(rest)) {
      response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }).end(readFileSync(join(pageDir(), rest)));
      return;
    }
    const frame = /^frame\/([01])\/(\d+)$/.exec(rest);
    if (request.method === 'GET' && frame) {
      const jpeg = job.frames[Number(frame[1]) as 0 | 1][Number(frame[2])]?.jpeg;
      if (!jpeg) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': jpeg.length }).end(jpeg);
      return;
    }
    const output = /^out\/([a-z0-9.-]+)$/.exec(rest);
    if (request.method === 'POST' && output && OUTPUT_NAME.test(output[1]!)) {
      await pipeline(request, createWriteStream(join(job.outDir, output[1]!)));
      written.add(output[1]!);
      response.writeHead(204).end();
      return;
    }
    response.writeHead(404).end();
  };

  const server = createServer((request, response) => {
    handle(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    // Loopback only, and every path starts with a random token, so nothing else on the machine can use it.
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

export async function compose(cdp: Cdp, job: ComposeJob): Promise<ComposeOutput> {
  if (!existsSync(join(pageDir(), 'compositor.js'))) {
    throw new Error(`the compositor page is missing from ${pageDir()}; run "npm run compile"`);
  }
  mkdirSync(job.outDir, { recursive: true });
  const token = randomBytes(16).toString('hex');
  const written = new Set<string>();
  const server = await startServer(job, token, written);
  const page = await openPage(cdp);
  try {
    const { port } = server.address() as AddressInfo;
    await page.session.send('Page.enable');
    const loaded = page.session.waitFor('Page.loadEventFired', 20_000);
    await page.session.send('Page.navigate', { url: `http://127.0.0.1:${port}/${token}/` });
    await loaded;

    // Drawing and encoding run faster than real time; allow for slow machines.
    const longest = Math.max(...job.config.sides.map((side) => side.usableMs ?? side.endMs)) + job.config.holdMs;
    const result = await page.session.evaluate<ComposeResult>(`window.lowendCompose(${JSON.stringify(job.config)})`, {
      awaitPromise: true,
      timeoutMs: 120_000 + longest * 6,
    });

    const path = (name: string): string => join(job.outDir, name);
    return {
      ...result,
      ...(written.has('race.mp4') ? { video: path('race.mp4') } : {}),
      ...(written.has('race.gif') ? { gif: path('race.gif') } : {}),
      poster: path('race.png'),
      stills: [...written].filter((name) => name.startsWith('still-')).map(path),
    };
  } finally {
    await page.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
