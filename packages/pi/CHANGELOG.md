# Changelog

<!-- markdownlint-disable MD024 --><!-- repeated bucket headings -->

Generated from conventional commits (`scripts/changelog.sh`).
Human-readable record of what shipped, per package.

## [v1.11.0] - 2026-12-25

### Features

- index cross-session recall automatically in background ([`069738f`](https://github.com/jwitmann/vcc-brain/commit/069738f82e0ff95828370caec689123a49869041))

## [v1.10.0] - 2026-12-24

### Features

- harden omission retention, audit gating, and trim hydration ([`4e970da`](https://github.com/jwitmann/vcc-brain/commit/4e970da144d653eada6feddf95b3e84aff4acad9))
- harvest DSH cache-step telemetry from existing sessions ([`b4ea87d`](https://github.com/jwitmann/vcc-brain/commit/b4ea87da557f0146dd5281f4ea849eb711825b61))
- log live cache-step telemetry on finished steps ([`911c363`](https://github.com/jwitmann/vcc-brain/commit/911c363711044172e6cc5a03867f6803ac600fd4))

### Fixes

- make omission mappings append-only with bounded retention ([`f21e7a0`](https://github.com/jwitmann/vcc-brain/commit/f21e7a08b26ce81ba4fa58019565f366937a87c7))
- read feature config from project config.json ([`b1eeed8`](https://github.com/jwitmann/vcc-brain/commit/b1eeed82706767a0b79468e36484daff6036d4da))

### Documentation

- re-verify pi-tuck coexistence at 1.19.9, fix context-handler record ([`ea10ec4`](https://github.com/jwitmann/vcc-brain/commit/ea10ec424fd8fb9710fb3bb86ce50d1207d6acdc))
- promote privacy redaction to feature ([`e4bc6f7`](https://github.com/jwitmann/vcc-brain/commit/e4bc6f7d0108db8910f134a29d6c8d42715ab576))

### Other

- retire local VCC compaction override and holster under pi-tuck ([`3181491`](https://github.com/jwitmann/vcc-brain/commit/3181491123a3bb86105811b81c7bf5ffb3302694))
- remove dead compaction compiler and projection wrappers ([`bf6b360`](https://github.com/jwitmann/vcc-brain/commit/bf6b3604ee02adf990702e523bca36b53bfa807c))

## [v1.9.0] - 2026-12-15

### Features

- fail-closed runtime secret scrubbing at model-read boundaries ([`649939b`](https://github.com/jwitmann/vcc-brain/commit/649939be459c271890716e95558c9d2e9c681eeb))
- scrub-before-cut everywhere, tier-2 parity, review fixes ([`a996687`](https://github.com/jwitmann/vcc-brain/commit/a996687f6bb172eb5591530767d1152d046bbd1c))

## [v1.8.0] - 2026-12-08

### Features

- add cross-adapter per-agent preamble overrides ([`d9209a9`](https://github.com/jwitmann/vcc-brain/commit/d9209a9f3719769a906c5831d6ad3c8e4aa44c83))

### Fixes

- drop unused imports blocking release validation ([`7073dd4`](https://github.com/jwitmann/vcc-brain/commit/7073dd4f35af88782b4a5b4afab0dad7ee5f32b2))

## [v1.7.3] - 2026-12-08

### Documentation

- document --with-vcc engine co-install ([`d0b0987`](https://github.com/jwitmann/vcc-brain/commit/d0b0987c23f38fbda207ba45c3db8b540ed18711))

## [v1.7.2] - 2026-12-02

### Other

- isolate fsync-heavy recall tests, WAL index, hermetic helper test ([`13afe98`](https://github.com/jwitmann/vcc-brain/commit/13afe984d8c4c26a1aeb56ad609c390480500014))

## [v1.7.1] - 2026-12-02

### Fixes

- disambiguate current vs other-session recall tools ([`427890f`](https://github.com/jwitmann/vcc-brain/commit/427890f042741d2430f03bd81b410ea3115b1c27))

## [v1.7.0] - 2026-12-01

### Features

- remove mode key, detection alone governs seam ownership ([`3944fbf`](https://github.com/jwitmann/vcc-brain/commit/3944fbfd69f27ffd2c45e0440903bb9c13848e03))

### Other

- purge stale mode language, no-mode-key review ([`831fff1`](https://github.com/jwitmann/vcc-brain/commit/831fff1aae9755618f5e8b8deeff2bad46b33a27))

## [v1.6.2] - 2026-11-30

### Features

- guard pi-tuck coexistence namespaces ([`d65daae`](https://github.com/jwitmann/vcc-brain/commit/d65daae669f0b029aedb2b7b86998be8b20d3b99))
- wire outputs-only trim and read_omitted recovery ([`c4b0b09`](https://github.com/jwitmann/vcc-brain/commit/c4b0b09678da87756a2ce5af81d5ccba3d0f7679))
- per-session snapshot with recall and search tools ([`af2a975`](https://github.com/jwitmann/vcc-brain/commit/af2a9752e726ae8b082747a543b2b53583d9d36d))
- observe compactions with unknown-engine receipts ([`52bb077`](https://github.com/jwitmann/vcc-brain/commit/52bb077c8d237d5e479758a3859302a327fa746b))
- threshold triggers with shaped compaction requests ([`d48251f`](https://github.com/jwitmann/vcc-brain/commit/d48251ff4e4750ce4b937c97886a7874f3c28abb))
- preamble refresh and brain-update reminders ([`22d86dc`](https://github.com/jwitmann/vcc-brain/commit/22d86dcce1c431233a46a97e817c2d792573e190))
- cross-session recall for the Pi harness ([`d915323`](https://github.com/jwitmann/vcc-brain/commit/d9153239df2937e58e648d125bb1e0d5ffca5c4f))
- deterministic verbatim compaction compiler port ([`61e6042`](https://github.com/jwitmann/vcc-brain/commit/61e604276181c28b0e70e7ca919ac2cf672fc62c))
- review fixes for the verbatim compiler port ([`2e75a06`](https://github.com/jwitmann/vcc-brain/commit/2e75a06242f1069aa4a20a380236d9b4d9b3b8dd))
- wire the verbatim compaction override ([`df55b5b`](https://github.com/jwitmann/vcc-brain/commit/df55b5be95439747106f9069a37ce3f013d14fa2))
- align snapshot seqs with checkpoint pointers ([`a5355bd`](https://github.com/jwitmann/vcc-brain/commit/a5355bd78347645f7d5c15eb030d1167498469ac))
- generation-aware session runtime with Brain gates and serialized writes ([`c31e1ea`](https://github.com/jwitmann/vcc-brain/commit/c31e1ea2cff1c038c730df4cfd6c234f5d7d8ad0))
- Pi-native recall record with stable checkpoint mappings ([`95a1579`](https://github.com/jwitmann/vcc-brain/commit/95a15792061fd3912e027290379bafde11cc817d))
- pressure-gated trim, trigger hydration/backoff, vcc mode ([`d56d4a7`](https://github.com/jwitmann/vcc-brain/commit/d56d4a7d374c3aa3602921df99fc597d0a583bce))

### Fixes

- union review fixes for stale renders, seq parity, and receipts ([`9c4918f`](https://github.com/jwitmann/vcc-brain/commit/9c4918f8c773272eef8f9413feedffa031795e9c))
- fail-loud settings, agent-dir override, H7 cache split, P3 single read, H6 guard, R3 errors, availability revalidation ([`048d89a`](https://github.com/jwitmann/vcc-brain/commit/048d89a7dd3ee8923a9ba12eec1b07648d682b68))
- bounded seq ranges with continuation metadata, tombstone-first forget ([`7265437`](https://github.com/jwitmann/vcc-brain/commit/72654377dd2cea46bbb939ed85c7c9fb79b13194))
- explicit loader arguments and reminder-safe refresh caching ([`e2f3f62`](https://github.com/jwitmann/vcc-brain/commit/e2f3f62aceaa20664c59a12f923131effd491fbf))
- document vcc retirement in package README, neighbor-shape imports and comment ([`2d43e00`](https://github.com/jwitmann/vcc-brain/commit/2d43e0025b2380cc6c67894b4e3aec9d2d394a40))

### Documentation

- promote Pi to Tier 1 across user docs ([`0d7718f`](https://github.com/jwitmann/vcc-brain/commit/0d7718f8a7db2864295de55cfdcb198ed13faf77))

### Other

- retire vcc mode to parsed-but-ignored, pi-tuck detection owns override ([`8c0d6ea`](https://github.com/jwitmann/vcc-brain/commit/8c0d6eaddfe6e259be38a91fd731c1c14c7c7b84))
- extract shared helper-binary spawn and seq-0 search tail; add lint:dup gate ([`e5d69d8`](https://github.com/jwitmann/vcc-brain/commit/e5d69d84fa474aa0f9cace54cc1b5252562e2b1f))

## [v1.6.1] - 2026-11-30

### Other

- Includes shared core updates (packages/core).

## [v1.6.0] - 2026-11-29

### Other

- Includes shared core updates (packages/core).

## [v1.5.1] - 2026-11-25

### Other

- Includes shared core updates (packages/core).

## [v1.5.0] - 2026-11-22

### Features

- use .vcc-brain roots first, fall back to .operator ([`4943ee9`](https://github.com/jwitmann/vcc-brain/commit/4943ee9cb5cc580e0d74faf3b3288c997a0acf82))
- rename operator-memory to vcc-brain ([`1634359`](https://github.com/jwitmann/vcc-brain/commit/1634359795b2f9b73741774612c84aae2bd4cdf7))

## [v1.4.0] - 2026-11-22

### Other

- Includes shared core updates (packages/core).

## [v1.3.0] - 2026-11-21

### Fixes

- per-consumer cascade, IFS-free parse, changelog guards ([`6b3bbbd`](https://github.com/jwitmann/operator-memory/commit/6b3bbbdc8aa0b098fa958fed932a1baf084ff86d))

### Other

- rename scope to @jwitmann, repoint repo URLs ([`fc3b690`](https://github.com/jwitmann/operator-memory/commit/fc3b69035f1711abbef490eadf6f79eaf87ed561))
- port change-detected release flow ([`f2a0d46`](https://github.com/jwitmann/operator-memory/commit/f2a0d46bcdd878e1b00fdd8061e4282dac51cfc2))

## [v1.2.0] - 2026-11-04

### Other

- Remove redundant repair commands (#63) ([`c535a55`](https://github.com/jwitmann/operator-memory/commit/c535a558e16612ac82040360b00bb4a87ba108ee))
- publish coordinated package batch (#66) ([`1c1d653`](https://github.com/jwitmann/operator-memory/commit/1c1d653bc25539fc084827480bc377e5f96fb578))

## [v1.1.1] - 2026-10-02

### Fixes

- identify helper package in recovery instructions (#39) ([`c68960d`](https://github.com/jwitmann/operator-memory/commit/c68960d1b444898b228f0e18fd12ae4645d6405c))

### Other

- pi@v1.1.1 ([`27fda25`](https://github.com/jwitmann/operator-memory/commit/27fda25dc8e25699611d3a60ef0c039b4ea87822))

## [v1.1.0] - 2026-10-02

Initial tracked release line.
