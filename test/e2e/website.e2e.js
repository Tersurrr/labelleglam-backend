'use strict';
// End-to-end: the real website (SITE_DIR) in Chromium, talking to the real backend and database.
// Browser requests to https://api.test are handed straight to the app (no network port is opened).
// Run: npm run test:e2e
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { setup, auth } = require('../helpers');

const SITE_DIR = process.env.SITE_DIR || path.join(__dirname, '..', '..', '..', 'labelleglam-site');
const SINGLE_FILE = process.env.SINGLE_FILE || path.join(SITE_DIR, '..', 'labelleglam_booking.html');
const API = 'https://api.test';
const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript', '.jpg': 'image/jpeg', '.png': 'image/png' };
const TZ = 'America/New_York';

// A weekday at least 5 days out, as the calendar shows it and as the API expects it
function futureDay(offset) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const [y, m, d] = p.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + offset));
  return {
    iso: dt.toISOString().slice(0, 10),
    label: dt.toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }),
  };
}

async function openSite(browser, h, { apiUrl = API, file = 'index.html', apiDown = false, singleFile = false } = {}) {
  const ctx = await browser.newContext({ timezoneId: TZ, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const waOpened = [];
  await ctx.route('https://site.test/**', async r => {
    const rel = decodeURIComponent(new URL(r.request().url()).pathname);
    const f = singleFile ? SINGLE_FILE : path.join(SITE_DIR, rel === '/' ? file : rel);
    if (!fs.existsSync(f)) return r.fulfill({ status: 404 });
    let body = fs.readFileSync(f);
    if (/\.html$/.test(f)) body = Buffer.from(body.toString('utf8').replace('<meta name="booking-api" content="">', `<meta name="booking-api" content="${apiUrl}">`));
    r.fulfill({ status: 200, body, contentType: MIME[path.extname(f)] || 'application/octet-stream' });
  });
  await ctx.route(API + '/**', async r => {
    if (apiDown) return r.abort('connectionrefused');
    const req = r.request();
    const res = await h.app.inject({ method: req.method(), url: req.url().slice(API.length), headers: req.headers(), payload: req.postData() || undefined });
    r.fulfill({ status: res.statusCode, headers: res.headers, body: res.rawPayload });
  });
  await ctx.route(/wa\.me|whatsapp/, r => { waOpened.push(r.request().url()); r.fulfill({ status: 200, body: 'whatsapp' }); });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto('https://site.test/' + (singleFile ? 'labelleglam_booking.html' : ''));
  return { ctx, page, errors, waOpened };
}

async function openNudeMakeup(page) {
  await page.evaluate(() => window.openBooking('makeup-2'));
  await page.waitForSelector('#bk.open');
}
async function pickDay(page, day) {
  for (let i = 0; i < 3; i++) {
    const b = page.locator(`#bkGrid .bk-day[aria-label="${day.label}"]`);
    if (await b.count()) { await page.waitForFunction(l => !document.querySelector(`#bkGrid .bk-day[aria-label="${l}"]`).disabled || true, day.label); return b; }
    await page.click('#bkNext');
  }
  throw new Error('day not in calendar: ' + day.label);
}
async function toReview(page, day, time) {
  const b = await pickDay(page, day);
  await b.click();
  await page.click('#bkNextBtn');
  const slot = page.locator('#bkSlots .bk-slot', { hasText: new RegExp('^' + time + '$') });
  await slot.waitFor();
  await slot.click();
  await page.click('#bkNextBtn');
  await page.click('#bkNextBtn');
}
async function fillDetails(page, { name = 'Brenda Test', phone = '(301) 555-0177' } = {}) {
  await page.fill('#bkName', name);
  await page.fill('#bkPhone', phone);
  await page.check('#bkAgree');
}

test('website + booking backend, end to end', async t => {
  const h = await setup();
  Object.defineProperty(h.clock, 'now', { get: () => new Date() });   // the browser runs on the real clock
  const browser = await chromium.launch();
  t.after(async () => { await browser.close(); await h.close(); });
  const q = (sql, p) => h.pool.query(sql, p).then(r => r.rows);

  await t.test('without an API address the site behaves exactly as before (WhatsApp message)', async () => {
    for (const singleFile of [false, true]) {
      const { ctx, page, errors } = await openSite(browser, h, { apiUrl: '', singleFile });
      await openNudeMakeup(page);
      await toReview(page, futureDay(6), '10:00 AM');
      assert.equal((await page.textContent('label[for="bkPhone"] span')).trim(), '(optional)');
      await page.fill('#bkName', 'Old Flow'); await page.check('#bkAgree');
      const href = await page.getAttribute('#bkWa', 'href');
      assert.match(href, /^https:\/\/wa\.me\/12404798379\?text=/);
      assert.match(decodeURIComponent(href), /Nude Makeup/);
      assert.match(await page.textContent('#bkWa'), /Continue via WhatsApp/);
      assert.deepEqual(errors, [], (singleFile ? 'single file' : 'folder') + ' page errors');
      await ctx.close();
    }
    assert.equal((await q('SELECT count(*)::int c FROM bookings'))[0].c, 0);
  });

  const day = futureDay(7);

  await t.test('booking online: a free time is confirmed at once, owner informed, customer sees the reference', async () => {
    const { ctx, page, errors } = await openSite(browser, h);
    await openNudeMakeup(page);
    await toReview(page, day, '10:00 AM');
    assert.match(await page.textContent('#bkWa'), /Book now/);
    assert.equal((await page.textContent('label[for="bkPhone"] span')).trim(), '(for WhatsApp updates)');
    await page.fill('#bkName', 'Brenda Test'); await page.check('#bkAgree');
    await page.click('#bkWa', { force: true });   // looks disabled, but a tap still explains why
    assert.match(await page.textContent('#bkErr3'), /WhatsApp number/);   // phone is required now
    await fillDetails(page);
    await page.dblclick('#bkWa');                                          // an impatient double tap
    await page.waitForSelector('.bk-step[data-step="4"].on');
    const text = await page.textContent('#bkDoneText');
    const ref = /LG-[A-Z0-9]{6}/.exec(await page.textContent('#bkDoneSum'))[0];   // shown in the summary under the message
    assert.match(text, /Thank you, Brenda! Your appointment is confirmed\./);
    assert.match(text, /Need to cancel\? Use the link in that message before /);
    assert.equal(await page.textContent('.bk-step[data-step="4"] h3'), "You're booked!");
    const rows = await q('SELECT reference, status, customer_phone, local_date, local_start_min FROM bookings');
    assert.equal(rows.length, 1, 'double tap made one booking');
    assert.deepEqual(rows[0], { reference: ref, status: 'confirmed', customer_phone: '+13015550177', local_date: day.iso, local_start_min: 600 });
    assert.deepEqual((await q('SELECT kind FROM notifications ORDER BY id')).map(r => r.kind), ['customer_confirmed', 'owner_new_booking']);
    assert.ok(await page.isVisible('.bk-step[data-step="4"]'), 'the double tap did not close the confirmation');
    await page.waitForTimeout(800);                                        // a person reading it
    await page.click('#bkNextBtn');                                        // Done
    await page.waitForSelector('#bk:not(.open)');
    assert.deepEqual(errors, []);
    await ctx.close();
  });

  await t.test('the next customer sees that time as taken', async () => {
    const { ctx, page } = await openSite(browser, h);
    await openNudeMakeup(page);
    (await pickDay(page, day)).click();
    await page.click('#bkNextBtn');
    await page.locator('#bkSlots .bk-slot', { hasText: /^11:00 AM$/ }).waitFor();
    const state = await page.$$eval('#bkSlots .bk-slot', bs => Object.fromEntries(bs.map(b => [b.textContent, b.disabled])));
    assert.equal(state['9:30 AM'], true, '9:30 would overlap 10:00');
    assert.equal(state['10:00 AM'], true);
    assert.equal(state['10:30 AM'], true);
    assert.equal(state['11:00 AM'], false);
    await ctx.close();
  });

  await t.test('time off set in the admin greys out the day', async () => {
    const off = futureDay(9);
    await h.app.inject({ method: 'POST', url: '/api/admin/blocks', headers: auth, payload: { date: off.iso, reason: 'Vacation' } });
    const { ctx, page } = await openSite(browser, h);
    await openNudeMakeup(page);
    await pickDay(page, off);
    await page.waitForFunction(l => document.querySelector(`#bkGrid .bk-day[aria-label="${l}"]`).disabled, off.label, { timeout: 5000 });
    await ctx.close();
  });

  await t.test('if someone takes the time first, the customer is sent back to pick another', async () => {
    const { ctx, page } = await openSite(browser, h);
    await openNudeMakeup(page);
    await toReview(page, day, '1:00 PM');
    await fillDetails(page, { phone: '3015550188' });
    // another customer books 1:00 PM in the meantime
    const other = await h.app.inject({ method: 'POST', url: '/api/bookings', payload: { name: 'Quick One', phone: '3015550189', serviceId: 'makeup-2', date: day.iso, startMin: 780, agree: true } });
    assert.equal(other.statusCode, 201);
    await page.click('#bkWa');
    await page.waitForSelector('.bk-step[data-step="1"].on');
    assert.match(await page.textContent('#bkErr1'), /just taken/);
    await page.locator('#bkSlots .bk-slot', { hasText: /^1:00 PM$/ }).waitFor();
    assert.equal(await page.locator('#bkSlots .bk-slot', { hasText: /^1:00 PM$/ }).isDisabled(), true);
    assert.equal((await q("SELECT count(*)::int c FROM bookings WHERE customer_phone = '+13015550188'"))[0].c, 0);
    await ctx.close();
  });

  await t.test('if the booking system is down, the site falls back to WhatsApp', async () => {
    const { ctx, page, errors } = await openSite(browser, h, { apiDown: true });
    await openNudeMakeup(page);
    await toReview(page, futureDay(8), '10:00 AM');
    await page.fill('#bkName', 'Offline Person'); await page.check('#bkAgree');
    assert.match(await page.textContent('#bkWa'), /Continue via WhatsApp/);
    assert.match(await page.getAttribute('#bkWa', 'href'), /^https:\/\/wa\.me\//);
    assert.deepEqual(errors, []);
    await ctx.close();
  });

  // The customer's own "Manage your booking" page (the link in their WhatsApp confirmation)
  async function openManage(ref) {
    const ctx = await browser.newContext({ timezoneId: TZ, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await ctx.route(API + '/**', async r => {
      const req = r.request();
      const res = await h.app.inject({ method: req.method(), url: req.url().slice(API.length), headers: req.headers(), payload: req.postData() || undefined });
      r.fulfill({ status: res.statusCode, headers: res.headers, body: res.rawPayload });
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(API + '/booking?ref=' + ref);
    return { ctx, page, errors };
  }

  await t.test('manage page: a wrong phone number shows nothing about the booking', async () => {
    const [b] = await q("SELECT reference FROM bookings WHERE customer_phone = '+13015550177'");
    const { ctx, page } = await openManage(b.reference);
    assert.equal(await page.inputValue('#ref'), b.reference);   // prefilled from the WhatsApp link
    await page.fill('#phone', '(301) 555-0000');
    await page.click('#findForm button');
    await page.waitForFunction(() => document.getElementById('findErr').textContent.length > 0);
    assert.match(await page.textContent('#findErr'), /could not find/);
    assert.equal(await page.isVisible('#view'), false);
    await ctx.close();
  });

  await t.test('manage page: the customer cancels before the cut-off and the time opens again', async () => {
    const [b] = await q("SELECT reference FROM bookings WHERE customer_phone = '+13015550177'");
    const { ctx, page, errors } = await openManage(b.reference);
    await page.fill('#phone', '301-555-0177');
    await page.click('#findForm button');
    await page.waitForSelector('#view:not([hidden])');
    assert.equal(await page.textContent('#vStatus'), 'confirmed');
    assert.match(await page.textContent('#vPolicy'), /You can cancel online until /);
    await page.click('#cancelBtn');
    await page.click('#dlg button[value="no"]');                    // changed their mind
    assert.equal((await q('SELECT status FROM bookings WHERE reference = $1', [b.reference]))[0].status, 'confirmed');
    await page.click('#cancelBtn');
    await page.click('#dlg button[value="yes"]');
    await page.waitForFunction(() => document.getElementById('vStatus').textContent === 'cancelled');
    assert.equal(await page.isVisible('#cancelBtn'), false);
    assert.match(await page.textContent('#vNote'), /cancelled/);
    const kinds = (await q('SELECT kind FROM notifications n JOIN bookings b ON b.id = n.booking_id WHERE b.reference = $1 ORDER BY n.id', [b.reference])).map(r => r.kind);
    assert.deepEqual(kinds, ['customer_confirmed', 'owner_new_booking', 'customer_cancelled', 'owner_cancelled']);
    assert.deepEqual(errors, []);
    await ctx.close();
    // 10:00 AM is bookable again
    const again = await h.app.inject({ method: 'POST', url: '/api/bookings', payload: { name: 'Next Client', phone: '3015550190', serviceId: 'makeup-2', date: day.iso, startMin: 600, agree: true } });
    assert.equal(again.statusCode, 201);
  });

  await t.test('manage page: after the cut-off there is no cancel button, only the policy', async () => {
    const [b] = await q("SELECT reference FROM bookings WHERE customer_phone = '+13015550190'");
    await h.pool.query("UPDATE bookings SET cancel_by = now() - interval '1 minute' WHERE reference = $1", [b.reference]);
    const { ctx, page } = await openManage(b.reference);
    await page.fill('#phone', '3015550190');
    await page.click('#findForm button');
    await page.waitForSelector('#view:not([hidden])');
    assert.equal(await page.isVisible('#cancelBtn'), false);
    assert.equal(await page.isVisible('#vNote'), true);
    const r = await h.app.inject({ method: 'POST', url: '/api/bookings/cancel', payload: { reference: b.reference, phone: '3015550190' } });
    assert.equal(r.json().error.code, 'TOO_LATE_TO_CANCEL');   // the API enforces it too
    await ctx.close();
  });

  await t.test('admin page: sign in, see the booking, change settings', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1100, height: 900 } });
    await ctx.route('https://admin.test/**', async r => {
      const req = r.request();
      const res = await h.app.inject({ method: req.method(), url: req.url().slice('https://admin.test'.length), headers: req.headers(), payload: req.postData() || undefined });
      r.fulfill({ status: res.statusCode, headers: res.headers, body: res.rawPayload });
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    await page.goto('https://admin.test/admin');
    await page.fill('#token', 'wrong-token-wrong-token-wrong-token-xx');
    await page.click('#loginForm button');
    await page.waitForFunction(() => document.getElementById('loginErr').textContent.length > 0);
    await page.fill('#token', auth.authorization.slice(7));
    await page.click('#loginForm button');
    await page.waitForSelector('#app:not([hidden])');
    await page.waitForSelector('.bk .pill.confirmed');                     // upcoming confirmed bookings by default
    assert.match(await page.textContent('#list'), /Next Client/);
    assert.match(await page.textContent('#list'), /Client can cancel online until/);
    assert.equal(await page.locator('.bk button', { hasText: /Accept|Reject/ }).count(), 0);
    await page.selectOption('#fStatus', 'cancelled');
    await page.waitForSelector('.bk .pill.cancelled');
    assert.match(await page.textContent('#list'), /Brenda Test/);
    await page.click('.tab[data-tab="settings"]');
    await page.waitForFunction(() => document.getElementById('s_payment_instructions').value.length > 0);
    await page.fill('#s_payment_instructions', 'Zelle 240-000-0000, then reply with the receipt.');
    await page.click('#settingsForm button[type=submit]');
    await page.waitForFunction(() => document.getElementById('settingsMsg').textContent === 'Saved.');
    assert.equal((await q('SELECT payment_instructions FROM settings'))[0].payment_instructions, 'Zelle 240-000-0000, then reply with the receipt.');
    await page.click('.tab[data-tab="hours"]');
    await page.waitForSelector('.hrow');
    assert.equal(await page.locator('.hrow').count(), 7);
    await page.screenshot({ path: process.env.SHOT || '/dev/null' }).catch(() => {});
    assert.deepEqual(errors.filter(e => !/401/.test(e)), []);
    await ctx.close();
  });
});
