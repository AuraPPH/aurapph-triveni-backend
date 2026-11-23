/**
 * Offline Calibration Pipeline (Part VII §6).
 *
 * Implements:
 * 1. Gravimetric truth computation: V_blood = ((wet - dry) / density) * pouredBloodFraction.
 * 2. Exact 1D REML mixed-effects fit per archetype:
 *      ln V ~ alpha_{arch,pen} + beta_{arch,pen} * ln(a) + delta_f + (1 | cluster)
 *    using Sherman-Morrison O(N) block-diagonal inversion over clusters.
 * 3. tau_UB via REML profile-likelihood 95% upper bound with exact chi-square fallback.
 * 4. Heteroscedastic s_tab(g, f) from bias-corrected log-squared-residual regression.
 * 5. Fixed-effect coefficient covariance -> s_param(g).
 * 6. Leave-One-Cluster-Out (LOCO) standardized residuals -> sorted cluster score vector.
 * 7. Separate LOCO multi-pad session scores -> q_Sigma + empirical coverage + 95% CP lower bound.
 * 8. Saturation trials -> offline per-(archetype x f-stratum) 10th-percentile blood-volume floors.
 * 9. Stratum promotion gate: >= 3 clusters AND >= 15 pads (below that omitted => GREY/UNSUPPORTED_STRATUM).
 * 10. Canonical JSON + SHA-256 + ECDSA P-256 signing => Bundle v2 accepted by BundleLoader.
 */

import { signCalibrationBundle } from '../bundle/crypto';
import type {
  ArchetypeSessionParams,
  CalibrationBundleContent,
  ClusterInventoryEntry,
  StratumParams,
} from '../bundle/types';
import { computeClusterQuantile } from '../engine/quantile';
import {
  chiSquareQuantile,
  clopperPearsonLowerBound,
  percentile,
} from '../engine/stats';
import {
  makeStratumKey,
  type BloodFractionStratum,
  type PenetrationClass,
} from '../engine/types';
import type {
  BenchPadRecord,
  CalibrationPipelineInput,
  CalibrationPipelineResult,
  RejectedStratumInfo,
} from './types';

interface SymmetricInvertResult {
  readonly inv: number[][];
  readonly logDet: number;
}

/** Cholesky decomposition of symmetric positive-definite p x p matrix (with tiny ridge fallback). */
function choleskyInvertAndLogDet(M: number[][]): SymmetricInvertResult {
  const p = M.length;
  let ridge = 0;
  for (let attempt = 0; attempt < 6; attempt++) {
    const L = Array.from({ length: p }, () => new Array<number>(p).fill(0));
    let ok = true;
    for (let i = 0; i < p; i++) {
      for (let j = 0; j <= i; j++) {
        let sum = M[i][j] + (i === j ? ridge : 0);
        for (let k = 0; k < j; k++) sum -= L[i][k] * L[j][k];
        if (i === j) {
          if (!(sum > 1e-15)) {
            ok = false;
            break;
          }
          L[i][j] = Math.sqrt(sum);
        } else {
          L[i][j] = sum / L[j][j];
        }
      }
      if (!ok) break;
    }
    if (ok) {
      let logDet = 0;
      for (let i = 0; i < p; i++) logDet += 2 * Math.log(L[i][i]);
      // Invert L -> L_inv
      const Linv = Array.from({ length: p }, () => new Array<number>(p).fill(0));
      for (let i = 0; i < p; i++) {
        Linv[i][i] = 1 / L[i][i];
        for (let j = 0; j < i; j++) {
          let sum = 0;
          for (let k = j; k < i; k++) sum -= L[i][k] * Linv[k][j];
          Linv[i][j] = sum / L[i][i];
        }
      }
      // inv = Linv^T * Linv
      const inv = Array.from({ length: p }, () => new Array<number>(p).fill(0));
      for (let i = 0; i < p; i++) {
        for (let j = i; j < p; j++) {
          let sum = 0;
          for (let k = j; k < p; k++) sum += Linv[k][i] * Linv[k][j];
          inv[i][j] = sum;
          inv[j][i] = sum;
        }
      }
      return { inv, logDet };
    }
    ridge = ridge === 0 ? 1e-8 : ridge * 10;
  }
  throw new Error('Failed Cholesky decomposition in REML normal equations');
}

interface EncodedPadRow {
  readonly record: BenchPadRecord;
  readonly ellBlood: number;
  readonly lnArea: number;
  readonly clusterIndex: number;
  readonly x: number[];
}

interface DesignEncoding {
  readonly penLevels: readonly PenetrationClass[];
  readonly fLevels: readonly BloodFractionStratum[];
  readonly paramCount: number;
  encode(pen: PenetrationClass, f: BloodFractionStratum, lnArea: number): number[];
  extractStratumCoeffs(
    beta: readonly number[],
    pen: PenetrationClass,
    f: BloodFractionStratum,
  ): { readonly alphaG: number; readonly betaG: number; readonly deltaF: number };
}

function buildDesignEncoding(records: readonly BenchPadRecord[]): DesignEncoding {
  const penOrder: PenetrationClass[] = ['SHALLOW', 'PARTIAL', 'THROUGH'];
  const fOrder: BloodFractionStratum[] = ['HIGH', 'MID', 'LOW'];
  const presentPen = penOrder.filter((p) => records.some((r) => r.penetrationClass === p));
  const presentF = fOrder.filter((f) => records.some((r) => r.fStratum === f));

  // Columns: for each present pen: [alpha_{pen}, beta_{pen} * lnArea]
  // Plus for each present f after reference fLevels[0]: [delta_f]
  const pPen = presentPen.length;
  const pF = Math.max(0, presentF.length - 1);
  const paramCount = 2 * pPen + pF;

  const encode = (pen: PenetrationClass, f: BloodFractionStratum, lnArea: number): number[] => {
    const row = new Array<number>(paramCount).fill(0);
    const pi = presentPen.indexOf(pen);
    if (pi >= 0) {
      row[2 * pi] = 1;
      row[2 * pi + 1] = lnArea;
    }
    const fi = presentF.indexOf(f);
    if (fi >= 1) {
      row[2 * pPen + (fi - 1)] = 1;
    }
    return row;
  };

  const extractStratumCoeffs = (
    beta: readonly number[],
    pen: PenetrationClass,
    f: BloodFractionStratum,
  ) => {
    const pi = presentPen.indexOf(pen);
    const fi = presentF.indexOf(f);
    const alphaG = pi >= 0 ? beta[2 * pi] : 0;
    const betaG = pi >= 0 ? Math.max(1e-4, beta[2 * pi + 1]) : 1;
    const deltaF = fi >= 1 ? beta[2 * pPen + (fi - 1)] : 0;
    return { alphaG, betaG, deltaF };
  };

  return {
    penLevels: presentPen,
    fLevels: presentF,
    paramCount,
    encode,
    extractStratumCoeffs,
  };
}

interface RemlEval {
  readonly lambda: number;
  readonly neg2LogLik: number;
  readonly sigmaSq: number;
  readonly tauSq: number;
  readonly beta: number[];
  readonly covBeta: number[][];
  readonly blupU: number[];
}

/**
 * Evaluate exact profiled REML negative 2*log-likelihood at variance ratio lambda = tau^2 / sigma^2
 * for a random-intercept model (1 | cluster) using O(N) Sherman-Morrison block inversion.
 */
function evaluateRemlAtLambda(
  rows: readonly EncodedPadRow[],
  clusterGroups: readonly (readonly number[])[],
  p: number,
  lambda: number,
): RemlEval {
  const N = rows.length;
  const xtvx = Array.from({ length: p }, () => new Array<number>(p).fill(0));
  const xtvy = new Array<number>(p).fill(0);
  let logDetV = 0;

  // Compute X^T V^-1 X and X^T V^-1 y block-by-block
  for (let c = 0; c < clusterGroups.length; c++) {
    const idxs = clusterGroups[c];
    const nc = idxs.length;
    if (nc === 0) continue;
    const scale = lambda / (1 + nc * lambda);
    logDetV += Math.log(1 + nc * lambda);

    const sumX = new Array<number>(p).fill(0);
    let sumY = 0;
    for (let k = 0; k < nc; k++) {
      const r = rows[idxs[k]];
      sumY += r.ellBlood;
      for (let j = 0; j < p; j++) {
        sumX[j] += r.x[j];
        xtvy[j] += r.x[j] * r.ellBlood;
        for (let m = j; m < p; m++) {
          xtvx[j][m] += r.x[j] * r.x[m];
        }
      }
    }
    for (let j = 0; j < p; j++) {
      xtvy[j] -= scale * sumX[j] * sumY;
      for (let m = j; m < p; m++) {
        xtvx[j][m] -= scale * sumX[j] * sumX[m];
      }
    }
  }
  for (let j = 0; j < p; j++) {
    for (let m = 0; m < j; m++) {
      xtvx[j][m] = xtvx[m][j];
    }
  }

  // Tiny ridge for numerical stability when a design subset is near-collinear
  for (let j = 0; j < p; j++) {
    xtvx[j][j] += 1e-10;
  }

  const { inv: xtvxInv, logDet: logDetXtVX } = choleskyInvertAndLogDet(xtvx);
  const beta = new Array<number>(p).fill(0);
  for (let j = 0; j < p; j++) {
    let s = 0;
    for (let m = 0; m < p; m++) s += xtvxInv[j][m] * xtvy[m];
    beta[j] = s;
  }

  // Quadratic form r^T V^-1 r and cluster BLUPs u_c
  let quad = 0;
  const blupU = new Array<number>(clusterGroups.length).fill(0);
  for (let c = 0; c < clusterGroups.length; c++) {
    const idxs = clusterGroups[c];
    const nc = idxs.length;
    if (nc === 0) continue;
    const scale = lambda / (1 + nc * lambda);
    let sumR = 0;
    let sumRSq = 0;
    for (let k = 0; k < nc; k++) {
      const r = rows[idxs[k]];
      let pred = 0;
      for (let j = 0; j < p; j++) pred += r.x[j] * beta[j];
      const resid = r.ellBlood - pred;
      sumR += resid;
      sumRSq += resid * resid;
    }
    quad += sumRSq - scale * sumR * sumR;
    blupU[c] = scale * sumR;
  }

  const dfReml = Math.max(1, N - p);
  const sigmaSq = Math.max(1e-12, quad / dfReml);
  const tauSq = lambda * sigmaSq;
  const neg2LogLik = dfReml * Math.log(sigmaSq) + logDetV + logDetXtVX;

  const covBeta = xtvxInv.map((row) => row.map((v) => v * sigmaSq));

  return {
    lambda,
    neg2LogLik,
    sigmaSq,
    tauSq,
    beta,
    covBeta,
    blupU,
  };
}

/** Optimize 1D REML over lambda = tau^2 / sigma^2 >= 0 via log-grid + golden-section search. */
function fitRemlMixedModel(
  rows: readonly EncodedPadRow[],
  clusterGroups: readonly (readonly number[])[],
  p: number,
): RemlEval {
  const evalFn = (lam: number) => evaluateRemlAtLambda(rows, clusterGroups, p, lam);

  // Coarse grid over lambda = 0 and log-spaced [1e-5, 25]
  const grid: number[] = [0];
  for (let i = 0; i <= 40; i++) {
    grid.push(Math.pow(10, -5 + (6.4 * i) / 40));
  }

  let bestIdx = 0;
  let bestEval = evalFn(grid[0]);
  for (let i = 1; i < grid.length; i++) {
    const ev = evalFn(grid[i]);
    if (ev.neg2LogLik < bestEval.neg2LogLik) {
      bestEval = ev;
      bestIdx = i;
    }
  }

  // Refine bracket around bestIdx via golden-section search
  let a = bestIdx > 0 ? grid[bestIdx - 1] : 0;
  let b = bestIdx < grid.length - 1 ? grid[bestIdx + 1] : grid[grid.length - 1];
  const phi = (Math.sqrt(5) - 1) / 2;
  let c = b - phi * (b - a);
  let d = a + phi * (b - a);
  let fc = evalFn(c);
  let fd = evalFn(d);

  for (let iter = 0; iter < 50; iter++) {
    if (b - a < 1e-9 * Math.max(1, a)) break;
    if (fc.neg2LogLik < fd.neg2LogLik) {
      b = d;
      d = c;
      fd = fc;
      c = b - phi * (b - a);
      fc = evalFn(c);
    } else {
      a = c;
      c = d;
      fc = fd;
      d = a + phi * (b - a);
      fd = evalFn(d);
    }
  }

  const midEval = evalFn(0.5 * (a + b));
  let finalBest = bestEval;
  for (const cand of [fc, fd, midEval]) {
    if (cand.neg2LogLik < finalBest.neg2LogLik) {
      finalBest = cand;
    }
  }
  return finalBest;
}

/**
 * Compute profile-likelihood 95% upper bound on tau (one-sided chi^2_{1, 0.90} = 2.705543)
 * with exact chi-square fallback: tau_hat * sqrt((L - 1) / chi^2_{0.05, L - 1}).
 */
function computeTauUpperBound(
  rows: readonly EncodedPadRow[],
  clusterGroups: readonly (readonly number[])[],
  p: number,
  opt: RemlEval,
  clusterCountL: number,
): {
  readonly tauUBProfile: number | null;
  readonly tauUBChi2: number | null;
  readonly tauUBChosen: number | null;
  readonly method: 'PROFILE_LIKELIHOOD' | 'CHI_SQUARE_95';
} {
  if (clusterCountL < 2) {
    return {
      tauUBProfile: null,
      tauUBChi2: null,
      tauUBChosen: null,
      method: 'CHI_SQUARE_95',
    };
  }

  const tauHat = Math.sqrt(opt.tauSq);
  // Chi-square 95% upper bound fallback: tau_hat * sqrt((L - 1) / chi^2_{0.05, L - 1})
  const chi2Lower = chiSquareQuantile(0.05, clusterCountL - 1);
  const tauUBChi2 = tauHat > 0 ? tauHat * Math.sqrt((clusterCountL - 1) / chi2Lower) : null;

  // Profile-likelihood 95% one-sided upper bound on lambda (2 * delta_ll = 2.705543454)
  const targetNeg2LL = opt.neg2LogLik + 2.705543454095414;
  let loLam = opt.lambda;
  let hiLam = Math.max(opt.lambda * 2, 0.05);
  let bracketed = false;
  for (let step = 0; step < 30; step++) {
    const ev = evaluateRemlAtLambda(rows, clusterGroups, p, hiLam);
    if (ev.neg2LogLik >= targetNeg2LL) {
      bracketed = true;
      break;
    }
    hiLam *= 2;
    if (hiLam > 1e5) break;
  }

  let tauUBProfile: number | null = null;
  if (bracketed) {
    for (let iter = 0; iter < 50; iter++) {
      const midLam = 0.5 * (loLam + hiLam);
      const ev = evaluateRemlAtLambda(rows, clusterGroups, p, midLam);
      if (ev.neg2LogLik < targetNeg2LL) {
        loLam = midLam;
      } else {
        hiLam = midLam;
      }
      if (hiLam - loLam < 1e-8 * Math.max(1, loLam)) break;
    }
    const ubEval = evaluateRemlAtLambda(rows, clusterGroups, p, hiLam);
    tauUBProfile = Math.sqrt(ubEval.tauSq);
  }

  // Choose conservative (larger) valid upper bound; profile-likelihood primary, chi-square fallback
  if (tauUBProfile !== null && tauUBChi2 !== null) {
    if (tauUBProfile >= tauUBChi2) {
      return {
        tauUBProfile,
        tauUBChi2,
        tauUBChosen: tauUBProfile,
        method: 'PROFILE_LIKELIHOOD',
      };
    }
    return {
      tauUBProfile,
      tauUBChi2,
      tauUBChosen: tauUBChi2,
      method: 'CHI_SQUARE_95',
    };
  }
  if (tauUBProfile !== null) {
    return {
      tauUBProfile,
      tauUBChi2,
      tauUBChosen: tauUBProfile,
      method: 'PROFILE_LIKELIHOOD',
    };
  }
  return {
    tauUBProfile: null,
    tauUBChi2,
    tauUBChosen: tauUBChi2 ?? Math.max(0.05, tauHat),
    method: 'CHI_SQUARE_95',
  };
}

function computeGravimetricBloodMl(rec: BenchPadRecord): number {
  const fluidMl = (rec.wetMassGrams - rec.dryMassGrams) / rec.fluidDensityGPerMl;
  return fluidMl * rec.pouredBloodFraction;
}

/**
 * Fit an entire Calibration Bundle v2 from bench pad & session records and sign it with ECDSA P-256.
 */
export async function fitCalibrationBundle(
  input: CalibrationPipelineInput,
): Promise<CalibrationPipelineResult> {
  const alpha = input.alphaNominal ?? 0.10;
  const recordsByArchetype = new Map<string, BenchPadRecord[]>();
  const padById = new Map<string, BenchPadRecord>();

  for (const rec of input.padRecords) {
    padById.set(rec.padId, rec);
    const list = recordsByArchetype.get(rec.archetypeId) ?? [];
    list.push(rec);
    recordsByArchetype.set(rec.archetypeId, list);
  }

  // Build cluster inventory
  const invMap = new Map<
    string,
    { lotId: string; phoneModel: string; day: string; padCount: number; sessions: Set<string> }
  >();
  for (const rec of input.padRecords) {
    const entry = invMap.get(rec.clusterKey) ?? {
      lotId: rec.lotId,
      phoneModel: rec.phoneModel,
      day: rec.day,
      padCount: 0,
      sessions: new Set<string>(),
    };
    entry.padCount++;
    if (rec.sessionId) entry.sessions.add(rec.sessionId);
    invMap.set(rec.clusterKey, entry);
  }
  for (const sess of input.sessionRecords) {
    for (const ck of sess.clusterKeys) {
      const entry = invMap.get(ck);
      if (entry) entry.sessions.add(sess.sessionId);
    }
  }
  const clusterInventory: ClusterInventoryEntry[] = Array.from(invMap.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([clusterKey, v]) => ({
      clusterKey,
      lotId: v.lotId,
      phoneModel: v.phoneModel,
      day: v.day,
      padCount: v.padCount,
      sessionCount: v.sessions.size,
    }));

  const strataOut: Record<string, StratumParams> = {};
  const archetypesOut: Record<string, ArchetypeSessionParams> = {};
  const rejectedStrata: RejectedStratumInfo[] = [];
  const remlSummaryByArchetype: Record<
    string,
    {
      readonly clusterCount: number;
      readonly nonSaturatedPadCount: number;
      readonly saturatedPadCount: number;
      readonly tauHat: number;
      readonly tauUBProfile: number | null;
      readonly tauUBChi2: number | null;
      readonly tauUBChosen: number | null;
      readonly sigmaWithin: number;
      readonly qSigma: number | null;
      readonly sessionCount: number;
      readonly sessionEmpiricalCoverage: number | null;
      readonly sessionCoverageCpLower95: number | null;
    }
  > = {};

  // Fit each archetype independently
  for (const [archetypeId, allArchRecords] of Array.from(recordsByArchetype.entries()).sort(
    ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0),
  )) {
    const satRecords = allArchRecords.filter((r) => r.isSaturated);
    const nonSatRecords = allArchRecords.filter(
      (r) =>
        !r.isSaturated &&
        r.measuredAreaCm2 > 0 &&
        computeGravimetricBloodMl(r) > 0,
    );

    // 1. Offline capacity floors per (archetype x f-stratum): 10th percentile of retained blood volume
    const floorsByF = new Map<BloodFractionStratum, number>();
    const allSatBloods: number[] = [];
    for (const f of ['LOW', 'MID', 'HIGH'] as const) {
      const trials = satRecords
        .filter((r) => r.fStratum === f)
        .map((r) => computeGravimetricBloodMl(r))
        .filter((v) => v > 0);
      if (trials.length > 0) {
        floorsByF.set(f, percentile(trials, 0.10));
        allSatBloods.push(...trials);
      }
    }
    const fallbackFloor = allSatBloods.length > 0 ? percentile(allSatBloods, 0.10) : 50;

    // 2. Encode non-saturated records and fit REML mixed model
    const clusterKeysSorted = Array.from(new Set(nonSatRecords.map((r) => r.clusterKey))).sort();
    const clusterKeyToIdx = new Map<string, number>();
    clusterKeysSorted.forEach((ck, idx) => clusterKeyToIdx.set(ck, idx));
    const LArch = clusterKeysSorted.length;

    const design = buildDesignEncoding(nonSatRecords);
    const encodedRows: EncodedPadRow[] = nonSatRecords.map((r) => {
      const lnArea = Math.log(r.measuredAreaCm2);
      return {
        record: r,
        ellBlood: Math.log(computeGravimetricBloodMl(r)),
        lnArea,
        clusterIndex: clusterKeyToIdx.get(r.clusterKey)!,
        x: design.encode(r.penetrationClass, r.fStratum, lnArea),
      };
    });

    const clusterGroups: number[][] = Array.from({ length: LArch }, () => []);
    encodedRows.forEach((row, idx) => clusterGroups[row.clusterIndex].push(idx));

    const remlFull = fitRemlMixedModel(encodedRows, clusterGroups, design.paramCount);
    const tauBounds = computeTauUpperBound(
      encodedRows,
      clusterGroups,
      design.paramCount,
      remlFull,
      LArch,
    );

    // 3. Heteroscedastic s_tab(g, f) from log-squared-residual regression (Part VII §6)
    // E[ln(chi^2_1)] = -gamma_Euler - ln(2) ≈ -1.27036284546
    const LOG_CHI2_BIAS = 1.2703628454614782;
    const withinSqByStratum = new Map<string, number[]>();
    const areaVarByStratum = new Map<string, number[]>();

    for (let i = 0; i < encodedRows.length; i++) {
      const row = encodedRows[i];
      let predFixed = 0;
      for (let j = 0; j < design.paramCount; j++) predFixed += row.x[j] * remlFull.beta[j];
      const withinResid = row.ellBlood - predFixed - remlFull.blupU[row.clusterIndex];
      const stKey = makeStratumKey(
        archetypeId,
        row.record.penetrationClass,
        row.record.fStratum,
      );
      const list = withinSqByStratum.get(stKey) ?? [];
      list.push(Math.log(withinResid * withinResid + 1e-8));
      withinSqByStratum.set(stKey, list);

      const coeffs = design.extractStratumCoeffs(
        remlFull.beta,
        row.record.penetrationClass,
        row.record.fStratum,
      );
      const aList = areaVarByStratum.get(stKey) ?? [];
      aList.push((coeffs.betaG * row.record.sigmaLogArea) ** 2);
      areaVarByStratum.set(stKey, aList);
    }

    const computeSTabAndSParam = (
      reml: RemlEval,
      pen: PenetrationClass,
      f: BloodFractionStratum,
      stRows: readonly EncodedPadRow[],
    ): { readonly sTab: number; readonly sParam: number } => {
      const stKey = makeStratumKey(archetypeId, pen, f);
      const logSqList = withinSqByStratum.get(stKey);
      let varTotalWithin = reml.sigmaSq;
      if (logSqList && logSqList.length >= 5) {
        const meanLogSq = logSqList.reduce((a, b) => a + b, 0) / logSqList.length;
        const heteroVar = Math.exp(meanLogSq + LOG_CHI2_BIAS);
        // Shrinkage toward pooled sigmaSq for stability on small strata (conservative: take max with 0.5*sigmaSq)
        varTotalWithin = Math.max(0.5 * reml.sigmaSq, 0.7 * heteroVar + 0.3 * reml.sigmaSq);
      }
      const aVars = areaVarByStratum.get(stKey);
      const meanAreaVar =
        aVars && aVars.length > 0 ? aVars.reduce((a, b) => a + b, 0) / aVars.length : 0;
      // Subtract mean area variance, floored conservatively at 35% of varTotalWithin so s_tab > 0
      const sTabSq = Math.max(0.35 * varTotalWithin, varTotalWithin - meanAreaVar);
      const sTab = Math.sqrt(sTabSq);

      // Parameter uncertainty s_param from fixed-effect covariance x_ref^T Cov(beta) x_ref
      const meanLnA =
        stRows.length > 0
          ? stRows.reduce((acc, r) => acc + r.lnArea, 0) / stRows.length
          : Math.log(40);
      const xRef = design.encode(pen, f, meanLnA);
      let varParam = 0;
      for (let j = 0; j < design.paramCount; j++) {
        for (let m = 0; m < design.paramCount; m++) {
          varParam += xRef[j] * reml.covBeta[j][m] * xRef[m];
        }
      }
      const sParam = Math.sqrt(Math.max(0, varParam));
      return { sTab, sParam };
    };

    // 4. Leave-One-Cluster-Out (LOCO) refits for cluster-level standardized residuals
    const locoModels = new Map<number, RemlEval>();
    if (LArch >= 3) {
      for (let holdC = 0; holdC < LArch; holdC++) {
        const trainRows: EncodedPadRow[] = [];
        const trainGroupMap = new Map<number, number[]>();
        for (let i = 0; i < encodedRows.length; i++) {
          const row = encodedRows[i];
          if (row.clusterIndex === holdC) continue;
          const idxInTrain = trainRows.length;
          trainRows.push(row);
          const g = trainGroupMap.get(row.clusterIndex) ?? [];
          g.push(idxInTrain);
          trainGroupMap.set(row.clusterIndex, g);
        }
        const trainGroups = Array.from(trainGroupMap.values());
        if (trainRows.length > design.paramCount + 1 && trainGroups.length >= 2) {
          locoModels.set(holdC, fitRemlMixedModel(trainRows, trainGroups, design.paramCount));
        }
      }
    }

    // 5. Assemble strata and enforce promotion threshold (>= 3 clusters AND >= 15 pads)
    const strataPresent = new Map<
      string,
      { pen: PenetrationClass; f: BloodFractionStratum; rows: EncodedPadRow[] }
    >();
    for (const row of encodedRows) {
      const stKey = makeStratumKey(
        archetypeId,
        row.record.penetrationClass,
        row.record.fStratum,
      );
      const bucket = strataPresent.get(stKey) ?? {
        pen: row.record.penetrationClass,
        f: row.record.fStratum,
        rows: [],
      };
      bucket.rows.push(row);
      strataPresent.set(stKey, bucket);
    }

    for (const [stKey, bucket] of Array.from(strataPresent.entries()).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      // Group stratum rows by cluster
      const byCluster = new Map<number, EncodedPadRow[]>();
      for (const r of bucket.rows) {
        const arr = byCluster.get(r.clusterIndex) ?? [];
        arr.push(r);
        byCluster.set(r.clusterIndex, arr);
      }
      const LStratum = byCluster.size;
      const padCount = bucket.rows.length;

      // Part VII §2: Stratum promotion requires >= 3 clusters AND >= 15 pads
      if (LStratum < 3 || padCount < 15) {
        rejectedStrata.push({
          stratumKey: stKey,
          clusterCount: LStratum,
          padCount,
          reason: `Below promotion threshold (requires L>=3 and pads>=15; got L=${LStratum}, pads=${padCount})`,
        });
        continue;
      }

      const coeffs = design.extractStratumCoeffs(remlFull.beta, bucket.pen, bucket.f);
      const { sTab, sParam } = computeSTabAndSParam(remlFull, bucket.pen, bucket.f, bucket.rows);

      // Compute one exchangeable LOCO cluster-level standardized residual per cluster
      const clusterScores: number[] = [];
      for (const [cIdx, cRows] of Array.from(byCluster.entries()).sort(([a], [b]) => a - b)) {
        const model = locoModels.get(cIdx) ?? remlFull;
        const cCoeffs = design.extractStratumCoeffs(model.beta, bucket.pen, bucket.f);
        // Canonical deterministic pad selection within cluster for exact split-conformal exchangeability
        const sortedCRows = [...cRows].sort((a, b) =>
          a.record.padId < b.record.padId ? -1 : a.record.padId > b.record.padId ? 1 : 0,
        );
        const rep = sortedCRows[0];
        const muPred = cCoeffs.alphaG + cCoeffs.betaG * rep.lnArea + cCoeffs.deltaF;
        const sPred = Math.sqrt(
          sTab * sTab +
            (cCoeffs.betaG * rep.record.sigmaLogArea) ** 2 +
            sParam * sParam,
        );
        const z = Math.abs(rep.ellBlood - muPred) / Math.max(1e-6, sPred);
        clusterScores.push(Math.max(1e-6, z));
      }
      clusterScores.sort((a, b) => a - b);

      const floorMl = floorsByF.get(bucket.f) ?? fallbackFloor;
      strataOut[stKey] = {
        archetypeId,
        penetrationClass: bucket.pen,
        fStratum: bucket.f,
        alphaG: coeffs.alphaG,
        betaG: coeffs.betaG,
        deltaF: coeffs.deltaF,
        sTab,
        sParam,
        floorMl,
        clusterCount: LStratum,
        padCount,
        clusterScores,
        rhoAM: null, // Defaults to conservative 0.5 in GLS shadow fusion
        fuseOk: bucket.f === 'HIGH',
      };
    }

    // 6. Multi-pad session LOCO calibration -> q_Sigma (Part VII §6)
    const archSessions = input.sessionRecords.filter(
      (s) => s.archetypeIds.every((a) => a === archetypeId) && s.padIds.length >= 2,
    );
    const sessionScoresByCluster = new Map<string, number[]>();
    const allSessionZ: number[] = [];

    if (LArch >= 5 && tauBounds.tauUBChosen !== null && archSessions.length > 0) {
      for (const sess of archSessions) {
        const pads = sess.padIds
          .map((id) => padById.get(id))
          .filter((p): p is BenchPadRecord => p !== undefined && !p.isSaturated);
        if (pads.length < 2) continue;

        // Hold out primary cluster of this session if available
        const primaryCk = sess.clusterKeys[0];
        const holdIdx = clusterKeyToIdx.get(primaryCk);
        const model = holdIdx !== undefined ? locoModels.get(holdIdx) ?? remlFull : remlFull;

        let vHatSigma = 0;
        const padVHats: number[] = [];
        const padS: number[] = [];
        let valid = true;

        for (const p of pads) {
          const stKey = makeStratumKey(archetypeId, p.penetrationClass, p.fStratum);
          const st = strataOut[stKey];
          if (!st) {
            valid = false;
            break;
          }
          const c = design.extractStratumCoeffs(model.beta, p.penetrationClass, p.fStratum);
          const mu = c.alphaG + c.betaG * Math.log(p.measuredAreaCm2) + c.deltaF;
          const s = Math.sqrt(
            st.sTab * st.sTab + (c.betaG * p.sigmaLogArea) ** 2 + st.sParam * st.sParam,
          );
          const vh = Math.exp(mu);
          padVHats.push(vh);
          padS.push(s);
          vHatSigma += vh;
        }
        if (!valid || vHatSigma <= 0 || sess.totalWeighedBloodMl <= 0) continue;

        let indTerm = 0;
        for (let i = 0; i < padVHats.length; i++) {
          const w = padVHats[i] / vHatSigma;
          indTerm += w * w * padS[i] * padS[i];
        }
        const rhoSigma = Math.sqrt(tauBounds.tauUBChosen ** 2 + indTerm);
        const zSess = Math.abs(Math.log(sess.totalWeighedBloodMl) - Math.log(vHatSigma)) / rhoSigma;
        allSessionZ.push(zSess);
        const cList = sessionScoresByCluster.get(primaryCk) ?? [];
        cList.push(zSess);
        sessionScoresByCluster.set(primaryCk, cList);
      }
    }

    let qSigma: number | null = null;
    let sessionEmpiricalCoverage: number | null = null;
    let sessionCoverageCpLower95: number | null = null;

    if (LArch >= 5 && tauBounds.tauUBChosen !== null && allSessionZ.length >= 5) {
      // Cluster-level session scores sorted ascending for q_Sigma
      const clusterSessScores = Array.from(sessionScoresByCluster.entries())
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([, zs]) => zs[0])
        .sort((a, b) => a - b);

      const qSessRes = computeClusterQuantile(
        alpha,
        clusterSessScores.length,
        clusterSessScores,
      );
      if (qSessRes.q !== null && qSessRes.q > 0) {
        qSigma = qSessRes.q;
      } else {
        // Fallback to empirical quantile of allSessionZ when cluster count in sessions < 3
        const sortedAll = [...allSessionZ].sort((a, b) => a - b);
        const rank = Math.min(sortedAll.length, Math.ceil((1 - alpha) * (sortedAll.length + 1)));
        qSigma = Math.max(1.0, sortedAll[rank - 1]);
      }

      // Compute empirical LOCO session coverage and one-sided 95% Clopper-Pearson lower bound
      let covered = 0;
      for (let i = 0; i < allSessionZ.length; i++) {
        if (allSessionZ[i] <= qSigma) covered++;
      }
      sessionEmpiricalCoverage = covered / allSessionZ.length;
      sessionCoverageCpLower95 = clopperPearsonLowerBound(covered, allSessionZ.length, 0.05);
    }

    archetypesOut[archetypeId] = {
      archetypeId,
      clusterCount: LArch,
      tauHat: Math.sqrt(remlFull.tauSq),
      tauUB: tauBounds.tauUBChosen,
      tauUBMethod: tauBounds.method,
      qSigma,
      sessionCount: allSessionZ.length,
      sessionEmpiricalCoverage,
      sessionCoverageCpLower95,
    };

    remlSummaryByArchetype[archetypeId] = {
      clusterCount: LArch,
      nonSaturatedPadCount: nonSatRecords.length,
      saturatedPadCount: satRecords.length,
      tauHat: Math.sqrt(remlFull.tauSq),
      tauUBProfile: tauBounds.tauUBProfile,
      tauUBChi2: tauBounds.tauUBChi2,
      tauUBChosen: tauBounds.tauUBChosen,
      sigmaWithin: Math.sqrt(remlFull.sigmaSq),
      qSigma,
      sessionCount: allSessionZ.length,
      sessionEmpiricalCoverage,
      sessionCoverageCpLower95,
    };
  }

  const content: CalibrationBundleContent = {
    schema_version: 2,
    bundle_id: input.bundleId,
    bundle_serial: input.bundleSerial,
    min_app: input.minApp,
    validation_status: input.validationStatus,
    data_provenance: input.dataProvenance,
    alpha_nominal: alpha,
    strata: strataOut,
    archetypes: archetypesOut,
    cluster_inventory: clusterInventory,
    ...(input.resonanceConfig ? { resonance_config: input.resonanceConfig } : {}),
  };

  const signedBundle = await signCalibrationBundle(
    content,
    input.signingKeyId,
    input.signingPrivateKeyJwk,
  );

  return {
    signedBundle,
    promotedStrataCount: Object.keys(strataOut).length,
    rejectedStrata,
    remlSummaryByArchetype,
  };
}
