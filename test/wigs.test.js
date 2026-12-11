'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { setup, auth } = require('./helpers');
const { slugify, sniffImage } = require('../src/wigs');

// A real JPEG from the website if it is next to the backend, otherwise a minimal JPEG-looking buffer
const SITE_JPG = path.join(__dirname, '..', '..', 'labelleglam-site', 'assets', 'images', 'wigs', 'vera-1.jpg');
const JPG = fs.existsSync(SITE_JPG) ? fs.readFileSync(SITE_JPG) : Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2000, 7)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100, 1)]);

test('slugs and image detection', () => {
  assert.equal(slugify('Vera Unit'), 'vera-unit');
  assert.equal(slugify('  Bob — 12" Body Wave!! '), 'bob-12-body-wave');
  assert.equal(slugify('Ãmélie'), 'amelie');
  assert.equal(slugify('!!!'), 'wig');
  assert.equal(sniffImage(JPG), 'image/jpeg');
  assert.equal(sniffImage(PNG), 'image/png');
  assert.equal(sniffImage(Buffer.from('RIFF\0\0\0\0WEBPVP8 ')), 'image/webp');
  assert.equal(sniffImage(Buffer.from('<svg onload=alert(1)>')), null);
});

test('wig shop', async t => {
  const h = await setup();
  t.after(() => h.close());
  const pub = async () => (await h.app.inject({ method: 'GET', url: '/api/wigs' })).json().wigs;
  const adm = (method, url, payload, headers = {}) => h.app.inject({ method, url: '/api/admin' + url, headers: { ...auth, ...headers }, payload });
  const upload = (id, body, type = 'image/jpeg') => h.app.inject({ method: 'POST', url: `/api/admin/wigs/${id}/photos`, headers: { ...auth, 'content-type': type }, payload: body });

  await t.test('the two units from the website are there from the start', async () => {
    const r = await h.app.inject({ method: 'GET', url: '/api/wigs' });
    assert.equal(r.headers['access-control-allow-origin'], '*');   // any site may read the public catalogue
    assert.equal(r.headers['cache-control'], 'public, max-age=60');
    const w = r.json().wigs;
    assert.deepEqual(w.map(x => x.id), ['vera', 'ava']);
    assert.deepEqual(w[0], {
      id: 'vera', name: 'Vera Unit', price: 220, label: 'In-Stock Unit', summary: '5x5 HD Closure · 18in · 300g',
      description: 'A glueless-ready 5x5 HD closure unit — light, natural, and install-friendly.',
      specs: [['Closure', '5x5 HD Lace'], ['Length', '18 Inches'], ['Weight / Density', '300g'], ['Type', 'In-Stock Wig']],
      soldOut: false, photos: [],
    });
  });

  await t.test('only the owner can change the shop', async () => {
    for (const [method, url] of [['GET', '/wigs'], ['POST', '/wigs'], ['PATCH', '/wigs/vera'], ['DELETE', '/wigs/vera'], ['PUT', '/wigs/order'], ['POST', '/wigs/vera/photos']]) {
      const r = await h.app.inject({ method, url: '/api/admin' + url, headers: { 'content-type': 'image/jpeg' }, payload: JPG });
      assert.equal(r.statusCode, 401, method + ' ' + url);
    }
    assert.equal((await pub()).length, 2);
  });

  let bella;
  await t.test('owner adds a wig: details are tidied, the address comes from the name', async () => {
    const r = await adm('POST', '/wigs', {
      name: '  Bella Body Wave ', price_cents: 27500, label: 'New', description: 'Soft body wave.',
      specs: [['Closure', '13x4 HD Frontal'], ['Length', '24 Inches'], ['', ''], ['Density', ' 250% ']],
    });
    assert.equal(r.statusCode, 201);
    bella = r.json();
    assert.equal(bella.id, 'bella-body-wave');
    assert.equal(bella.name, 'Bella Body Wave');
    assert.deepEqual(bella.specs, [['Closure', '13x4 HD Frontal'], ['Length', '24 Inches'], ['Density', '250%']]);
    assert.equal(bella.status, 'available');
    const w = (await pub()).find(x => x.id === 'bella-body-wave');
    assert.equal(w.price, 275);
    assert.equal(w.summary, '13x4 HD Frontal · 24 Inches · 250%');   // no card line given: first three details
    assert.equal((await pub()).at(-1).id, 'bella-body-wave');           // new wigs go last
    // same name again gets its own address
    assert.equal((await adm('POST', '/wigs', { name: 'Bella Body Wave', price_cents: 1 })).json().id, 'bella-body-wave-2');
    await adm('DELETE', '/wigs/bella-body-wave-2');
  });

  await t.test('wig details are validated', async () => {
    assert.equal((await adm('POST', '/wigs', { price_cents: 100 })).statusCode, 400);
    assert.equal((await adm('POST', '/wigs', { name: '   ', price_cents: 100 })).json().error.code, 'NAME_REQUIRED');
    assert.equal((await adm('POST', '/wigs', { name: 'X', price_cents: -5 })).statusCode, 400);
    assert.equal((await adm('POST', '/wigs', { name: 'X', price_cents: 100, specs: [['only one']] })).statusCode, 400);
    assert.equal((await adm('POST', '/wigs', { name: 'X', price_cents: 100, status: 'deleted' })).statusCode, 400);
    assert.match((await adm('POST', '/wigs', { name: 'X'.repeat(81), price_cents: 1 })).json().error.message, /wig details/);
    let r = await adm('PATCH', '/wigs/vera', { 'name = 1; DROP TABLE wigs; --': 'x' });
    assert.equal(r.json().error.code, 'NOTHING_TO_UPDATE');           // unknown keys never reach SQL
    assert.equal((await adm('PATCH', '/wigs/nope', { price_cents: 1 })).statusCode, 404);
    assert.equal((await adm('PATCH', '/wigs/..%2F..', { price_cents: 1 })).statusCode, 400);
  });

  await t.test('names are stored as text, never as page code', async () => {
    const r = await adm('PATCH', '/wigs/ava', { description: '<img src=x onerror=alert(1)>' });
    assert.equal(r.json().description, '<img src=x onerror=alert(1)>');   // the website shows it with textContent
    await adm('PATCH', '/wigs/ava', { description: '' });
  });

  let first, second;
  await t.test('owner uploads photos; the website gets cacheable photo addresses', async () => {
    let r = await upload('bella-body-wave', JPG);
    assert.equal(r.statusCode, 201);
    first = r.json();
    assert.match(first.url, /^\/api\/wigs\/photos\/[0-9a-f-]{36}$/);
    second = (await upload('bella-body-wave', PNG, 'image/png')).json();
    const w = (await pub()).find(x => x.id === 'bella-body-wave');
    assert.deepEqual(w.photos, [first.url, second.url]);
    r = await h.app.inject({ method: 'GET', url: first.url });
    assert.equal(r.statusCode, 200);
    assert.equal(r.headers['content-type'], 'image/jpeg');
    assert.equal(r.headers['cache-control'], 'public, max-age=31536000, immutable');
    assert.equal(r.headers['cross-origin-resource-policy'], 'cross-origin');
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.ok(r.rawPayload.equals(JPG), 'the exact bytes come back');
    assert.equal((await h.app.inject({ method: 'GET', url: '/api/wigs/photos/00000000-0000-4000-8000-000000000000' })).statusCode, 404);
    assert.equal((await h.app.inject({ method: 'GET', url: '/api/wigs/photos/not-a-uuid' })).statusCode, 400);
  });

  await t.test('only real images are accepted, and not too many or too large', async () => {
    let r = await upload('bella-body-wave', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'));
    assert.equal(r.statusCode, 415);
    assert.equal(r.json().error.code, 'NOT_AN_IMAGE');                  // declared JPEG, but it is not one
    r = await h.app.inject({ method: 'POST', url: '/api/admin/wigs/bella-body-wave/photos', headers: { ...auth, 'content-type': 'image/svg+xml' }, payload: '<svg/>' });
    assert.equal(r.statusCode, 415);
    r = await upload('bella-body-wave', Buffer.concat([JPG.subarray(0, 4), Buffer.alloc(6 * 1024 * 1024 + 10)]));
    assert.equal(r.statusCode, 413);
    assert.equal((await upload('no-such-wig', JPG)).statusCode, 404);
    for (let i = 0; i < 8; i++) assert.equal((await upload('vera', PNG, 'image/png')).statusCode, 201);
    assert.equal((await upload('vera', PNG, 'image/png')).statusCode, 201);
    assert.equal((await upload('vera', PNG, 'image/png')).statusCode, 201);   // 10 photos
    r = await upload('vera', PNG, 'image/png');
    assert.equal(r.json().error.code, 'TOO_MANY_PHOTOS');
    const v = (await adm('GET', '/wigs/vera')).json();
    for (const p of v.photos) await adm('DELETE', `/wigs/vera/photos/${p.id}`);
    assert.equal((await adm('GET', '/wigs/vera')).json().photos.length, 0);
  });

  await t.test('photos can be put in order and removed', async () => {
    let r = await adm('PUT', '/wigs/bella-body-wave/photos', { ids: [second.id, first.id] });
    assert.deepEqual(r.json().photos.map(p => p.id), [second.id, first.id]);
    assert.equal((await adm('PUT', '/wigs/bella-body-wave/photos', { ids: [second.id] })).json().error.code, 'ORDER_MISMATCH');
    r = await adm('DELETE', `/wigs/bella-body-wave/photos/${second.id}`);
    assert.deepEqual(r.json().photos.map(p => p.id), [first.id]);
    assert.equal((await h.app.inject({ method: 'GET', url: second.url })).statusCode, 404);
  });

  await t.test('sold out wigs stay on the website with a badge; hidden ones disappear', async () => {
    await adm('PATCH', '/wigs/ava', { status: 'sold_out' });
    await adm('PATCH', '/wigs/vera', { status: 'hidden' });
    const w = await pub();
    assert.equal(w.find(x => x.id === 'ava').soldOut, true);
    assert.equal(w.find(x => x.id === 'vera'), undefined);
    assert.equal((await adm('GET', '/wigs')).json().wigs.length, 3);    // the owner still sees all of them
    await adm('PATCH', '/wigs/vera', { status: 'available' });
    await adm('PATCH', '/wigs/ava', { status: 'available' });
  });

  await t.test('owner can change the order of the shop', async () => {
    assert.equal((await adm('PUT', '/wigs/order', { ids: ['ava', 'vera'] })).json().error.code, 'ORDER_MISMATCH');
    await adm('PUT', '/wigs/order', { ids: ['bella-body-wave', 'ava', 'vera'] });
    assert.deepEqual((await pub()).map(x => x.id), ['bella-body-wave', 'ava', 'vera']);
  });

  await t.test('deleting a wig removes its photos too', async () => {
    assert.equal((await adm('DELETE', '/wigs/bella-body-wave')).json().deleted, true);
    assert.equal((await h.app.inject({ method: 'GET', url: first.url })).statusCode, 404);
    assert.equal((await q(h, 'SELECT count(*)::int c FROM wig_photos')).c, 0);
    assert.equal((await adm('DELETE', '/wigs/bella-body-wave')).statusCode, 404);
  });

  await t.test('the admin page may show local previews of chosen photos', async () => {
    const r = await h.app.inject({ method: 'GET', url: '/admin' });
    assert.match(r.headers['content-security-policy'], /img-src 'self' data: blob:/);
  });
});

async function q(h, sql) { return (await h.pool.query(sql)).rows[0]; }
