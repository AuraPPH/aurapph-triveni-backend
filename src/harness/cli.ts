/**
 * Headless CLI entry point for running the complete TRIVENI verification suite in Node.
 * Run with: npx tsx src/harness/cli.ts
 * Usage:    npx tsx src/harness/cli.ts --help
 */

import { runFullSuite } from './runSuite';

const nodeProcess = (
  globalThis as {
    process?: {
      argv?: readonly string[];
      exit?: (code: number) => never;
    };
  }
).process;

const USAGE = `Usage: npx tsx src/harness/cli.ts [sessions-per-scenario]
       npx tsx src/harness/cli.ts --help

Runs the complete TRIVENI verification suite (golden vectors, property
tests, a synthetic calibration round-trip, and scenarios S1-S8).

Arguments:
  sessions-per-scenario  Optional positive integer: how many synthetic
                         sessions to run per scenario. Defaults to 2000;
                         values below 2000 are raised to 2000 internally.
  -h, --help             Print this usage text and exit without running
                         the suite.

Exit codes:
  0  The suite passed, or this help text was printed.
  1  The suite ran and a check failed, or it errored.
  2  Invalid arguments (unknown flag, extra argument, or a
     sessions-per-scenario value that is not a positive integer).`;

async function main() {
  const args = nodeProcess?.argv?.slice(2) ?? [];
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(USAGE);
    return;
  }
  if (args.length > 1 || (args.length === 1 && args[0].startsWith('-'))) {
    console.error(`Unknown argument: ${args.join(' ')}\n\n${USAGE}`);
    nodeProcess?.exit?.(2);
    return;
  }
  const sessionsArg = args[0];
  const sessions = sessionsArg === undefined ? 2000 : Number(sessionsArg);
  if (!Number.isSafeInteger(sessions) || sessions <= 0) {
    console.error(
      `Usage: npx tsx src/harness/cli.ts [sessions-per-scenario]\n` +
        `  sessions-per-scenario must be a positive integer, got: ${sessionsArg}`,
    );
    nodeProcess?.exit?.(2);
    return;
  }
  console.log(`=== TRIVENI Backend Verification Suite (N=${sessions} sessions/scenario) ===`);
  const report = await runFullSuite({
    sessionsPerScenario: sessions,
    propertyTrials: 200,
    onProgress: (msg) => console.log(`  [progress] ${msg}`),
  });

  console.log('\n--- GOLDEN VECTORS (tol 1e-9) ---');
  for (const g of report.goldenVectors) {
    console.log(
      `  [${g.passed ? 'PASS' : 'FAIL'}] ${g.id} ${g.name} | maxErr=${g.maxAbsError} | ${g.details}`,
    );
  }

  console.log('\n--- PROPERTY TESTS ---');
  for (const p of report.propertyTests) {
    console.log(
      `  [${p.passed ? 'PASS' : 'FAIL'}] ${p.id} (${p.trials} trials) ${p.name}${p.failureDetail ? ` -> ${p.failureDetail}` : ''}`,
    );
  }

  console.log('\n--- CALIBRATION PIPELINE ROUND-TRIP (SYNTHETIC) ---');
  console.log(
    `  [${report.calibrationRoundTrip.passed ? 'PASS' : 'FAIL'}] bundle=${report.calibrationRoundTrip.bundleId} sha=${report.calibrationRoundTrip.contentSha256.slice(0, 16)}... promoted=${report.calibrationRoundTrip.promotedStrataCount}`,
  );
  console.log(`    samplePad:     ${report.calibrationRoundTrip.samplePadSummary}`);
  console.log(`    sampleSession: ${report.calibrationRoundTrip.sampleSessionSummary}`);

  console.log('\n--- SCENARIOS S1-S8 ---');
  for (const s of report.scenarios) {
    console.log(
      `  [${s.passed ? 'PASS' : 'FAIL'}] ${s.id} (N=${s.sessionsRun}) ${s.title} | ${s.primaryMetricLabel}: ${s.primaryMetricValue}`,
    );
    console.log(`    metrics=${JSON.stringify(s.metrics)}`);
  }

  console.log(
    `\n=== SUMMARY: ${report.allPassed ? 'ALL PASSED' : 'FAILURES DETECTED'} in ${report.durationMs} ms ===`,
  );
  if (!report.allPassed) {
    nodeProcess?.exit?.(1);
  }
}

main().catch((err) => {
  console.error(err);
  nodeProcess?.exit?.(1);
});
