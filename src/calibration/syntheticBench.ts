/**
 * SYNTHETIC bench dataset generator for pipeline verification and test harness plumbing.
 *
 * HONESTY NOTICE: Every record produced here is stamped `dataProvenance: 'SYNTHETIC'`.
 * Synthetic data verifies software plumbing and statistical consistency only — NEVER clinical validity.
 */

import { SeededRng } from '../engine/rng';
import type { BloodFractionStratum, PenetrationClass } from '../engine/types';
import type { BenchPadRecord, BenchSessionRecord } from './types';

export interface SyntheticBenchDataset {
  readonly label: 'SYNTHETIC';
  readonly padRecords: readonly BenchPadRecord[];
  readonly sessionRecords: readonly BenchSessionRecord[];
}

export function generateSyntheticBenchDataset(options?: {
  readonly seed?: number;
  readonly lots?: readonly string[];
  readonly phoneModels?: readonly string[];
  readonly padsPerClusterStratum?: number;
  readonly sessionsPerCluster?: number;
}): SyntheticBenchDataset {
  const rng = new SeededRng(options?.seed ?? 20261123);
  const lots = options?.lots ?? ['LOT_A', 'LOT_B', 'LOT_C'];
  const phones = options?.phoneModels ?? ['Redmi_9A', 'Realme_C11', 'Samsung_M01'];
  const padsPerClusterStratum = options?.padsPerClusterStratum ?? 4;
  const sessionsPerCluster = options?.sessionsPerCluster ?? 5;

  const archetypeId = 'maternity_cotton_v1';
  const penParams: Record<PenetrationClass, { alpha: number; beta: number; sTab: number }> = {
    SHALLOW: { alpha: 0.45, beta: 0.88, sTab: 0.18 },
    PARTIAL: { alpha: 0.82, beta: 0.92, sTab: 0.20 },
    THROUGH: { alpha: 1.15, beta: 0.95, sTab: 0.22 },
  };
  const fParams: Record<BloodFractionStratum, { delta: number; pouredF: number; capacityFluidMl: number }> = {
    HIGH: { delta: 0.0, pouredF: 1.0, capacityFluidMl: 185 },
    MID: { delta: -0.22, pouredF: 0.8, capacityFluidMl: 185 },
    LOW: { delta: -0.51, pouredF: 0.6, capacityFluidMl: 185 },
  };

  const tauTrue = 0.10;
  const density = 1.05;
  const lightingModes = ['DARK_FLASH', 'TUBE_LIGHT', 'DOORWAY_DAYLIGHT'];

  const padRecords: BenchPadRecord[] = [];
  const sessionRecords: BenchSessionRecord[] = [];
  let recCounter = 1;
  let sessCounter = 1;

  for (const lotId of lots) {
    for (const phoneModel of phones) {
      const clusterKey = `${lotId}::${phoneModel}`;
      const day = `2026-12-${String(1 + (recCounter % 20)).padStart(2, '0')}`;
      // Fresh cluster shared bias draw b_c ~ N(0, tauTrue^2)
      const bCluster = rng.normal(0, tauTrue);
      const dryMassBase = lotId === 'LOT_A' ? 18.0 : lotId === 'LOT_B' ? 18.4 : 17.8;

      // 1. Non-saturated per-stratum calibration pads
      for (const pen of ['SHALLOW', 'PARTIAL', 'THROUGH'] as const) {
        const pp = penParams[pen];
        for (const fStratum of ['HIGH', 'MID', 'LOW'] as const) {
          const fp = fParams[fStratum];
          for (let rep = 0; rep < padsPerClusterStratum; rep++) {
            const gtArea = rng.uniform(18, 95);
            const sigmaLogArea = rng.uniform(0.03, 0.07);
            const measArea = gtArea * Math.exp(rng.normal(0, sigmaLogArea));
            const muTrue = pp.alpha + pp.beta * Math.log(gtArea) + fp.delta;
            const ellTrue = muTrue + bCluster + rng.normal(0, pp.sTab);
            const bloodMl = Math.exp(ellTrue);
            const totalFluidMl = bloodMl / fp.pouredF;
            const dryMassGrams = dryMassBase + rng.normal(0, 0.5);
            const wetMassGrams = dryMassGrams + totalFluidMl * density;
            const padId = `SYN_PAD_${String(recCounter).padStart(5, '0')}`;

            padRecords.push({
              recordId: `REC_${recCounter}`,
              padId,
              sessionId: null,
              archetypeId,
              lotId,
              phoneModel,
              day,
              clusterKey,
              dryMassGrams,
              wetMassGrams,
              fluidType: fp.pouredF === 1.0 ? 'SYNTHETIC_BLOOD_SIM' : 'SYNTHETIC_MIXED_SIM',
              fluidDensityGPerMl: density,
              pouredBloodFraction: fp.pouredF,
              hematocritPct: 33,
              dispenseRateMlPerMin: rng.uniform(15, 60),
              measuredAreaCm2: measArea,
              groundTruthAreaCm2: gtArea,
              sigmaLogArea,
              penetrationClass: pen,
              fStratum,
              isSaturated: false,
              lightingCondition: rng.pick(lightingModes),
              temperatureC: 26,
              dataProvenance: 'SYNTHETIC',
            });
            recCounter++;
          }
        }
      }

      // 2. Saturation trials per f-stratum (used strictly for offline capacity floors, never mu fit)
      for (const fStratum of ['HIGH', 'MID', 'LOW'] as const) {
        const fp = fParams[fStratum];
        for (let rep = 0; rep < 3; rep++) {
          const retainedFluidMl = Math.max(
            90,
            fp.capacityFluidMl * Math.exp(bCluster * 0.5 + rng.normal(0, 0.08)),
          );
          const dryMassGrams = dryMassBase + rng.normal(0, 0.5);
          const wetMassGrams = dryMassGrams + retainedFluidMl * density;
          const padId = `SYN_SAT_${String(recCounter).padStart(5, '0')}`;
          padRecords.push({
            recordId: `REC_${recCounter}`,
            padId,
            sessionId: null,
            archetypeId,
            lotId,
            phoneModel,
            day,
            clusterKey,
            dryMassGrams,
            wetMassGrams,
            fluidType: 'SYNTHETIC_SAT_TRIAL',
            fluidDensityGPerMl: density,
            pouredBloodFraction: fp.pouredF,
            measuredAreaCm2: rng.uniform(130, 165),
            groundTruthAreaCm2: 150,
            sigmaLogArea: 0.05,
            penetrationClass: 'THROUGH',
            fStratum,
            isSaturated: true,
            lightingCondition: rng.pick(lightingModes),
            temperatureC: 26,
            dataProvenance: 'SYNTHETIC',
          });
          recCounter++;
        }
      }

      // 3. Multi-pad bench sessions spanning 200-750 mL for q_Sigma calibration
      for (let s = 0; s < sessionsPerCluster; s++) {
        const sessionId = `SYN_SESS_${String(sessCounter).padStart(4, '0')}`;
        const nPads = rng.int(3, 6);
        const sessPadIds: string[] = [];
        let totalBloodMl = 0;

        for (let pIdx = 0; pIdx < nPads; pIdx++) {
          const pen: PenetrationClass = rng.pick(['SHALLOW', 'PARTIAL', 'THROUGH']);
          const fStratum: BloodFractionStratum = rng.pick(['HIGH', 'HIGH', 'MID']);
          const pp = penParams[pen];
          const fp = fParams[fStratum];
          const gtArea = rng.uniform(30, 90);
          const sigmaLogArea = rng.uniform(0.03, 0.06);
          const measArea = gtArea * Math.exp(rng.normal(0, sigmaLogArea));
          const muTrue = pp.alpha + pp.beta * Math.log(gtArea) + fp.delta;
          const ellTrue = muTrue + bCluster + rng.normal(0, pp.sTab);
          const bloodMl = Math.exp(ellTrue);
          const totalFluidMl = bloodMl / fp.pouredF;
          const dryMassGrams = dryMassBase + rng.normal(0, 0.5);
          const wetMassGrams = dryMassGrams + totalFluidMl * density;
          const padId = `SYN_SPAD_${String(recCounter).padStart(5, '0')}`;

          padRecords.push({
            recordId: `REC_${recCounter}`,
            padId,
            sessionId,
            archetypeId,
            lotId,
            phoneModel,
            day,
            clusterKey,
            dryMassGrams,
            wetMassGrams,
            fluidType: 'SYNTHETIC_SESSION_SIM',
            fluidDensityGPerMl: density,
            pouredBloodFraction: fp.pouredF,
            measuredAreaCm2: measArea,
            groundTruthAreaCm2: gtArea,
            sigmaLogArea,
            penetrationClass: pen,
            fStratum,
            isSaturated: false,
            lightingCondition: rng.pick(lightingModes),
            temperatureC: 26,
            dataProvenance: 'SYNTHETIC',
          });
          sessPadIds.push(padId);
          totalBloodMl += bloodMl;
          recCounter++;
        }

        sessionRecords.push({
          sessionId,
          padIds: sessPadIds,
          archetypeIds: [archetypeId],
          clusterKeys: [clusterKey],
          totalWeighedBloodMl: totalBloodMl,
          compositionNote: `SYNTHETIC ${nPads}-pad session`,
        });
        sessCounter++;
      }
    }
  }

  return {
    label: 'SYNTHETIC',
    padRecords,
    sessionRecords,
  };
}
