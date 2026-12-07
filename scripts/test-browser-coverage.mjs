import { spawn } from "node:child_process";
import {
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
const withFamilies = process.argv.includes("--with-families");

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
    process.exit(130);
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

  await esbuild.build({
    entryPoints: [join(root, "src/index.ts")],
    bundle: true,
    format: "esm",
    outfile: join(distDir, "crychart.js"),
    sourcemap: false,
    target: "es2022",
    plugins: [istanbulPlugin],
  });
  await esbuild.build({
    entryPoints: [join(root, "examples/main.ts")],
    bundle: true,
    format: "esm",
    outfile: join(distDir, "gallery.js"),
    sourcemap: false,
    target: "es2022",
    plugins: [istanbulPlugin],
  });

  const suites = [
    { name: "test:browser", script: "scripts/browser-test.mjs" },
    { name: "test:gallery", script: "scripts/test-gallery.mjs" },
    {
      name: "test:browser:opentest",
      script: "scripts/test-opentest-multichart-visible.mjs",
    },
  ];
  if (withFamilies && existsSync(join(root, "scripts/test-opentest-families-visible.mjs"))) {
    suites.push({
      name: "test:opentest-families",
      script: "scripts/test-opentest-families-visible.mjs",
    });
  }

  const suiteResults = [];
  for (const suite of suites) {
    const suiteDumpDir = join(dumpDir, suite.name.replace(/[^a-zA-Z0-9._-]+/g, "_"));
    mkdirSync(suiteDumpDir, { recursive: true });
    const code = await runCommand(process.execPath, [suite.script], {
      CRYCHART_COVERAGE_DIR: suiteDumpDir,
    });
    if (code !== 0) {
      throw new Error(`Browser coverage suite failed: ${suite.name} (exit ${code})`);
    }
    const files = readdirSync(suiteDumpDir).filter((f) => f.endsWith(".json"));
    const suiteMap = libCoverage.createCoverageMap(structuredClone(baselineJSON));
    for (const f of files) {
      const payload = JSON.parse(readFileSync(join(suiteDumpDir, f), "utf8"));
      if (payload) suiteMap.merge(structuredClone(payload));
    }
    suiteResults.push({
      name: suite.name,
      dumps: files.length,
      map: suiteMap,
      summary: suiteMap.getCoverageSummary().toJSON(),
    });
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

  const outPath = join(outDir, "summary.json");
  writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n");
  console.log(
    JSON.stringify(
      {
        outPath,
        sourceFiles: report.sourceFiles,
        total: {
          branches: `${total.branches.pct}% (${total.branches.covered}/${total.branches.total})`,
          statements: `${total.statements.pct}% (${total.statements.covered}/${total.statements.total})`,
          functions: `${total.functions.pct}% (${total.functions.covered}/${total.functions.total})`,
          lines: `${total.lines.pct}% (${total.lines.covered}/${total.lines.total})`,
        },
        suites: report.suites.map((s) => ({
          name: s.name,
          branches: `${s.branches.pct}% (${s.branches.covered}/${s.branches.total})`,
        })),
        zeroBranchFiles: report.zeroBranchFiles,
      },
      null,
      2,
    ),
  );
} finally {
  restoreDist();
}
