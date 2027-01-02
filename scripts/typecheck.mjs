#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TS_VERSION = '5.8.3';
const NODE_TYPES_VERSION = '22.15.3';
const JSCONFIG_PATH = path.join(ROOT_DIR, 'jsconfig.json');
const extraArgs = process.argv.slice(2);

const tscBinName = process.platform === 'win32' ? 'tsc.cmd' : 'tsc';
const localTsc = path.join(ROOT_DIR, 'node_modules', '.bin', tscBinName);
const localNodeTypes = path.join(ROOT_DIR, 'node_modules', '@types', 'node');

if (fs.existsSync(localTsc) && fs.existsSync(localNodeTypes)) {
  const res = spawnSync(localTsc, ['-p', JSCONFIG_PATH, '--noEmit', ...extraArgs], {
    cwd: ROOT_DIR,
    stdio: 'inherit',
  });
  process.exit(res.status ?? 1);
}

// Zero-dependency fallback: run pinned TypeScript + @types/node from npm's npx cache
// without creating node_modules/ inside the workspace.
const runnerScript = `
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function findNpxNodeModules() {
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const binDir of pathDirs) {
    const parent = path.dirname(binDir);
    if (
      fs.existsSync(path.join(parent, 'typescript', 'bin', 'tsc')) &&
      fs.existsSync(path.join(parent, '@types', 'node', 'package.json'))
    ) {
      return parent;
    }
  }
  try {
    const tsDir = path.dirname(require.resolve('typescript/package.json'));
    const nmDir = path.dirname(tsDir);
    if (fs.existsSync(path.join(nmDir, '@types', 'node', 'package.json'))) {
      return nmDir;
    }
  } catch {}
  return '';
}

const nmDir = findNpxNodeModules();
if (!nmDir) {
  console.error('[typecheck] Unable to locate npx typescript/@types/node cache directory.');
  process.exit(1);
}
const tscBin = path.join(nmDir, 'typescript', 'bin', 'tsc');
const typeRoots = path.join(nmDir, '@types');
const jsconfigPath = process.argv[1];
const extra = process.argv.slice(2);
const res = spawnSync(
  process.execPath,
  [tscBin, '-p', jsconfigPath, '--noEmit', '--typeRoots', typeRoots, ...extra],
  { cwd: process.cwd(), stdio: 'inherit' }
);
if (res.error) {
  console.error('[typecheck] Failed to execute tsc:', res.error.message);
  process.exit(1);
}
process.exit(res.status ?? 1);
`;

const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const res = spawnSync(
  npxCmd,
  [
    '--yes',
    '-p',
    `typescript@${TS_VERSION}`,
    '-p',
    `@types/node@${NODE_TYPES_VERSION}`,
    'node',
    '-e',
    runnerScript,
    JSCONFIG_PATH,
    ...extraArgs,
  ],
  {
    cwd: ROOT_DIR,
    stdio: 'inherit',
  }
);

if (res.error) {
  console.error(`[typecheck] Failed to launch npx: ${res.error.message}`);
  process.exit(1);
}
process.exit(res.status ?? 1);
