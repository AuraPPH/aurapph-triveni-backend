/**
 * Minimal React Test Console for the TRIVENI Backend Engine.
 * Strictly a test harness shell (run scenarios S1-S8, property tests, golden vectors,
 * bundle/calibration verifier, and shadow-only resonance DSP inspector).
 *
 * Honesty rules enforced in UI:
 * - Zero marketing copy, zero landing page, zero clinical app UI.
 * - Zero Green colours anywhere (strictly monochrome ink/paper + blue/amber/crimson).
 * - Zero width claims anywhere in UI text (v1 makes no width claim).
 * - Every displayed number carries its explicit tier label and guarantee flag.
 * - All generated bench datasets are explicitly labelled SYNTHETIC.
 */

import { useEffect, useState } from 'react';
import { signCalibrationBundle } from './bundle/crypto';
import { BundleLoader } from './bundle/loader';
import type { VerifiedCalibrationBundle } from './bundle/types';
import { AmountEngine } from './engine/amountEngine';
import {
  makeBundleRegistryKey,
  reduceClinicalState,
  type ClinicalEvent,
} from './engine/clinical';
import {
  type BloodFractionStratum,
  type ClinicalState,
  type PadObs,
  type PenetrationClass,
  type SaturationInput,
} from './engine/types';
import { createReferenceSignedBundle } from './harness/goldenVectors';
import { runFullSuite, type FullSuiteReport } from './harness/runSuite';
import { processResonanceTrace } from './resonance/dsp';
import { validateMassUnlockEvidence } from './resonance/shadow';
import { DEFAULT_RESONANCE_RIG_CONFIG, type AccelSample3D } from './resonance/types';

type ActiveTab = 'SUITE' | 'ENGINE_LAB' | 'BUNDLE_SECURITY' | 'RESONANCE_SHADOW';

function StatusBadge({ passed, passText = 'PASS', failText = 'FAIL' }: { passed: boolean; passText?: string; failText?: string }) {
  return (
    <span
      className={
        passed
          ? 'inline-block border border-[#1D4ED8] bg-[#EFF6FF] px-2 py-0.5 font-mono text-[11px] font-semibold uppercase tracking-wider text-[#1E3A8A]'
          : 'inline-block border border-[#9E1B24] bg-[#FEF2F2] px-2 py-0.5 font-mono text-[11px] font-semibold uppercase tracking-wider text-[#9E1B24]'
      }
    >
      {passed ? passText : failText}
    </span>
  );
}

function TierTag({ label }: { label: string }) {
  const isWarn =
    label === 'PARAMETRIC' ||
    label === 'PADWISE_COVERAGE_ONLY' ||
    label === 'INCOMPLETE_SESSION_CALIBRATION' ||
    label === 'FLOOR' ||
    label === 'UNSUPPORTED_STRATUM' ||
    label === 'GREY';
  return (
    <span
      className={
        isWarn
          ? 'inline-block border border-[#B45309] bg-[#FFFBEB] px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase text-[#92400E]'
          : 'inline-block border border-[#1E3A8A] bg-[#EFF6FF] px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase text-[#1E3A8A]'
      }
    >
      {label}
    </span>
  );
}

export default function App() {
  const [tab, setTab] = useState<ActiveTab>('SUITE');
  const [sessionsPerScenario, setSessionsPerScenario] = useState<number>(2000);
  const [running, setRunning] = useState<boolean>(false);
  const [progress, setProgress] = useState<string>('Idle');
  const [report, setReport] = useState<FullSuiteReport | null>(null);
  const [expandedScenario, setExpandedScenario] = useState<string | null>('S1');

  // Interactive Engine Lab state
  const [refBundle, setRefBundle] = useState<VerifiedCalibrationBundle | null>(null);
  const [cameraLive, setCameraLive] = useState<boolean>(false);
  const [nurseState, setNurseState] = useState<ClinicalState>('BLUE');
  const [shockHr, setShockHr] = useState<number>(88);
  const [shockSbp, setShockSbp] = useState<number>(115);
  const [labPreset, setLabPreset] = useState<
    'VC_MIXED' | 'LOW_CLUSTER_L4' | 'SATURATED_AMBIG' | 'GREY_UNKNOWN' | 'BONFERRONI_L6'
  >('VC_MIXED');
  const [area1, setArea1] = useState<number>(50);
  const [area2, setArea2] = useState<number>(60);
  const [sat1, setSat1] = useState<SaturationInput>(false);
  const [pen1, setPen1] = useState<PenetrationClass>('PARTIAL');
  const [f1, setF1] = useState<BloodFractionStratum>('HIGH');

  // Bundle Security Lab state
  const [securityLog, setSecurityLog] = useState<
    readonly { readonly check: string; readonly stage: string; readonly refused: boolean; readonly detail: string }[]
  >([]);

  // Shadow Resonance DSP Lab state
  const [resTrueMassG, setResTrueMassG] = useState<number>(85);
  const [resJitterFrac, setResJitterFrac] = useState<number>(0.03);
  const [resClampDriftFrac, setResClampDriftFrac] = useState<number>(0.001);
  const [resSplitSlipHz, setResSplitSlipHz] = useState<number>(0.0);

  const handleRunSuite = async (n = sessionsPerScenario) => {
    setRunning(true);
    setProgress('Initializing seeded suite...');
    try {
      const res = await runFullSuite({
        sessionsPerScenario: n,
        propertyTrials: 200,
        onProgress: (msg) => setProgress(msg),
      });
      setReport(res);
      setProgress(`Completed in ${res.durationMs} ms`);
    } catch (err) {
      setProgress(`Error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setRunning(false);
    }
  };

  useEffect(() => {
    let active = true;
    createReferenceSignedBundle().then((b) => {
      if (active) setRefBundle(b.verified);
    });
    handleRunSuite(2000);
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const runSecurityTamperChecks = async () => {
    const { loader, keyPair, content } = await createReferenceSignedBundle({ serial: 5 });
    const logs: { check: string; stage: string; refused: boolean; detail: string }[] = [];

    const validSigned = await signCalibrationBundle(content, keyPair.keyId, keyPair.privateKeyJwk);
    const tamperedPayload = {
      ...validSigned,
      payload: { ...validSigned.payload, bundle_id: 'tampered_bundle_id' },
    };
    const r1 = await loader.verifyAndLoad(tamperedPayload);
    logs.push({
      check: '1. Post-signature payload mutation',
      stage: r1.ok ? 'PASSED (UNEXPECTED)' : r1.failedStage,
      refused: !r1.ok,
      detail: r1.ok ? 'Loaded' : r1.reason,
    });

    const badHashSigned = await signCalibrationBundle(
      { ...content, bundle_serial: 6 },
      keyPair.keyId,
      keyPair.privateKeyJwk,
    );
    // Re-sign payload with corrupted content_sha256 to isolate CONTENT_HASH stage
    const forgedHashPayload = {
      ...badHashSigned.payload,
      content_sha256: '0'.repeat(64),
    };
    const { canonicalJson, utf8Bytes } = await import('./bundle/canonicalJson');
    const { signCanonicalBytesEcdsaP256 } = await import('./bundle/crypto');
    const forgedSig = await signCanonicalBytesEcdsaP256(
      utf8Bytes(canonicalJson(forgedHashPayload)),
      keyPair.privateKeyJwk,
    );
    const r2 = await loader.verifyAndLoad({
      ...badHashSigned,
      payload: forgedHashPayload,
      signature_b64: forgedSig,
    });
    logs.push({
      check: '2. Valid signature over mismatched content SHA-256',
      stage: r2.ok ? 'PASSED (UNEXPECTED)' : r2.failedStage,
      refused: !r2.ok,
      detail: r2.ok ? 'Loaded' : r2.reason,
    });

    const rollbackSigned = await signCalibrationBundle(
      { ...content, bundle_serial: 4 },
      keyPair.keyId,
      keyPair.privateKeyJwk,
    );
    const r3 = await loader.verifyAndLoad(rollbackSigned);
    logs.push({
      check: '3. Rollback guard (serial 4 < highest seen serial 5)',
      stage: r3.ok ? 'PASSED (UNEXPECTED)' : r3.failedStage,
      refused: !r3.ok,
      detail: r3.ok ? 'Loaded' : r3.reason,
    });

    const minAppSigned = await signCalibrationBundle(
      { ...content, bundle_serial: 7, min_app: '2.5.0' },
      keyPair.keyId,
      keyPair.privateKeyJwk,
    );
    const r4 = await loader.verifyAndLoad(minAppSigned);
    logs.push({
      check: '4. Incompatible min_app (2.5.0 > app 1.0.0)',
      stage: r4.ok ? 'PASSED (UNEXPECTED)' : r4.failedStage,
      refused: !r4.ok,
      detail: r4.ok ? 'Loaded' : r4.reason,
    });

    const loaderBadKey = new BundleLoader({
      currentAppVersion: '1.0.0',
      trustedKeys: [{ keyId: keyPair.keyId, publicKeyJwk: keyPair.publicKeyJwk, revoked: true }],
    });
    const r5 = await loaderBadKey.verifyAndLoad(validSigned);
    logs.push({
      check: '5. Revoked signing key in rotation list',
      stage: r5.ok ? 'PASSED (UNEXPECTED)' : r5.failedStage,
      refused: !r5.ok,
      detail: r5.ok ? 'Loaded' : r5.reason,
    });

    setSecurityLog(logs);
  };

  // Compute interactive Engine Lab output
  const computeLabOutput = () => {
    if (!refBundle) return null;
    const engine = new AmountEngine(refBundle, { cameraLive });
    let pads: PadObs[] = [];
    if (labPreset === 'VC_MIXED') {
      pads = [
        {
          padId: 'PAD_01',
          archetypeId: 'arch_A',
          penetrationClass: pen1,
          fStratum: f1,
          areaCm2: area1,
          sigmaLogArea: 0.05,
          nurseSaturated: sat1,
          opticsSaturated: false,
        },
        {
          padId: 'PAD_02',
          archetypeId: 'arch_B',
          penetrationClass: 'PARTIAL',
          fStratum: 'MID',
          areaCm2: area2,
          sigmaLogArea: 0.04,
          nurseSaturated: false,
          opticsSaturated: false,
        },
      ];
    } else if (labPreset === 'LOW_CLUSTER_L4') {
      pads = [
        {
          padId: 'PAD_L4_1',
          archetypeId: 'arch_LOW4',
          penetrationClass: 'PARTIAL',
          fStratum: 'HIGH',
          areaCm2: area1,
          sigmaLogArea: 0.04,
          nurseSaturated: false,
          opticsSaturated: false,
        },
        {
          padId: 'PAD_L4_2',
          archetypeId: 'arch_LOW4',
          penetrationClass: 'PARTIAL',
          fStratum: 'HIGH',
          areaCm2: area2,
          sigmaLogArea: 0.04,
          nurseSaturated: false,
          opticsSaturated: false,
        },
      ];
    } else if (labPreset === 'SATURATED_AMBIG') {
      pads = [
        {
          padId: 'PAD_SAT_1',
          archetypeId: 'arch_A',
          penetrationClass: 'PARTIAL',
          fStratum: 'HIGH',
          areaCm2: area1,
          sigmaLogArea: 0.05,
          nurseSaturated: false,
          opticsSaturated: 'AMBIGUOUS',
        },
        {
          padId: 'PAD_SAT_2',
          archetypeId: 'arch_B',
          penetrationClass: 'PARTIAL',
          fStratum: 'MID',
          areaCm2: area2,
          sigmaLogArea: 0.04,
          nurseSaturated: false,
          opticsSaturated: false,
        },
      ];
    } else if (labPreset === 'GREY_UNKNOWN') {
      pads = [
        {
          padId: 'PAD_KNOWN_1',
          archetypeId: 'arch_A',
          penetrationClass: 'PARTIAL',
          fStratum: 'HIGH',
          areaCm2: area1,
          sigmaLogArea: 0.05,
          nurseSaturated: false,
          opticsSaturated: false,
        },
        {
          padId: 'PAD_GAUZE_UNKNOWN',
          archetypeId: 'unknown_local_gauze',
          penetrationClass: 'THROUGH',
          fStratum: 'HIGH',
          areaCm2: 75,
          sigmaLogArea: 0.05,
          nurseSaturated: false,
          opticsSaturated: false,
          isNonPadAbsorbent: true,
        },
      ];
    } else {
      pads = [
        {
          padId: 'PAD_BONF_1',
          archetypeId: 'arch_BONF',
          penetrationClass: 'SHALLOW',
          fStratum: 'HIGH',
          areaCm2: area1,
          sigmaLogArea: 0.05,
          nurseSaturated: false,
          opticsSaturated: false,
        },
        {
          padId: 'PAD_BONF_2',
          archetypeId: 'arch_BONF',
          penetrationClass: 'SHALLOW',
          fStratum: 'HIGH',
          areaCm2: area2,
          sigmaLogArea: 0.05,
          nurseSaturated: false,
          opticsSaturated: false,
        },
      ];
    }

    const sessionEval = engine.aggregateSession(pads);
    const reg = new Map([
      [makeBundleRegistryKey(refBundle.payload.bundle_id, refBundle.contentSha256), refBundle],
    ]);
    const events: ClinicalEvent[] = [
      { type: 'NURSE_CLASSIFY', eventId: 'N1', timestampMs: 1000, state: nurseState },
      {
        type: 'VITALS',
        eventId: 'V1',
        timestampMs: 2000,
        heartRateBpm: shockHr,
        systolicBpMmHg: shockSbp,
      },
      ...pads.map(
        (p, idx): ClinicalEvent => ({
          type: 'PAD_ASSESSED',
          eventId: `P_${idx}`,
          timestampMs: 3000 + idx * 1000,
          padObs: p,
          bundleId: refBundle.payload.bundle_id,
          bundleSha256: refBundle.contentSha256,
        }),
      ),
    ];
    const clinical = reduceClinicalState(events, { cameraLive, bundleRegistry: reg });
    return { sessionEval, clinical };
  };

  // Compute Shadow Resonance DSP inspector output
  const computeResonanceDemo = () => {
    const cfg = DEFAULT_RESONANCE_RIG_CONFIG;
    const dryRec = cfg.dryMassTable['maternity_cotton_v1|LOT_A'];
    const totalMass = dryRec.dryMassGrams + resTrueMassG;
    const fBase = 1 / Math.sqrt(cfg.massMapA + cfg.massMapB * totalMass);
    const samples: AccelSample3D[] = [];
    let t = 0;
    for (let i = 0; i < 600; i++) {
      const dt = 0.005 * (1 + resJitterFrac * Math.sin(i * 1.9));
      t += dt;
      // Optional clamp slip in second half to demonstrate split-half rejection gate
      const fLocal = t > 1.75 ? fBase + resSplitSlipHz : fBase;
      const sig = 3.8 * Math.exp(-0.015 * 2 * Math.PI * fLocal * t) * Math.cos(2 * Math.PI * fLocal * t + 0.3);
      samples.push({
        timestampNs: Math.round(t * 1e9),
        ax: 0.15 * sig,
        ay: 0.25 * sig,
        az: 9.81 + Math.sqrt(1 - 0.15 ** 2 - 0.25 ** 2) * sig,
      });
    }
    const dsp = processResonanceTrace({
      samples,
      archetypeId: 'maternity_cotton_v1',
      lotId: 'LOT_A',
      preRunEmptyRigFreqHz: cfg.emptyRigFreqHz * (1 + resClampDriftFrac),
      config: cfg,
    });
    const unlockCheck = validateMassUnlockEvidence({
      unlocked: false,
      requestedMode: 'SHADOW_ONLY',
    });
    return { dsp, fBase, unlockCheck };
  };

  const labOutput = tab === 'ENGINE_LAB' ? computeLabOutput() : null;
  const resonanceDemo = tab === 'RESONANCE_SHADOW' ? computeResonanceDemo() : null;

  return (
    <div className="min-h-screen bg-[#F4F2EC] text-[#111315] font-sans">
      {/* Header Bar */}
      <header className="border-b border-[#111315]/20 bg-[#EAE6DC] px-6 py-4">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-3">
              <h1 className="font-mono text-lg font-bold tracking-tight uppercase">
                TRIVENI Backend Verification Console
              </h1>
              <span className="border border-[#111315] bg-[#111315] px-2 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-widest text-[#F4F2EC]">
                OFFLINE · DETERMINISTIC · SYNTHETIC DATA ONLY
              </span>
            </div>
            <p className="mt-1 font-mono text-xs text-[#4B5563]">
              AuraPPH Amount Engine (Part VII) · ECDSA P-256 Bundle v2 · REML Pipeline · Shadow-Only Resonance DSP · v1 makes NO width claim
            </p>
          </div>

          <div className="flex items-center gap-3">
            {report && (
              <StatusBadge
                passed={report.allPassed}
                passText={`SUITE PASS (${report.durationMs}ms)`}
                failText="SUITE FAIL"
              />
            )}
          </div>
        </div>

        {/* Navigation Tabs */}
        <nav className="mx-auto mt-4 flex max-w-7xl flex-wrap gap-2">
          {(
            [
              ['SUITE', '1. Test Harness (S1–S8, Properties, Golden)'],
              ['ENGINE_LAB', '2. Amount Engine & Clinical State Lab'],
              ['BUNDLE_SECURITY', '3. Bundle v2 ECDSA P-256 & Rollback'],
              ['RESONANCE_SHADOW', '4. Resonance Mass DSP (Shadow-Only)'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              onClick={() => {
                setTab(id);
                if (id === 'BUNDLE_SECURITY' && securityLog.length === 0) {
                  runSecurityTamperChecks();
                }
              }}
              className={
                tab === id
                  ? 'border border-[#111315] bg-[#111315] px-3 py-1.5 font-mono text-xs font-semibold text-[#F4F2EC]'
                  : 'border border-[#111315]/30 bg-[#F4F2EC] px-3 py-1.5 font-mono text-xs text-[#111315] hover:bg-[#E2DDD1]'
              }
            >
              {label}
            </button>
          ))}
        </nav>
      </header>

      <main className="mx-auto max-w-7xl px-6 py-6">
        {/* TAB 1: FULL TEST HARNESS */}
        {tab === 'SUITE' && (
          <div className="space-y-6">
            {/* Controls */}
            <section className="flex flex-wrap items-center justify-between gap-4 border border-[#111315]/20 bg-white p-4">
              <div className="flex flex-wrap items-center gap-4">
                <label className="font-mono text-xs font-semibold">
                  Sessions / scenario:
                  <select
                    value={sessionsPerScenario}
                    onChange={(e) => setSessionsPerScenario(Number(e.target.value))}
                    disabled={running}
                    className="ml-2 border border-[#111315]/30 bg-[#F4F2EC] px-2 py-1 font-mono text-xs"
                  >
                    <option value={2000}>2,000 (default browser)</option>
                    <option value={5000}>5,000</option>
                    <option value={10000}>10,000</option>
                    <option value={20000}>20,000 (Part VII §8 full)</option>
                  </select>
                </label>
                <button
                  onClick={() => handleRunSuite(sessionsPerScenario)}
                  disabled={running}
                  className="border border-[#111315] bg-[#111315] px-4 py-1.5 font-mono text-xs font-semibold text-[#F4F2EC] disabled:opacity-50"
                >
                  {running ? 'Running Seeded Harness...' : 'Re-run Full Verification Suite'}
                </button>
              </div>
              <div className="font-mono text-xs text-[#4B5563]">{progress}</div>
            </section>

            {report && (
              <>
                {/* Summary Strip */}
                <section className="grid grid-cols-1 gap-3 sm:grid-cols-4">
                  <div className="border border-[#111315]/20 bg-white p-3">
                    <div className="font-mono text-[10px] uppercase text-[#4B5563]">
                      Scenarios S1–S8
                    </div>
                    <div className="mt-1 flex items-baseline justify-between">
                      <span className="font-mono text-xl font-bold">
                        {report.scenarios.filter((s) => s.passed).length}/{report.scenarios.length}
                      </span>
                      <StatusBadge passed={report.scenarios.every((s) => s.passed)} />
                    </div>
                    <div className="mt-1 font-mono text-[11px] text-[#4B5563]">
                      N = {report.sessionsPerScenario.toLocaleString()} sessions/scenario
                    </div>
                  </div>

                  <div className="border border-[#111315]/20 bg-white p-3">
                    <div className="font-mono text-[10px] uppercase text-[#4B5563]">
                      Property Tests
                    </div>
                    <div className="mt-1 flex items-baseline justify-between">
                      <span className="font-mono text-xl font-bold">
                        {report.propertyTests.filter((p) => p.passed).length}/
                        {report.propertyTests.length}
                      </span>
                      <StatusBadge passed={report.propertyTests.every((p) => p.passed)} />
                    </div>
                    <div className="mt-1 font-mono text-[11px] text-[#4B5563]">
                      Monotonicity, GREY, floor, camera_live=false
                    </div>
                  </div>

                  <div className="border border-[#111315]/20 bg-white p-3">
                    <div className="font-mono text-[10px] uppercase text-[#4B5563]">
                      Golden Vectors (1e-9)
                    </div>
                    <div className="mt-1 flex items-baseline justify-between">
                      <span className="font-mono text-xl font-bold">
                        {report.goldenVectors.filter((g) => g.passed).length}/
                        {report.goldenVectors.length}
                      </span>
                      <StatusBadge passed={report.goldenVectors.every((g) => g.passed)} />
                    </div>
                    <div className="mt-1 font-mono text-[11px] text-[#4B5563]">
                      Reference analytical assertions
                    </div>
                  </div>

                  <div className="border border-[#111315]/20 bg-white p-3">
                    <div className="font-mono text-[10px] uppercase text-[#4B5563]">
                      Calibration Pipeline (SYNTHETIC)
                    </div>
                    <div className="mt-1 flex items-baseline justify-between">
                      <span className="font-mono text-xl font-bold">
                        {report.calibrationRoundTrip.promotedStrataCount} strata
                      </span>
                      <StatusBadge passed={report.calibrationRoundTrip.passed} />
                    </div>
                    <div className="mt-1 font-mono text-[11px] text-[#4B5563]">
                      REML → ECDSA P-256 → Loader → Engine
                    </div>
                  </div>
                </section>

                {/* Scenarios S1-S8 Table */}
                <section className="border border-[#111315]/20 bg-white">
                  <div className="border-b border-[#111315]/15 bg-[#EAE6DC]/60 px-4 py-2.5">
                    <h2 className="font-mono text-xs font-bold uppercase tracking-wider">
                      Monte Carlo Scenarios S1–S8 (Part VII §8 · Seeded Deterministic)
                    </h2>
                  </div>
                  <div className="divide-y divide-[#111315]/10">
                    {report.scenarios.map((s) => {
                      const isOpen = expandedScenario === s.id;
                      return (
                        <div key={s.id} className="p-4">
                          <div className="flex flex-wrap items-start justify-between gap-3">
                            <div className="space-y-1">
                              <div className="flex items-center gap-2">
                                <span className="font-mono text-sm font-bold">{s.id}</span>
                                <StatusBadge passed={s.passed} />
                                <span className="text-sm font-semibold">{s.title}</span>
                              </div>
                              <div className="font-mono text-xs text-[#4B5563]">
                                Criterion: {s.criterion}
                              </div>
                            </div>
                            <div className="text-right">
                              <div className="font-mono text-[10px] uppercase text-[#4B5563]">
                                {s.primaryMetricLabel}
                              </div>
                              <div className="font-mono text-sm font-bold">
                                {s.primaryMetricValue}
                              </div>
                              <button
                                onClick={() => setExpandedScenario(isOpen ? null : s.id)}
                                className="mt-1 font-mono text-[11px] underline text-[#1D4ED8]"
                              >
                                {isOpen ? 'Hide metrics & subgroups' : 'Show metrics & subgroups'}
                              </button>
                            </div>
                          </div>

                          {isOpen && (
                            <div className="mt-3 space-y-3 border-t border-[#111315]/10 pt-3">
                              <div className="flex flex-wrap gap-2">
                                {Object.entries(s.metrics).map(([k, v]) => (
                                  <div
                                    key={k}
                                    className="border border-[#111315]/15 bg-[#F4F2EC] px-2.5 py-1 font-mono text-xs"
                                  >
                                    <span className="text-[#4B5563]">{k}: </span>
                                    <span className="font-semibold">{String(v)}</span>
                                  </div>
                                ))}
                              </div>
                              <p className="font-mono text-xs text-[#4B5563]">{s.notes}</p>

                              {s.subgroupCoverage && s.subgroupCoverage.length > 0 && (
                                <div>
                                  <div className="mb-1.5 font-mono text-[11px] font-bold uppercase text-[#111315]">
                                    Per-Subgroup &amp; Per-Cluster Coverage (Never Only Pooled)
                                  </div>
                                  <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4 lg:grid-cols-6">
                                    {s.subgroupCoverage.map((sg) => (
                                      <div
                                        key={`${sg.groupType}_${sg.groupValue}`}
                                        className="border border-[#111315]/15 bg-[#FAF9F6] px-2 py-1 font-mono text-[11px]"
                                      >
                                        <div className="text-[9px] uppercase text-[#4B5563]">
                                          {sg.groupType}: {sg.groupValue}
                                        </div>
                                        <div className="font-semibold">
                                          {(sg.coverage * 100).toFixed(1)}% ({sg.covered}/{sg.total})
                                        </div>
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </section>

                {/* Property Tests + Golden Vectors side-by-side */}
                <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
                  <section className="border border-[#111315]/20 bg-white">
                    <div className="border-b border-[#111315]/15 bg-[#EAE6DC]/60 px-4 py-2.5">
                      <h2 className="font-mono text-xs font-bold uppercase tracking-wider">
                        Randomized Property Tests (12 Invariants)
                      </h2>
                    </div>
                    <div className="divide-y divide-[#111315]/10">
                      {report.propertyTests.map((p) => (
                        <div key={p.id} className="flex items-start justify-between gap-2 px-4 py-2.5">
                          <div>
                            <div className="font-mono text-xs font-semibold">
                              {p.id}: {p.name}
                            </div>
                            <div className="font-mono text-[11px] text-[#4B5563]">
                              {p.trials} seeded trials
                              {p.failureDetail ? ` — ${p.failureDetail}` : ''}
                            </div>
                          </div>
                          <StatusBadge passed={p.passed} />
                        </div>
                      ))}
                    </div>
                  </section>

                  <section className="border border-[#111315]/20 bg-white">
                    <div className="border-b border-[#111315]/15 bg-[#EAE6DC]/60 px-4 py-2.5">
                      <h2 className="font-mono text-xs font-bold uppercase tracking-wider">
                        Golden-Vector Self-Checks (Tolerance 1e-9)
                      </h2>
                    </div>
                    <div className="divide-y divide-[#111315]/10">
                      {report.goldenVectors.map((g) => (
                        <div key={g.id} className="flex items-start justify-between gap-2 px-4 py-2.5">
                          <div className="min-w-0">
                            <div className="font-mono text-xs font-semibold">
                              {g.id}: {g.name}
                            </div>
                            <div className="truncate font-mono text-[11px] text-[#4B5563]">
                              err={g.maxAbsError.toExponential(2)} | {g.details}
                            </div>
                          </div>
                          <StatusBadge passed={g.passed} />
                        </div>
                      ))}
                    </div>
                  </section>
                </div>

                {/* Calibration Pipeline Round-Trip Summary */}
                <section className="border border-[#111315]/20 bg-white p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="font-mono text-xs font-bold uppercase tracking-wider">
                      Offline Calibration Pipeline Round-Trip (DATA PROVENANCE: SYNTHETIC)
                    </h2>
                    <StatusBadge passed={report.calibrationRoundTrip.passed} />
                  </div>
                  <div className="mt-3 grid grid-cols-1 gap-3 font-mono text-xs md:grid-cols-2">
                    <div className="border border-[#111315]/15 bg-[#F4F2EC] p-3 space-y-1">
                      <div>bundle_id: {report.calibrationRoundTrip.bundleId}</div>
                      <div>bundle_serial: {report.calibrationRoundTrip.bundleSerial}</div>
                      <div className="break-all">
                        content_sha256: {report.calibrationRoundTrip.contentSha256}
                      </div>
                      <div>
                        promoted_strata: {report.calibrationRoundTrip.promotedStrataCount} |
                        rejected_strata: {report.calibrationRoundTrip.rejectedStrataCount}
                      </div>
                    </div>
                    <div className="border border-[#111315]/15 bg-[#F4F2EC] p-3 space-y-1">
                      <div>Sample pad: {report.calibrationRoundTrip.samplePadSummary}</div>
                      <div>Sample session: {report.calibrationRoundTrip.sampleSessionSummary}</div>
                      {Object.entries(
                        report.calibrationRoundTrip.pipelineResult.remlSummaryByArchetype,
                      ).map(([arch, sum]) => (
                        <div key={arch} className="pt-1 text-[#4B5563]">
                          REML {arch}: L={sum.clusterCount}, tau_hat={sum.tauHat.toFixed(4)},
                          tau_UB={sum.tauUBChosen?.toFixed(4)}, sigma_w={sum.sigmaWithin.toFixed(4)},
                          q_Sigma={sum.qSigma?.toFixed(4)}, CP95_LB=
                          {sum.sessionCoverageCpLower95 !== null
                            ? `${(sum.sessionCoverageCpLower95 * 100).toFixed(1)}%`
                            : 'null'}
                        </div>
                      ))}
                    </div>
                  </div>
                </section>
              </>
            )}
          </div>
        )}

        {/* TAB 2: INTERACTIVE AMOUNT ENGINE & CLINICAL STATE LAB */}
        {tab === 'ENGINE_LAB' && labOutput && (
          <div className="space-y-6">
            <section className="border border-[#111315]/20 bg-white p-4">
              <h2 className="font-mono text-xs font-bold uppercase tracking-wider">
                Interactive Engine &amp; Clinical State Sandbox (Reference SYNTHETIC Bundle)
              </h2>
              <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-3">
                <div className="space-y-2 font-mono text-xs">
                  <label className="block font-semibold">
                    Session Scenario Preset:
                    <select
                      value={labPreset}
                      onChange={(e) => setLabPreset(e.target.value as typeof labPreset)}
                      className="mt-1 block w-full border border-[#111315]/30 bg-[#F4F2EC] p-1.5"
                    >
                      <option value="VC_MIXED">Mixed Archetype VC (arch_A L=9 + arch_B L=5)</option>
                      <option value="LOW_CLUSTER_L4">Low-Cluster Rule (L=4 =&gt; sessionInterval=null)</option>
                      <option value="SATURATED_AMBIG">Ambiguous Optics Saturation (FLOOR =&gt; UB=+Inf)</option>
                      <option value="GREY_UNKNOWN">Known Pad + Unknown Non-Pad Gauze (GREY)</option>
                      <option value="BONFERRONI_L6">Bonferroni Fallback (L=6, no q_Sigma)</option>
                    </select>
                  </label>
                  <label className="block">
                    Pad 1 Area (cm²): {area1}
                    <input
                      type="range"
                      min={10}
                      max={150}
                      value={area1}
                      onChange={(e) => setArea1(Number(e.target.value))}
                      className="block w-full"
                    />
                  </label>
                  <label className="block">
                    Pad 2 Area (cm²): {area2}
                    <input
                      type="range"
                      min={10}
                      max={150}
                      value={area2}
                      onChange={(e) => setArea2(Number(e.target.value))}
                      className="block w-full"
                    />
                  </label>
                </div>

                <div className="space-y-2 font-mono text-xs">
                  <label className="block">
                    Pad 1 Nurse Saturation (VC preset):
                    <select
                      value={String(sat1)}
                      onChange={(e) =>
                        setSat1(
                          e.target.value === 'true'
                            ? true
                            : e.target.value === 'AMBIGUOUS'
                              ? 'AMBIGUOUS'
                              : false,
                        )
                      }
                      className="mt-1 block w-full border border-[#111315]/30 bg-[#F4F2EC] p-1.5"
                    >
                      <option value="false">false (not saturated)</option>
                      <option value="true">true (saturated =&gt; FLOOR)</option>
                      <option value="AMBIGUOUS">AMBIGUOUS (=&gt; CENSORED FLOOR)</option>
                    </select>
                  </label>
                  <label className="block">
                    Pad 1 Penetration Class:
                    <select
                      value={pen1}
                      onChange={(e) => setPen1(e.target.value as PenetrationClass)}
                      className="mt-1 block w-full border border-[#111315]/30 bg-[#F4F2EC] p-1.5"
                    >
                      <option value="PARTIAL">PARTIAL (supported in arch_A)</option>
                      <option value="SHALLOW">SHALLOW (unknown in arch_A =&gt; GREY)</option>
                      <option value="THROUGH">THROUGH (unknown in arch_A =&gt; GREY)</option>
                    </select>
                  </label>
                  <label className="block">
                    Pad 1 Blood-Fraction Stratum:
                    <select
                      value={f1}
                      onChange={(e) => setF1(e.target.value as BloodFractionStratum)}
                      className="mt-1 block w-full border border-[#111315]/30 bg-[#F4F2EC] p-1.5"
                    >
                      <option value="HIGH">HIGH (supported in arch_A)</option>
                      <option value="MID">MID (unknown in arch_A =&gt; GREY)</option>
                      <option value="LOW">LOW (unknown in arch_A =&gt; GREY)</option>
                    </select>
                  </label>
                </div>

                <div className="space-y-2 font-mono text-xs">
                  <label className="flex items-center gap-2 font-semibold">
                    <input
                      type="checkbox"
                      checked={cameraLive}
                      onChange={(e) => setCameraLive(e.target.checked)}
                    />
                    camera_live (v1 default: FALSE / shadow-only)
                  </label>
                  <label className="block">
                    Nurse Locked State (No Green):
                    <select
                      value={nurseState}
                      onChange={(e) => setNurseState(e.target.value as ClinicalState)}
                      className="mt-1 block w-full border border-[#111315]/30 bg-[#F4F2EC] p-1.5"
                    >
                      <option value="BLUE">BLUE (Low so far, keep watching)</option>
                      <option value="AMBER">AMBER (Act / Prepare)</option>
                      <option value="RED">RED (Treat Now)</option>
                      <option value="DARK_RED">DARK_RED (Severe)</option>
                    </select>
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    <label className="block">
                      Pulse (bpm):
                      <input
                        type="number"
                        value={shockHr}
                        onChange={(e) => setShockHr(Number(e.target.value))}
                        className="mt-1 block w-full border border-[#111315]/30 bg-[#F4F2EC] p-1"
                      />
                    </label>
                    <label className="block">
                      SBP (mmHg):
                      <input
                        type="number"
                        value={shockSbp}
                        onChange={(e) => setShockSbp(Number(e.target.value))}
                        className="mt-1 block w-full border border-[#111315]/30 bg-[#F4F2EC] p-1"
                      />
                    </label>
                  </div>
                  <div className="text-[11px] text-[#4B5563]">
                    Shock Index: {(shockHr / Math.max(1, shockSbp)).toFixed(2)}{' '}
                    {shockHr / Math.max(1, shockSbp) >= 0.9 ? '(>= 0.9: +1 sticky bump)' : '(< 0.9)'}
                  </div>
                </div>
              </div>
            </section>

            {/* Session & Clinical Outputs */}
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
              <section className="border border-[#111315]/20 bg-white p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="font-mono text-xs font-bold uppercase">Session Evaluation</h3>
                  <div className="flex flex-wrap gap-1">
                    {labOutput.sessionEval.labels.map((l) => (
                      <TierTag key={l} label={l} />
                    ))}
                  </div>
                </div>

                <div className="border border-[#111315]/15 bg-[#F4F2EC] p-3 font-mono text-xs space-y-1.5">
                  <div>regime: {labOutput.sessionEval.regime}</div>
                  <div>coverage: {labOutput.sessionEval.coverage}</div>
                  <div>guarantee: {String(labOutput.sessionEval.guarantee)}</div>
                  <div>
                    displayFiniteUbAllowed: {String(labOutput.sessionEval.displayFiniteUbAllowed)}
                  </div>
                  {labOutput.sessionEval.sessionInterval ? (
                    <div className="pt-1 font-bold">
                      sessionInterval: [{labOutput.sessionEval.sessionInterval.lbMl.toFixed(1)},{' '}
                      {Number.isFinite(labOutput.sessionEval.sessionInterval.ubMl)
                        ? labOutput.sessionEval.sessionInterval.ubMl.toFixed(1)
                        : '+Infinity'}
                      ] mL
                      {labOutput.sessionEval.sessionInterval.rhoSigma !== null &&
                        ` (rho_Sigma=${labOutput.sessionEval.sessionInterval.rhoSigma.toFixed(4)})`}
                    </div>
                  ) : (
                    <div className="pt-1 font-bold text-[#92400E]">sessionInterval: null</div>
                  )}

                  {labOutput.sessionEval.lowClusterDisplay && (
                    <div className="mt-2 border-t border-[#111315]/20 pt-2 space-y-1 text-[#92400E]">
                      <div className="font-bold">Low-Cluster Display (L = 3–5 rule):</div>
                      <div>
                        LB line:{' '}
                        {labOutput.sessionEval.lowClusterDisplay.lbOnlyLine ??
                          '(suppressed: incomplete coverage)'}
                      </div>
                      <div>
                        Unassessed pads:{' '}
                        {labOutput.sessionEval.lowClusterDisplay.unassessedPadCount}
                      </div>
                      <div>UB line: {labOutput.sessionEval.lowClusterDisplay.ubLine}</div>
                    </div>
                  )}
                </div>

                <div className="space-y-2">
                  <div className="font-mono text-[11px] font-bold uppercase text-[#4B5563]">
                    Per-Pad Intervals (Tier Labels Attached)
                  </div>
                  {labOutput.sessionEval.padIntervals.map((p) => (
                    <div
                      key={p.padId}
                      className="border border-[#111315]/15 bg-[#FAF9F6] p-2.5 font-mono text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-bold">
                          {p.padId} ({p.archetypeId} / {p.penetrationClass} / {p.fStratum})
                        </span>
                        <div className="flex flex-wrap gap-1">
                          {p.labels.map((l) => (
                            <TierTag key={l} label={l} />
                          ))}
                        </div>
                      </div>
                      <div className="mt-1 text-[#4B5563]">
                        status={p.status} | guarantee={String(p.guarantee)} | range=
                        {p.status === 'GREY'
                          ? `GREY (${p.greyReason})`
                          : `[${p.loMl?.toFixed(1)}, ${
                              p.hiMl === Infinity ? '+Infinity' : p.hiMl?.toFixed(1)
                            }] mL`}
                      </div>
                    </div>
                  ))}
                </div>
              </section>

              <section className="border border-[#111315]/20 bg-white p-4 space-y-3">
                <h3 className="font-mono text-xs font-bold uppercase">
                  Clinical State Reducer (camera_live = {String(cameraLive)})
                </h3>
                <div className="border border-[#111315]/15 bg-[#F4F2EC] p-3 font-mono text-xs space-y-1.5">
                  <div>
                    stickyState:{' '}
                    <span className="font-bold underline">{labOutput.clinical.stickyState}</span>
                  </div>
                  <div>nurseState (locked first): {labOutput.clinical.nurseState}</div>
                  <div>cameraCandidate: {labOutput.clinical.cameraCandidate}</div>
                  <div>
                    shockIndexTriggered (&gt;= 0.9):{' '}
                    {String(labOutput.clinical.shockIndexTriggered)}
                  </div>
                  <div>coverage: {labOutput.clinical.coverage}</div>
                  <div>
                    canRaiseFromSubsetLb:{' '}
                    {String(labOutput.sessionEval.canRaiseCameraCandidateFromSubsetLb)}
                  </div>
                  <div>
                    hasUnknownNonPadAbsorbent:{' '}
                    {String(labOutput.sessionEval.hasUnknownNonPadAbsorbent)}
                  </div>
                </div>
                <p className="font-mono text-xs text-[#4B5563]">
                  When camera_live is false (v1 default), cameraCandidate is mechanically forced to
                  BLUE and engine output is ignored regardless of pad intervals. Note: parametric
                  intervals and sessions with unknown non-pad absorbents (e.g., gauze rolls) never
                  raise camera_candidate even when camera_live is true.
                </p>
              </section>
            </div>
          </div>
        )}

        {/* TAB 3: BUNDLE V2 SECURITY & ROLLBACK */}
        {tab === 'BUNDLE_SECURITY' && (
          <div className="space-y-4">
            <section className="border border-[#111315]/20 bg-white p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="font-mono text-xs font-bold uppercase tracking-wider">
                    Calibration Bundle v2 Verification Chain (WebCrypto ECDSA P-256 + SHA-256 + Rollback Guard)
                  </h2>
                  <p className="mt-1 font-mono text-xs text-[#4B5563]">
                    Strict order: SIGNATURE → CONTENT_HASH → SCHEMA → MIN_APP → ROLLBACK_GUARD → SANITY → ATOMIC LOAD. Any failure disables estimation (every pad GREY).
                  </p>
                </div>
                <button
                  onClick={runSecurityTamperChecks}
                  className="border border-[#111315] bg-[#111315] px-3 py-1.5 font-mono text-xs font-semibold text-[#F4F2EC]"
                >
                  Re-run Security &amp; Tamper Suite
                </button>
              </div>

              <div className="mt-4 divide-y divide-[#111315]/10 border border-[#111315]/15">
                {securityLog.map((row) => (
                  <div
                    key={row.check}
                    className="flex flex-wrap items-center justify-between gap-2 p-3 font-mono text-xs"
                  >
                    <div>
                      <div className="font-semibold">{row.check}</div>
                      <div className="text-[#4B5563]">
                        Failed at stage: <strong>{row.stage}</strong> — {row.detail}
                      </div>
                    </div>
                    <StatusBadge passed={row.refused} passText="REFUSED (SAFE)" failText="BREACH" />
                  </div>
                ))}
              </div>
            </section>
          </div>
        )}

        {/* TAB 4: RESONANCE MASS DSP (SHADOW ONLY) */}
        {tab === 'RESONANCE_SHADOW' && resonanceDemo && (
          <div className="space-y-6">
            <section className="border border-[#111315]/20 bg-white p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="font-mono text-xs font-bold uppercase tracking-wider">
                    Resonance Mass DSP — Shadow-Only Research Module (Part VII §7)
                  </h2>
                  <p className="mt-1 font-mono text-xs text-[#4B5563]">
                    Non-uniform raw timestamps → 0.5 s transient drop → 3D PCA → FFT peak → Raw-timestamp Levenberg–Marquardt → 3-part σ_f + split-half disagreement rejection.
                  </p>
                </div>
                <TierTag label="SHADOW_ONLY (unlocked=false)" />
              </div>

              <div className="mt-4 grid grid-cols-1 gap-4 font-mono text-xs md:grid-cols-4">
                <label className="block">
                  Synthetic fluid mass (g): {resTrueMassG} g
                  <input
                    type="range"
                    min={20}
                    max={200}
                    value={resTrueMassG}
                    onChange={(e) => setResTrueMassG(Number(e.target.value))}
                    className="block w-full"
                  />
                </label>
                <label className="block">
                  Timestamp jitter amp: {(resJitterFrac * 100).toFixed(1)}%
                  <input
                    type="range"
                    min={0}
                    max={0.25}
                    step={0.01}
                    value={resJitterFrac}
                    onChange={(e) => setResJitterFrac(Number(e.target.value))}
                    className="block w-full"
                  />
                </label>
                <label className="block">
                  Empty-rig clamp drift: {(resClampDriftFrac * 100).toFixed(2)}% (limit 0.50%)
                  <input
                    type="range"
                    min={0}
                    max={0.012}
                    step={0.001}
                    value={resClampDriftFrac}
                    onChange={(e) => setResClampDriftFrac(Number(e.target.value))}
                    className="block w-full"
                  />
                </label>
                <label className="block">
                  2nd-half clamp slip Δf: {resSplitSlipHz.toFixed(2)} Hz
                  <input
                    type="range"
                    min={0}
                    max={0.40}
                    step={0.02}
                    value={resSplitSlipHz}
                    onChange={(e) => setResSplitSlipHz(Number(e.target.value))}
                    className="block w-full"
                  />
                </label>
              </div>

              <div className="mt-4 grid grid-cols-1 gap-4 font-mono text-xs md:grid-cols-2">
                <div className="border border-[#111315]/15 bg-[#F4F2EC] p-3 space-y-1">
                  <div className="flex items-center justify-between font-bold">
                    <span>DSP Output (MassObs or null — no partial credit)</span>
                    <StatusBadge
                      passed={resonanceDemo.dsp.massObs !== null}
                      passText="GATES PASSED (SHADOW)"
                      failText="REJECTED (null)"
                    />
                  </div>
                  <div>True freq f: {resonanceDemo.fBase.toFixed(5)} Hz</div>
                  <div>
                    Fitted freq f: {resonanceDemo.dsp.diagnostics.fittedFreqHz.toFixed(5)} Hz |
                    R²={resonanceDemo.dsp.diagnostics.r2.toFixed(5)} | SNR=
                    {resonanceDemo.dsp.diagnostics.snrDb.toFixed(1)} dB
                  </div>
                  <div>
                    Sample rate: {resonanceDemo.dsp.diagnostics.meanSampleRateHz.toFixed(1)} Hz |
                    Jitter CV: {(resonanceDemo.dsp.diagnostics.jitterCv * 100).toFixed(2)}% |
                    PCA dominance: {(resonanceDemo.dsp.diagnostics.axisDominance * 100).toFixed(1)}%
                  </div>
                  <div>
                    σ_f components (Hz): LM_AR1=
                    {resonanceDemo.dsp.diagnostics.sigmaFLmInflatedHz.toFixed(5)}, splitHalf=
                    {resonanceDemo.dsp.diagnostics.sigmaFSplitHalfHz.toFixed(5)}, floor=
                    {resonanceDemo.dsp.diagnostics.sigmaFFloorHz.toFixed(5)} → max=
                    {resonanceDemo.dsp.diagnostics.sigmaFFinalHz.toFixed(5)}
                  </div>
                  <div>
                    MassObs:{' '}
                    {resonanceDemo.dsp.massObs
                      ? `δm=${resonanceDemo.dsp.massObs.deltaMassGrams.toFixed(2)} ± ${resonanceDemo.dsp.massObs.sigmaDeltaMassGrams.toFixed(2)} g (s_M=${resonanceDemo.dsp.massObs.sM.toFixed(4)})`
                      : `null (failed gates: ${resonanceDemo.dsp.diagnostics.failedGates.join(', ')})`}
                  </div>
                </div>

                <div className="border border-[#111315]/15 bg-[#F4F2EC] p-3 space-y-1">
                  <div className="font-bold">Unlock Gate Status</div>
                  <div>boundUnlocked: {String(resonanceDemo.unlockCheck.boundUnlocked)}</div>
                  <div>
                    fusedUnlockedStrata: {resonanceDemo.unlockCheck.fusedUnlockedStrata.size}
                  </div>
                  <div className="text-[#4B5563]">
                    {resonanceDemo.unlockCheck.reasons.join('; ')}
                  </div>
                </div>
              </div>
            </section>
          </div>
        )}
      </main>
    </div>
  );
}
