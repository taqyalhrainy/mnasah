// Read-only inspection of the platform's encrypted backups. Never executes archived scripts.
import { open, readFile, writeFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createInflateRaw } from 'node:zlib';
import { createHash, createDecipheriv } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export async function openBackupZip(filename) {
  const file = await open(filename, 'r');
  try {
    const size = (await file.stat()).size;
    const tail = Buffer.alloc(Math.min(size, 65557));
    await file.read(tail, 0, tail.length, size - tail.length);
    let end = -1;
    for (let offset = tail.length - 22; offset >= 0; offset--) {
      if (tail.readUInt32LE(offset) === 0x06054b50 && offset + 22 + tail.readUInt16LE(offset + 20) === tail.length) { end = offset; break; }
    }
    if (end < 0) throw new Error('Invalid ZIP directory');
    const count = tail.readUInt16LE(end + 10), directorySize = tail.readUInt32LE(end + 12), directoryOffset = tail.readUInt32LE(end + 16);
    if (tail.readUInt16LE(end + 4) || tail.readUInt16LE(end + 6) || count === 65535 || directorySize > 16 * 1024 * 1024 || directoryOffset + directorySize > size) throw new Error('Unsupported multipart/ZIP64 archive');
    const directory = Buffer.alloc(directorySize); await file.read(directory, 0, directory.length, directoryOffset);
    const entries = new Map();
    let position = 0;
    for (let index = 0; index < count; index++) {
      if (position + 46 > directory.length || directory.readUInt32LE(position) !== 0x02014b50) throw new Error('Invalid ZIP entry');
      const flags = directory.readUInt16LE(position + 8), method = directory.readUInt16LE(position + 10);
      const compressed = directory.readUInt32LE(position + 20), bytes = directory.readUInt32LE(position + 24);
      const nameLength = directory.readUInt16LE(position + 28), extraLength = directory.readUInt16LE(position + 30), commentLength = directory.readUInt16LE(position + 32);
      const localOffset = directory.readUInt32LE(position + 42);
      const name = directory.subarray(position + 46, position + 46 + nameLength).toString('utf8');
      if (entries.has(name) || /(^\/|\\|(^|\/)\.\.(\/|$))/.test(name) || flags & 1 || ![0, 8].includes(method) || localOffset >= directoryOffset) throw new Error('Unsafe or unsupported ZIP entry');
      entries.set(name, { name, compressed, bytes, method, localOffset });
      position += 46 + nameLength + extraLength + commentLength;
    }
    const stream = async name => {
      const entry = entries.get(name); if (!entry) throw new Error(`Missing ZIP entry: ${name}`);
      const header = Buffer.alloc(30); await file.read(header, 0, 30, entry.localOffset);
      if (header.readUInt32LE(0) !== 0x04034b50) throw new Error('Invalid ZIP local header');
      const start = entry.localOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
      if (start + entry.compressed > directoryOffset) throw new Error('Invalid ZIP entry bounds');
      if (!entry.compressed) return (async function* () {})();
      const input = createReadStream(filename, { start, end: start + entry.compressed - 1 });
      const output = entry.method === 8 ? input.pipe(createInflateRaw()) : input;
      input.on('error', error => output.destroy(error));
      return (async function* () {
        let read = 0;
        try { for await (const part of output) { read += part.length; if (read > entry.bytes) throw new Error('ZIP expansion exceeds declared size'); yield part; } if (read !== entry.bytes) throw new Error('Incomplete ZIP entry'); }
        finally { input.destroy(); output.destroy(); }
      })();
    };
    return { entries, size, stream, close: () => file.close(), async json(name) {
      const entry = entries.get(name); if (!entry || entry.bytes > 2 * 1024 * 1024) throw new Error('Manifest too large or missing');
      const parts = []; for await (const part of await stream(name)) parts.push(part);
      return JSON.parse(Buffer.concat(parts).toString('utf8'));
    } };
  } catch (error) { await file.close(); throw error; }
}

function validateManifest(manifest) {
  if (manifest.format !== 'emtidad-encrypted-bson-v1' || manifest.complete !== true || !Array.isArray(manifest.collections)) throw new Error('Incomplete or unsupported backup');
  const names = new Set(), files = new Set();
  for (const entry of manifest.collections) {
    if (!entry || typeof entry.name !== 'string' || names.has(entry.name) || !/^\d+\.bson\.aes$/.test(entry.file) || files.has(entry.file)) throw new Error('Invalid collection manifest');
    if (!Number.isSafeInteger(entry.count) || entry.count < 0 || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0 || !/^[a-f0-9]{64}$/.test(entry.sha256) || !/^[a-f0-9]{64}$/.test(entry.encryptedSha256) || !/^[a-f0-9]{24}$/.test(entry.iv) || !/^[a-f0-9]{32}$/.test(entry.tag)) throw new Error('Invalid encrypted file metadata');
    names.add(entry.name); files.add(entry.file);
  }
}

// Only counts BSON framing. It does not log or deserialize private user documents.
class BsonFrames {
  count = 0; remaining = 0; prefix = Buffer.alloc(0); last = -1;
  add(bytes) {
    let offset = 0;
    while (offset < bytes.length) {
      if (!this.remaining) {
        const take = Math.min(4 - this.prefix.length, bytes.length - offset);
        this.prefix = Buffer.concat([this.prefix, bytes.subarray(offset, offset + take)]); offset += take;
        if (this.prefix.length < 4) return;
        const length = this.prefix.readInt32LE(); this.prefix = Buffer.alloc(0);
        if (length < 5 || length > 16 * 1024 * 1024) throw new Error('Invalid BSON document length');
        this.remaining = length - 4;
      }
      const take = Math.min(this.remaining, bytes.length - offset);
      if (take) this.last = bytes[offset + take - 1];
      this.remaining -= take; offset += take;
      if (!this.remaining) { if (this.last !== 0) throw new Error('Invalid BSON document terminator'); this.count++; }
    }
  }
  finish() { if (this.remaining || this.prefix.length) throw new Error('Truncated BSON backup'); return this.count; }
}

export async function inspectBackup(filename, { keyFile } = {}) {
  const zip = await openBackupZip(filename);
  try {
    const manifests = [...zip.entries.keys()].filter(name => name.endsWith('/manifest.json'));
    if (!manifests.length) throw new Error('Backup manifest not found');
    let key;
    if (keyFile) { key = await readFile(keyFile); if (key.length !== 32) throw new Error('Backup key must contain exactly 32 raw bytes'); }
    const copies = [];
    let reference;
    for (const manifestPath of manifests) {
      const manifest = await zip.json(manifestPath); validateManifest(manifest);
      const fingerprint = JSON.stringify(manifest.collections.map(entry => [entry.name, entry.count, entry.bytes, entry.sha256, entry.encryptedSha256]));
      if (reference && reference !== fingerprint) throw new Error('Backup copies contain different data');
      reference = fingerprint;
      const prefix = manifestPath.slice(0, -'manifest.json'.length);
      for (const entry of manifest.collections) {
        const encryptedHash = createHash('sha256'), plainHash = createHash('sha256'), frames = new BsonFrames();
        let count = 0;
        const decipher = key ? createDecipheriv('aes-256-gcm', key, Buffer.from(entry.iv, 'hex')) : null;
        decipher?.setAuthTag(Buffer.from(entry.tag, 'hex'));
        for await (const part of await zip.stream(prefix + entry.file)) {
          encryptedHash.update(part); count += part.length;
          if (decipher) { const raw = decipher.update(part); plainHash.update(raw); frames.add(raw); }
        }
        if (count !== entry.bytes || encryptedHash.digest('hex') !== entry.encryptedSha256) throw new Error(`Encrypted checksum mismatch: ${entry.name}`);
        if (decipher) {
          const raw = decipher.final(); plainHash.update(raw); frames.add(raw);
          if (frames.finish() !== entry.count || plainHash.digest('hex') !== entry.sha256) throw new Error(`Decrypted collection mismatch: ${entry.name}`);
        }
      }
      copies.push({ prefix, collections: manifest.collections.length, encryptedChecksumsVerified: true, decryptedVerified: !!key });
    }
    const manifest = await zip.json(manifests[0]);
    return {
      checkedAt: new Date().toISOString(), archiveBytes: zip.size, format: manifest.format, backupCreated: manifest.created,
      sourceDatabase: manifest.database, collections: manifest.collections.length,
      documents: manifest.collections.reduce((sum, entry) => sum + entry.count, 0),
      uniqueBytes: manifest.collections.reduce((sum, entry) => sum + entry.bytes, 0),
      encrypted: true, decryptionVerified: !!key, keyFileName: path.win32.basename(manifest.keyFile || ''),
      copies,
      storage: manifest.collections.map(({ name, count, bytes }) => ({ collection: name, documents: count, bytes })),
    };
  } finally { await zip.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2), value = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
    const archive = value('--archive'); if (!archive) throw new Error('Usage: node scripts/database-backup.mjs --archive <backup.zip> [--key-file <backup.key>] [--report <report.json>]');
    const report = await inspectBackup(archive, { keyFile: value('--key-file') });
    if (value('--report')) await writeFile(value('--report'), JSON.stringify(report, null, 2), { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ ...report, storage: undefined }, null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
