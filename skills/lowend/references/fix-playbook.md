# Fix playbook

Use this after a race, once you know which stage of the load takes the
longest on the phone (see step 3 of the skill). Each section lists the usual
causes, the evidence that tells them apart, the fix, and what should change
in the next race. Check the evidence in the report and in the code before
you apply a fix. Field names refer to `sides.phone.metrics` in `report.json`.

Keep one fact in mind throughout: on a phone ten times slower than your
computer, every 100 ms of script here is a full second there.

## Contents

1. [The first byte is late](#1-the-first-byte-is-late)
2. [The first paint is late](#2-the-first-paint-is-late)
3. [The main content is late](#3-the-main-content-is-late)
4. [The page takes long to settle](#4-the-page-takes-long-to-settle)
5. [The page never settles](#5-the-page-never-settles)
6. [The network carries too much](#6-the-network-carries-too-much)
7. [Content jumps around](#7-content-jumps-around)
8. [Framework notes](#8-framework-notes)
9. [Things that look like fixes and are not](#9-things-that-look-like-fixes-and-are-not)

## 1. The first byte is late

Evidence: `ttfbMs` is large. Compare with the computer side first. If it is
large there too, the server is slow for everyone. If only the phone side is
slow, it is the shaped network: on the default 4G profile each request waits
about 0.4 s before its answer starts.

| Cause | How to tell | Fix |
|---|---|---|
| Redirects before the page | `url` and `finalUrl` in the report differ | Link to the final address; collapse the chain into one hop |
| The server builds the page on every request | Slow on the computer side too; no cache headers on the HTML | Cache the HTML at the CDN, or generate it ahead of time |
| Slow work before the first byte | Server logs or traces | Send the top of the page first and stream the rest; move slow queries out of the first response |
| The server is far away | Fast near the server, slow elsewhere | Put a CDN in front |

Next race: `ttfbMs` drops, and every later number moves earlier with it.

## 2. The first paint is late

Evidence: a long stretch between `ttfbMs` and `firstPaintMs`. In the video
the phone side stays white while the computer side already shows the page.

| Cause | How to tell | Fix |
|---|---|---|
| The page is built in the browser | The HTML the server sends has an empty body (fetch it and look) | Render on the server or ahead of time, at least the part visible first |
| Style sheets block the paint | Large or many CSS files in `<head>`; `@import` inside CSS | Send only the CSS the first view needs, inline if small; load the rest without blocking; remove unused CSS |
| Scripts block the parser | `<script src>` in `<head>` without `defer`, `async` or `type="module"` | Add `defer` (it keeps the order) |
| A snippet hides the page on purpose | An "anti-flicker" snippet from an experiment tool sets the page invisible | Ask the owner; shorten its timeout or run experiments on the server |
| Text waits for a web font | Text appears late, all at once | `font-display: swap` or `optional`; preload the one or two fonts used first; subset them |

Next race: `firstPaintMs` drops.

## 3. The main content is late

Evidence: a long stretch between `firstPaintMs` and `visibleMs`. `lcpElement`
names the element and `lcpUrl` its image, if it is one.

| Cause | How to tell | Fix |
|---|---|---|
| The browser finds the image late | It is a CSS background, is inserted by a script, or has `loading="lazy"` | Make it an `<img>` in the HTML, without lazy loading, with `fetchpriority="high"`; or preload it |
| The image is too heavy for a phone | Its entry in `largestRequests` is hundreds of kilobytes | Serve a size that fits a phone screen with `srcset` and `sizes`; use AVIF or WebP; compress harder |
| The content waits for data | It appears only after a request for data returns | Render it on the server, or put the data in the page |
| The content waits for a script | It appears only after a bundle has run | Render it on the server |
| A placeholder was measured | `lcpUrl` starts with `data:` | The number flatters the page: the real picture came later. Watch the video, then treat it as one of the image causes above |

Next race: `visibleMs` drops, and the main content shows up sooner in the video.

## 4. The page takes long to settle

This is the stage where cheap phones lose the most. Evidence: a long stretch
between `visibleMs` and `usableMs`; large `blockedMs` and `longestTaskMs`.
In the video the page looks finished while the phone's clock keeps running.
During that time taps do nothing.

Start with `settledBy` (what the page waited for last), `topScripts` (which
files held the main thread, in milliseconds) and `scriptSites` (the same per
domain).

### Too much of your own JavaScript in the first view

How to tell: `jsDecodedBytes` is in the megabytes, and the top scripts are
the site's own bundles.

- Split by route, so a page loads only its own code.
- Load on demand what is not visible at first: menus, dialogs, carousels,
  editors, charts, maps. Use dynamic `import()`.
- Find what is in the bundle with the bundler's analyzer. Remove unused
  dependencies, replace heavy ones with lighter ones or with what the
  browser already has, and make sure only one version of each ships.
- Do not send old-browser code to new browsers. Check the build target and
  the browser list; drop polyfills that current browsers do not need.

### Making server-rendered pages interactive costs too much

How to tell: one or two long tasks from the framework's bundle right after
the content appears; `domNodes` is large.

- Hydrate less. Parts that never change in the browser should stay static.
- Hydrate parts below the first view when they scroll into view or when the
  browser is idle.
- Make the page smaller: paginate, draw long lists only as far as they are
  visible, and use `content-visibility: auto` on sections off screen.

### Scripts from other domains

How to tell: entries in `scriptSites` with `thirdParty: true` take a large
share. Check the names: a site's own asset domain looks the same in the data.

Removing or delaying these changes what the owner's tools see. Propose it,
with the measured cost of each, and wait for a yes.

- Load them after the page is usable: when the browser is idle, after the
  `load` event, or on the first interaction.
- Replace embeds and chat widgets with a light preview that loads the real
  thing when tapped.
- Go through the tag manager. Remove tags nobody uses, duplicates, and the
  second and third analytics tools.
- Where a script supports it, run it in a web worker, off the main thread.
  The race cannot show what that costs on a phone: see "What the race does
  not show" below.

### One very long task

How to tell: `longestTaskMs` is in the seconds. Find out what the task is
for before you choose. The fixes are listed best first.

- Do less at start-up. Do the work when the visitor first reaches for the
  feature: scrolls to it, focuses it, taps it. This is the only fix here
  that takes the work away, for every visitor who never uses the feature.
  The feature stays, so this is a change in how it loads, not a removal.
  Visitors who do use it wait at that moment instead: measure that wait
  (`--ready` with `--scroll-to`, step 4 of the skill) and put it in the
  report. Reserve the room of anything that is now drawn late
  (section 7).
- Break the work into pieces and give the main thread back between them
  (`await scheduler.yield()` where the browser has it, a timer otherwise).
  The page then answers taps while the work goes on. Do this as well when
  the work starts on demand, or the page freezes at the moment the visitor
  reaches for the feature.
- Move pure computation to a Web Worker.
- Do not read layout and write styles in turns inside a loop. Read first,
  then write.

### What the race does not show

Two of the fixes above make the numbers look better than the visit is.

- **Work in short pieces.** The phone still does all of it. Whatever waits
  for the result is ready no sooner than before, and pieces shorter than
  50 ms no longer appear in `topScripts`, `blockedMs` or `longestTaskMs`.
  Report it as "the page answers sooner", not as "the feature is faster".
- **Work in a web worker.** The emulated phone slows the page's main thread
  only. A worker runs at this computer's full speed, so the race shows the
  work as almost free. On a real phone the worker is slow too, and what
  waits for it arrives late. Report the gain as overstated, or measure on a
  real phone with `--device`.

### A script that arrives late

How to tell: `settledBy.kind` is `"script"`; `settledBy.url` names it.

- If the first view needs it, the browser found it too late. Scripts that
  load scripts that load scripts cost a round trip each on a slow network.
  Preload it, or bundle it with the code that asks for it.
- If the first view does not need it, nothing is wrong with the page, but
  the page was not finished until it came. Load it on demand instead.

Next race: `usableMs`, `blockedMs` and `longestTaskMs` drop, and the phone's
clock in the video stops sooner.

## 5. The page never settles

Evidence: `usableMs` is `null`. `stillBusy` says what was going on at the end.

| Cause | How to tell | Fix |
|---|---|---|
| A script that never arrives | `stillBusy.openScripts` names it | If it belongs to another company, load it so that the page does not depend on it, or remove it. If it is yours, fix the server |
| Work that repeats for ever | `stillBusy.recentLongTasks` is large: timers, polling, animation driven by script, carousels, ads that reload | Stop timers while nothing changes or the tab is hidden; poll less often; make each round cheaper than 50 ms |
| The load is simply longer than the watch | Tasks are still thinning out at the end | Run with a longer `--timeout`, then fix what section 4 shows |

Next race: `usableMs` has a value.

## 6. The network carries too much

Evidence: `requestCount` in the hundreds, `transferBytes` in the megabytes,
large entries in `largestRequests`.

- Text that is not compressed: for scripts and styles, `transferBytes` close
  to `decodedBytes` means no compression. Turn on Brotli or gzip.
- Many domains: the first request to each new domain costs about three
  extra round trips. Serve what the first view needs from your own domain,
  and `preconnect` to two or three others at most.
- Images below the first view: `loading="lazy"`. Never on the main image.
- Fonts: few files, WOFF2, only the characters you use.

lowend measures a first visit with an empty cache. Caching headers matter
for return visits, which it does not measure.

Next race: `transferBytes` and `requestCount` drop; `visibleMs` usually follows.

## 7. Content jumps around

Evidence: `cls` is 0.1 or more; in the video things move after they appear.

- Give images, videos and frames a `width` and `height`, or an `aspect-ratio`.
- Reserve room for ads, embeds and banners before they load.
- Do not insert content above content that is already on screen.
- Choose a fallback font with similar metrics, so text does not reflow when
  the web font arrives.

## 8. Framework notes

Names and options change between versions. Read the documentation of the
version the project uses before you write code.

- **Next.js.** Keep client components at the leaves, so that most of the page
  stays on the server. `next/dynamic` loads a heavy client component on
  demand. `next/script` can delay third-party scripts. `next/image` sizes
  images and can mark the main one as important.
- **React.** `React.lazy` with `Suspense` loads a component on demand.
- **Vue and Nuxt.** `defineAsyncComponent` loads a component on demand; Nuxt
  has lazy components and can delay their hydration.
- **Astro.** Components are static unless you ask otherwise. Prefer
  `client:visible` or `client:idle` to `client:load`.
- **SvelteKit.** Prerender what can be prerendered; use dynamic `import()`
  for heavy parts.
- **WordPress and other CMSs.** Each plugin that adds a script costs time on
  every page. Remove what is unused, defer the rest, serve images in the
  right size, and cache pages.

## 9. Things that look like fixes and are not

- Lazy-loading the main image. It makes the main content later.
- Preloading everything. Preloads compete with each other and with the page.
- Inlining megabytes of CSS, script or data into the HTML.
- A spinner or a large placeholder. The number moves; the wait does not.
- Calling a feature faster because the page became usable sooner. Work that
  was split into pieces or moved to a worker still has to finish before the
  feature is ready.
- Trusting the race for work in a web worker. Workers are not slowed down.
- Removing a feature without asking.
- Trusting one run. Use `--runs 3` and look at all three.
