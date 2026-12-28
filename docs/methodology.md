# How lowend measures

This page says exactly what a race does, what each number means, and what the
result can and cannot tell you. If something here is wrong or unclear, that is
a bug: please open an issue.

## What a race is

`lowend race <url>` loads the same address twice in Chrome and films both loads.

| | Left side: this computer | Right side: the phone |
|---|---|---|
| Processor | full speed | slowed to match a phone profile, or a real phone |
| Network | your own connection | shaped to the profile's network, or the phone's own |
| Screen | the phone's size | the phone's size |
| Identifies as | Chrome on Android | Chrome on Android |
| Cache, cookies | empty | empty |

Both sides get the same screen size and the same identity, so a site sends
both the same mobile page. The only differences are the ones in the first two
rows.

## The emulated phone

### Processor

Chrome can slow a page down by a chosen factor. A factor means nothing by
itself, though: "4× slower" is a different speed on every computer. So before
each race lowend calibrates:

1. It runs a short benchmark in Chrome on this computer and takes the median
   of three passes after one warm-up pass.
2. It divides that score by the phone profile's score to get a first factor.
3. It applies the factor, runs the benchmark again, and adjusts, up to five
   times, until the slowed-down score is within 2.5% of the profile's score.
   If no attempt gets that close, it uses the closest one.

The benchmark is Lighthouse's `BenchmarkIndex` (it builds strings and copies
arrays), run for 250 ms per pass. Chrome DevTools calibrates its own
"Low-tier mobile" and "Mid-tier mobile" presets with the same benchmark and
the same pass length, and the two built-in profiles use the DevTools targets:

| Profile | Score | Where the score comes from |
|---|---|---|
| `low-tier` | 264 | DevTools' target for "a low-tier device (like a Moto G4 Power 2022)" |
| `mid-tier` | 1000 | DevTools' target for "a mid-tier device (like a Pixel 5)" |

Source: [CalibrationController.ts](https://github.com/ChromeDevTools/devtools-frontend/blob/main/front_end/panels/mobile_throttling/CalibrationController.ts)
in the DevTools front end. Profiles measured on real phones live in
[`devices/`](../devices) and say so; see [add-a-device.md](add-a-device.md).

`lowend calibrate` shows this computer's score and the factor for each profile.

### Network

Chrome delays each request and limits how fast its bytes arrive. That misses
the extra round trips a real connection spends on DNS, TCP and TLS, so
Lighthouse multiplies the delay by 3.75 and the speed by 0.9 to compensate.
lowend uses the same two factors
([source](https://github.com/ChromeDevTools/devtools-frontend/blob/main/front_end/models/trace/lantern/simulation/Constants.ts)).

| `--network` | Download | Upload | Round trip | Source |
|---|---|---|---|---|
| `4g` (default) | 9 Mbps | 3 Mbps | 100 ms | the network test parameters for 2026 in Alex Russell's [The Performance Inequality Gap](https://infrequently.org/2025/11/performance-inequality-gap-2026/) |
| `slow-4g` | 1.6 Mbps | 750 kbps | 150 ms | Lighthouse's "mobileSlow4G" |
| `3g` | 700 kbps | 700 kbps | 300 ms | Lighthouse's "mobileRegular3G" |
| `none` | not shaped | | | |

### Screen and identity

360 × 640 CSS pixels at 2× density, touch input, light colour scheme, and the
user-agent string and client hints of Chrome on Android with this computer's
Chrome version. Every load runs in a fresh browser context: no cache, no
cookies, no service worker.

## A real phone

`lowend race <url> --device` uses a phone plugged in over USB instead. lowend
finds it with `adb`, brings Chrome to the front, opens a new tab through
Chrome's remote debugging socket, and loads the page there with the cache
switched off. Nothing is slowed down: the phone is the phone. The network is
the phone's own unless you pass `--network`. The left side copies the phone's
page size.

A `localhost` address is forwarded to this computer with `adb reverse`, so a
page from a local dev server loads on the phone.

Filming is not free on a phone: Chrome has to encode each frame it sends.
Expect a real phone to be a little slower while it is being filmed.

Real-phone mode has not yet been verified on hardware by the maintainers.
Treat it as experimental and report what you see.

## What is recorded

**Time zero** is the moment Chrome sends the request for the page. Every time
below is measured from it, redirects included.

**The picture** comes from Chrome's screencast: Chrome sends a JPEG each time
the page looks different, stamped with the time it was drawn. lowend keeps at
most about 30 a second, at most 720 pixels wide, and fewer for a page that
never stops moving.

**The numbers** come from the page's own performance entries and from the
network events Chrome reports.

| Report | What it is |
|---|---|
| First paint | First Contentful Paint: the first text or image |
| Main content visible | Largest Contentful Paint: the largest text block or image in view |
| Usable | defined below |
| Ready: *selector* | only with `--ready`: when that element was ready, defined below |
| Main thread blocked | for each long task between first paint and usable, the time beyond 50 ms, added up (the idea of Total Blocking Time) |
| Longest task | the longest single long task |
| Page load event | the browser's `load` event |
| JavaScript | script bytes after decompression, and as sent |
| Requests | every request the page made over the network, and the bytes sent for them |

The report also lists the scripts that spent the most time in long animation
frames, the largest downloads, the element that was the main content, and how
much of the script time and script bytes came from other sites. "Other site"
compares registrable domains with a short built-in list of suffixes, so it is
approximate.

Requests made inside frames from other sites (most ads) are not in these
numbers. Chrome runs such frames in a process of their own and reports their
requests there.

### Usable

A page is **usable** at the earliest moment from which all of this holds:

1. the main content is visible, and
2. for the next two seconds the page is **quiet**:
   - no script and not the page itself is still downloading, and
   - long tasks add up to no more than 50 ms of blocked time. A long task is
     one that holds the main thread for more than 50 ms; its blocked time is
     the part beyond the first 50 ms.

This follows the idea of Time to Interactive, with three changes that matter
on slow phones:

- **A script that is still downloading counts as work to come.** Without
  that, a page whose markup arrives quickly and whose one large bundle takes
  six seconds to download looks "ready" for those six seconds, while none of
  its buttons work.
- **Quiet is looked for from the main content on**, not from the first paint.
  A page that paints a placeholder, sits idle while it waits for data, and
  only then builds its content is not usable during the wait.
- **One short task now and then does not keep a page from ever settling.** A
  page with a clock that ticks once a second is usable; a page that runs task
  after task is not.

Only scripts and the page itself count as downloads here. Other requests do
not: pages keep connections open for analytics and live updates for as long
as they are shown. `blob:` and `data:` addresses are not downloads at all.

If no such moment comes before lowend stops watching, the page has no usable
time. The report says "still busy after N s" and, where it can, why: a script
that was still downloading, or how many long tasks ran in the last ten
seconds. It does not make up a number.

### When lowend stops watching

When a full quiet window has been seen and, for two seconds:

- nothing that shapes the page (the page itself, a style sheet, a script, an
  image or a font) has been downloading,
- no more than two other requests have been open, and
- the page has answered lowend's own status questions promptly.

A request that shows no sign of life for ten seconds is treated as hung and
is no longer waited for. Tracking pixels that never answer are common, and
without this rule one of them would keep every load going to the end.

Otherwise lowend stops at `--timeout` (60 seconds unless you change it).

### A page that answers with an error

lowend measures whatever the address returns. When the page itself answers
with an HTTP error (a status of 400 or higher, such as 404 or 502), the
numbers are those of the error page, which is usually small and fast. The
report then carries a warning, and `runsHttpStatus` in `report.json` lists
the status of the page in every run (0 where lowend saw none).

With `--budget`, an error in any run on the phone fails the check with exit
code 2, whatever the time: a site that is down must not pass for a fast one.
Only the page's own status counts. A script or an image that fails does not
fail the check.

### Ready (with `--ready`)

Usable says when the page answers. It does not say when one feature on it
works: a search box that is switched on once its index is built, a chart
that is drawn late. `--ready <selector>` times one such element.

An element is **ready** at the first moment it is

1. on the page: the first element in the page's own document that matches
   the CSS selector (not inside a frame or a shadow root),
2. drawn: it takes up room, and it is not `visibility: hidden`. It need not
   be on screen; an element below the first screen counts, and
3. not disabled: neither `disabled` nor `aria-disabled="true"`.

A timer in the page looks every 50 ms, starting before the page's own scripts
run. A timer cannot fire while a long task holds the main thread, so the time
reported is that of the first look after the element became ready: up to
50 ms late on an idle page, and at the end of the long task on a busy one.

lowend sees what the page shows, not whether the feature works. A field that
is enabled before its code is attached is called ready too early. Name an
element that is there, or enabled, only once the feature works: a result
row, the drawing inside a chart.

**How long lowend looks.** While the load is recorded, and then for up to 15
seconds more, stopping as soon as the element is ready. If it is not ready by
then, the report says "not ready after N s", or "not on the page" if nothing
ever matched. It does not make up a number. On a page that never settled,
lowend reads what was seen by `--timeout` and waits no longer.

**With `--scroll-to <selector>`.** Some features start only when the visitor
reaches them. Once the load is recorded, lowend scrolls that element to the
top of the screen in one step, as a link to it would, and then looks for up
to 15 seconds. The report gives the moment of the scroll and the wait from
the scroll until the element was ready. An element that was ready before
the scroll has a wait of zero, and the report says "before the scroll".
lowend scrolls only on a page that settled. It does not tap, type or focus,
so a feature that starts on one of those cannot be timed this way.

**What stays out of the other numbers.** The load is recorded first: the
film ends, and the requests, bytes and long tasks are counted, before lowend
scrolls or waits. Whatever the scroll sets off is in none of them. The look
every 50 ms is one selector lookup; on the page used to test it, three-run
races with and without `--ready` differed by less than the spread between
runs.

With `--runs`, the run reported is still the median by usable time.
`runsReadyMs` in `report.json` lists the ready time of every run, and
`runsWaitAfterScrollMs` every wait after the scroll.

## The video

The video is drawn at 30 frames a second. At each instant, each side shows the
last picture its screen had drawn by then, so both sides run on the same
clock. A side's clock stops when it is usable. The last three seconds hold the
result.

Chrome itself draws and encodes the video (H.264 through WebCodecs, written
into an MP4 by lowend), so there is nothing to install. The GIF is 540 pixels
wide at 10 frames a second, or 5 for races longer than 30 seconds.

## What this cannot tell you

Emulation slows one thing down: the main thread of the page. A real cheap
phone is slow in more ways.

- **Memory.** A phone with 2 GB of memory throws tabs away and collects
  garbage far more often. A computer with 16 GB does not.
- **Storage.** Cheap phones use slow flash storage. Reading the cache or
  starting Chrome takes longer than here.
- **Heat.** A phone slows itself down when it gets warm. lowend loads the page
  once, cold.
- **Graphics.** Drawing, scrolling and animation run on a much weaker graphics
  chip. Only main-thread work is slowed here.
- **Frames from other sites.** Most ads are such frames. On a computer Chrome
  runs them in a separate process, which lowend does not slow down. On
  Android, Chrome often keeps them in the page's own process, where they
  compete with the page. A page with many ads is better off on the emulated
  phone than on a real one.
- **Other threads and processes.** Web workers and Chrome's own network and
  graphics processes run at this computer's speed.
- **The radio.** Real mobile networks lose packets and change speed. The
  shaping here is steady.

So an emulated race shows the *least* a slow phone will cost you. That is why
real-phone mode exists, and why profiles measured on real phones are welcome.

Other things to keep in mind:

- **One load is noisy.** Use `--runs 3` (or more) when you compare two
  versions of a page; lowend then reports and films the median run and lists
  all of them.
- **Only the load is measured.** Not scrolling, typing, or moving between
  pages. The one exception is `--ready` with `--scroll-to`, which times one
  element after one scroll.
- **"Usable" is a rule, not a person.** A page that shows its main content
  and then waits idle for more than two seconds before doing more work is
  called usable at the earlier moment. A third-party script that never
  arrives keeps a page "still busy" although the page may work without it;
  the report names the script so you can judge.
- **Sites differ by visitor.** A site may send something else to a new
  visitor, to another country, or to a browser it suspects is automated:
  consent screens, bot checks. Look at the video before you trust the numbers.
- **The left side is your computer.** Its times change with your hardware and
  connection. The phone side is the one that is calibrated.
- **Chrome only.** No Safari, no Firefox.

Chrome DevTools already has calibrated low-tier and mid-tier CPU presets, and
Lighthouse reports lab numbers under throttling. lowend does not measure
better than they do. It films the difference, writes a report an agent can act
on, and can use a real phone.

## Reproducing a result

`report.json` records what a result depends on: the tool version, the date,
the Chrome version, this computer's benchmark score, the phone profile, the
slowdown factor used and the score reached with it, the network, the number
of runs, and every run's usable time.
