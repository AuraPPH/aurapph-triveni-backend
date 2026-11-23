# TRIVENI Backend Implementation Decisions

Where the design dossier (Parts V, VI, VII) leaves an implementation detail open to interpretation, this project chooses the **more conservative** (wider-interval, more-GREY, stricter-gate) option and documents it here.

## 1. Parametric Small-Cluster Quantile Scaling (Part VII §3)
- **Rule**: Empirical conformal order statistic iff $\lceil (1 - \alpha')(L + 1) \rceil \le L$ (the only branch with `guarantee = true`). Otherwise, for $L \ge 3$, `PARAMETRIC` with `guarantee = false` and multiplier $m = t_{1 - \alpha'/2,\, L-1}\sqrt{1 + 1/L}$ applied to the cluster-level standardized residuals.
- **Ambiguity**: How $m$ combines with the stored cluster-level standardized residual vector $|z_1|, \dots, |z_L|$ when the bundle stores unsigned magnitudes rather than signed residuals.
- **Conservative choice**: Compute cluster-level residual scale as $s_z = \max\!\left(1.0,\; \sqrt{\frac{1}{L - 1}\sum_{c=1}^{L} z_c^2}\right)$, and set $q = m \cdot s_z$.
  - Dividing by $L - 1$ (instead of $L$) is conservative for small $L$.
  - Flooring at $1.0$ prevents a lucky small-$L$ calibration draw from shrinking the multiplier below the nominal unit-variance Student-$t$ predictive bound, while still expanding whenever between-cluster variance $\tau$ inflates cluster standardized residuals above $1$.
  - Floating-point safeguard: rank is computed as `Math.ceil((1 - alphaPrime) * (L + 1) - 1e-12)` so exact boundary values (e.g., $L = 9$ at $\alpha' = 0.10$ where $0.9 \times 10 = 9.0$) are not bumped to $10$ by IEEE-754 representation noise, while $L = 8$ ($0.9 \times 9 = 8.1$) strictly remains $9 > 8$ (`PARAMETRIC`).

## 2. Saturated Pad Treatment and Floor Guarantee (Part VII §1, §4)
- **Rule**: `saturationFlag = nurse OR optics`; any `AMBIGUOUS` flag from either nurse or optics is treated as `CENSORED_FLOOR` (`[floorMl, Infinity)`), never a finite upper bound.
- **Conservative choices**:
  - Offline floors are computed per `(archetype × f-stratum)` as the 10th percentile of retained blood volume ($V_{\text{blood}} = V_{\text{fluid}} \cdot f_{\text{poured}}$) across saturation trials using the conservative lower order statistic (`Math.floor(0.10 * (n - 1))` linear interpolation on sorted values, bounded below by the minimum observed retained blood volume).
  - Never multiply any floor or volume by a blood fraction at runtime.
  - Floor pads always carry `guarantee = false` and label `FLOOR` (the 10th-percentile empirical capacity floor is not a split-conformal coverage guarantee).
  - Even on a saturated pad, an unknown/unsupported stratum ($L < 3$ or fewer than 15 bench pads) or failed capture still yields `GREY`, never a nearest-stratum floor substitute.

## 3. Non-Negative Constrained GLS for Shadow Fused Mode (Part VII §7)
- **Rule**: Fused mode (shadow-only unless unlocked per `fuse_ok` stratum) uses GLS with a single shared-bias correlation term $\rho_{AM}$ (default `0.5` when not estimable). Diagonal fusion is removed.
- **Ambiguity**: Unconstrained 2×2 GLS produces a negative weight on the noisier arm whenever $\rho_{AM} > \min(s_A, s_M) / \max(s_A, s_M)$ (for example, $s_A = 0.30, s_M = 0.10, \rho_{AM} = 0.50 \implies w_A < 0$). A negative weight on $\mu_A$ would extrapolate outside $[\mu_A, \ell_M]$ and violate area monotonicity ("larger area never lowers lo/hi").
- **Conservative choice**: Use non-negative convex GLS weights $w_A = \mathrm{clamp}(w_A^*, 0, 1)$, $w_M = 1 - w_A$, where $w_A^* = \frac{s_M^2 - \rho_{AM} s_A s_M}{s_A^2 + s_M^2 - 2\rho_{AM} s_A s_M}$, and $s_{\text{fused}}^2 = w_A^2 s_A^2 + w_M^2 s_M^2 + 2 w_A w_M \rho_{AM} s_A s_M$.
  - This strictly preserves $s_{\text{fused}} \le \min(s_A, s_M)$, guarantees $\partial \hat{\ell}/\partial \ln a \ge 0$, avoids extrapolation, and yields a strictly more conservative (never narrower-than-min-arm) variance when clamped.

## 4. Bound Mode Upper-Bound Cap When Mass Disagrees Below Area LB (Part VII §7)
- **Rule**: Bound mode caps UB only (`UB = min(UB_area, UB_mass)`), never touches LB.
- **Edge case**: Under severe dry-mass drift or dilution, `UB_mass` could fall below `LB_area`.
- **Choice**: Clamp `hiMl = Math.max(loArea, Math.min(hiArea, ubMass))` and record `boundDisagreement = ubMass < loArea` in the shadow log. This preserves the invariant `lo <= hi` without silently discarding a genuine upper-bound violation during offline S7 testing.

## 5. Session Aggregation: GREY Pads, Mixed-Archetype `q_Σ`, and Monotone Subset Closure (Part VII §4, §8)
- **GREY pads and sums**: Per Part VII §4 and §8, GREY/unsupported pads are strictly excluded from numeric sums (so adding a GREY pad changes no computed `lbMl`, `ubMl`, or `vHatMl`) and force `coverage = 'INCOMPLETE'`. Separately, `displayFiniteUbAllowed` is `false` whenever `coverage !== 'COMPLETE'` or any floor pad is present, ensuring a finite UB is never presented as a complete session total when any pad is GREY or unsupported.
- **Mixed-archetype `q_Σ`**: When a VC-eligible session mixes multiple archetypes with different calibrated $q_{\Sigma,\text{arch}}$, take $q_\Sigma = \max_{\text{arch}} q_{\Sigma,\text{arch}}$ (weakest-link, widest interval).
- **Monotonicity under adding an assessed pad + permutation invariance**:
  - In Bonferroni ($\alpha/K$ widens as $K$ grows) or across regime transitions ($K=1 \to K=2$ VC, or adding a very small noisy pad), raw `LB` or `UB` can theoretically dip slightly below a proper subset's bound.
  - Because blood volume is strictly additive and non-negative ($V_S \ge V_T$ for $T \subseteq S$), taking the permutation-invariant subset-monotone closure `lb = max_{T ⊆ S} lb_raw(T)` and `ub = max_{T ⊆ S} ub_raw(T)` (evaluated over non-empty subsets for $K \le 10$, or prefix-sorted single-pad/greedy deletions for $K > 10$) preserves **exact** permutation invariance, guarantees `adding an assessed pad never lowers LB or UB`, preserves `lo <= hi`, and leaves standard multi-pad sessions (and all golden vectors) identical to the raw closed form.
- **Low-cluster rule ($L = 3\text{–}5$)**:
  - When a session has supported pads whose minimum cluster count is $3 \le L \le 5$ and VC is **not** eligible (either $L < 5$, or $\tau_{UB}$ / $q_\Sigma$ is absent, or VC empirical coverage CP 95% lower bound is $< 0.80$), and no floor pad forces an unbounded floor regime, `sessionInterval = null`, `coverage = hasGrey ? 'INCOMPLETE' : 'INCOMPLETE_SESSION_CALIBRATION'`, and `lowClusterDisplay` carries the per-pad `PARAMETRIC` ranges, the LB-only line `"approx. at least ~<LB> mL assessed"` (only when every counted pad is supported), the unassessed pad count, and `"UB not claimed: weigh pads."`.

## 6. Calibration Pipeline Variance Components & `τ_UB` (Part VII §6)
- **Random-intercept fit**: Exact 1D Restricted Maximum Likelihood (REML) optimization over $\lambda = \tau^2 / \sigma^2 \ge 0$ using Sherman–Morrison block-diagonal inversion for the cluster random-intercept model $\ln V \sim \alpha_g + \beta_g \ln a + \delta_f + (1 \mid \text{cluster})$.
- **`τ_UB`**: Computed via REML profile-likelihood 95% upper bound (one-sided $\chi^2_{1, 0.90} = 2.7055$ drop in $2 \ell_{\text{REML}}$) with exact $\chi^2$ fallback $\hat{\tau}\sqrt{(L - 1)/\chi^2_{0.05,\, L-1}}$, taking the more conservative (larger) value when $\hat{\tau} > 0$, and using the profile-likelihood upper bound even when $\hat{\tau} = 0$ (so $\tau_{UB} > 0$ even if the point estimate hits the boundary at zero).
- **Cluster-level LOCO score aggregation**: Each held-out cluster contributes one exchangeable cluster-level standardized residual per stratum (deterministic canonical pad selection within the cluster, preserving exact split-conformal exchangeability) so empirical coverage tracks nominal $1 - \alpha$ without pseudo-replication.

## 7. Resonance Mass Shadow DSP Gates & Split-Half Rejection (Part VII §7)
- **Timestamp handling**: Sampling is never assumed uniform. Linear resampling is used **only** for the Hann-windowed zero-padded FFT peak initializer; Levenberg–Marquardt fits $A e^{-\zeta \omega t}\cos(2\pi f t + \phi) + c$ directly on the raw timestamps after dropping the first `0.5 s` transient.
- **Autocorrelation inflation**: $\rho_1$ is clamped to $[0, 0.98]$ (negative $\rho_1$ does not deflate $\sigma_f$; conservative).
- **Disagreement rejection**: If the independent split-half frequency estimates $f_1, f_2$ disagree by more than the bundle limit (`maxSplitHalfRelDrift`, default `0.015`, or `|f_1 - f_2| > maxSplitHalfDisagreementHz`), the entire reading is rejected (`MassObs = null`, zero partial credit).
- **Shadow-only lock**: `MassUnlockConfig.unlocked` defaults to `false` and cannot be activated without a validated `MassUnlockEvidence` object proving $\ge 60$ bench pads with $0$ UB violations (one-sided 95% Clopper–Pearson upper bound $\le 5\%$) AND held-out cluster coverage validation (for bound mode), plus per-stratum dilution validation at $f \in \{0.6, 0.8, 1.0\}$ (for fused mode).

## 8. Rollback Guard & Bundle Signing (Part VII §2)
- **Signing**: ECDSA P-256 (`SHA-256`) over canonical sorted-key UTF-8 JSON bytes via WebCrypto (`crypto.subtle`), mirroring Android 9 JCA `SHA256withECDSA`. Ed25519 is not used.
- **Rollback guard**: `BundleLoader` refuses any bundle whose `bundle_serial` is strictly less than the highest `bundle_serial` ever verified by that loader.
