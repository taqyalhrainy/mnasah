import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DATABASE_MIGRATION_HOLD, migrationUnavailable } from '../server/database-migration-maintenance.js';

test('migration hold is enabled and returns a retryable response without database access', () => {
  assert.equal(DATABASE_MIGRATION_HOLD, true);
  const res = { status(code) { this.code = code; return this; }, set(headers) { this.headers = headers; return this; }, json(body) { this.body = body; return this; } };
  migrationUnavailable(res);
  assert.equal(res.code, 503);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(res.body.code, 'DATABASE_MIGRATION_MAINTENANCE');
});
test('hold covers payment callbacks, database initialization and socket authentication', () => {
  const source = fs.readFileSync(new URL('../server/index.js', import.meta.url), 'utf8');
  assert.ok(source.indexOf('if (databaseMigrationHold && req.path') < source.indexOf("app.all('/api/payments/paypal/ipn'"));
  assert.match(source, /async function connect\(\) \{\s*if \(databaseMigrationHold\) fail\(503/);
  assert.match(source, /io\.use\(async \(socket, next\) => \{\s*if \(databaseMigrationHold\) return next/);
});
