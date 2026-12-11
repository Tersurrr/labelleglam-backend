'use strict';
// Wig shop: the owner manages wigs and their photos from the admin page; the website reads the public list.
const { ApiError } = require('./bookings');

const STATUSES = ['available', 'sold_out', 'hidden'];
const MAX_PHOTOS = 10;
const MAX_PHOTO_BYTES = 6 * 1024 * 1024;   // the admin page resizes photos to ~200-500 KB before upload

// What the browser may send for a wig (create: name and price required)
const specsSchema = {
  type: 'array', maxItems: 12,
  items: { type: 'array', minItems: 2, maxItems: 2, items: { type: 'string', maxLength: 80 } },
};
const wigFields = {
  name: { type: 'string', minLength: 1, maxLength: 80 },
  price_cents: { type: 'integer', minimum: 0, maximum: 10000000 },
  label: { type: 'string', maxLength: 40 },
  summary: { type: 'string', maxLength: 120 },
  description: { type: 'string', maxLength: 1500 },
  specs: specsSchema,
  status: { type: 'string', enum: STATUSES },
  sort_order: { type: 'integer', minimum: -100000, maximum: 100000 },
};

function slugify(name) {
  const s = String(name).normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50).replace(/-+$/, '');
  return s || 'wig';
}

// Trim text and drop detail rows the owner left empty
function clean(input) {
  const out = {};
  for (const k of Object.keys(wigFields)) {
    if (input[k] === undefined) continue;
    let v = input[k];
    if (typeof v === 'string') v = v.trim();
    if (k === 'specs') v = v.map(([a, b]) => [String(a).trim(), String(b).trim()]).filter(([a, b]) => a && b);
    out[k] = v;
  }
  if (out.name === '') throw new ApiError(422, 'NAME_REQUIRED', 'Please give the wig a name.');
  return out;
}

// Detect the real image type from the first bytes; never trust the declared type alone
function sniffImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

const photoUrl = id => '/api/wigs/photos/' + id;
const autoSummary = specs => specs.slice(0, 3).map(s => s[1]).join(' · ');

function toAdmin(w, photos) {
  return {
    id: w.id, name: w.name, price_cents: w.price_cents, label: w.label, summary: w.summary, description: w.description,
    specs: w.specs, status: w.status, sort_order: w.sort_order, created_at: w.created_at, updated_at: w.updated_at,
    photos: photos.map(p => ({ id: p.id, url: photoUrl(p.id), bytes: p.bytes })),
  };
}
function toPublic(w, photos) {
  return {
    id: w.id, name: w.name, price: w.price_cents / 100, label: w.label,
    summary: w.summary || autoSummary(w.specs), description: w.description, specs: w.specs,
    soldOut: w.status === 'sold_out', photos: photos.map(p => photoUrl(p.id)),
  };
}

async function photosByWig(db, ids) {
  const map = new Map(ids.map(id => [id, []]));
  if (!ids.length) return map;
  const r = await db.query('SELECT id, wig_id, bytes FROM wig_photos WHERE wig_id = ANY($1) ORDER BY position, created_at', [ids]);
  for (const p of r.rows) map.get(p.wig_id).push(p);
  return map;
}

async function list(db, { includeHidden = false } = {}) {
  const r = await db.query(`SELECT * FROM wigs ${includeHidden ? '' : "WHERE status <> 'hidden'"} ORDER BY sort_order, created_at`);
  const photos = await photosByWig(db, r.rows.map(w => w.id));
  return r.rows.map(w => (includeHidden ? toAdmin : toPublic)(w, photos.get(w.id)));
}

async function getOne(db, id) {
  const r = await db.query('SELECT * FROM wigs WHERE id = $1', [id]);
  if (!r.rows[0]) throw new ApiError(404, 'WIG_NOT_FOUND', 'That wig does not exist.');
  return toAdmin(r.rows[0], (await photosByWig(db, [id])).get(id));
}

async function create(db, input) {
  const d = clean(input);
  const base = slugify(d.name);
  const taken = new Set((await db.query("SELECT id FROM wigs WHERE id = $1 OR id LIKE $1 || '-%'", [base])).rows.map(r => r.id));
  let id = base, n = 2;
  while (taken.has(id)) id = base + '-' + n++;
  const order = d.sort_order ?? (await db.query('SELECT coalesce(max(sort_order), 0) + 1 AS n FROM wigs')).rows[0].n;
  await db.query(
    `INSERT INTO wigs (id, name, price_cents, label, summary, description, specs, status, sort_order)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [id, d.name, d.price_cents, d.label || '', d.summary || '', d.description || '', JSON.stringify(d.specs || []), d.status || 'available', order]);
  return getOne(db, id);
}

async function update(db, id, input) {
  const d = clean(input);
  const keys = Object.keys(d);
  if (!keys.length) throw new ApiError(422, 'NOTHING_TO_UPDATE', 'Nothing to update.');
  // column names come only from the fixed list in wigFields, never from the request
  const sets = keys.map((k, i) => `${k} = $${i + 2}${k === 'specs' ? '::jsonb' : ''}`);
  const vals = keys.map(k => (k === 'specs' ? JSON.stringify(d[k]) : d[k]));
  const r = await db.query(`UPDATE wigs SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, [id, ...vals]);
  if (!r.rowCount) throw new ApiError(404, 'WIG_NOT_FOUND', 'That wig does not exist.');
  return getOne(db, id);
}

async function remove(db, id) {
  const r = await db.query('DELETE FROM wigs WHERE id = $1', [id]);
  if (!r.rowCount) throw new ApiError(404, 'WIG_NOT_FOUND', 'That wig does not exist.');
}

async function reorderWigs(db, ids) {
  const known = (await db.query('SELECT id FROM wigs')).rows.map(r => r.id);
  if (ids.length !== known.length || !ids.every(id => known.includes(id)) || new Set(ids).size !== ids.length)
    throw new ApiError(422, 'ORDER_MISMATCH', 'The list of wigs has changed. Please reload and try again.');
  await db.query('UPDATE wigs w SET sort_order = o.n FROM unnest($1::text[]) WITH ORDINALITY AS o(id, n) WHERE w.id = o.id', [ids]);
}

async function addPhoto(db, id, buf) {
  if (!Buffer.isBuffer(buf) || !buf.length) throw new ApiError(422, 'NO_PHOTO', 'No photo was received.');
  if (buf.length > MAX_PHOTO_BYTES) throw new ApiError(413, 'PHOTO_TOO_LARGE', 'That photo is too large (6 MB maximum).');
  const mime = sniffImage(buf);
  if (!mime) throw new ApiError(415, 'NOT_AN_IMAGE', 'Please upload a JPG, PNG or WebP photo.');
  const w = await db.query('SELECT id FROM wigs WHERE id = $1 FOR UPDATE', [id]);
  if (!w.rows[0]) throw new ApiError(404, 'WIG_NOT_FOUND', 'That wig does not exist.');
  const c = await db.query('SELECT count(*)::int AS n, coalesce(max(position), 0) AS p FROM wig_photos WHERE wig_id = $1', [id]);
  if (c.rows[0].n >= MAX_PHOTOS) throw new ApiError(422, 'TOO_MANY_PHOTOS', `A wig can have up to ${MAX_PHOTOS} photos. Remove one first.`);
  const r = await db.query('INSERT INTO wig_photos (wig_id, position, mime, bytes, data) VALUES ($1, $2, $3, $4, $5) RETURNING id, bytes',
    [id, c.rows[0].p + 1, mime, buf.length, buf]);
  await db.query('UPDATE wigs SET updated_at = now() WHERE id = $1', [id]);
  return { id: r.rows[0].id, url: photoUrl(r.rows[0].id), bytes: r.rows[0].bytes };
}

async function removePhoto(db, id, photoId) {
  const r = await db.query('DELETE FROM wig_photos WHERE id = $1 AND wig_id = $2', [photoId, id]);
  if (!r.rowCount) throw new ApiError(404, 'PHOTO_NOT_FOUND', 'That photo does not exist.');
}

async function reorderPhotos(db, id, photoIds) {
  const known = (await db.query('SELECT id FROM wig_photos WHERE wig_id = $1', [id])).rows.map(r => r.id);
  if (photoIds.length !== known.length || !photoIds.every(p => known.includes(p)) || new Set(photoIds).size !== photoIds.length)
    throw new ApiError(422, 'ORDER_MISMATCH', 'The photos have changed. Please reload and try again.');
  await db.query('UPDATE wig_photos p SET position = o.n FROM unnest($1::uuid[]) WITH ORDINALITY AS o(id, n) WHERE p.id = o.id', [photoIds]);
}

async function photo(db, photoId) {
  const r = await db.query('SELECT mime, data FROM wig_photos WHERE id = $1', [photoId]);
  if (!r.rows[0]) throw new ApiError(404, 'PHOTO_NOT_FOUND', 'Photo not found.');
  return r.rows[0];
}

module.exports = {
  STATUSES, MAX_PHOTOS, MAX_PHOTO_BYTES, wigFields, specsSchema,
  slugify, sniffImage, list, getOne, create, update, remove, reorderWigs, addPhoto, removePhoto, reorderPhotos, photo,
};
