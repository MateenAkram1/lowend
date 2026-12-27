# Third-party notices

lowend is released under the MIT License (see [LICENSE](LICENSE)). It has no
runtime dependencies. One function is adapted from another project:

## Lighthouse

`computeBenchmarkIndex` in [`src/benchmark.ts`](src/benchmark.ts) is adapted
from `computeBenchmarkIndex` in
[Lighthouse](https://github.com/GoogleChrome/lighthouse)
(`core/lib/page-functions.js`).

- Copyright 2018 Google LLC
- Licensed under the Apache License, Version 2.0. A copy of the license is in
  [`licenses/Apache-2.0.txt`](licenses/Apache-2.0.txt).

Changes made for lowend: the function takes the length of the run as a
parameter and reads the time with `Date.now()`, as the copy in Chrome DevTools
does, and it has TypeScript type annotations.
