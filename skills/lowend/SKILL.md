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

**Usable** is the number this skill works on. A page is usable from the
earliest moment at which its main content is on screen and, for the next two
seconds, no script is still downloading and long tasks hold the main thread
for no more than 50 ms in total. From then on a tap gets an answer. It does
not mean that every feature is ready: a search box that is still loading its
data can sit on a usable page. `--ready` times one feature (step 4).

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
- Read `warnings` in `report.json`. One of them says so when the page
  answered with an HTTP error; `sides.phone.runsHttpStatus` has the status of
  every run.

## 3. Find the largest gap

Everything below is in `sides.phone.metrics` in `report.json`. Times are
milliseconds from the moment the request for the page was sent.

| Stage | Runs from → to | Look at |
|---|---|---|
| Server | request → `ttfbMs` | `ttfbMs` |
| First paint | `ttfbMs` → `firstPaintMs` | the style sheets and scripts in `largestRequests`, and the `<head>` of the page's HTML |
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
- `topScripts` names the file whose code started the work, not the function
  that is slow, and the slow code can sit in another file that it calls.
  Read the code and time the suspects yourself, each between two
  `performance.now()` calls. Times on this computer are enough to rank them.
- `blockedMs`, `longestTaskMs`, `topScripts` and `scriptSites` count long
  tasks and long frames only. Work that runs in pieces shorter than 50 ms is
  not in them, though the phone still does it.

Read [references/fix-playbook.md](references/fix-playbook.md) for the stage
you picked. It lists the usual causes, how to tell them apart, and the fix
for each.

## 4. Fix one thing

Make the smallest change that addresses the largest gap, then measure. Two
changes at once cannot be told apart.

Before you change how a feature starts (a search box, a chart, a menu), time
when it is ready now. Step 5 asks for before and after, and the before cannot
be measured once the code has changed. Race the unchanged page again with
`--ready`:

```bash
npx --yes github:MateenAkram1/lowend race <url> --runs 3 --ready '<selector>' --out lowend-out/before-ready
```

- `--ready '<selector>'` adds when the first element matching the CSS
  selector is on the page, drawn and not disabled. Name an element that is
  there, or enabled, only once the feature works: the field the code switches
  on, the drawing inside the chart, a result row. lowend sees what the page
  shows, not whether the feature works.
- Add `--scroll-to '<selector>'` if the feature starts, or will start after
  your change, when the visitor gets to it. lowend then lets the page settle,
  scrolls that element to the top of the screen and reports the wait from the
  scroll. Give it in the before race too: there the report says the element
  was ready "before the scroll", which is a wait of zero.
- The times are `ready.readyMs` and `ready.waitAfterScrollMs` in
  `sides.phone.metrics`; `sides.phone.runsReadyMs` and
  `runsWaitAfterScrollMs` list every run. `null` means it was not ready in
  the 15 seconds lowend looked after the page settled.
- One element per race. lowend does not tap, type or focus, so a feature that
  starts on one of those cannot be timed this way. Time that in a browser
  with the CPU slowed by `setup.phone.cpuRate` from the report, with whatever
  browser automation is at hand. Such timings compare with each other only,
  not with lowend's numbers.

- Change how things load before you remove things. Removing or delaying
  something the owner relies on (analytics, ads, chat, experiments) is their
  decision: propose it and wait for a yes.
- Do not edit dependencies or vendored third-party code.
- Use the project's framework the way its current documentation says. Check
  the documentation for the version in use; do not rely on memory.
- Keep the page working. Run the project's build, tests and linter. Then load
  the page in a browser and use what your change touched, including the parts
  below the first screen: `race.png` shows only the first screen, and tests
  rarely cover what happens in the browser.
- Do not game the numbers. Painting a large placeholder early, hiding work
  behind a spinner, or serving the test something visitors do not get all
  show up in the video, and help nobody.

## 5. Measure again

```bash
npx --yes github:MateenAkram1/lowend race <url> --runs 3 --out lowend-out/after
```

Same address, same phone, same network, same number of runs, and the same
`version` of lowend in both reports. If the versions differ, measure both
again. The slowdown factor (`setup.phone.cpuRate`) is found afresh for every
race, so it differs a little from one race to the next; that is expected.

Compare `usableMs`, `visibleMs` and `blockedMs` on the phone side, and look
at `sides.phone.runsUsableMs`, which lists every run. A gain smaller than the
spread between runs is not a gain. `blockedMs` counts from first paint to
usable, so a change that brings the first paint forward can raise it a
little while the page gets faster: judge by `usableMs`.

If nothing improved, undo the change, say so, and try the next cause. A
change that only moves work around without making the phone side faster is
not worth keeping.

**Check what the change touched.** Usable says when the page answers taps,
not when a feature is ready. If you changed how a feature starts, time it
again the way you did in step 4, with the same `--ready` and `--scroll-to`,
and include the wait a visitor now has when they reach for it. If you could
not time it, say so, and do not call the feature faster. Splitting a long
task into short pieces is the usual case: the page answers sooner, the phone
does the same work, and the feature is ready at much the same time.

**Then go round again.** Repeat steps 3 to 5 for the next largest gap, and
write each round to its own folder: `lowend-out/after-2`, `after-3`, and so
on. Stop when a round gains less than the spread between runs, or when what
is left is the owner's to decide (step 4).

## 6. Report

Give the person:

- before and after for the phone side: usable, main content visible, main
  thread blocked (the tables in `report.md` have these), with every run;
- the two recordings: `lowend-out/before/race.gif` and the `race.gif` of the
  last round;
- what you changed, in one or two sentences, and what you tried that did not help;
- when each feature you touched is ready, before and after, or that you did
  not measure it;
- what you left for the owner to decide, with the measured cost of each;
- what the result is: "on an emulated low-tier phone (CPU slowed N×, 4G)",
  with the number of runs. An emulated phone is slowed in one way only, so a
  real phone is likely to be slower still.

## Other commands

| Command | What it does |
|---|---|
| `npx --yes github:MateenAkram1/lowend race <url> --phone mid-tier` | Race against a mid-range phone instead |
| `npx --yes github:MateenAkram1/lowend race <url> --network slow-4g` | Slower network: `4g` (default), `slow-4g`, `3g`, `none` |
| `npx --yes github:MateenAkram1/lowend race <url> --budget 8 --no-video --no-gif` | For CI: exits with code 2 if the phone needs more than 8 s to be usable, or if the page answers with an HTTP error |
| `npx --yes github:MateenAkram1/lowend race <url> --ready '#search' --scroll-to '#stores'` | Also time one feature: when `#search` is ready after a scroll to `#stores` (step 4) |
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

Web workers are not slowed down either: they run at this computer's full
speed. Work that a change moves into a worker therefore looks almost free in
the race, and on a real phone it is not. Say so whenever a fix uses a worker.

The full method and its limits:
https://github.com/MateenAkram1/lowend/blob/main/docs/methodology.md
