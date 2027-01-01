# Changelog

<!-- markdownlint-disable MD024 --><!-- repeated bucket headings -->

Generated from conventional commits (`scripts/changelog.sh`).
Human-readable record of what shipped, per package.

## [v1.19.1] - 2027-01-01

### Features

- add --profile target option to deepseek install ([`2190aae`](https://github.com/jwitmann/vcc-brain/commit/2190aae788ca7a95719bbc491affdb20e1853dcb))

## [v1.19.0] - 2026-12-25

### Features

- index cross-session recall automatically in background ([`069738f`](https://github.com/jwitmann/vcc-brain/commit/069738f82e0ff95828370caec689123a49869041))

### Fixes

- make recall read-only and harden helper timeout cancellation ([`6c6c0b2`](https://github.com/jwitmann/vcc-brain/commit/6c6c0b21a98e8ffa62b2857d1ad536e4b2f377f3))
- handle schema-less recall index cleanly on query ([`5a256b7`](https://github.com/jwitmann/vcc-brain/commit/5a256b7960b3466c52887007011b444b8d4ae577))

### Documentation

- remove manual recall index step from setup guide ([`d9ff1fe`](https://github.com/jwitmann/vcc-brain/commit/d9ff1fe908a5a7478735592433fcbcca075e449f))

## [v1.18.0] - 2026-12-24

### Features

- add opt-in active tool-result pruning ([`cbb0567`](https://github.com/jwitmann/vcc-brain/commit/cbb0567b7bdb6b7c71bb4f0df0e007eb1befb2b1))
- harvest DSH cache-step telemetry from existing sessions ([`b4ea87d`](https://github.com/jwitmann/vcc-brain/commit/b4ea87da557f0146dd5281f4ea849eb711825b61))
- harvest OpenCode cache-step telemetry from session database ([`a5fa1cd`](https://github.com/jwitmann/vcc-brain/commit/a5fa1cd15aa9e5e90dc822b6cf026d1d85b918f7))
- harvest Pi cache-step telemetry from session files ([`e9c3840`](https://github.com/jwitmann/vcc-brain/commit/e9c3840fdab03c2dfe3e3fd267e44e060ab28ccd))
- log live cache-step telemetry on finished steps ([`5655e5e`](https://github.com/jwitmann/vcc-brain/commit/5655e5e2fc6f2c1a1a6221a7d73fb108868affaf))
- log live cache-step telemetry on finished steps ([`911c363`](https://github.com/jwitmann/vcc-brain/commit/911c363711044172e6cc5a03867f6803ac600fd4))

### Fixes

- namespace recall bundle row id to avoid collision ([`af093b8`](https://github.com/jwitmann/vcc-brain/commit/af093b8f0e915224d9d6a00274f12847173b6bf9))
- read feature config from project config.json ([`b1eeed8`](https://github.com/jwitmann/vcc-brain/commit/b1eeed82706767a0b79468e36484daff6036d4da))

### Documentation

- promote privacy redaction to feature ([`e4bc6f7`](https://github.com/jwitmann/vcc-brain/commit/e4bc6f7d0108db8910f134a29d6c8d42715ab576))

## [v1.17.0] - 2026-12-15

### Features

- fail-closed runtime secret scrubbing at model-read boundaries ([`649939b`](https://github.com/jwitmann/vcc-brain/commit/649939be459c271890716e95558c9d2e9c681eeb))
- scrub-before-cut everywhere, tier-2 parity, review fixes ([`a996687`](https://github.com/jwitmann/vcc-brain/commit/a996687f6bb172eb5591530767d1152d046bbd1c))

## [v1.16.1] - 2026-12-10

### Fixes

- tolerate index lock contention and resolve exact session IDs ([`8236536`](https://github.com/jwitmann/vcc-brain/commit/823653665a87273244de6a7845ca55e50e5943e9))

## [v1.16.0] - 2026-12-08

### Other

- Includes shared core updates (packages/core).

## [v1.15.4] - 2026-12-08

### Features

- install VCC engine alongside brain plugin with --with-vcc ([`aae3059`](https://github.com/jwitmann/vcc-brain/commit/aae3059c1c377f8af4625452f0d6574cb0a79cac))

### Documentation

- document --with-vcc engine co-install ([`d0b0987`](https://github.com/jwitmann/vcc-brain/commit/d0b0987c23f38fbda207ba45c3db8b540ed18711))

## [v1.15.3] - 2026-12-02

### Other

- isolate fsync-heavy recall tests, WAL index, hermetic helper test ([`13afe98`](https://github.com/jwitmann/vcc-brain/commit/13afe984d8c4c26a1aeb56ad609c390480500014))

## [v1.15.2] - 2026-11-30

### Features

- cross-session recall for the Pi harness ([`d915323`](https://github.com/jwitmann/vcc-brain/commit/d9153239df2937e58e648d125bb1e0d5ffca5c4f))
- index Pi compaction summaries as checkpoint turns ([`bdedb7f`](https://github.com/jwitmann/vcc-brain/commit/bdedb7f60c207b00b06ad1d1dab6acb3c2851078))

### Fixes

- single-buffer Pi sync with stat gate, scoped syncs, cold-start guard ([`4716b57`](https://github.com/jwitmann/vcc-brain/commit/4716b57323367e8578aeade5563b8dbe1531e198))
- fail-loud settings, agent-dir override, H7 cache split, P3 single read, H6 guard, R3 errors, availability revalidation ([`048d89a`](https://github.com/jwitmann/vcc-brain/commit/048d89a7dd3ee8923a9ba12eec1b07648d682b68))
- bounded seq ranges with continuation metadata, tombstone-first forget ([`7265437`](https://github.com/jwitmann/vcc-brain/commit/72654377dd2cea46bbb939ed85c7c9fb79b13194))
- repair tombstoned rows on every sync and paginate seq groups safely ([`205c90d`](https://github.com/jwitmann/vcc-brain/commit/205c90dad92bcc81a4a9c1a76432cf4da6495178))

## [v1.15.1] - 2026-11-30

### Other

- Includes shared core updates (packages/core).

## [v1.15.0] - 2026-11-29

### Other

- Includes shared core updates (packages/core).

## [v1.14.2] - 2026-11-25

### Documentation

- badges and OpenCode plugin evidence in package README ([`89d19c6`](https://github.com/jwitmann/vcc-brain/commit/89d19c6de18486dbb7367ce91fdef9ca572206d0))

## [v1.14.1] - 2026-11-25

### Fixes

- raise sqlite test timeouts to survive parallel load ([`80f6244`](https://github.com/jwitmann/vcc-brain/commit/80f6244b30d3aaec86724e590d40917ca411da9c))

### Documentation

- drop broken v1 route, list all six adapters ([`694c89e`](https://github.com/jwitmann/vcc-brain/commit/694c89ed832a802feb6b2d9a50a7624e40ba9fd8))

### Other

- remove unsupported OpenCode V1 adapter ([`9e4e010`](https://github.com/jwitmann/vcc-brain/commit/9e4e0107fb3ac96d9e6c840147b83a9fe69ea5d0))
- cut Kiro + Antigravity, re-tier Pi/Codex/Claude to memory-only ([`163b243`](https://github.com/jwitmann/vcc-brain/commit/163b243405c7ae8b44e27f360ebe9f6494657267))

## [v1.14.0] - 2026-11-24

### Features

- auto-migrate legacy operator.md on init ([`9201dbf`](https://github.com/jwitmann/vcc-brain/commit/9201dbfe7e76bc8bcdb9351a240037ccd8beccca))
- Phase 1 DSH cross-session recall (core ranking, helper FTS5 index/query, DSH tools) ([`7890e04`](https://github.com/jwitmann/vcc-brain/commit/7890e04dda7b50c010f05d96b54fbc1c0ecd3162))
- Phase 2 OpenCode sqlite adapter (v2 tables, delta sync, tools) ([`7f0e47f`](https://github.com/jwitmann/vcc-brain/commit/7f0e47fcd20318f3dd6e86fcd918aaae850571ff))
- measured candidate cap with narrow-fetch ([`1390fbe`](https://github.com/jwitmann/vcc-brain/commit/1390fbeba09fb31e687308c96236d1db20b79e33))
- mutual peer declarations with live proof ([`fa89b1e`](https://github.com/jwitmann/vcc-brain/commit/fa89b1e7dcaab69a304ca604ae6a8981abebde2d))

## [v1.13.0] - 2026-11-22

### Features

- use .vcc-brain roots first, fall back to .operator ([`4943ee9`](https://github.com/jwitmann/vcc-brain/commit/4943ee9cb5cc580e0d74faf3b3288c997a0acf82))
- rename operator-memory to vcc-brain ([`1634359`](https://github.com/jwitmann/vcc-brain/commit/1634359795b2f9b73741774612c84aae2bd4cdf7))

## [v1.12.0] - 2026-11-22

### Features

- port rerun semantics and instruction prompts from upstream #71 ([`9331e05`](https://github.com/jwitmann/operator-memory/commit/9331e055911c0fa51bbc1a1fe65936cb4312833d))
- index stamp command and staleness lint ([`360ca2b`](https://github.com/jwitmann/operator-memory/commit/360ca2b0a9ef57864e91b40c039f0db15f698dc1))

## [v1.11.0] - 2026-11-21

### Features

- scaffold disabled project config on init, ask to enable in setup ([`b90af36`](https://github.com/jwitmann/operator-memory/commit/b90af3671d8387d181139c20dc52d785fce948b4))
- observation rubric in user-init template ([`1dec2c6`](https://github.com/jwitmann/operator-memory/commit/1dec2c60e261f25f83080c09f2e7a5b4595268de))

### Fixes

- per-consumer cascade, IFS-free parse, changelog guards ([`6b3bbbd`](https://github.com/jwitmann/operator-memory/commit/6b3bbbdc8aa0b098fa958fed932a1baf084ff86d))

### Other

- rename scope to @jwitmann, repoint repo URLs ([`fc3b690`](https://github.com/jwitmann/operator-memory/commit/fc3b69035f1711abbef490eadf6f79eaf87ed561))
- port change-detected release flow ([`f2a0d46`](https://github.com/jwitmann/operator-memory/commit/f2a0d46bcdd878e1b00fdd8061e4282dac51cfc2))

## [v1.10.0] - 2026-11-04

### Other

- Remove redundant repair commands (#63) ([`c535a55`](https://github.com/jwitmann/operator-memory/commit/c535a558e16612ac82040360b00bb4a87ba108ee))
- publish coordinated package batch (#66) ([`1c1d653`](https://github.com/jwitmann/operator-memory/commit/1c1d653bc25539fc084827480bc377e5f96fb578))

## [v1.9.0] - 2026-10-27

### Features

- make V2 the default and freeze V1 (#62) ([`6826239`](https://github.com/jwitmann/operator-memory/commit/6826239956d9643cc128ef9e72c229bf07d34923))

### Fixes

- make fixtures portable across Linux and macOS (#60) ([`2aa8265`](https://github.com/jwitmann/operator-memory/commit/2aa82652c998ab1b376577b531799e7feab9b43c))

### Other

- helper@v1.9.0 ([`734bb11`](https://github.com/jwitmann/operator-memory/commit/734bb115178684b50383ec7ccb9d09e9f8263adc))

## [v1.8.0] - 2026-10-05

### Features

- add Kiro adapter (#50) ([`cc7530f`](https://github.com/jwitmann/operator-memory/commit/cc7530fdc6c066fcf9dcf743dcdf655160e17e2f))

### Other

- Revamp user-facing docs (#45) ([`702ec06`](https://github.com/jwitmann/operator-memory/commit/702ec06d4b90075b487f1452ef879931302f4b6f))
- helper@v1.8.0 ([`75f3256`](https://github.com/jwitmann/operator-memory/commit/75f325638236fd87689ae56edd5717db89f803e3))

## [v1.7.1] - 2026-10-03

### Other

- sync shared readme harness install list (#44) ([`9660b7f`](https://github.com/jwitmann/operator-memory/commit/9660b7f7f416cd604cb4ce722af117d3b7ebebb9))
- helper@v1.7.1 ([`6429dcd`](https://github.com/jwitmann/operator-memory/commit/6429dcde180bcf9ba8c425248df7d030e2ad1885))

## [v1.7.0] - 2026-10-03

### Features

- add Operator Memory adapter (#40) ([`aa81d54`](https://github.com/jwitmann/operator-memory/commit/aa81d54399c73804c25ae120c375f7c1b8ec5da9))
- remove Code Puppy adapter support (#42) ([`f4af95e`](https://github.com/jwitmann/operator-memory/commit/f4af95e609c4f8276324a6280995a33c89eaf8fd))

### Other

- helper@v1.7.0 ([`c080edb`](https://github.com/jwitmann/operator-memory/commit/c080edbaf0f5f0ade1753a5c9e0c26604102da89))

## [v1.6.1] - 2026-10-02

### Other

- helper@v1.6.1 ([`bf37415`](https://github.com/jwitmann/operator-memory/commit/bf3741577d1499ce8d440a8346e0eb7343a64f2a))

## [v1.6.0] - 2026-10-02

### Other

- simplify setup flows (#38) ([`08cee8b`](https://github.com/jwitmann/operator-memory/commit/08cee8b7e71801a5795b442d32730524e4557385))
- helper@v1.6.0 ([`9218f9b`](https://github.com/jwitmann/operator-memory/commit/9218f9b57df63b4ff5b41104691bee4803b6e07d))

## [v1.5.0] - 2026-10-01

### Features

- DeepSeek Harness adapter and release automation (#34) ([`9a23c7b`](https://github.com/jwitmann/operator-memory/commit/9a23c7baf46303eb9cff4909e4ca26504e917327))

### Other

- helper@v1.5.0 ([`41a5f60`](https://github.com/jwitmann/operator-memory/commit/41a5f6006c5b29020323f0d2750bf9ae74ae7b06))

## [v1.4.0] - 2026-09-28

### Features

- offer indexing at end of project setup (#32) ([`a258403`](https://github.com/jwitmann/operator-memory/commit/a25840342e403b2308aa9384158f7390acf9f0bb))

### Other

- helper@v1.4.0 ([`7d1a6bf`](https://github.com/jwitmann/operator-memory/commit/7d1a6bfb6ca2c7fb301373426cdad64e27d00c8f))

## [v1.3.2] - 2026-09-27

### Features

- register Codex marketplace without the CLI (#29) ([`2b1d781`](https://github.com/jwitmann/operator-memory/commit/2b1d78119032367260a6a1fcc8c614625f3d4496))

### Other

- helper@v1.3.2 ([`3bca92b`](https://github.com/jwitmann/operator-memory/commit/3bca92b3394e90c19fdc6b0fc5315532d5b140e0))

## [v1.3.1] - 2026-09-27

### Features

- add upgrade command and slim publish tarball (#26) ([`4dcdd6b`](https://github.com/jwitmann/operator-memory/commit/4dcdd6b98029b10738d1fb634380b2066f4479e9))

### Other

- helper@v1.3.1 ([`665bc70`](https://github.com/jwitmann/operator-memory/commit/665bc701367294b5d04bfe5e280a3350d3c5345d))

## [v1.3.0] - 2026-09-27

### Features

- add Codex plugin adapter (#25) ([`648a8dd`](https://github.com/jwitmann/operator-memory/commit/648a8ddde1c0cbdebc3bfe353eb99bc5c6355563))

### Other

- helper@v1.3.0 ([`a6fd8a5`](https://github.com/jwitmann/operator-memory/commit/a6fd8a56b5bcc6606069d6ebd29edeacc6a26aac))

## [v1.2.1] - 2026-09-24

### Fixes

- install OpenCode 2 adapter via opencode CLI ([`9847344`](https://github.com/jwitmann/operator-memory/commit/9847344b8b1029e163a890e80128274a9051444a))

### Other

- helper@v1.2.1 ([`3ea8d33`](https://github.com/jwitmann/operator-memory/commit/3ea8d338c9309489fb36259a1d2d9f71da55bc4c))

## [v1.2.0] - 2026-09-08

### Other

- feat/opencode v2 (#18) ([`83ee67d`](https://github.com/jwitmann/operator-memory/commit/83ee67dbfec2a6cf9bf26c26125ce9c5afb69b8c))
- feat/user freeform (#19) ([`e5ae2be`](https://github.com/jwitmann/operator-memory/commit/e5ae2beaa01cba629d84f1cfddb7fc59dd9b7d91))
- feat/pi (#21) ([`3f676a4`](https://github.com/jwitmann/operator-memory/commit/3f676a42b150ef51d5cccf7b0288502def5cb1a4))
- helper@v1.2.0 ([`9335b5f`](https://github.com/jwitmann/operator-memory/commit/9335b5f670ab12389e4844518af260efa4c982da))

## [v1.1.3] - 2026-08-21

### Other

- helper@v1.1.3 ([`4b56480`](https://github.com/jwitmann/operator-memory/commit/4b56480e6475e3e0772b03ba3446597ece701be9))

## [v1.1.2] - 2026-08-21

### Other

- helper@v1.1.2 ([`62dac54`](https://github.com/jwitmann/operator-memory/commit/62dac5443e68ca0f5df7d5f7f109098fedf89b2a))

## [v1.1.1] - 2026-08-20

### Fixes

- Helper auto-update edge case (#13) ([`2f58610`](https://github.com/jwitmann/operator-memory/commit/2f586104244ef48c58b17b8cc8ed057854c1ab4c))

### Other

- helper@v1.1.1 ([`0044ef6`](https://github.com/jwitmann/operator-memory/commit/0044ef66a8dbe97e8976d707e6f9222cbc145c29))

## [v1.1.0] - 2026-08-20

### Other

- feat/update caching (#8) ([`bfcb489`](https://github.com/jwitmann/operator-memory/commit/bfcb4890d12fdd88e58da938a747cb64e38f773b))
- feat/helper/preamble subcommand (#9) ([`42e8044`](https://github.com/jwitmann/operator-memory/commit/42e8044cfe632487b964a384a61a406ee751c59e))
- feat/code puppy (#10) ([`8859d28`](https://github.com/jwitmann/operator-memory/commit/8859d282f920101a56ad669a54b8e1c386a69fa5))
- helper@v1.1.0 ([`d5b57e3`](https://github.com/jwitmann/operator-memory/commit/d5b57e37d62f8e4e46cff1365c62613e7d4fead2))

## [v1.0.2] - 2026-08-17

### Other

- feat/auto update (#4) ([`56c37c3`](https://github.com/jwitmann/operator-memory/commit/56c37c3b657158b2d78cb8bbf7b1ee499830e36d))
- helper@v1.0.2 ([`ea25dca`](https://github.com/jwitmann/operator-memory/commit/ea25dcaeb45caf2c9a62145a1c7619378be8aee5))

## [v1.0.1] - 2026-08-17

Initial tracked release line.
