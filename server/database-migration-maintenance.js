// Temporary production hold while the owner moves the database to a separate account.
// Keep enabled until the verified backup has been restored and the destination checked.
// Remains ON unless explicitly released in each deployment after restoration.
export const DATABASE_MIGRATION_HOLD = process.env.DATABASE_MIGRATION_HOLD !== 'false';
export const migrationUnavailable = (res) => res.status(503).set({
  'Cache-Control': 'no-store',
  'Retry-After': '600',
}).json({ error: 'امتداد متوقف مؤقتاً لنقل قاعدة البيانات وحماية بياناتكم. يرجى المحاولة لاحقاً.', code: 'DATABASE_MIGRATION_MAINTENANCE' });
