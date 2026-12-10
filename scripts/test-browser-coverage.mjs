import { spawn } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import * as esbuild from "esbuild";
import libCoverage from "istanbul-lib-coverage";
import { createInstrumenter } from "istanbul-lib-instrument";

const root = resolve(process.cwd());
const outDir = resolve(
  root,
  process.env.CRYCHART_UI_COVERAGE_OUT ?? "codex_artifact/ui-coverage",
);
const dumpDir = resolve(root, `.cache/ui-cov-dumps-${process.pid}`);
const distDir = resolve(root, "dist");
const backupDir = resolve(root, `.cache/dist-backup-${process.pid}`);
const policyPath = resolve(root, "docs/ui-coverage-policy.json");

const modeArg = process.argv.find((a) => a.startsWith("--mode="));
const mode = modeArg ? modeArg.slice("--mode=".length) : "ci";
if (mode !== "ci" && mode !== "full") {
  throw new Error(`Unsupported --mode=${mode}; expected ci or full`);
}
const enforce = process.argv.includes("--enforce");

function walkTs(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walkTs(full));
    else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) out.push(full);
  }
  return out.sort();
}

function runCommand(cmd, args, env) {
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, {
      cwd: root,
      env: { ...process.env, ...env },
      stdio: "inherit",
    });
    child.on("close", (code) => resolvePromise(code ?? 1));
  });
}

let restored = false;
function restoreDist() {
  if (restored) return;
  restored = true;
  rmSync(dumpDir, { recursive: true, force: true });
  if (existsSync(backupDir)) {
    rmSync(distDir, { recursive: true, force: true });
    cpSync(backupDir, distDir, { recursive: true });
    rmSync(backupDir, { recursive: true, force: true });
  }
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    restoreDist();
    process.exit(sig === "SIGINT" ? 130 : 143);
  });
}

mkdirSync(outDir, { recursive: true });
rmSync(dumpDir, { recursive: true, force: true });
mkdirSync(dumpDir, { recursive: true });

// Back up clean dist/ before building instrumented bundles so dist/ is never left instrumented.
// If a previous run was hard-killed (e.g., SIGKILL), rebuild clean dist/ before snapshotting.
const mainBundlePath = join(distDir, "crychart.js");
const hasCleanDist =
  existsSync(mainBundlePath) &&
  !readFileSync(mainBundlePath, "utf8").includes("__coverage__");
if (hasCleanDist) {
  rmSync(backupDir, { recursive: true, force: true });
  cpSync(distDir, backupDir, { recursive: true });
} else {
  const buildCode = await runCommand(process.execPath, ["scripts/build.mjs"], {});
  if (buildCode !== 0) throw new Error("Initial clean build failed");
  rmSync(backupDir, { recursive: true, force: true });
  cpSync(distDir, backupDir, { recursive: true });
}

function buildMarkdownSummary(report, policyResult) {
  const lines = [
    `## CRYChart UI Automated Coverage (\`--mode=${report.mode}\`)`,
    "",
    `- **Branches**: **${report.total.branches.pct}%** (${report.total.branches.covered}/${report.total.branches.total})`,
    `- **Statements**: ${report.total.statements.pct}% (${report.total.statements.covered}/${report.total.statements.total})`,
    `- **Functions**: ${report.total.functions.pct}% (${report.total.functions.covered}/${report.total.functions.total})`,
    `- **Lines**: ${report.total.lines.pct}% (${report.total.lines.covered}/${report.total.lines.total})`,
    "",
    "### Suite Breakdown",
    "",
    "| Suite | Dumps | Branches |",
    "| --- | ---: | ---: |",
    ...report.suites.map(
      (s) => `| \`${s.name}\` | ${s.dumps} | ${s.branches.pct}% (${s.branches.covered}/${s.branches.total}) |`,
    ),
    "",
  ];
  if (policyResult) {
    lines.push("### Policy Enforcement", "");
    lines.push(`- Status: **${policyResult.passed ? "PASSED" : "FAILED"}**`);
    if (policyResult.moduleChecks.length) {
      lines.push("", "| Module | Branch Coverage | Floor | Status |", "| --- | ---: | ---: | --- |");
      for (const m of policyResult.moduleChecks) {
        lines.push(`| \`${m.file}\` | ${m.actual}% | ${m.floor}% | ${m.passed ? "PASS" : "FAIL"} |`);
      }
    }
    if (policyResult.violations.length) {
      lines.push("", "#### Violations", ...policyResult.violations.map((v) => `- ${v}`));
    }
    lines.push("");
  }
  const uncovTop = [...report.perFile]
    .sort((a, b) => (b.branches.total - b.branches.covered) - (a.branches.total - a.branches.covered))
    .slice(0, 12);
  lines.push("### Top Uncovered Modules", "", "| File | Branches | Missed |", "| --- | ---: | ---: |");
  for (const f of uncovTop) {
    lines.push(`| \`${f.file}\` | ${f.branches.pct}% (${f.branches.covered}/${f.branches.total}) | ${f.branches.total - f.branches.covered} |`);
  }
  lines.push("");
  return lines.join("\n");
}

function evaluatePolicy(report) {
  if (!existsSync(policyPath)) {
    throw new Error(`Missing coverage policy file: ${policyPath}`);
  }
  const policy = JSON.parse(readFileSync(policyPath, "utf8"));
  const modePolicy = policy.modes?.[report.mode] ?? policy.modes?.ci;
  if (!modePolicy) throw new Error(`Policy missing mode config for ${report.mode}`);

  const violations = [];
  const globalFloors = modePolicy.globalFloors ?? {};
  for (const metric of ["branches", "statements", "functions", "lines"]) {
    const floor = globalFloors[metric];
    if (typeof floor === "number" && report.total[metric].pct < floor) {
      violations.push(
        `Global ${metric} coverage ${report.total[metric].pct}% < floor ${floor}%`,
      );
    }
  }

  const byFile = new Map(report.perFile.map((f) => [f.file, f]));
  const moduleChecks = [];
  for (const [file, floor] of Object.entries(modePolicy.moduleFloors ?? {})) {
    const entry = byFile.get(file);
    const actual = entry ? entry.branches.pct : 0;
    const passed = actual >= floor;
    moduleChecks.push({ file, actual, floor, passed });
    if (!passed) {
      violations.push(`Module ${file} branch coverage ${actual}% < floor ${floor}%`);
    }
  }

  const allowZero = new Set((modePolicy.zeroBranchAllowlist ?? []).map((item) => item.file));
  for (const z of report.zeroBranchFiles) {
    if (!allowZero.has(z.file)) {
      violations.push(`Unallowlisted 0% branch file: ${z.file} (${z.branches} branches)`);
    }
  }

  return { passed: violations.length === 0, violations, moduleChecks };
}

try {
  const instrumenter = createInstrumenter({
    compact: false,
    esModules: true,
    produceSourceMap: false,
    coverageVariable: "__coverage__",
  });

  const allSrcFiles = walkTs(join(root, "src"));
  const baselineMap = libCoverage.createCoverageMap({});
  const instrumentedCache = new Map();

  for (const absPath of allSrcFiles) {
    const tsCode = readFileSync(absPath, "utf8");
    const transformed = esbuild.transformSync(tsCode, {
      loader: "ts",
      target: "es2022",
      sourcefile: absPath,
    });
    const instCode = instrumenter.instrumentSync(transformed.code, absPath);
    const fileCov = instrumenter.lastFileCoverage();
    if (fileCov) baselineMap.merge({ [absPath]: fileCov });
    instrumentedCache.set(absPath, instCode);
  }
  const baselineJSON = JSON.parse(JSON.stringify(baselineMap));

  const istanbulPlugin = {
    name: "istanbul-src-instrument",
    setup(build) {
      build.onLoad({ filter: /\.ts$/ }, (args) => {
        const code = instrumentedCache.get(resolve(args.path));
        if (code !== undefined) return { contents: code, loader: "js" };
        return null;
      });
    },
  };

  const bundleTargets = [
    ["src/index.ts", "crychart.js"],
    ["src/themes.ts", "themes.js"],
    ["examples/main.ts", "gallery.js"],
    ["examples/official/main.ts", "official.js"],
    ["examples/opentest-lab/main.ts", "opentest-lab.js"],
  ];
  for (const [entry, outName] of bundleTargets) {
    const absEntry = join(root, entry);
    if (!existsSync(absEntry)) continue;
    await esbuild.build({
      entryPoints: [absEntry],
      bundle: true,
      format: "esm",
      outfile: join(distDir, outName),
      sourcemap: false,
      target: "es2022",
      plugins: [istanbulPlugin],
    });
  }

  const suites = [
    { name: "test:browser", script: "scripts/browser-test.mjs", minDumps: 2 },
    { name: "test:gallery", script: "scripts/test-gallery.mjs", minDumps: 1 },
    { name: "test:browser:opentest", script: "scripts/test-opentest-multichart-visible.mjs", minDumps: 1 },
    { name: "test:browser:highload", script: "scripts/test-browser-highload-edge.mjs", minDumps: 1 },
    { name: "test:browser:interactions", script: "scripts/test-browser-ui-interactions.mjs", minDumps: 1 },
    { name: "test:mesh3d", script: "scripts/test-mesh3d-visible.mjs", minDumps: 1 },
    { name: "test:3d-palette", script: "scripts/test-3d-palette-visible.mjs", minDumps: 1 },
    {
      name: "test:opentest-families",
      script: "scripts/test-opentest-families-visible.mjs",
      env: { CRYCHART_OPENTEST_LAB_BUNDLE: "/dist/opentest-lab.js" },
      minDumps: 1,
    },
    { name: "test:root-official", script: "scripts/test-root-official-visible.mjs", minDumps: 12 },
  ];
  if (mode === "full" && existsSync(join(root, "scripts/test-official-functional-visible.mjs"))) {
    suites.push({
      name: "test:official-functional",
      script: "scripts/test-official-functional-visible.mjs",
      minDumps: 1,
    });
  }

  const suiteResults = [];
  const suiteFailures = [];
  for (const suite of suites) {
    const suiteDumpDir = join(dumpDir, suite.name.replace(/[^a-zA-Z0-9._-]+/g, "_"));
    mkdirSync(suiteDumpDir, { recursive: true });
    const code = await runCommand(process.execPath, [suite.script], {
      ...(suite.env ?? {}),
      CRYCHART_COVERAGE_DIR: suiteDumpDir,
    });
    const files = readdirSync(suiteDumpDir).filter((f) => f.endsWith(".json"));
    const suiteMap = libCoverage.createCoverageMap(structuredClone(baselineJSON));
    for (const f of files) {
      const payload = JSON.parse(readFileSync(join(suiteDumpDir, f), "utf8"));
      if (payload) suiteMap.merge(structuredClone(payload));
    }
    suiteResults.push({
      name: suite.name,
      dumps: files.length,
      exitCode: code,
      map: suiteMap,
      summary: suiteMap.getCoverageSummary().toJSON(),
    });
    if (code !== 0) {
      suiteFailures.push(`Browser coverage suite failed: ${suite.name} (exit ${code})`);
    } else if (files.length < (suite.minDumps ?? 1)) {
      suiteFailures.push(`Browser coverage suite ${suite.name} produced ${files.length} dumps < expected ${suite.minDumps ?? 1}`);
    }
  }

  const merged = libCoverage.createCoverageMap(structuredClone(baselineJSON));
  for (const r of suiteResults) {
    merged.merge(JSON.parse(JSON.stringify(r.map)));
  }
  const total = merged.getCoverageSummary().toJSON();
  const perFile = merged
    .files()
    .map((f) => {
      const s = merged.fileCoverageFor(f).toSummary().toJSON();
      return {
        file: relative(root, f).replaceAll("\\", "/"),
        statements: s.statements,
        branches: s.branches,
        functions: s.functions,
        lines: s.lines,
      };
    })
    .sort((a, b) => a.branches.pct - b.branches.pct);

  const report = {
    createdAt: new Date().toISOString(),
    mode,
    sourceFiles: allSrcFiles.length,
    suites: suiteResults.map((r) => ({
      name: r.name,
      dumps: r.dumps,
      statements: r.summary.statements,
      branches: r.summary.branches,
      functions: r.summary.functions,
      lines: r.summary.lines,
    })),
    total,
    zeroBranchFiles: perFile
      .filter((f) => f.branches.total > 0 && f.branches.covered === 0)
      .map((f) => ({ file: f.file, branches: f.branches.total })),
    perFile,
  };

  const policyResult = enforce || existsSync(policyPath) ? evaluatePolicy(report) : null;
  const outPath = join(outDir, "summary.json");
  const mdPath = join(outDir, "summary.md");
  writeFileSync(outPath, JSON.stringify({ ...report, policy: policyResult }, null, 2) + "\n");
  const markdown = buildMarkdownSummary(report, policyResult);
  writeFileSync(mdPath, markdown);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  }

  console.log(
    JSON.stringify(
      {
        outPath,
        mdPath,
        mode,
        sourceFiles: report.sourceFiles,
        total: {
          branches: `${total.branches.pct}% (${total.branches.covered}/${total.branches.total})`,
          statements: `${total.statements.pct}% (${total.statements.covered}/${total.statements.total})`,
          functions: `${total.functions.pct}% (${total.functions.covered}/${total.functions.total})`,
          lines: `${total.lines.pct}% (${total.lines.covered}/${total.lines.total})`,
        },
        suites: report.suites.map((s) => ({
          name: s.name,
          dumps: s.dumps,
          branches: `${s.branches.pct}% (${s.branches.covered}/${s.branches.total})`,
        })),
        zeroBranchFiles: report.zeroBranchFiles,
        policy: policyResult
          ? { passed: policyResult.passed, violations: policyResult.violations }
          : null,
      },
      null,
      2,
    ),
  );

  if (suiteFailures.length > 0) {
    console.error("Browser coverage suite errors:\n" + suiteFailures.map((v) => `  - ${v}`).join("\n"));
    process.exitCode = 1;
  } else if (enforce && policyResult && !policyResult.passed) {
    console.error("UI coverage policy failed:\n" + policyResult.violations.map((v) => `  - ${v}`).join("\n"));
    process.exitCode = 1;
  }
} finally {
  restoreDist();
}
