#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const candidates = [
  process.env.EXFUSCATOR_BIN,
  path.join(root, 'ExFuscator-main', 'ExFuscator', 'exfuscator'),
  path.join(root, 'bin', 'exfuscator'),
].filter(Boolean);

if (candidates.some((file) => {
  try { return fs.statSync(file).isFile(); } catch { return false; }
})) {
  console.log('[exfuscator] Native binary found; build skipped.');
  process.exit(0);
}

const compilerCandidates = process.env.CXX ? [process.env.CXX] : ['clang++', 'g++'];
const compiler = compilerCandidates.find((name) => {
  const check = spawnSync(name, ['--version'], { stdio: 'ignore' });
  return !check.error && check.status === 0;
});
if (!compiler) {
  console.warn('[exfuscator] Neither clang++ nor g++ is available. Native ExFuscator mode will fail closed until the binary is built or EXFUSCATOR_BIN is set.');
  process.exit(0);
}

console.log('[exfuscator] Native binary not found; compiling it now...');
try {
  execFileSync(process.execPath, [path.join(__dirname, 'build-exfuscator.js')], {
    cwd: root,
    stdio: 'inherit',
    env: process.env,
  });
} catch (error) {
  console.error('[exfuscator] Build failed. The server can start, but ExFuscator-selected deliveries will return a protection error instead of silently switching engines.');
  process.exitCode = 0;
}
