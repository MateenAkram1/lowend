# Working on lowend

lowend films how a web page loads on a cheap Android phone next to this
computer, and ships an agent skill that fixes what the film shows. This file
is for people and coding agents changing the tool itself. To *use* the tool on
a website, read [`skills/lowend/SKILL.md`](skills/lowend/SKILL.md) instead.

## Commands

```bash
npm install        # dev dependencies only: TypeScript and Node's types
npm run compile    # compile src/ and test/ into dist/
npm test           # compile, then run every test (the end-to-end ones need Chrome)
node dist/src/cli.js race https://example.com
```

Node 22 or newer. Chrome (or another Chromium browser) for anything that loads a page.

## Layout

| Path | What it is |
|---|---|
| `src/cli.ts` | the command line: argument parsing and printing, nothing else |
| `src/race.ts` | one race from start to finish |
| `src/capture.ts` | loads one page once: screen frames, page timings, network |
| `src/metrics.ts` | turns a capture into numbers; pure functions; defines "usable" |
| `src/benchmark.ts` | the calibration benchmark and the search for the slowdown factor |
| `src/profiles.ts` | phone and network profiles, and their validation |
| `src/compose.ts` + `src/page/` | the video: a page in headless Chrome draws and encodes it |
| `src/page/mp4.ts`, `src/page/gif.ts` | MP4 and GIF writers; no dependencies; run in the browser and in Node |
| `src/phone.ts`, `src/adb.ts` | a real phone over USB |
| `src/calibrate.ts` | `lowend calibrate` |
| `src/report.ts` | the report as JSON, terminal text and Markdown |
| `src/chrome.ts`, `src/cdp.ts` | starting Chrome and speaking its debugging protocol |
| `devices/*.json` | phone profiles |
| `skills/lowend/` | the agent skill |
| `docs/methodology.md` | what every number means; keep it true |

## Rules

- **No runtime dependencies.** The tool must start in seconds and work
  where nothing else is installed. Use what Node and Chrome already provide.
- **No ffmpeg.** The video is encoded by Chrome (`src/page/compositor.ts`).
- **`src/page/` runs in a browser.** `mp4.ts` and `gif.ts` must also run in
  Node for their tests, so they may not touch the DOM or Node APIs.
  `compositor.ts` is browser-only; import only its types elsewhere.
- **Code sent into a page as text** (`observe` in `capture.ts`,
  `computeBenchmarkIndex` in `benchmark.ts`) must not refer to anything
  outside its own body.
- **Say only what was measured.** No number in the output may be estimated or
  filled in. A page that never settles is "still busy", not a guessed time.
  If you change what a number means, change `docs/methodology.md` in the same
  commit.
- **Mistakes by the person at the terminal** throw `UserError` with a hint.
  They print without a stack trace. Anything else is a bug and prints one.
- **Every profile says where its score comes from.** A published target has a
  `source`; a measured phone has `"measured": true`.
- Tests live in `test/`, use `node:test`, and need no network. The
  end-to-end test serves its own page.
- Keep recordings out of the repository. They are large, and the repository
  doubles as the plugin that agents download. The one exception is the small
  demo GIF at the top of the README, `.github/demo.gif`.
- **`dist/src` is committed, and the script is called `compile`.** People run
  lowend straight from GitHub (`npx github:…`), and that must not need a
  build: npm cannot build a package during a global install from git. After
  changing `src/`, run `npm run compile` and commit `dist/src` in the same
  commit; CI fails when they differ. `.gitattributes` keeps line endings the
  same on every system, so that the comparison also holds on Windows. The
  script is not called `build`, because npm installs a git package's
  development packages whenever it sees a `build` or `prepare` script, and a
  global install then ends up broken.
- **No lockfile, and no version in the plugin files.** The repository root is
  also the Claude Code plugin. A lockfile there makes Claude Code install the
  packages for everyone who installs the plugin, so `.npmrc` switches it off
  and `package.json` pins exact versions instead. The files in
  `.claude-plugin/` carry no `version`: Claude Code then goes by the commit,
  so every push reaches plugin users. The npm version lives in `package.json`.

## Releasing

Raise `version` in `package.json`, push to `main`, wait for CI, then start
the publish workflow: `gh workflow run publish.yml`. It tests again and
publishes that version to npm. npm trusts the workflow by its file name
(the package's "Trusted Publisher" setting on npmjs.com), so no token is
kept anywhere. Only the maintainer starts it.

## Before you say a change is done

Run `npm test`. If you touched capture, metrics or the video, also run a real
race and look at `race.png`: the test suite cannot see whether a picture looks
right.
