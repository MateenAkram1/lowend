# Add a phone

The built-in profiles are published targets, not phones. A profile measured on
a real phone is better: it says how fast one actual device is. If you have a
cheap Android phone, measuring it takes about five minutes, and everyone who
uses lowend can then race against it without owning one.

## What you need

- An Android phone with Chrome. Cheap and a few years old is exactly right.
- A USB cable that carries data.
- `adb`. It comes with Android Studio, or separately as
  [platform-tools](https://developer.android.com/tools/releases/platform-tools).

## Measure it

1. On the phone, turn on **Developer options** (Settings → About phone → tap
   "Build number" seven times), then turn on **USB debugging** inside it.
2. Plug the phone in and accept the "Allow USB debugging" prompt.
3. Open Chrome on the phone once, so its welcome screen is out of the way.
4. Give the phone a fair chance: screen on, battery saver off, not charging
   hot, nothing else running.
5. Run:

   ```bash
   npx github:MateenAkram1/lowend calibrate --device
   ```

lowend opens a tab in the phone's Chrome, runs the benchmark five times, reads
the phone's model, chip, memory size and screen size, and writes a profile
file such as `tecno-kg5k.json` in the current folder. It closes the tab again.

Run it twice. If the two scores differ by more than a few percent, the phone
was busy or warm; wait a minute and try again.

## Use it

```bash
npx github:MateenAkram1/lowend race https://example.com --phone ./tecno-kg5k.json
```

## Share it

Open an issue with the "Add a phone" form and paste the file, or send a pull
request that adds it to [`devices/`](../devices).

The file holds the phone's model, chip, memory size, Android and Chrome
versions, its screen size and its scores. It holds no serial number and
nothing about you. Read it before you send it; it is short.

## The format

```json
{
  "id": "tecno-kg5k",
  "name": "TECNO KG5k",
  "tier": "low",
  "benchmarkIndex": 240,
  "measured": true,
  "basis": "Measured with lowend 0.1.0 on 2026-12-26: the median of 5 runs in Chrome/158.0.0.0 on the phone.",
  "viewport": { "width": 360, "height": 740, "deviceScaleFactor": 2 },
  "network": "4g",
  "details": { "chip": "…", "memoryGb": 2, "android": "11" }
}
```

| Field | Meaning |
|---|---|
| `id` | lowercase letters, digits and dashes; what people type after `--phone` |
| `name` | shown in the video |
| `tier` | `low`, `mid` or `high` |
| `benchmarkIndex` | the phone's score; higher is faster. See [methodology.md](methodology.md) |
| `measured` | `true` for a real phone, `false` for a published target |
| `basis` | one sentence on where the score comes from |
| `source` | a link, for published targets |
| `viewport` | the size of a page in the phone's Chrome, in CSS pixels, and its pixel density |
| `network` | the network to pair it with by default: `4g`, `slow-4g` or `3g` |
| `details` | anything else worth knowing |

The numbers in the example above are made up to show the format. They are not
a measurement of that phone.
