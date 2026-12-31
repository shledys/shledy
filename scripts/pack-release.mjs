#!/usr/bin/env node
// Builds the public alpha release artifacts:
//   dist/release/shledy-<version>.tgz   (private: false, npm/release-ready)
//   dist/release/github-shledy/         (clean, buildable public GitHub source mirror)
//   dist/release/site/                  (deploy-ready shledy.com static site + install.ps1 + SHA256SUMS.txt)
//   dist/release/SHA256SUMS.txt
// Fails closed if any hygiene or English-only violation is detected.
import { build } from 'esbuild';
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = resolve(process.argv[2] ?? join(ROOT, 'dist', 'release'));
const readJson = p => JSON.parse(readFileSync(join(ROOT, p), 'utf8'));
const pkg = readJson('package.json');
const pi = readJson('pi/package.json');
const rootTsconfig = readJson('tsconfig.json');
const check = (ok, msg) => { if (!ok) throw new Error(msg); };

const REPO_URL = 'https://github.com/shledys/shledy';

// Encoded patterns keep this script itself 100% ASCII/English and free of internal literal strings.
const FORBIDDEN_PATTERNS = [
  /\u0434\u0443\u0445\u043b\u0435\u0441\u0441|\x64ukhless|\x66ob_pinyin|oc_sk_[A-Za-z0-9_-]{12,}|codex-primary-runtime|C:\\Users\\|Users[\\/]\u041c\u0430\u043a\u0441\u0438\u043c/iu,
  /(?<![\u0410-\u042f\u0430-\u044f\u0401\u0451])\u041c\u0430\u043a\u0441\u0438\u043c(?![\u0410-\u042f\u0430-\u044f\u0401\u0451])/u,
];
const CYRILLIC_RE = /[\u0410-\u042f\u0430-\u044f\u0401\u0451]/;
const TEXT_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.json', '.md', '.txt', '.rs', '.toml', '.lock', '.ps1', '.cmd', '.svg', '.yml', '.yaml', '.html', '.css', '.gitignore', '']);

const matchForbidden = text => {
  for (const re of FORBIDDEN_PATTERNS) {
    const m = text.match(re);
    if (m) return m[0];
  }
  return null;
};

function findNpmCli() {
  const cands = [
    process.env.npm_execpath,
    join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs', 'nodejs', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js',
  ].filter(Boolean);
  return cands.find(p => existsSync(p)) ?? null;
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function scanTreeForLeaks(dir, label) {
  const hits = [];
  const walk = cur => {
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, ent.name);
      const rel = relative(dir, full).replaceAll('\\', '/');
      if (matchForbidden(rel)) hits.push(`${label}:path:${rel}`);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        const ext = extname(ent.name).toLowerCase();
        if (!TEXT_EXTS.has(ext)) continue;
        if (rel === 'scripts/pack-release.mjs') continue;
        const text = readFileSync(full, 'utf8');
        const m = matchForbidden(text);
        if (m) hits.push(`${label}:content:${rel} -> ${m}`);
      }
    }
  };
  walk(dir);
  return hits;
}

function isStrictEnglishFile(rel) {
  if (rel === 'product/090/src/mono.mjs') return false; // intentional multilingual prompt recognition in taskMode
  return (
    /^(?:README|CHANGELOG|SECURITY|THIRD_PARTY_NOTICES)\.md$/.test(rel) ||
    /^(?:package|tsconfig)\.json$/.test(rel) ||
    rel === '.gitignore' ||
    rel.startsWith('.github/') ||
    rel.startsWith('docs/') ||
    rel.startsWith('site/') ||
    rel.startsWith('scripts/') ||
    rel === 'pi/intelligence-r04/README.md' ||
    rel === 'src/tools/runners/index.ts' ||
    rel === 'pi/demo.mjs' ||
    rel === 'pi/cycle-060/demo.mjs' ||
    rel.startsWith('product/090/src/')
  );
}

function scanEnglishOnly(dir, label, allFiles = false) {
  const hits = [];
  const walk = cur => {
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, ent.name);
      const rel = relative(dir, full).replaceAll('\\', '/');
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        const ext = extname(ent.name).toLowerCase();
        if (!TEXT_EXTS.has(ext)) continue;
        if (!allFiles && !isStrictEnglishFile(rel)) continue;
        const text = readFileSync(full, 'utf8');
        if (CYRILLIC_RE.test(text)) hits.push(`${label}:non-english:${rel}`);
      }
    }
  };
  walk(dir);
  return hits;
}

function collectRuntimeTsClosure(runtimeDistFiles) {
  const queue = runtimeDistFiles
    .filter(p => p.startsWith('dist/src/') && p.endsWith('.js'))
    .map(p => p.replace(/^dist\//, '').replace(/\.js$/, '.ts'));
  const seen = new Set(queue);
  const importRe = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
  while (queue.length) {
    const rel = queue.shift();
    const abs = join(ROOT, rel);
    if (!existsSync(abs)) continue;
    const text = readFileSync(abs, 'utf8');
    for (const m of text.matchAll(importRe)) {
      const spec = m[1].replace(/\.js$/, '.ts');
      let cand = resolve(dirname(abs), spec);
      if (!cand.endsWith('.ts')) cand += '.ts';
      if (!existsSync(cand)) cand = resolve(dirname(abs), m[1], 'index.ts');
      if (existsSync(cand)) {
        const nextRel = relative(ROOT, cand).replaceAll('\\', '/');
        if (nextRel.startsWith('src/') && !seen.has(nextRel)) {
          seen.add(nextRel);
          queue.push(nextRel);
        }
      }
    }
  }
  return [...seen].sort();
}

const stage = mkdtempSync(join(tmpdir(), 'sh-release-'));
const mirrorDir = join(OUT, 'github-shledy');
const siteOutDir = join(OUT, 'site');
const npm = findNpmCli();
check(npm && existsSync(npm), 'npm-cli.js not found');

try {
  // 1. Assemble public npm/release tarball from runtime import graph
  const { metafile } = await build({
    absWorkingDir: ROOT,
    entryPoints: [
      'scripts/shledy.mjs',
      'pi/product-010/session.mjs',
      'pi/product-010/compatible.mjs',
      'pi/core-080/extension.mjs',
      'pi/apply.mjs',
      'pi/engine.mjs',
      'pi/opencode-go.mjs',
      'pi/ui-format.mjs',
    ],
    platform: 'node',
    bundle: true,
    packages: 'external',
    format: 'esm',
    metafile: true,
    write: false,
    outdir: 'tmp',
    logLevel: 'silent',
  });

  const inputs = Object.keys(metafile.inputs).map(p => p.replaceAll('\\', '/'));
  const files = new Set();
  function add(rel, src = rel) {
    check(!rel.split('/').some(x => !x || x === '..' || x.startsWith('.') || x === 'node_modules'), 'Unsafe file ' + rel);
    const path = join(ROOT, src);
    const target = join(stage, rel);
    const st = lstatSync(path);
    check(st.isFile() && !st.isSymbolicLink(), 'Unsafe input ' + src);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(path, target);
    files.add(rel);
  }

  for (const p of inputs) {
    if (p === 'package.json' || p === 'pi/package.json') continue;
    check(
      /^(?:scripts\/shledy\.mjs|pi\/.+\.mjs|dist\/src\/.+\.js|product\/090\/src\/.+\.mjs|arena\/lib\/(?:ledger|contracts|integrity)\.mjs|tournament\/(?:bridge|codex|competitors|launch)\.mjs)$/.test(p) &&
      !/(?:^|\/)(?:tests?|reports?|fixtures?|bench|qa)(?:\/|\.)|\.test\./.test(p),
      'Unexpected runtime file ' + p,
    );
    add(p);
  }

  for (const doc of [
    'LICENSE',
    'README.md',
    'CHANGELOG.md',
    'SECURITY.md',
    'THIRD_PARTY_NOTICES.md',
    'licenses/OpenCode-MIT.txt',
    'licenses/FreeHand-MIT.txt',
    'licenses/FreeHand-THIRD_PARTY_NOTICES.md',
    'pi/mono/shledy.svg',
    'docs/mono-020.md',
    'docs/alpha-010.md',
    'scripts/install.ps1',
  ]) {
    add(doc);
  }

  const r03Addon = 'native/intelligence-r03/target/release/shledy_intelligence_r03.node';
  const r04Exe = 'native/intelligence-r04/target/release/shledy-intelligence-r04.exe';
  const broker = 'native/windows/build/arena/arena.exe';
  if (process.platform === 'win32' && process.arch === 'x64') {
    check(existsSync(join(ROOT, r03Addon)), 'Missing R03 native addon');
    check(existsSync(join(ROOT, r04Exe)), 'Missing R04 native executable');
    check(sha256File(join(ROOT, broker)) === '8033054680082d4cab3b1a07f0ef644fb13cd2f7f4e84d527bf39e698e9e8e95', 'Windows isolation helper mismatch');
    add(r03Addon);
    add(r04Exe);
    add(broker);
  }

  const dependencies = {
    ...pi.dependencies,
    '@earendil-works/pi-tui': pi.dependencies['@earendil-works/pi-coding-agent'],
    ...readJson('pi/core-071/parser/package.json').dependencies,
    jose: pkg.dependencies.jose,
  };
  for (const value of Object.values(metafile.inputs)) {
    for (const item of value.imports) {
      if (item.external && !item.path.startsWith('node:')) {
        check(Object.hasOwn(dependencies, item.path) || Object.hasOwn(pkg.optionalDependencies, item.path), 'Missing dependency ' + item.path);
      }
    }
  }

  function writeManifest(rel, data) {
    writeFileSync(join(stage, rel), JSON.stringify(data, null, 2) + '\n');
    files.add(rel);
  }

  const commonMeta = {
    name: pkg.name,
    version: pkg.version,
    description: pkg.description,
    private: false,
    type: 'module',
    license: pkg.license,
    homepage: 'https://shledy.com',
    repository: { type: 'git', url: `${REPO_URL}.git` },
    bugs: { url: `${REPO_URL}/issues` },
    keywords: ['coding-agent', 'cli', 'ai', 'rust', 'developer-tools'],
    engines: pkg.engines,
    bin: { shledy: pkg.bin.shledy },
  };

  writeManifest('pi/package.json', {
    name: pi.name,
    private: true,
    type: 'module',
    version: pkg.version,
  });
  writeManifest('package.json', {
    ...commonMeta,
    ...(files.has(r03Addon) ? { os: ['win32'], cpu: ['x64'] } : {}),
    dependencies,
    optionalDependencies: pkg.optionalDependencies,
  });

  // 2. Build clean, standalone, buildable public GitHub source mirror
  mkdirSync(OUT, { recursive: true });
  rmSync(mirrorDir, { recursive: true, force: true, maxRetries: 4 });
  mkdirSync(mirrorDir, { recursive: true });

  const copyIntoMirror = rel => {
    const src = join(ROOT, rel);
    const dst = join(mirrorDir, rel);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
  };
  const writeIntoMirror = (rel, content) => {
    const dst = join(mirrorDir, rel);
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(dst, content);
  };

  // Copy all runtime JS/MJS/docs/licenses from the tarball stage (excluding compiled binaries & dist/src)
  for (const rel of files) {
    if (rel.startsWith('dist/') || rel.endsWith('.exe') || rel.endsWith('.node')) continue;
    if (rel === 'package.json') continue;
    if (rel === 'pi/package.json') {
      mkdirSync(dirname(join(mirrorDir, rel)), { recursive: true });
      copyFileSync(join(stage, rel), join(mirrorDir, rel));
      continue;
    }
    copyIntoMirror(rel);
  }

  // Dedicated public source package.json with clean scripts and devDependencies
  writeIntoMirror('package.json', JSON.stringify({
    ...commonMeta,
    scripts: {
      build: 'tsc',
      typecheck: 'tsc --noEmit',
      start: 'node scripts/shledy.mjs',
      'test:mono': 'node --test pi/mono/*.test.mjs',
      'test:r04': 'node --test pi/intelligence-r04/engine.test.mjs',
      'pack:alpha': 'node scripts/pack-alpha.mjs',
      'pack:release': 'node scripts/pack-release.mjs',
    },
    dependencies,
    optionalDependencies: pkg.optionalDependencies,
    devDependencies: {
      '@types/node': pkg.devDependencies['@types/node'],
      esbuild: '0.28.2',
      typescript: pkg.devDependencies.typescript,
    },
  }, null, 2) + '\n');

  writeIntoMirror('tsconfig.json', JSON.stringify({
    compilerOptions: rootTsconfig.compilerOptions,
    include: ['src/**/*.ts'],
    exclude: ['node_modules', 'dist'],
  }, null, 2) + '\n');

  writeIntoMirror('.gitignore', [
    'node_modules/',
    'dist/',
    'native/*/target/',
    '.env',
    '.env.*',
    '*.log',
    '*.tgz',
    '',
  ].join('\n'));

  writeIntoMirror('.github/workflows/ci.yml', [
    'name: CI',
    'on:',
    '  push:',
    '    branches: [main]',
    '  pull_request:',
    'jobs:',
    '  verify:',
    '    runs-on: windows-latest',
    '    steps:',
    '      - uses: actions/checkout@v4',
    '      - uses: actions/setup-node@v4',
    '        with:',
    '          node-version: 24',
    '      - name: Install dependencies',
    '        run: npm install --ignore-scripts --no-audit --no-fund',
    '      - name: Build and typecheck',
    '        run: |',
    '          npm run build',
    '          npm run typecheck',
    '      - name: Rust intelligence tests (R03 + R04)',
    '        run: |',
    '          cargo test --manifest-path native/intelligence-r03/Cargo.toml --locked',
    '          cargo test --manifest-path native/intelligence-r04/Cargo.toml --locked --release',
    '      - name: Node tests',
    '        run: |',
    '          npm run test:mono',
    '          npm run test:r04',
    '',
  ].join('\n'));

  // Copy ONLY the exact runtime TypeScript closure of src/ (excludes dead legacy CLI/TUI/pilot files)
  const runtimeTs = collectRuntimeTsClosure(inputs);
  for (const rel of runtimeTs) copyIntoMirror(rel);

  // Copy clean Rust R03 + R04 source trees (no target/)
  const copyRustSrc = baseRel => {
    const skip = new Set(['target', 'node_modules', '.git']);
    const walk = cur => {
      for (const ent of readdirSync(cur, { withFileTypes: true })) {
        if (skip.has(ent.name)) continue;
        const full = join(cur, ent.name);
        const rel = relative(ROOT, full).replaceAll('\\', '/');
        if (ent.isDirectory()) walk(full);
        else if (ent.isFile() && !ent.name.endsWith('.node') && !ent.name.endsWith('.exe')) copyIntoMirror(rel);
      }
    };
    walk(join(ROOT, baseRel));
  };
  copyRustSrc('native/intelligence-r03');
  copyRustSrc('native/intelligence-r04');

  // Copy parser manifest, public scripts, site assets, mono tests, and R04 JS files
  for (const rel of [
    'pi/core-071/parser/package.json',
    'scripts/pack-alpha.mjs',
    'scripts/pack-release.mjs',
    'scripts/permissions-smoke.mjs',
    'site/index.html',
    'site/CNAME',
    'site/shledy.svg',
  ]) {
    if (existsSync(join(ROOT, rel))) copyIntoMirror(rel);
  }
  for (const f of readdirSync(join(ROOT, 'pi', 'mono'))) {
    if (f.endsWith('.mjs') || f.endsWith('.svg')) copyIntoMirror(`pi/mono/${f}`);
  }
  for (const f of readdirSync(join(ROOT, 'pi', 'intelligence-r04'))) {
    if (f.endsWith('.mjs') || f.endsWith('.md')) copyIntoMirror(`pi/intelligence-r04/${f}`);
  }

  // 3. Pack tarball via npm pack --offline
  const res = spawnSync(process.execPath, [npm, 'pack', '--offline', '--json', '--ignore-scripts', '--pack-destination', OUT], {
    cwd: stage,
    encoding: 'utf8',
    windowsHide: true,
  });
  check(res.status === 0, res.stderr || res.stdout || 'npm pack failed');
  const [info] = JSON.parse(res.stdout);
  const actual = new Set(info.files.map(x => x.path));
  check(actual.size === files.size && [...files].every(p => actual.has(p)), 'Archive content mismatch');
  const archive = join(OUT, info.filename);
  const archiveSha = sha256File(archive);
  const installSha = sha256File(join(ROOT, 'scripts', 'install.ps1'));
  copyFileSync(join(ROOT, 'scripts', 'install.ps1'), join(OUT, 'install.ps1'));

  const sums = [
    `${archiveSha}  ${info.filename}`,
    `${installSha}  install.ps1`,
  ].join('\n') + '\n';
  writeFileSync(join(OUT, 'SHA256SUMS.txt'), sums);

  // 4. Assemble deploy-ready shledy.com static site bundle
  rmSync(siteOutDir, { recursive: true, force: true, maxRetries: 4 });
  mkdirSync(siteOutDir, { recursive: true });
  for (const f of ['index.html', 'CNAME', 'shledy.svg']) {
    copyFileSync(join(ROOT, 'site', f), join(siteOutDir, f));
  }
  copyFileSync(join(ROOT, 'scripts', 'install.ps1'), join(siteOutDir, 'install.ps1'));
  writeFileSync(join(siteOutDir, 'SHA256SUMS.txt'), sums);

  // 5. Fail-closed hygiene & English-only audits across ALL three outputs
  const leaks = [
    ...scanTreeForLeaks(stage, 'tarball'),
    ...scanTreeForLeaks(mirrorDir, 'github-shledy'),
    ...scanTreeForLeaks(siteOutDir, 'site'),
  ];
  if (leaks.length) {
    throw new Error('HYGIENE_VIOLATION:\n' + leaks.join('\n'));
  }

  const englishViolations = [
    ...scanEnglishOnly(stage, 'tarball', false),
    ...scanEnglishOnly(mirrorDir, 'github-shledy', false),
    ...scanEnglishOnly(siteOutDir, 'site', true),
  ];
  if (englishViolations.length) {
    throw new Error('ENGLISH_ONLY_VIOLATION:\n' + englishViolations.join('\n'));
  }

  console.log(JSON.stringify({
    archive,
    sha256: archiveSha,
    files: files.size,
    bytes: info.size,
    unpacked: info.unpackedSize,
    rust: files.has(r03Addon),
    r04: files.has(r04Exe),
    runtimeTsFiles: runtimeTs.length,
    mirror: mirrorDir,
    siteDir: siteOutDir,
    hygieneViolations: 0,
    englishOnlyViolations: 0,
  }, null, 2));
} finally {
  rmSync(stage, { recursive: true, force: true, maxRetries: 4 });
}
