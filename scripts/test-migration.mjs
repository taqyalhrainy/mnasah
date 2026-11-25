import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
const dir = await mkdtemp(path.join(os.tmpdir(), 'emtidad-migration-check-'));
const child = spawn(process.execPath, ['--test', 'tests/database-backup.test.mjs', 'tests/database-migration-maintenance.test.mjs', 'tests/sqlite-store.test.mjs', 'tests/sqlite-server.test.mjs', 'tests/sqlite-restore.test.mjs'], { stdio: 'inherit', env: { ...process.env, EMTIDAD_TEST_TEMP: dir } });
try {
  const code = await new Promise((resolve, reject) => { child.on('exit', resolve); child.on('error', reject); });
  process.exitCode = code ?? 1;
} finally {
  // Windows' native SQLite driver can retain file mappings until process exit.
  // The parent owns this exact temporary root and removes it only after exit.
  if (!path.resolve(dir).startsWith(path.resolve(os.tmpdir()) + path.sep + 'emtidad-migration-check-')) throw new Error('Unsafe test cleanup path');
  await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
