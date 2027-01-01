# Changelog

<!-- markdownlint-disable MD024 --><!-- repeated bucket headings -->

Generated from conventional commits (`scripts/changelog.sh`).
Human-readable record of what shipped, per package.

## [v0.14.1] - 2027-01-01

### Features

- add --profile target option to deepseek install ([`2190aae`](https://github.com/jwitmann/vcc-brain/commit/2190aae788ca7a95719bbc491affdb20e1853dcb))

## [v0.14.0] - 2026-12-28

### Fixes

- align task-complete receipt parity and failure scope ([`be2d5db`](https://github.com/jwitmann/vcc-brain/commit/be2d5db2b3477197e55d41e2a89c1eb25f90dfaa))

### Documentation

- document task-complete preset and span eligibility ([`13fdaf4`](https://github.com/jwitmann/vcc-brain/commit/13fdaf45c57ac2b8e06464e1dc5c04388efb7080))

## [v0.13.1] - 2026-12-27

### Fixes

- support DSH 0.4.0 with explicit engines.dsh range ([`3c26352`](https://github.com/jwitmann/vcc-brain/commit/3c263523ea4f8cf03f19c9b65cf35a4ee82589f8))

## [v0.13.0] - 2026-12-25

### Features

- index cross-session recall automatically in background ([`069738f`](https://github.com/jwitmann/vcc-brain/commit/069738f82e0ff95828370caec689123a49869041))

### Fixes

- make recall read-only and harden helper timeout cancellation ([`6c6c0b2`](https://github.com/jwitmann/vcc-brain/commit/6c6c0b21a98e8ffa62b2857d1ad536e4b2f377f3))
- handle schema-less recall index cleanly on query ([`5a256b7`](https://github.com/jwitmann/vcc-brain/commit/5a256b7960b3466c52887007011b444b8d4ae577))

## [v0.12.0] - 2026-12-24

### Features

- add opt-in active tool-result pruning ([`cbb0567`](https://github.com/jwitmann/vcc-brain/commit/cbb0567b7bdb6b7c71bb4f0df0e007eb1befb2b1))
- harvest DSH cache-step telemetry from existing sessions ([`b4ea87d`](https://github.com/jwitmann/vcc-brain/commit/b4ea87da557f0146dd5281f4ea849eb711825b61))
- log live cache-step telemetry on finished steps ([`5655e5e`](https://github.com/jwitmann/vcc-brain/commit/5655e5e2fc6f2c1a1a6221a7d73fb108868affaf))

### Fixes

- namespace recall bundle row id to avoid collision ([`af093b8`](https://github.com/jwitmann/vcc-brain/commit/af093b8f0e915224d9d6a00274f12847173b6bf9))

### Documentation

- promote privacy redaction to feature ([`e4bc6f7`](https://github.com/jwitmann/vcc-brain/commit/e4bc6f7d0108db8910f134a29d6c8d42715ab576))
- clarify context management configuration and troubleshooting ([`ded5f6a`](https://github.com/jwitmann/vcc-brain/commit/ded5f6a0054494eb05af3fd699c5082c07dfa803))

### Other

- compact on task complete at idle and stand down VCC pressure ([`12e1cab`](https://github.com/jwitmann/vcc-brain/commit/12e1cab08b25a18f5a873deeffa2c7c4da9bddaa))

## [v0.11.0] - 2026-12-15

### Fixes

- order injected preamble section for DSH 0.3 ([`0a7687b`](https://github.com/jwitmann/vcc-brain/commit/0a7687b164556ec83f3d93376f33d7708677b2ec))
- align peers and runtime with DSH 0.3 ([`662c0ce`](https://github.com/jwitmann/vcc-brain/commit/662c0cea68db433a754283c078ffa0d894b264fc))

### Documentation

- require DSH 0.3 and correct adapter notes ([`c557907`](https://github.com/jwitmann/vcc-brain/commit/c557907df771c25c15d5d2a19d003538d4dd56d6))

## [v0.10.0] - 2026-12-15

### Features

- fail-closed runtime secret scrubbing at model-read boundaries ([`649939b`](https://github.com/jwitmann/vcc-brain/commit/649939be459c271890716e95558c9d2e9c681eeb))
- scrub-before-cut everywhere, tier-2 parity, review fixes ([`a996687`](https://github.com/jwitmann/vcc-brain/commit/a996687f6bb172eb5591530767d1152d046bbd1c))

## [v0.9.0] - 2026-12-08

### Features

- add cross-adapter per-agent preamble overrides ([`d9209a9`](https://github.com/jwitmann/vcc-brain/commit/d9209a9f3719769a906c5831d6ad3c8e4aa44c83))

## [v0.8.4] - 2026-12-08

### Documentation

- document --with-vcc engine co-install ([`d0b0987`](https://github.com/jwitmann/vcc-brain/commit/d0b0987c23f38fbda207ba45c3db8b540ed18711))

## [v0.8.3] - 2026-12-02

### Fixes

- disambiguate current vs other-session recall tools ([`427890f`](https://github.com/jwitmann/vcc-brain/commit/427890f042741d2430f03bd81b410ea3115b1c27))

## [v0.8.2] - 2026-11-30

### Features

- cross-session recall for the Pi harness ([`d915323`](https://github.com/jwitmann/vcc-brain/commit/d9153239df2937e58e648d125bb1e0d5ffca5c4f))

### Other

- extract shared helper-binary spawn and seq-0 search tail; add lint:dup gate ([`e5d69d8`](https://github.com/jwitmann/vcc-brain/commit/e5d69d84fa474aa0f9cace54cc1b5252562e2b1f))

## [v0.8.1] - 2026-11-30

### Other

- Includes shared core updates (packages/core).

## [v0.8.0] - 2026-11-29

### Features

- deterministic task-anchor channel for compaction ([`e7dab5d`](https://github.com/jwitmann/vcc-brain/commit/e7dab5d58dd75add62620d63e8272a94318a27f1))
- persist compaction-failure backoff across restarts ([`9f1ad5f`](https://github.com/jwitmann/vcc-brain/commit/9f1ad5f1c3ce19f5e09d5ae11c01c305d6993030))

## [v0.7.0] - 2026-11-24

### Features

- Phase 1 DSH cross-session recall (core ranking, helper FTS5 index/query, DSH tools) ([`7890e04`](https://github.com/jwitmann/vcc-brain/commit/7890e04dda7b50c010f05d96b54fbc1c0ecd3162))
- Phase 2 OpenCode sqlite adapter (v2 tables, delta sync, tools) ([`7f0e47f`](https://github.com/jwitmann/vcc-brain/commit/7f0e47fcd20318f3dd6e86fcd918aaae850571ff))
- mutual peer declarations with live proof ([`fa89b1e`](https://github.com/jwitmann/vcc-brain/commit/fa89b1e7dcaab69a304ca604ae6a8981abebde2d))

## [v0.6.0] - 2026-11-22

### Features

- use .vcc-brain roots first, fall back to .operator ([`4943ee9`](https://github.com/jwitmann/vcc-brain/commit/4943ee9cb5cc580e0d74faf3b3288c997a0acf82))
- rename operator-memory to vcc-brain ([`1634359`](https://github.com/jwitmann/vcc-brain/commit/1634359795b2f9b73741774612c84aae2bd4cdf7))

## [v0.5.0] - 2026-11-22

### Other

- Includes shared core updates (packages/core).

## [v0.4.0] - 2026-11-21

### Features

- port context management, shaping, brain updates, refresh ([`a662ee4`](https://github.com/jwitmann/operator-memory/commit/a662ee473b15a3a36616a1702b77812ce4645eed))
- per-project config override via .operator/config.json ([`91a24bc`](https://github.com/jwitmann/operator-memory/commit/91a24bc3c412e02fbc06df17df3e6a62b1a90e29))
- log brain-reminder receipts for compliance measurement ([`84f7a78`](https://github.com/jwitmann/operator-memory/commit/84f7a78ffea4f2621040fa84c05481d790870824))
- deterministic override compaction with shaping fallback ([`c224fb4`](https://github.com/jwitmann/operator-memory/commit/c224fb441767ea603a12e82f0c33bac2ff46dcb7))
- port recall and search tools with engine attribution ([`26192ef`](https://github.com/jwitmann/operator-memory/commit/26192ef23bed5705226d6cf368b0eb320af7af22))

### Fixes

- evaluate pressure triggers at turn end ([`3d0ac64`](https://github.com/jwitmann/operator-memory/commit/3d0ac649cd126d79586bae656db9d73b91226cd6))
- enforce stashed compaction via per-agent services and idle dispatch ([`f19c761`](https://github.com/jwitmann/operator-memory/commit/f19c76146b09efbb888f5703bf9ac2506a260ee3))
- hyphenate recall tool names, bind host deriver ([`aa4d534`](https://github.com/jwitmann/operator-memory/commit/aa4d534fb50f391cf043d159a9fb85de2b8baf86))
- adapter-specific compaction recovery sentence ([`0969ef5`](https://github.com/jwitmann/operator-memory/commit/0969ef5506cb8cabe8692ac93b80a63ea4f8e440))
- per-consumer cascade, IFS-free parse, changelog guards ([`6b3bbbd`](https://github.com/jwitmann/operator-memory/commit/6b3bbbdc8aa0b098fa958fed932a1baf084ff86d))

### Documentation

- hyphen names are the cross-host convention now ([`f0675c8`](https://github.com/jwitmann/operator-memory/commit/f0675c81131da696203d6d505659b42f7ae8d418))

### Other

- share one preamble fingerprint per assemble ([`00e4e23`](https://github.com/jwitmann/operator-memory/commit/00e4e23b2c03178fc6a9f240eb4c9b8447903a80))
- consolidate per-session service caches into one record ([`d91e901`](https://github.com/jwitmann/operator-memory/commit/d91e9017e2a86930da3e87ddec1c74ebd5b60b1b))
- rename scope to @jwitmann, repoint repo URLs ([`fc3b690`](https://github.com/jwitmann/operator-memory/commit/fc3b69035f1711abbef490eadf6f79eaf87ed561))
- port change-detected release flow ([`f2a0d46`](https://github.com/jwitmann/operator-memory/commit/f2a0d46bcdd878e1b00fdd8061e4282dac51cfc2))

## [v0.3.0] - 2026-11-04

### Other

- Remove redundant repair commands (#63) ([`c535a55`](https://github.com/jwitmann/operator-memory/commit/c535a558e16612ac82040360b00bb4a87ba108ee))
- publish coordinated package batch (#66) ([`1c1d653`](https://github.com/jwitmann/operator-memory/commit/1c1d653bc25539fc084827480bc377e5f96fb578))

## [v0.2.1] - 2026-10-02

### Fixes

- identify helper package in recovery instructions (#39) ([`c68960d`](https://github.com/jwitmann/operator-memory/commit/c68960d1b444898b228f0e18fd12ae4645d6405c))

### Other

- deepseek@v0.2.1 ([`8bf22ae`](https://github.com/jwitmann/operator-memory/commit/8bf22ae74ec05ab5cf6541e9af630e2b0cfce568))

## [v0.2.0] - 2026-10-02

### Other

- simplify setup flows (#38) ([`08cee8b`](https://github.com/jwitmann/operator-memory/commit/08cee8b7e71801a5795b442d32730524e4557385))
- deepseek@v0.2.0 ([`4368d1c`](https://github.com/jwitmann/operator-memory/commit/4368d1c2023eb58a6d5bb8fb81e24914029312ff))

## [v0.1.2] - 2026-10-01

### Fixes

- mark runtime peers optional to silence pnpm profile-install warnings (#37) ([`12ea411`](https://github.com/jwitmann/operator-memory/commit/12ea411ba3f8d0e3da0f6b60e6cb8384f491c4f7))

### Other

- deepseek@v0.1.2 ([`1381e3c`](https://github.com/jwitmann/operator-memory/commit/1381e3c699474de3e3defd48828c20097452f597))

## [v0.1.1] - 2026-10-01

Initial tracked release line.
