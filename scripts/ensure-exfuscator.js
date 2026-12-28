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

function isCompatibleBinary(file) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (process.platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
    const result = spawnSync(file, ['--help'], { encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024 });
    const help = `${result.stdout || ''}\n${result.stderr || ''}`;
    return result.status === 0 && ['maximum-compatible', '--envlock', '--compression', '--report', '--watermark'].every(token => help.includes(token));
  } catch { return false; }
}

if (candidates.some(isCompatibleBinary)) {
  console.log('[exfuscator] Compatible native binary found; build skipped.');
  process.exit(0);
}
console.warn('[exfuscator] No compatible native binary found; will compile the bundled Kyperum engine.');

const compilerCandidates = process.env.CXX ? [process.env.CXX] : ['clang++', 'g++'];
const compiler = compilerCandidates.find((name) => {
  const check = spawnSync(name, ['--version'], { stdio: 'ignore' });
  return !check.error && check.status === 0;
});
if (!compiler) {
  console.error('[exfuscator] ERROR: no native ExFuscator binary and neither clang++ nor g++ is available. Install a C++17 compiler (g++/clang++) or set EXFUSCATOR_BIN to an executable compatible with this Kyperum build.');
  process.exit(1);
}

console.log('[exfuscator] Native binary not found; compiling it now...');
try {
  execFileSync(process.execPath, [path.join(__dirname, 'build-exfuscator.js')], {
    cwd: root,
    stdio: 'inherit',
    env: process.env,
  });
} catch (error) {
  console.error('[exfuscator] Build failed. Aborting startup so the deployment does not appear healthy while ExFuscator delivery is unavailable.');
  process.exitCode = 1;
}
