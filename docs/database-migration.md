# Database migration readiness

Production is intentionally paused by `server/database-migration-maintenance.js`. Do not disable the hold until the backup has been decrypted, restored to a separate destination, and the application's authentication, wallets, reservations and private files have been verified there.

The Render backend now uses `server/sqlite-store.js` and `@libsql/client`. Existing domain queries execute against indexed SQLite JSON records; conditional wallet and booking updates use revision compare-and-swap against the shared primary. Private attachment, verification and receipt payloads use persistent 255 KiB BLOB chunks. Original BSON identifiers, dates, password hashes, financial values, file metadata and deduplicated references are retained. The `mongodb` library remains for BSON parsing and legacy test-storage factories, but the application no longer creates a MongoDB connection or reads `MONGODB_*` configuration.

## Verify an encrypted backup without modifying it

```powershell
node scripts/database-backup.mjs --archive 'C:\private-backups\backup.zip' --report '.private\backup-inspection.json'
```

The inspector streams ZIP entries, checks every encrypted file against its SHA-256, compares duplicate backup copies, and reports collection counts and sizes without logging document contents. It never extracts or executes helper scripts contained in the archive, and it never connects to a live database.

The backup format `emtidad-encrypted-bson-v1` uses AES-256-GCM with a separate 32-byte key. The original key path in `manifest.json` is a reference, not the key itself. If the ZIP does not contain the key and the original path is on another computer, obtain that specific `.key` file from the person who created the backup. A MongoDB password does not decrypt it.

After obtaining the key:

```powershell
node scripts/database-backup.mjs --archive 'C:\private-backups\backup.zip' --key-file 'C:\private-backups\backup.key' --report '.private\backup-decryption-check.json'
```

`decryptionVerified: false` means only encrypted-file integrity has been checked. With the correct key, the tool additionally authenticates every encrypted data file, checks plaintext SHA-256, and validates BSON framing and record counts. This is a verification report, not an application restore.

Keep backup archives, keys, reports and restored databases outside Git. Do not remove either encrypted copy after verification. The inspector deliberately refuses to overwrite an existing report.

## Restore and publish to Turso/libSQL

Use a separate local SQLite file outside source control and outside an ephemeral Render filesystem:

```powershell
node scripts/restore-sqlite.mjs --archive 'C:\private-backups\backup.zip' --key-file 'C:\private-backups\backup.key' --url 'file:C:/private-backups/restored.sqlite' --report '.private/local-restore.json'
```

The restore authenticates both encrypted archive copies and all encrypted index metadata before writing destination data. It refuses a populated destination. It converts GridFS payloads into SQL BLOB chunks, recreates supported indexes, and compares every restored document and binary chunk using SHA-256 digests and record counts. A `verified` marker is written only after all comparisons succeed; the server refuses a database without this marker. An interrupted local restore remains quarantined and requires a fresh destination file. Never delete the original archive or key.

Save `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` in an ignored local environment file, then publish:

```powershell
node scripts/restore-sqlite.mjs --publish-source 'file:C:/private-backups/restored.sqlite' --env-file '.env.turso.local' --report '.private/hosted-restore.json'
```

Publishing requires an empty hosted destination. After an interruption, the same command can resume only a destination marked with the identical source fingerprint. It never overwrites existing rows; conflicting contents, extra records or mismatched media fail verification. Both stages preserve the encrypted originals. Publishing re-reads and verifies all hosted records and binary chunks before marking the hosted database ready. Do not re-run the archive comparison against a database after live traffic has legitimately changed its data.

## Render cutover

After hosted verification and tests pass, configure **both** `emtidad-alelm` and `emtidad-alelm-owner`:

```text
TURSO_DATABASE_URL=the same libsql database URL
TURSO_AUTH_TOKEN=the database Read & Write token (secret)
DATABASE_MIGRATION_HOLD=false
```

Keep all existing portal, payment, TURN, OAuth, recovery and notification settings. Old `MONGODB_*` variables are no longer used. Deploy the latest `main` commit on both services. Application code keeps maintenance ON unless explicitly configured otherwise; Blueprint entries use `sync: false` so later source pushes do not reset the operator's cutover setting. Verify `/health`, `/api/public/config` and all three portal pages; then verify existing account sign-in, the catalog, private files, wallet balances and reservations with the owner. No real payment callback should be tested by fabricating a provider transaction.

`npm test` runs baseline regressions; `npm run test:sqlite` runs the existing API/payment fixtures with the real SQLite adapter; `npm run test:migration` checks encrypted restoration, hosted-copy integrity, protected receipts, range downloads and concurrent wallet/reservation writes. Source TTL index options do not schedule a MongoDB background worker in SQLite: authentication and token expiry checks remain explicit in application queries. Expired-row housekeeping can be added independently without weakening those checks.

## Free-plan limits

Turso Cloud's current Free plan lists $0/month, no credit card requirement, 5 GB storage, 500 million monthly rows read and 10 million monthly rows written. These are usage allowances, not unlimited storage or a guarantee of unchanged future pricing. Provider quota exhaustion can block queries; keeping a portable SQLite copy and verified independent backups remains necessary. Separate file storage should be evaluated before a production migration if file bandwidth or database growth is significant.

SQLite itself has no service subscription or expiry. A database on a laptop or an ephemeral Render filesystem is not an always-available, durable public database. Public and owner services need the same persistent hosted destination.

References:

- https://turso.tech/pricing
- https://docs.turso.tech/help/usage-and-billing
- https://docs.turso.tech/sdk/ts/reference

On 2026-11-25 the provided 2026-11-24 archive was authenticated and restored to a separate local SQLite database and the owner's empty Turso `emtidad` database: 41 source collections and 3,321 records, including the original binary chunks. Both copies passed per-record and per-chunk verification. Private audit reports, databases, the backup key and the Turso token are excluded from Git. Production remains in maintenance until Render configuration is explicitly updated; creating a Turso database or pushing this code does not by itself update Render environment variables.
