---
name: lowend
description: Make a web page usable on a cheap, slow Android phone. Use when asked to speed up a page for slow devices, to check how a page loads on a low-end phone, or to prove a performance fix with a before/after video.
license: MIT
---

# lowend: make a page usable on a cheap phone

A page that feels instant on a developer's computer can take ten seconds or
more to become usable on a cheap Android phone. `lowend` loads a page on this
computer and on a calibrated slow phone, films both, and writes a report.
This skill is the loop around it: measure, find the cause, fix one thing,
measure again, show the proof.

Never report a speed-up you did not measure. Never describe an emulated
result as a result from a real phone.

## 1. Measure

```bash
npx --yes github:MateenAkram1/lowend race <url> --runs 3 --out lowend-out/before
```

- Needs Node 22 or newer and Chrome. If something is missing, the error says
  what to do.
- For a site under development, measure a **production build** served
  locally (`http://localhost:3000` works). A dev server sends unminified code
  with extra tooling and tells you nothing about what visitors get.
- The page loads in a fresh browser with no cookies. A page behind a login
  cannot be measured this way; measure a public page or a preview build.
- Each load is watched until the page settles, or for 60 seconds. Three runs
  of a heavy page take a few minutes.
- Add `lowend-out/` to `.gitignore`. Recordings do not belong in the repository.

The folder then holds `report.json` (read this one), `report.md` (a table for
a pull request), `race.png`, `race.gif` and `race.mp4`.

## 2. Look before you trust the numbers

Open `race.png`. It shows the last picture of both sides.

- Is it the page you meant? A consent screen, a login, an error page or a
  bot check makes the numbers worthless. Say so and stop.
- Do both sides show the same page? If not, they are not comparable.
- Read `warnings` in `report.json`.

## 3. Find the largest gap

Everything below is in `sides.phone.metrics` in `report.json`. Times are
milliseconds from the moment the request for the page was sent.

| Stage | Runs from → to | Look at |
|---|---|---|
| Server | request → `ttfbMs` | `ttfbMs` |
| First paint | `ttfbMs` → `firstPaintMs` | |
| Main content | `firstPaintMs` → `visibleMs` | `lcpElement`, `lcpUrl`, `largestRequests` |
| Settling | `visibleMs` → `usableMs` | `settledBy`, `blockedMs`, `longestTaskMs`, `topScripts`, `scriptSites`, `jsDecodedBytes` |

Pick the stage that takes the longest. On slow phones it is usually the last
one. Then compare with `sides.computer.metrics`: a stage that is slow on the
computer too is slow for everyone, not only on cheap phones.

- `usableMs` is `null` when the page never settled. `stillBusy` says why.
- `settledBy` says what the page waited for last: its main content, a script
  that arrived late (with its address), or a long task.
- `observations` in the report states the main facts in plain sentences.
- `thirdParty: true` means "another domain", which is not always another
  company. A site's own asset domain is marked the same way. Check the name.

Read [references/fix-playbook.md](references/fix-playbook.md) for the stage
you picked. It lists the usual causes, how to tell them apart, and the fix
for each.

## 4. Fix one thing

Make the smallest change that addresses the largest gap, then measure. Two
changes at once cannot be told apart.

- Change how things load before you remove things. Removing or delaying
  something the owner relies on (analytics, ads, chat, experiments) is their
  decision: propose it and wait for a yes.
- Do not edit dependencies or vendored third-party code.
- Use the project's framework the way its current documentation says. Check
  the documentation for the version in use; do not rely on memory.
- Keep the page working: run the project's build, tests and linter.
- Do not game the numbers. Painting a large placeholder early, hiding work
  behind a spinner, or serving the test something visitors do not get all
  show up in the video, and help nobody.

## 5. Measure again

```bash
npx --yes github:MateenAkram1/lowend race <url> --runs 3 --out lowend-out/after
```

Same address, same phone, same network, same number of runs. Compare
`usableMs`, `visibleMs` and `blockedMs` on the phone side, and look at
`sides.phone.runsUsableMs`, which lists every run. A gain smaller than the
spread between runs is not a gain.

If nothing improved, undo the change, say so, and try the next cause. A
change that only moves work around without making the phone side faster is
not worth keeping.

## 6. Report

Give the person:

- before and after for the phone side: usable, main content visible, main
  thread blocked (the tables in `report.md` have these);
- the two recordings, `lowend-out/before/race.gif` and `lowend-out/after/race.gif`;
- what you changed, in one or two sentences, and what you tried that did not help;
- what the result is: "on an emulated low-tier phone (CPU slowed N×, 4G)",
  with the number of runs. An emulated phone is slowed in one way only, so a
  real phone is likely to be slower still.

## Other commands

| Command | What it does |
|---|---|
| `npx --yes github:MateenAkram1/lowend race <url> --phone mid-tier` | Race against a mid-range phone instead |
| `npx --yes github:MateenAkram1/lowend race <url> --network slow-4g` | Slower network: `4g` (default), `slow-4g`, `3g`, `none` |
| `npx --yes github:MateenAkram1/lowend race <url> --budget 8 --no-video --no-gif` | For CI: exits with code 2 if the phone needs more than 8 s to be usable |
| `npx --yes github:MateenAkram1/lowend race <url> --json` | Print the report as JSON instead of a table |
| `npx --yes github:MateenAkram1/lowend race <url> --timeout 120` | Watch each load for up to 120 s |
| `npx --yes github:MateenAkram1/lowend race <url> --device` | Use a real Android phone over USB (needs `adb` and USB debugging; experimental) |
| `npx --yes github:MateenAkram1/lowend calibrate` | Show how this computer compares with the phone profiles |
| `npx --yes github:MateenAkram1/lowend devices` | List the phone profiles |

## What a result can claim

The emulated phone slows the page's main thread to a calibrated speed and
shapes the network. It does not reproduce a cheap phone's small memory, slow
storage, heat, or weak graphics, and it does not slow down ad frames from
other sites. Treat an emulated result as the least a slow phone will cost.
For the full method and its limits, see `docs/methodology.md` in the lowend
repository.
