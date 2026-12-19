# Contributing to AuraPPH

AuraPPH is an open, unfinished student research prototype estimating postpartum
haemorrhage (PPH) blood loss offline, for low-resource settings. Real
contributors are welcome — code, tests, docs, translations, design, validation.

## Non-negotiable safety rules
- **Not a certified medical device.** Never add clinical claims, accuracy
  numbers, or "safe" states. There is deliberately no safe state:
  BLUE / AMBER / RED / DARK RED only.
- **Pad-free validation only.** No real pad photos, no patient data, no
  real-pad testing until the method is properly built and approved.
  Use synthetic/demo data only.
- **Offline by architecture.** No servers, no analytics, no INTERNET
  permission, no uploading photos. Photos are processed in memory and deleted.
- **Honesty rule.** Placeholders labelled as placeholders. No results before
  bench validation measures them (gravimetric weighing = primary ground truth).
- Deterministic clinical rules. No LLM in the estimation path.

## How to contribute
1. Pick a `good first issue` or open an issue describing your idea.
2. Fork, branch, make one focused change.
3. Run the repo's lint/build/tests (see README) before opening a PR.
4. In the PR, state what you changed and how you verified it.

## Good areas
Accessibility, Hindi/regional translations, test coverage, docs,
capture-quality gates, calibration-table tooling (synthetic data only),
UI clarity for nurses/ASHA workers.

By contributing you agree your work is licensed under the repo's license.
