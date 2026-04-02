import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
const publicGoDir = join(rootDir, 'public', 'go');
mkdirSync(publicGoDir, { recursive: true });

const run = (command, args, extraEnv = {}) => {
  const result = spawnSync(command, args, {
    cwd: rootDir,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  if (result.status !== 0) {
    throw new Error([
      `${command} ${args.join(' ')} failed.`,
      result.stdout?.trim(),
      result.stderr?.trim(),
    ].filter(Boolean).join('\n'));
  }

  return result.stdout.trim();
};

const goRoot = run('go', ['env', 'GOROOT']);
const wasmExecCandidates = [
  join(goRoot, 'lib', 'wasm', 'wasm_exec.js'),
  join(goRoot, 'misc', 'wasm', 'wasm_exec.js'),
];
const wasmExecPath = wasmExecCandidates.find((candidate) => existsSync(candidate));

if (!wasmExecPath) {
  throw new Error(`Could not locate wasm_exec.js under ${goRoot}.`);
}

const outWasm = join(publicGoDir, 'main.wasm');
run('go', ['build', '-o', outWasm, './cmd/sqlide'], {
  GOOS: 'js',
  GOARCH: 'wasm',
});
copyFileSync(wasmExecPath, join(publicGoDir, 'wasm_exec.js'));
console.log('Built Go WASM artifacts into public/go/.');
