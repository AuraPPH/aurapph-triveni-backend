# Why a pad is GREY

GREY means **cannot assess**. The engine did not have what it needs to give a blood-volume range for that pad, so it gives none. A GREY pad says nothing about how much blood was lost.

This page explains each `GreyReason` in plain words, for people who write code, translate, design screens or review changes. The values are defined in [`src/engine/types.ts`](../src/engine/types.ts) and set in [`src/engine/amountEngine.ts`](../src/engine/amountEngine.ts).

This project is a student research prototype, not a medical device. Nothing on this page is advice about care.

## The reasons

| Value | In plain words | What triggers it | Never do this |
|---|---|---|---|
| `BUNDLE_VERIFICATION_FAILED` | The calibration file is missing or did not pass its checks, so no pad can be assessed. | The engine was created without a verified bundle. The loader refuses a bundle when any of its checks fails: signature, content hash, schema, minimum app version, rollback or sanity. | Skip a check, or keep a built-in table as a fallback. |
| `CAPTURE_FAILED` | The photo, the reference card or a quality check failed. | `captureFailed` is true on the pad. | Reuse an earlier photo, or read an area from the failed one. |
| `UNKNOWN_STRATUM` | The calibration file has no entry for this kind of pad and stain. | No stratum matches the pad's archetype, penetration class and blood-fraction group together. | Use the entry that looks closest. |
| `UNSUPPORTED_STRATUM` | An entry exists, but there is too little bench data behind it. | Fewer than 3 clusters or fewer than 15 bench pads. Two other cases use the same value: the miscoverage level (`alphaPrime`) is not between 0 and 1, or no valid quantile can be computed. | Lower the limits, or borrow data from another stratum. |
| `INVALID_BUNDLE_PARAMS` | The numbers do not work. No finite, ordered range can come out of them. | A stratum parameter is missing, not finite or out of range (for example `betaG`, `sTab` or `floorMl` at or below 0). Also set when the calculation ends in a range that is infinite, zero or reversed, which extreme but finite inputs can cause. | Clamp the number, or put in a default to get a range. |
| `AREA_GATE_FAILED` | The stain area, or its uncertainty, is missing or not usable. | `areaCm2` or `sigmaLogArea` is null, not finite, or at or below 0. Only for pads that are not saturated. | Fill in a typical area or a default uncertainty. |

## Which reason wins

A pad gets one reason, the first that applies. The engine checks in this order:

1. No verified bundle: `BUNDLE_VERIFICATION_FAILED`
2. Failed capture: `CAPTURE_FAILED`
3. Invalid miscoverage level: `UNSUPPORTED_STRATUM`
4. No matching stratum: `UNKNOWN_STRATUM`
5. Too few clusters or bench pads: `UNSUPPORTED_STRATUM`
6. Bad stratum parameters: `INVALID_BUNDLE_PARAMS`
7. Area or its uncertainty not usable: `AREA_GATE_FAILED`
8. No valid quantile: `UNSUPPORTED_STRATUM`
9. Result not finite or not ordered: `INVALID_BUNDLE_PARAMS`

A pad marked saturated, or whose saturation is unclear, leaves this list after step 6. It gets a lower limit with no upper limit (`CENSORED_FLOOR`), which is a different status from GREY.

## What GREY does to a session

- **It is left out of the sums.** A GREY pad adds nothing to the lower bound, the upper bound or the estimate. It is not counted as zero blood. It is not counted at all.
- **It marks the session incomplete.** `coverage` becomes `INCOMPLETE`, `greyPadCount` goes up, and a finite upper bound is not shown as the session total.
- **It is never replaced.** Not by a guess, an average, the last good value or a nearby stratum.
- **It is not a step on the severity ladder.** GREY sits beside BLUE, AMBER, RED and DARK RED. It does not mean "low", "fine" or "safe". This project has no safe state.

## Wording for screens and translations

| Say | Do not say |
|---|---|
| Cannot assess | No bleeding, normal, safe |
| Not included in the total | Counted as 0 mL |
| The photo check failed | Error (with no reason) |
| Not enough calibration data for this pad type | Low confidence estimate |

Keep the value itself, such as `AREA_GATE_FAILED`, unchanged in every language. The Hindi README uses "आकलन नहीं किया जा सकता" for "cannot assess".

## If you add a reason

1. Add the value to `GreyReason` in `src/engine/types.ts`.
2. Set it through `makeGreyPad` in `src/engine/amountEngine.ts`, so every numeric field stays `null`.
3. Add a row to the table above, and its place in the order.
4. Add a test that triggers it.
