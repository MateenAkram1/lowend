# lowend

**Your website is fast. On your laptop.**

lowend films how it loads on a cheap Android phone, next to your own computer.

![github.com/nodejs/node loading on a laptop and on an emulated low-tier phone, side by side](.github/demo.gif)

*github.com/nodejs/node on 26 December 2026. Usable after 1.0 s on an Apple
M1 Pro, and after 8.2 s on the emulated low-tier phone on 4G. Median of three
loads.*

Most of us never see this, because we build and test on fast machines. One
command loads a page twice: once on your computer as it is, once slowed down
to the speed of a low-tier phone on 4G.

- **One command.** Nothing to install beyond Node and Chrome.
- **One film.** Both loads side by side, on the same clock.
- **The cause.** What kept the phone waiting: which scripts, and for how long.
- **The fix.** A [skill for coding agents](#with-a-coding-agent) such as
  Claude Code reads the report, fixes the biggest cause, and measures again.
- **One feature.** New in 0.2.0: [`--ready`](#options) times one element,
  such as the moment your search box is ready, not only the page as a whole.

```bash
npx lowend race https://your-site.example
```

What a race prints:

```text
$ npx lowend race https://en.wikipedia.org/wiki/Cat --runs 3

  Cat - Wikipedia
  https://en.wikipedia.org/wiki/Cat

  Low-tier phone: 3.8 s until usable
  This computer: 1.7 s

                         This computer          Low-tier phone
  First paint            0.9 s                  1.9 s
  Main content visible   0.9 s                  1.9 s
  Usable                 1.7 s                  3.8 s
  Main thread blocked    0 ms                   286 ms
  Longest task           0 ms                   204 ms
  Page load event        1.4 s                  2.8 s
  JavaScript             1.1 MB (294 kB sent)   1.1 MB (293 kB sent)
  Requests               33 (753 kB)            33 (753 kB)

  Low-tier phone: emulated on this computer, CPU slowed 11.68× so that it scores 259 (target 264), 4G (9 Mbps, 100 ms).
  Median of 3 runs. Usable: 1.5 s, 1.8 s, 1.7 s on this computer; 4.8 s, 3.4 s, 3.8 s on the phone.

  On the phone
   - The last thing the page waited for was a script: https://auth.wikimedia.org/…type=script arrived after 3.8 s.
   - Long tasks held the main thread for 286 ms after first paint; the longest single task took 204 ms.

  Files
   video     lowend-out/…/race.mp4
   gif       lowend-out/…/race.gif
   poster    lowend-out/…/race.png
   report    lowend-out/…/report.json
   markdown  lowend-out/…/report.md
```

That is the output of a real run, shortened, from 26 December 2026 on an
Apple M1 Pro. A light page like this one loses two seconds. Pages with a lot
of JavaScript lose far more, as the recording above shows.

What does your site look like on a cheap phone?

## Why

Sites are built on fast computers and visited on slow phones. In Alex
Russell's words, "Most phones — indeed, most computers — are 24+ month old
Androids" ([The Performance Inequality Gap, 2026](https://infrequently.org/2025/11/performance-inequality-gap-2026/)).

Chrome can already slow your computer down to the speed of such a phone. What
it gives you is a trace. A trace convinces people who read traces. A video of
your page still loading on the right while it has long finished on the left
convinces everyone else.

## Try it

```bash
npx lowend race https://your-site.example
```

You need [Node](https://nodejs.org) 22 or newer and Chrome (or another
Chromium browser). Nothing else: no ffmpeg, no Puppeteer, no account, no
dependencies. Chrome itself draws and encodes the video.

To get a `lowend` command, install it once. The examples below use it.

```bash
npm install -g lowend
```

Or work from a clone:

```bash
git clone https://github.com/MateenAkram1/lowend
cd lowend
node dist/src/cli.js race https://your-site.example
```

A page on your own machine works too: `lowend race localhost:3000`. Measure
a production build, not a dev server.

## What you get

| File | What it is |
|---|---|
| `race.mp4` | Both loads side by side on one clock, 1080 × 1080, with the result at the end |
| `race.gif` | The same, smaller, for pull requests and chat |
| `race.png` | The last frame, with the result |
| `report.json` | Every number, for scripts and coding agents |
| `report.md` | A table to paste into a pull request |

## How it works

1. **Calibrate.** A factor like "4× slower" means a different speed on every
   computer. lowend runs a short benchmark, then searches for the slowdown
   at which *this* computer scores what a low-tier phone scores. It uses the
   benchmark and the targets Chrome DevTools uses for its own presets.
2. **Load both.** The same address, the same phone-sized screen, the same
   identity (Chrome on Android), an empty cache. One side at full speed, one
   side slowed down, on a shaped 4G network.
3. **Film.** Chrome reports every picture the page draws, with its time.
4. **Compose.** Both films are laid on one clock. Each side's clock stops
   when its page is usable.

**Usable** is the first moment from which the main content is on screen, no
script is still downloading, and the main thread stays free for two seconds.
A page that never gets there is reported as "still busy", not given a
made-up number.

[docs/methodology.md](docs/methodology.md) has every definition, every
source, and the limits.

## Options

| Option | What it does |
|---|---|
| `--phone <id or file>` | The phone to emulate: `low-tier` (default), `mid-tier`, or a profile file |
| `--network <id>` | `4g` (default), `slow-4g`, `3g` or `none` |
| `--runs <n>` | Load n times per side and report the median |
| `--timeout <seconds>` | Stop watching a load after this long (default 60) |
| `--budget <seconds>` | Exit with code 2 if the phone needs longer than this to be usable, or if the page answers with an HTTP error |
| `--ready <selector>` | Also time one feature: when this element is on the page, drawn and not disabled |
| `--scroll-to <selector>` | With `--ready`: once the page has settled, scroll this element into view, then time the wait |
| `--out <dir>` | Where to write the files (default `lowend-out/<page>-<time>`) |
| `--no-video`, `--no-gif` | Skip the MP4 or the GIF |
| `--json` | Print the report as JSON |
| `--device` | Use a real Android phone over USB instead of emulating one |
| `--chrome <path>` | The Chrome to use (or set `CHROME_PATH`) |

Usable says when the page answers taps, not when a feature on it works.
`--ready '#search'` adds a row for one element, and `--scroll-to '#stores'`
times a feature that only starts when the visitor gets to it:

```text
                         This computer                     Low-tier phone
  Usable                 0.1 s                             1.5 s
  Ready: #store-search   0.2 s after the scroll at 2.3 s   2.8 s after the scroll at 3.8 s
```

Also: `lowend calibrate` shows how your computer compares with the phone
profiles, and `lowend devices` lists the profiles.

## In CI

```yaml
- run: npx --yes lowend race https://staging.your-site.example --budget 8 --no-video --no-gif
```

The step fails when the page needs more than eight seconds to be usable on
the low-tier phone. It also fails when the page answers with an HTTP error
(any 4xx or 5xx): an error page is small and fast, and must not pass for the
real one.

## With a coding agent

This repository is also an agent plugin with one skill. The skill has the
agent measure the page, find the stage that costs the most, apply one fix
from a playbook, measure again, and show the before and after.

In Claude Code:

```text
/plugin marketplace add MateenAkram1/lowend
/plugin install lowend@lowend
```

Then ask for what you want: "Make the pricing page usable on a cheap phone."

The skill is plain Markdown in [`skills/lowend/`](skills/lowend/SKILL.md), so
any agent that reads the Agent Skills format can use it.

## A real phone

```bash
lowend race https://your-site.example --device
```

With an Android phone plugged in over USB and USB debugging switched on, the
right side is the phone itself, with nothing emulated. This mode is
experimental.

If you own a cheap Android phone, five minutes of your time make lowend
better for everyone: [measure it and share its profile](docs/add-a-device.md).

## What it cannot tell you

An emulated phone is slowed in one way: its main thread runs at a calibrated
speed, on a shaped network. A real cheap phone is also short of memory, has
slow storage, gets hot, and has a weak graphics chip. So a race shows the
least a slow phone will cost you. It measures the first load of one page in
Chrome, and nothing else. One run is noisy; use `--runs 3` to compare.
The full list is in [docs/methodology.md](docs/methodology.md#what-this-cannot-tell-you).

## Related tools

- **Chrome DevTools** has calibrated low-tier and mid-tier CPU presets.
  lowend uses the same benchmark and the same targets.
- **Lighthouse** audits a page under throttling and scores it.
- **WebPageTest** tests on real devices around the world and compares runs
  as filmstrips and videos.

lowend is smaller than any of them: one command, one video, and one report
that a coding agent can act on.

## Contributing

Phone profiles measured on real hardware are the most useful contribution;
see [docs/add-a-device.md](docs/add-a-device.md). For code, read
[AGENTS.md](AGENTS.md) and run `npm test`. Tested on macOS, and on Linux and
Windows by the checks that run on every push.

lowend is free and MIT-licensed. If it showed you something about your site,
a star helps other people find it.

## License

[MIT](LICENSE). The benchmark function is adapted from Lighthouse
(Apache-2.0); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
