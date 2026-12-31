import { DurableObject } from 'cloudflare:workers';

const CHUNK = 1_000_000; // SQLite rows are limited to 2 MB

// Original photos and their thumbnails. Photos are added once and never changed or deleted.
export class PhotoStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS photos (id TEXT PRIMARY KEY, type TEXT NOT NULL, size INTEGER NOT NULL, thumb BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS chunks (id TEXT NOT NULL, n INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (id, n));`);
  }

  add(id, type, photo, thumb) {
    return this.ctx.storage.transactionSync(() => {
      if (this.has(id)) return false;
      this.sql.exec('INSERT INTO photos VALUES (?, ?, ?, ?)', id, type, photo.byteLength, thumb);
      for (let n = 0; n * CHUNK < photo.byteLength; n++)
        this.sql.exec('INSERT INTO chunks VALUES (?, ?, ?)', id, n, photo.slice(n * CHUNK, (n + 1) * CHUNK));
      return true;
    });
  }

  has(id) { return this.sql.exec('SELECT 1 FROM photos WHERE id = ?', id).toArray().length > 0; }

  missing(ids) { return ids.filter((id) => !this.has(id)); }

  thumb(id) { return this.sql.exec('SELECT thumb FROM photos WHERE id = ?', id).toArray()[0]?.thumb ?? null; }

  read(id) {
    const row = this.sql.exec('SELECT type, size FROM photos WHERE id = ?', id).toArray()[0];
    if (!row) return null;
    const data = new Uint8Array(row.size);
    for (const c of this.sql.exec('SELECT n, data FROM chunks WHERE id = ?', id)) data.set(new Uint8Array(c.data), c.n * CHUNK);
    return { type: row.type, data: data.buffer };
  }
}

// The free plan limits each object's storage, so photos are spread over 16.
export const photoStore = (env, id) => env.PHOTOS.get(env.PHOTOS.idFromName('photos-' + id[0]));

export function imageType(bytes) {
  const b = new Uint8Array(bytes, 0, Math.min(16, bytes.byteLength));
  const s = String.fromCharCode(...b);
  if (s.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (s.startsWith('\x89PNG')) return 'image/png';
  if (s.startsWith('RIFF') && s.slice(8, 12) === 'WEBP') return 'image/webp';
  if (s.slice(4, 8) === 'ftyp' && /hei|hev|mif1/.test(s.slice(8, 12))) return 'image/heic';
  return null;
}
