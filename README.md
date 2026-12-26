# AuraPPH TRIVENI Backend

**English** · [हिन्दी](README.hi.md)

TRIVENI is the estimation engine behind AuraPPH, an open, unfinished student
research prototype for estimating postpartum haemorrhage (PPH) blood loss
offline, for low-resource settings. This repo contains the TypeScript engine,
its calibration pipeline, signed calibration bundles, and a headless
verification harness, plus a small Vite front end used to inspect it.

> **Not a certified medical device.** This is research software. It makes no
> clinical claims and has no "safe" state.

## Validation status — read this first

- **Pad-free, synthetic validation only.** Everything in this repo is checked
  against synthetic/demo data generated in code. There has been no real-pad
  testing and no patient data, and none should be added until the method is
  properly built and approved.
- **Honesty labels stay.** Placeholder and synthetic values are labelled as
  such; harness numbers describe the synthetic scenarios, not clinical
  accuracy.
- **GREY means "cannot assess" — never a guess.** Unsupported strata or failed
  capture yield `GREY` and are excluded from numeric sums rather than being
  substituted with a nearest-stratum estimate.
  Each reason is explained in plain language in
  [docs/grey-reasons.md](docs/grey-reasons.md).
- **Camera / resonance mass is shadow-only.** The mass arm logs in shadow mode
  and cannot affect the reported interval until its unlock evidence exists
  (see [DECISIONS.md](DECISIONS.md) §7).

## Contributors wanted

TRIVENI needs developers who care about offline health-tech, TypeScript, testing, accessibility, and honest validation. Good first contributions include property tests, calibration documentation with synthetic examples, Hindi/regional wording, accessibility fixes, and capture-quality gates.

Start here:
- [Good first issues](https://github.com/AuraPPH/aurapph-triveni-backend/labels/good%20first%20issue)
- [Mobile app issues](https://github.com/AuraPPH/aurapph-mobile/labels/good%20first%20issue)
- [Website issues](https://github.com/AuraPPH/aurapph/labels/good%20first%20issue)
- [Contributing guide](CONTRIBUTING.md)

Comment on an issue to claim it. Maintainers aim to respond within 48 hours.

## Running it

Requires Node.js (developed on Node 22+) and npm.

```sh
npm install
```

Run the full verification harness (golden vectors, property tests, a synthetic
calibration round-trip, and scenarios S1–S8). The argument is sessions per
scenario; values below 2000 are raised to 2000 internally, so `200` and the
default run the same suite:

```sh
npx tsx src/harness/cli.ts        # default: 2000 sessions/scenario
npx tsx src/harness/cli.ts 200    # same suite (floored to 2000)
npx tsx src/harness/cli.ts --help # print usage and exit codes, without running the suite
npm test                          # alias for the 200-session invocation
npm run test:unit                 # unit tests in tests/ (node:test via tsx)
```

The harness exits non-zero if any check fails. Unknown flags and extra
arguments print the usage text to stderr and exit with code 2. On a typical
laptop it takes roughly ten seconds.

Type-check and build the inspection front end:

```sh
npm run lint    # tsc --noEmit
npm run build   # vite build
npm run dev     # vite dev server on port 3000
```

## Repo layout

| Path | What it is |
| --- | --- |
| `src/engine/` | Core estimation engine: amount engine, clinical strata, exact statistics (`stats.ts`), seeded RNG (`rng.ts`), quantile logic, shared types |
| `src/calibration/` | Calibration pipeline and the synthetic bench that feeds it |
| `src/bundle/` | Signed calibration bundles: canonical JSON, ECDSA P-256 signing/verification, rollback-guarded loader |
| `src/resonance/` | Resonance-mass DSP and shadow-mode logging (shadow-only, see above) |
| `src/harness/` | Headless verification suite: CLI, golden vectors, property tests, scenarios S1–S8 |
| `src/App.tsx`, `src/main.tsx` | Vite inspection UI |
| `tests/` | Unit tests (`node:test`, run via `tsx`) |

## Design decisions

Ambiguities in the design dossier are resolved conservatively (wider
intervals, more GREY, stricter gates) and documented in
[DECISIONS.md](DECISIONS.md). Read it before changing engine behaviour.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) — including the non-negotiable safety
rules (no clinical claims, pad-free synthetic validation only, offline by
architecture) — and the repo's `good first issue` label for starter tasks.
