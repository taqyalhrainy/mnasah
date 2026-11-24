# Database migration readiness

Production is intentionally paused by `server/database-migration-maintenance.js`. Do not disable the hold until the backup has been decrypted, restored to a separate destination, and the application's authentication, wallets, reservations and private files have been verified there.

The current backend uses MongoDB queries and GridFS. Changing a connection URL alone will not migrate it to SQLite/PostgreSQL. A SQL destination requires an application persistence adapter and an explicit conversion of GridFS files, in addition to importing documents.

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

## Destination under consideration

Turso Cloud's current Free plan lists $0/month, no credit card requirement, 5 GB storage, 500 million monthly rows read and 10 million monthly rows written. These are usage allowances, not unlimited storage or a guarantee of unchanged future pricing. Provider quota exhaustion can block queries; keeping a portable SQLite copy and verified independent backups remains necessary. Separate file storage should be evaluated before a production migration if file bandwidth or database growth is significant.

SQLite itself has no service subscription or expiry. A database on a laptop or an ephemeral Render filesystem is not an always-available, durable public database. Public and owner services need the same persistent hosted destination.

References:

- https://turso.tech/pricing
- https://docs.turso.tech/help/usage-and-billing
- https://docs.turso.tech/sdk/ts/reference

This change adds verification tooling only. It does not select/create a hosted account, migrate production data, or remove the production maintenance hold.
