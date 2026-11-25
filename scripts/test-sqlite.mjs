import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const files = pkg.scripts.test.replace(/^node --test /, '').split(/\s+/);
const child = spawn(process.execPath, ['--test', ...files], { stdio: 'inherit', env: { ...process.env, EMTIDAD_TEST_SQLITE: '1' } });
child.on('exit', code => { process.exitCode = code ?? 1; });
child.on('error', error => { console.error(error.message); process.exitCode = 1; });
