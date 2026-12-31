# Changelog

<!-- markdownlint-disable MD024 --><!-- repeated bucket headings -->

Generated from conventional commits (`scripts/changelog.sh`).
Human-readable record of what shipped, per package.

## [v2.14.1] - 2026-12-31

### Fixes

- align TUI status and types with OpenCode 2.7 ([`8e938b5`](https://github.com/jwitmann/vcc-brain/commit/8e938b53dfabfb89bd980952e6100acc93c3ea32))

### Documentation

- note automatic TUI status recovery ([`7720ebb`](https://github.com/jwitmann/vcc-brain/commit/7720ebb34eeeb8d91538f361dca9f93ee515bef3))

## [v2.14.0] - 2026-12-25

### Features

- index cross-session recall automatically in background ([`069738f`](https://github.com/jwitmann/vcc-brain/commit/069738f82e0ff95828370caec689123a49869041))

### Fixes

- make recall read-only and harden helper timeout cancellation ([`6c6c0b2`](https://github.com/jwitmann/vcc-brain/commit/6c6c0b21a98e8ffa62b2857d1ad536e4b2f377f3))

## [v2.13.0] - 2026-12-24

### Features

- add configurable omission retention and total trim accounting ([`ea9ebcc`](https://github.com/jwitmann/vcc-brain/commit/ea9ebccc65dc332385b58c75dca7ac72bfdf1c91))
- calibrate context estimator and gate trim commit audit ([`2c51058`](https://github.com/jwitmann/vcc-brain/commit/2c510584d4385ba85b56dda49e8a1b21bd72ef24))
- harvest DSH cache-step telemetry from existing sessions ([`b4ea87d`](https://github.com/jwitmann/vcc-brain/commit/b4ea87da557f0146dd5281f4ea849eb711825b61))
- log live cache-step telemetry on finished steps ([`4cbfdbf`](https://github.com/jwitmann/vcc-brain/commit/4cbfdbfd897c4f1488533378457f685a4bad73bb))

### Fixes

- make omission mappings append-only with bounded retention ([`f21e7a0`](https://github.com/jwitmann/vcc-brain/commit/f21e7a08b26ce81ba4fa58019565f366937a87c7))

### Documentation

- promote privacy redaction to feature ([`e4bc6f7`](https://github.com/jwitmann/vcc-brain/commit/e4bc6f7d0108db8910f134a29d6c8d42715ab576))

### Other

- retire local VCC override and snapshot recall ([`81c6986`](https://github.com/jwitmann/vcc-brain/commit/81c698640dc7d4cf7ebfc0f4afbec3d0b4c38fb2))

## [v2.12.0] - 2026-12-15

### Features

- fail-closed runtime secret scrubbing at model-read boundaries ([`649939b`](https://github.com/jwitmann/vcc-brain/commit/649939be459c271890716e95558c9d2e9c681eeb))
- scrub-before-cut everywhere, tier-2 parity, review fixes ([`a996687`](https://github.com/jwitmann/vcc-brain/commit/a996687f6bb172eb5591530767d1152d046bbd1c))

## [v2.11.0] - 2026-12-08

### Features

- add per-agent preamble policy via vcc-brain.agents ([`0ce4c5d`](https://github.com/jwitmann/vcc-brain/commit/0ce4c5d0a79030dd8c3d0d36239d30cd977b2778))
- add cross-adapter per-agent preamble overrides ([`d9209a9`](https://github.com/jwitmann/vcc-brain/commit/d9209a9f3719769a906c5831d6ad3c8e4aa44c83))

## [v2.10.3] - 2026-12-08

### Features

- detect engine model tools vcc_recall/vcc_search ([`ff6d8ea`](https://github.com/jwitmann/vcc-brain/commit/ff6d8eacb9a2abc0150f87fe805ce01977ed663d))

### Documentation

- document --with-vcc engine co-install ([`d0b0987`](https://github.com/jwitmann/vcc-brain/commit/d0b0987c23f38fbda207ba45c3db8b540ed18711))

## [v2.10.2] - 2026-12-02

### Fixes

- stand down shaping and pressure only, keep trim and on-complete ([`55a5969`](https://github.com/jwitmann/vcc-brain/commit/55a5969fed1b4f84d53856a10500436469bf5d26))

### Other

- isolate fsync-heavy recall tests, WAL index, hermetic helper test ([`13afe98`](https://github.com/jwitmann/vcc-brain/commit/13afe984d8c4c26a1aeb56ad609c390480500014))

## [v2.10.1] - 2026-12-02

### Fixes

- disambiguate current vs other-session recall tools ([`427890f`](https://github.com/jwitmann/vcc-brain/commit/427890f042741d2430f03bd81b410ea3115b1c27))

## [v2.10.0] - 2026-12-01

### Features

- retire mode vcc to parsed-but-ignored, add coexistence contract ([`aa009a4`](https://github.com/jwitmann/vcc-brain/commit/aa009a41ac95ada1362c3b10d806b361c966d90b))
- remove mode key, detection alone governs seam ownership ([`3944fbf`](https://github.com/jwitmann/vcc-brain/commit/3944fbfd69f27ffd2c45e0440903bb9c13848e03))

### Other

- purge stale mode language, no-mode-key review ([`831fff1`](https://github.com/jwitmann/vcc-brain/commit/831fff1aae9755618f5e8b8deeff2bad46b33a27))

## [v2.9.2] - 2026-11-30

### Features

- preamble refresh and brain-update reminders ([`22d86dc`](https://github.com/jwitmann/vcc-brain/commit/22d86dcce1c431233a46a97e817c2d792573e190))
- cross-session recall for the Pi harness ([`d915323`](https://github.com/jwitmann/vcc-brain/commit/d9153239df2937e58e648d125bb1e0d5ffca5c4f))

### Other

- extract shared helper-binary spawn and seq-0 search tail; add lint:dup gate ([`e5d69d8`](https://github.com/jwitmann/vcc-brain/commit/e5d69d84fa474aa0f9cace54cc1b5252562e2b1f))

## [v2.9.1] - 2026-11-30

### Fixes

- request threshold compaction in vcc mode ([`9497f6a`](https://github.com/jwitmann/vcc-brain/commit/9497f6a93e5d634f4143510c077ee978338186cc))
- trim outputs only, never redact tool-call inputs ([`d5f61e0`](https://github.com/jwitmann/vcc-brain/commit/d5f61e076fd57dd0031b3cf25a9f73462c827b58))

## [v2.9.0] - 2026-11-29

### Features

- deterministic task-anchor channel for compaction ([`e7dab5d`](https://github.com/jwitmann/vcc-brain/commit/e7dab5d58dd75add62620d63e8272a94318a27f1))
- review fixes - shared guard, narrowed tool inputs, typed helpers ([`97cc211`](https://github.com/jwitmann/vcc-brain/commit/97cc21156280e6b96092ae669744cd46b4b21aa9))
- persist compaction-failure backoff across restarts ([`70147fa`](https://github.com/jwitmann/vcc-brain/commit/70147fa6a39720367652a3fae0b0505601f8a575))

## [v2.8.1] - 2026-11-27

### Features

- trim-only context management mode ([`9d325fc`](https://github.com/jwitmann/vcc-brain/commit/9d325fcf72110d7547d18344200b17ef4fc50f9d))

### Other

- rename trim-only mode to vcc ([`e96e7d0`](https://github.com/jwitmann/vcc-brain/commit/e96e7d0def9c052f586738a401b1b24d30fb5219))

## [v2.8.0] - 2026-11-27

### Features

- one compaction provider per session ([`2481ed9`](https://github.com/jwitmann/vcc-brain/commit/2481ed9ebcaa4ccf1172f9936028d5699fb9c900))

## [v2.7.2] - 2026-11-25

### Fixes

- de-flake refresh failure-toast test ([`58893f0`](https://github.com/jwitmann/vcc-brain/commit/58893f0dc9a3b05470e74b76a4e6a0782fa19f7d))

## [v2.7.1] - 2026-11-25

### Documentation

- full-shape npm README with recall and update ([`8c2a998`](https://github.com/jwitmann/vcc-brain/commit/8c2a9988f7ea5e339ab33592d5f7da9f2e513492))

### Other

- remove unsupported OpenCode V1 adapter ([`9e4e010`](https://github.com/jwitmann/vcc-brain/commit/9e4e0107fb3ac96d9e6c840147b83a9fe69ea5d0))

## [v2.7.0] - 2026-11-24

### Features

- Phase 2 OpenCode sqlite adapter (v2 tables, delta sync, tools) ([`7f0e47f`](https://github.com/jwitmann/vcc-brain/commit/7f0e47fcd20318f3dd6e86fcd918aaae850571ff))
- mutual peer declarations with live proof ([`fa89b1e`](https://github.com/jwitmann/vcc-brain/commit/fa89b1e7dcaab69a304ca604ae6a8981abebde2d))

## [v2.6.0] - 2026-11-22

### Features

- use .vcc-brain roots first, fall back to .operator ([`4943ee9`](https://github.com/jwitmann/vcc-brain/commit/4943ee9cb5cc580e0d74faf3b3288c997a0acf82))
- rename operator-memory to vcc-brain ([`1634359`](https://github.com/jwitmann/vcc-brain/commit/1634359795b2f9b73741774612c84aae2bd4cdf7))

### Other

- migrate this repo to .vcc-brain roots ([`07f9e90`](https://github.com/jwitmann/vcc-brain/commit/07f9e902cc0b517b1f13a7166e0f4432e1aa5f2c))

## [v2.5.0] - 2026-11-22

### Other

- Includes shared core updates (packages/core).

## [v2.4.0] - 2026-11-21

### Features

- add context management config ([`7119f13`](https://github.com/jwitmann/operator-memory/commit/7119f13d25fda860736e21075c70c8d6fcf9f5ad))
- wire trim into the context hook ([`1408e7f`](https://github.com/jwitmann/operator-memory/commit/1408e7f4fdae2dc9c4af68c8aef636540bbed90b))
- add completion trigger ([`1352d4c`](https://github.com/jwitmann/operator-memory/commit/1352d4c89f16f8aa19e550fb0990c41f1a6bfcc7))
- shape compaction ([`fc24875`](https://github.com/jwitmann/operator-memory/commit/fc24875e0151c0c88b3eaabd4e267207858a4a63))
- add operator:read_omitted tool ([`b2771e4`](https://github.com/jwitmann/operator-memory/commit/b2771e40599dc90a5feebe7e6d77994a084f6dad))
- gate context management on the Brain ([`46663d6`](https://github.com/jwitmann/operator-memory/commit/46663d69bfb04b10e09768d6f904c4d64481fd21))
- stop task-complete double-compact after reload ([`eaf36dc`](https://github.com/jwitmann/operator-memory/commit/eaf36dc2100de2fb3c3cb1a628ee5dffd4894e8d))
- cache-aware preamble refresh ([`8d09d5e`](https://github.com/jwitmann/operator-memory/commit/8d09d5e843cb54ce768ea986f6c997d02ded613f))
- address review on preamble refresh ([`fd16903`](https://github.com/jwitmann/operator-memory/commit/fd169037267d8069cdbda3cdd83c91615917dfb7))
- add opt-in Brain-update reminder ([`fb10c4d`](https://github.com/jwitmann/operator-memory/commit/fb10c4dff4678a49ecddd1083ca8b517d7c085b9))
- per-project config override via .operator/config.json ([`af001d6`](https://github.com/jwitmann/operator-memory/commit/af001d63495e8ae3daecc36afb0ccedde492db83))
- log brain-reminder receipts for compliance measurement ([`84f7a78`](https://github.com/jwitmann/operator-memory/commit/84f7a78ffea4f2621040fa84c05481d790870824))
- deterministic override compaction with shaping fallback ([`c224fb4`](https://github.com/jwitmann/operator-memory/commit/c224fb441767ea603a12e82f0c33bac2ff46dcb7))
- port recall and search with snapshot seq parity ([`42deb4d`](https://github.com/jwitmann/operator-memory/commit/42deb4dad1c4455d2c401b04b2694c04858faaad))
- maintain the recall snapshot on every turn ([`9d18d6a`](https://github.com/jwitmann/operator-memory/commit/9d18d6a00f9b5810d99fd82e41606966281280e1))

### Fixes

- suppress compaction requests after host failures ([`96da24f`](https://github.com/jwitmann/operator-memory/commit/96da24f8c4c0f0f8ffaeca813214f407b96cc6f0))
- hyphenate tool names and expose them as native calls ([`37708c4`](https://github.com/jwitmann/operator-memory/commit/37708c4e8a476ff33fb4e8f168309fb67c889fbe))
- adapter-specific compaction recovery sentence ([`0969ef5`](https://github.com/jwitmann/operator-memory/commit/0969ef5506cb8cabe8692ac93b80a63ea4f8e440))
- per-consumer cascade, IFS-free parse, changelog guards ([`6b3bbbd`](https://github.com/jwitmann/operator-memory/commit/6b3bbbdc8aa0b098fa958fed932a1baf084ff86d))

### Documentation

- correct result-override premise per v2.3.2 probe ([`292ca73`](https://github.com/jwitmann/operator-memory/commit/292ca734f40fb2c7f66ea622805eacc3263ae34f))
- DSH context section, V1 unpublished marking, VCC lineage ([`522435d`](https://github.com/jwitmann/operator-memory/commit/522435dbc00fea56154c59621e73535e4ece7fc9))

### Other

- trim via single walk and batch store ([`b11a70f`](https://github.com/jwitmann/operator-memory/commit/b11a70fdaca266df648fdb086be0ea798e03294a))
- resubscribe the event stream once after a failure ([`d1f477a`](https://github.com/jwitmann/operator-memory/commit/d1f477a78f0dc9afe18bc26cb406d6bde2222bbe))
- expire unexecuted compaction causes ([`03777b3`](https://github.com/jwitmann/operator-memory/commit/03777b388353eb30d9ca0ba401a51f5de314a300))
- surface failed receipt writes once per session ([`fa17465`](https://github.com/jwitmann/operator-memory/commit/fa17465ebb7d789710c44c8ee41121fa5cff4970))
- widen refusal helper deps for the staleness guard ([`e5d5931`](https://github.com/jwitmann/operator-memory/commit/e5d59319d6d067ec94cfa624cd7b5769c3fdd884))
- prune tool with auto-cap on store ([`743bf3f`](https://github.com/jwitmann/operator-memory/commit/743bf3f1f8b544f7abe37e942e1d7ca24c85dd05))
- force mtime on Brain rewrites in refresh tests ([`9aa2d62`](https://github.com/jwitmann/operator-memory/commit/9aa2d62cc3b3e3b88b8b961163f3d1c7a75fc4ec))
- cover near-threshold and custom thresholds ([`4bec99e`](https://github.com/jwitmann/operator-memory/commit/4bec99e568b4e2d734ea03ae8e6d23730aee6088))
- force mtime on Brain rewrite in brain-update test ([`bc865d6`](https://github.com/jwitmann/operator-memory/commit/bc865d6a7e056a55e1a3cca48648c3e714d63510))
- Merge branch 'feat/context-management' into perf/context-management ([`20d225d`](https://github.com/jwitmann/operator-memory/commit/20d225decea1afb960fe1108bfc08f5ba6984712))
- Merge branch 'perf/context-management' into feat/preamble-refresh ([`48b2ac5`](https://github.com/jwitmann/operator-memory/commit/48b2ac532a0329fc714ab71dece5292a411fd87f))
- Merge branch 'feat/preamble-refresh' into feat/brain-updates ([`e437c01`](https://github.com/jwitmann/operator-memory/commit/e437c014183f2d3226a562eca689fa72338640b4))
- Merge branch 'origin/main' into feat/context-management ([`2366f78`](https://github.com/jwitmann/operator-memory/commit/2366f783e3116437da533832b375d12077b37940))
- Merge branch 'feat/context-management' into perf/context-management ([`861e779`](https://github.com/jwitmann/operator-memory/commit/861e7793320ea8902d8df686e519087e210d6986))
- Merge branch 'perf/context-management' into feat/preamble-refresh ([`941fc8b`](https://github.com/jwitmann/operator-memory/commit/941fc8b50b846390c928920b4a0c9208dd6f7ce9))
- Merge branch 'feat/preamble-refresh' into feat/brain-updates ([`6751ae8`](https://github.com/jwitmann/operator-memory/commit/6751ae85488194ac1d8e24c225660bbc67a4c62d))
- Merge remote-tracking branch 'origin/main' into feat/context-management ([`028a1ab`](https://github.com/jwitmann/operator-memory/commit/028a1ab4457b8842416cc6c953a29d7d755f0d11))
- Merge branch 'feat/context-management' into perf/context-management ([`9d73cb8`](https://github.com/jwitmann/operator-memory/commit/9d73cb8a491417637301fd489776a7ffed8a3a1b))
- Merge branch 'perf/context-management' into feat/preamble-refresh ([`6272476`](https://github.com/jwitmann/operator-memory/commit/62724766eeef704028893548a6d613a01224c275))
- Merge branch 'feat/preamble-refresh' into feat/brain-updates ([`a65bd33`](https://github.com/jwitmann/operator-memory/commit/a65bd339024ffd0c0eecbb569fcad9b6f2b1d72b))
- prove project config override through setup ([`20fc8e6`](https://github.com/jwitmann/operator-memory/commit/20fc8e69a22c03a054e4df0ba5d7e3a3646a1849))
- Merge branch 'feat/context-management' into feat/brain-reminder-compliance-log ([`33ca248`](https://github.com/jwitmann/operator-memory/commit/33ca248adc453d3d2641f72be4ed18b53cc1e640))
- rename scope to @jwitmann, repoint repo URLs ([`fc3b690`](https://github.com/jwitmann/operator-memory/commit/fc3b69035f1711abbef490eadf6f79eaf87ed561))
- port change-detected release flow ([`f2a0d46`](https://github.com/jwitmann/operator-memory/commit/f2a0d46bcdd878e1b00fdd8061e4282dac51cfc2))

## [v2.3.0] - 2026-11-04

### Features

- make V2 the default and freeze V1 (#62) ([`6826239`](https://github.com/jwitmann/operator-memory/commit/6826239956d9643cc128ef9e72c229bf07d34923))

### Other

- Remove redundant repair commands (#63) ([`c535a55`](https://github.com/jwitmann/operator-memory/commit/c535a558e16612ac82040360b00bb4a87ba108ee))
- publish coordinated package batch (#66) ([`1c1d653`](https://github.com/jwitmann/operator-memory/commit/1c1d653bc25539fc084827480bc377e5f96fb578))

## [v2.2.1] - 2026-10-02

### Fixes

- identify helper package in recovery instructions (#39) ([`c68960d`](https://github.com/jwitmann/operator-memory/commit/c68960d1b444898b228f0e18fd12ae4645d6405c))

### Other

- opencode-v2@v2.2.1 ([`b540e9d`](https://github.com/jwitmann/operator-memory/commit/b540e9d096d71cb74fd9241333a59a2551e8a432))

## [v2.2.0] - 2026-10-02

### Features

- add dev plugin id for local preview (#30) ([`508c05c`](https://github.com/jwitmann/operator-memory/commit/508c05c5106e876466a249b0287b3aa2a7ef3fe2))

### Other

- simplify setup flows (#38) ([`08cee8b`](https://github.com/jwitmann/operator-memory/commit/08cee8b7e71801a5795b442d32730524e4557385))
- opencode-v2@v2.2.0 ([`e6c41f5`](https://github.com/jwitmann/operator-memory/commit/e6c41f5b3fede6f24ecb0b7a0fc1d07cef874e8c))

## [v2.1.0] - 2026-09-24

### Fixes

- compile reactive TUI status ([`e6572f7`](https://github.com/jwitmann/operator-memory/commit/e6572f7187ba27a938d9e1ed6faa80e4a59a6da5))

### Other

- opencode-v2@v2.1.0 ([`1caee13`](https://github.com/jwitmann/operator-memory/commit/1caee13bf19bcc6bae2887d0bfab1e80763f025c))

## [v2.0.0] - 2026-09-24

### Features

- port adapter to stable OpenCode 2 API ([`0bdab4c`](https://github.com/jwitmann/operator-memory/commit/0bdab4ca71812359fbdae727435cb1daa10185b7))

### Other

- opencode-v2@v2.0.0 ([`537c118`](https://github.com/jwitmann/operator-memory/commit/537c1188285294cbeddd5ab9e0569f5829b2d089))

## [v1.0.0] - 2026-09-01

Initial tracked release line.
