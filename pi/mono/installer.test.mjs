import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const INSTALLER = join(ROOT, 'scripts', 'install.ps1');
const RELEASE_TGZ = join(ROOT, 'dist', 'release', 'shledy-0.20.0-alpha.1.tgz');

function runAsync(exe, args, timeoutMs = 120000) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, timeoutMs);
    child.on('error', err => { clearTimeout(timer); rejectPromise(err); });
    child.on('close', status => { clearTimeout(timer); resolvePromise({ status, stdout, stderr }); });
  });
}

async function startServer(files) {
  const server = createServer((req, res) => {
    const key = (req.url || '/').replace(/^\/+/, '');
    if (!Object.hasOwn(files, key)) {
      res.writeHead(404, { Connection: 'close' });
      res.end('Not Found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', Connection: 'close' });
    res.end(files[key]);
  });
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

test('install.ps1 remote mode fails closed on tampered SHA256SUMS.txt', async t => {
  if (process.platform !== 'win32') return;
  const dir = mkdtempSync(join(tmpdir(), 'sh-inst-bad-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));

  const payload = Buffer.from('not-the-real-archive');
  const wrongSha = '0'.repeat(64);
  const { server, baseUrl } = await startServer({
    'SHA256SUMS.txt': Buffer.from(`${wrongSha}  shledy-0.20.0-alpha.1.tgz\n`),
    'shledy-0.20.0-alpha.1.tgz': payload,
  });
  t.after(() => server.close());

  const installDir = join(dir, 'install');
  const binDir = join(dir, 'bin');
  const r = await runAsync('powershell', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', INSTALLER,
    '-BaseUrl', baseUrl, '-InstallDir', installDir, '-BinDir', binDir,
    '-NodeExe', process.execPath, '-Offline', '-NoPath',
  ]);

  assert.notEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /SHA-256 mismatch/i);
  assert.equal(existsSync(join(binDir, 'shledy.cmd')), false);
});

test('install.ps1 remote mode verifies SHA256SUMS.txt and installs cleanly over loopback', async t => {
  if (process.platform !== 'win32' || !existsSync(RELEASE_TGZ)) return;
  const dir = mkdtempSync(join(tmpdir(), 'sh-inst-ok-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));

  const tgzBytes = readFileSync(RELEASE_TGZ);
  const sha = createHash('sha256').update(tgzBytes).digest('hex');
  const { server, baseUrl } = await startServer({
    'SHA256SUMS.txt': Buffer.from(`${sha}  shledy-0.20.0-alpha.1.tgz\n`),
    'shledy-0.20.0-alpha.1.tgz': tgzBytes,
  });
  t.after(() => server.close());

  const installDir = join(dir, 'install');
  const binDir = join(dir, 'bin');
  const r = await runAsync('powershell', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', INSTALLER,
    '-BaseUrl', baseUrl, '-InstallDir', installDir, '-BinDir', binDir,
    '-NodeExe', process.execPath, '-Offline', '-NoPath',
  ], 120000);

  assert.equal(r.status, 0, r.stderr + '\n' + r.stdout);
  const cmd = join(binDir, 'shledy.cmd');
  assert.equal(existsSync(cmd), true);

  const ver = await runAsync('cmd.exe', ['/c', cmd, '--version'], 15000);
  assert.equal(ver.status, 0, ver.stderr);
  assert.equal(ver.stdout.trim(), 'Shledy 0.20.0-alpha.1');
});
