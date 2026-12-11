# Labelleglam booking backend

Takes bookings from the website and **confirms them instantly** when the time is free (not already booked and not closed by the owner). The client gets a WhatsApp confirmation with the deposit instructions and a **Manage booking** button; Adel gets a WhatsApp message for her information. Clients can cancel online until the cut-off in her policy (24 hours before, 48 hours for 1-on-1 classes). After that they message her, and her late-cancellation terms apply.

```
 Website (static, unchanged design)
 booking.js ──HTTPS──▶  Booking API (Node.js)
   availability ◀──     │  rules, pricing, one lock
   POST /api/bookings   ▼
                     PostgreSQL ◀── outbox ──▶ worker ──▶ WhatsApp Cloud API ──▶ client: "You're booked!" [Manage booking]
                                     ▲                         │                └▶ Adel: "New booking LG-7K3QX9 …" (no action needed)
                                     └── webhook (signed) ◀────┘  delivery reports
 Client's "Manage booking" page (/booking) ──▶ POST /api/bookings/cancel (before the cut-off)
```

## Contents
1. [How it works](#how-it-works)
2. [Why this stack](#why-this-stack)
3. [Accounts you need](#accounts-you-need)
4. [Environment variables](#environment-variables)
5. [WhatsApp setup and templates](#whatsapp-setup-and-templates)
6. [Development with Meta's test number](#development-with-metas-test-number)
7. [Deploy](#deploy)
8. [Connect the website](#connect-the-website)
9. [Day to day (admin page)](#day-to-day-admin-page)
10. [Maintenance](#maintenance)
11. [API reference](#api-reference)
12. [Run and test locally](#run-and-test-locally)
13. [Known limits](#known-limits)

---

## How it works

**A booking, start to finish**
1. The client picks a service, date and time. The calendar and times come from `GET /api/availability/...`, so booked times, time off and closed days are greyed out.
2. They tap **Book now**. `POST /api/bookings` validates everything, works out the price from the database (never from the browser), and inside one database transaction:
   - takes a lock that every slot-taking write must take, so two clients can never get the same time, even at the same millisecond;
   - re-checks the slot, the daily limit, the capacity and the client's number of upcoming bookings (default 3 per phone);
   - stores the booking as **Confirmed** with a reference such as `LG-7K3QX9`, the submission time and its online cancellation deadline (`cancel_by`);
   - writes the WhatsApp messages to an **outbox** table.
3. The website shows "You're booked!" with the reference. If someone took the time a moment earlier, the client is sent back to pick another time; nobody is ever refused for a free time.
4. The worker sends the outbox: the client gets the confirmation (deposit instructions, cancel-by time, **Manage booking** button), and Adel gets "New booking …" for her information. There is nothing for her to accept.

**Cancelling (her policy)**
- **Client, online:** the **Manage booking** button opens `/booking?ref=LG-…`. They enter the phone number they booked with and can cancel until the cut-off: **24 hours** before the appointment, **48 hours** for 1-on-1 classes (both editable in Settings). The time opens again at once; the client and Adel both get a WhatsApp message. The deposit is non-refundable.
- **Client, after the cut-off:** there is no cancel button, only the policy: message us on WhatsApp; late cancellations and no-shows are charged the remaining balance. The API refuses late online cancellations too (`TOO_LATE_TO_CANCEL`).
- **Adel, emergencies only:** the admin page has **Cancel** with an optional message to the client (e.g. she is unwell). There is no Accept or Reject.

**Statuses**

| From | Can become | Who |
|---|---|---|
| Confirmed | Cancelled | the client online before the cut-off, or Adel from the admin page |
| Confirmed | Completed | automatically 1 hour after the appointment ends (or Adel, "Mark completed") |
| Cancelled, Completed | (final) | |

Confirmed bookings hold their time; a cancelled one releases it immediately. Bookings never expire.

**Availability rules** (all editable in the admin page or API)
- Weekly opening hours, copied from the Booksy profile.
- Start times every 30 minutes, the last one 60 minutes before closing (same as the website).
- Early (from 6:00 AM) and after-hours (until 9:30 PM) times with a $40 fee and 24 hours' notice.
- At least 1 hour's notice for regular times; up to 120 days ahead.
- Wig services need 4 days' lead time (wig drop-off).
- A booking holds its full duration (duration × number of people for groups), plus an optional break after each appointment.
- Optional: clients at the same time (default 1), maximum bookings per day, time off / holidays.

**Reliability**
- *No double bookings*: one transaction lock around "check slot → insert", tested with 30 simultaneous requests for one time (exactly one wins).
- *No duplicate bookings*: the website sends an `Idempotency-Key` with each request; a retry or double tap returns the first booking instead of creating another.
- *No lost messages*: messages are stored in the same transaction as the booking, then delivered by a worker with exponential back-off (30 s, 1 min, 2 min … up to 8 tries). Rate limits and outages are retried; permanent errors (e.g. a template not approved) fail at once and show up on the admin page with a **Try again** button. A message stuck mid-send by a crash is picked up again.
- *Delivery reports*: WhatsApp's signed webhook tells us when each message is sent, delivered, read or failed; failures appear on the admin page.

**Security and privacy**
- No secret is in the website. The browser only ever calls public endpoints that return free/busy times and the client's own booking.
- Every input is validated (types, lengths, real dates, real slots, known services and extras, phone format). Unknown fields are dropped.
- CORS allows only your website's address. Rate limits on every endpoint (5 bookings per 10 minutes per IP by default). A hidden honeypot field drops bots.
- The visitor's IP is read through exactly the number of proxies in `TRUST_PROXY` (1 on Render), so nobody can fake an address in `X-Forwarded-For` to dodge the rate limits.
- WhatsApp webhooks must carry a valid `X-Hub-Signature-256` (HMAC-SHA256 of the exact body with your Meta app secret, compared in constant time). In production a missing secret means every webhook is refused.
- The admin API needs a long random token (compared in constant time). The admin and manage pages send a strict Content-Security-Policy.
- Clients look up or cancel only with reference **and** phone number. A wrong one gets the same answer as a missing one.
- Logs mask phone numbers and never log the token or signature. IP addresses are stored only as salted hashes.
- Names, phone numbers and notes of finished bookings are erased after 365 days (setting `retention_days`); the booking itself stays for your records.
- The database connection uses TLS in production. The server refuses to start in production with missing or weak settings (it lists them).

## Why this stack

| Option | Verdict |
|---|---|
| **Managed PostgreSQL + small Node.js API** (chosen) | Transactions and locks make "no double booking" a database guarantee rather than hopeful code. Relational data (bookings, services, hours, audit trail) fits naturally. Portable: any host, any Postgres. Two runtime dependencies besides the web framework. |
| Firebase (Firestore + Cloud Functions) | Possible, but overlap checks across variable-length appointments are awkward in Firestore transactions, there are no constraints or joins, and you are tied to Google's SDKs. Cloud Functions cold starts also delay the webhook. |
| Supabase | Excluded as requested. |
| Serverless functions + a key-value store | Lighter on paper, but you would rebuild transactions, retries and scheduled jobs yourself. |

Hosting suggestion: **Render** (web service) + **Neon** (Postgres), or Render's own Postgres. Railway or Fly.io work the same way; there is a `Dockerfile` for any container host. Pick a paid "always on" instance for the API (check current prices): free instances sleep, which would make the first booking after a quiet spell wait about a minute.

## Accounts you need
1. **Managed PostgreSQL**: Render Postgres, Neon or Railway. You get a `DATABASE_URL`.
2. **A host for the API**: Render (blueprint included), Railway, Fly.io or any Docker host.
3. **Meta Business account + Meta developer app with the WhatsApp product** (the WhatsApp Business Platform / Cloud API, Meta's own official API). For development, the app's free **test number** is enough (see below).
4. **A phone number for the WhatsApp API.** A number connected to the Cloud API is the *business sender*. Adel receives booking notices on her **own** WhatsApp number (`OWNER_WHATSAPP_NUMBER`), which must be different (a number cannot message itself). Connecting a number that is in use in the WhatsApp Business app can remove it from the app unless Meta's "coexistence" onboarding is used; decide this with her before connecting her real number.

## Environment variables

All are set on the host, never in the website. Production template: [`.env.example`](.env.example). Development template: [`.env.development.example`](.env.development.example). `render.yaml` lists the same keys.

| Variable | Required | What it is |
|---|---|---|
| `NODE_ENV` | | `production` on the host |
| `DATABASE_URL` | yes | Postgres connection string (use `sslmode=require` for a database outside the host's network) |
| `DATABASE_SSL` | | Default on in production. `false` only for a database on the same private network if SSL fails |
| `PUBLIC_BASE_URL` | production | This backend's own `https://` address, no trailing slash. The client's **Manage booking** button opens `PUBLIC_BASE_URL/booking?ref=…` |
| `ALLOWED_ORIGINS` | production | Website address(es), comma separated, e.g. `https://labelleglam.com,https://www.labelleglam.com` |
| `ADMIN_TOKEN` | yes | Admin page key, 32+ characters. `npm run make-secret` |
| `IP_HASH_SALT` | production | Random string for hashing IPs. `npm run make-secret` |
| `TRUST_PROXY` | | Number of proxies in front of the app, default `1` (Render, Railway, Fly, Heroku). `0` if reached directly; a list of proxy IPs/CIDRs also works. `true` is refused in production |
| `WHATSAPP_PROVIDER` | | `meta` (default in production) or `log` (default in development: prints instead of sending) |
| `WHATSAPP_API_VERSION` | | Graph API version, default `v26.0`. Meta retires each version about 2 years after release |
| `WHATSAPP_PHONE_NUMBER_ID` | meta | From Meta: WhatsApp > API Setup |
| `WHATSAPP_ACCESS_TOKEN` | meta | Permanent System User token with `whatsapp_business_messaging` (and `whatsapp_business_management`) |
| `META_APP_SECRET` | meta | Meta app > App settings > Basic. Verifies webhook signatures |
| `WHATSAPP_VERIFY_TOKEN` | meta | Any random string; enter the same in Meta's webhook settings |
| `OWNER_WHATSAPP_NUMBER` | meta | Adel's personal WhatsApp number; receives new-booking and cancellation notices |
| `WA_TEMPLATE_OWNER_NEW_BOOKING` | recommended | Template name, e.g. `lg_owner_new_booking` |
| `WA_TEMPLATE_OWNER_CANCELLED` | recommended | e.g. `lg_owner_cancelled` |
| `WA_TEMPLATE_CUSTOMER_CONFIRMED` | recommended | e.g. `lg_booking_confirmed` |
| `WA_TEMPLATE_CUSTOMER_CANCELLED` | recommended | e.g. `lg_booking_cancelled` |
| `WA_TEMPLATE_LANG` | | Template language code, default `en_US` |
| `NOTIFY_MAX_ATTEMPTS`, `RATE_LIMIT_*`, `RUN_WORKERS` | | Optional tuning |

Without a template name the message is sent as plain text, which WhatsApp only delivers to someone who messaged the business in the last 24 hours. In production set all four (the server logs a warning for each one missing).

## WhatsApp setup and templates

WhatsApp only lets a business start a conversation with an **approved message template**. Clients who book on the website have not messaged the business, and bookings reach Adel at any hour, so every message is a template.

In **WhatsApp Manager > Message templates**, create these four, category **Utility**, language **English (US)**. Variables `{{1}}` etc. are filled by the backend in this order; the number of variables must match exactly.

**1. `lg_owner_new_booking`** (to Adel, 7 variables)
```
New booking {{1}}, already confirmed (no action needed).

Client: {{2}}
Phone: {{3}}
Service: {{4}}
When: {{5}}
Details: {{6}}
Estimated total: {{7}}

The time is now blocked on the website.
```

**2. `lg_owner_cancelled`** (to Adel, 4 variables)
```
Booking {{1}} was cancelled online by the client {{2}} ({{3}}, {{4}}). The time is open again on the website.
```

**3. `lg_booking_confirmed`** (to the client, 6 variables + 1 URL button)
```
Hi {{1}}, you're booked! Booking {{2}}: {{3}} on {{4}}.

To secure your appointment: {{5}}

Need to cancel? You can cancel online until {{6}} with the button below. The deposit is non-refundable. To reschedule, reply to this message.

Thank you for booking with Labelleglam.
```
Button: **Visit website**, text `Manage booking`, URL type **Dynamic**, URL `https://<PUBLIC_BASE_URL>/booking?ref={{1}}` (e.g. `https://labelleglam-booking.onrender.com/booking?ref={{1}}`), sample value `LG-7K3QX9`. The backend fills in the booking reference. The link is a button rather than text because Meta often rejects or flags templates with links inside variables. **If `PUBLIC_BASE_URL` ever changes, edit this button's URL in WhatsApp Manager too** (Meta stores it with the template).

**4. `lg_booking_cancelled`** (to the client, 5 variables)
```
Hi {{1}}, your booking {{2}} for {{3}} on {{4}} has been cancelled. {{5}} Questions? Just reply to this message.
```
`{{5}}` is "You cancelled it on our website. The deposit is non-refundable. Book again any time." when the client cancels, or Adel's own message when she cancels.

Notes: Meta rejects templates that start or end with a variable, hence the fixed opening and closing sentences. If Meta rejects one for having too many variables for its length, add a little more fixed wording (keep the variables in the same order). Variables cannot contain line breaks; the backend turns them into " · " automatically. Template messages are charged by Meta; check Meta's current WhatsApp pricing for the US.

**Webhook** (Meta app > WhatsApp > Configuration):
- Callback URL: `https://<PUBLIC_BASE_URL>/webhooks/whatsapp`
- Verify token: the value of `WHATSAPP_VERIFY_TOKEN`
- Subscribe to the **messages** field.

The webhook records delivery reports (sent, delivered, read, failed). Messages that clients send to the business number need no processing: bookings are already confirmed, so replies stay in the business's WhatsApp inbox for Adel to answer.

**Payment instructions** are set on the admin page (Settings), e.g. "Send the $25 deposit by Zelle to … and reply with your receipt". They go into every confirmation (`{{5}}` of `lg_booking_confirmed`).

## Development with Meta's test number

Keep development away from real clients and from Adel's real number:
1. **No sending at all** (default when `NODE_ENV` is not `production`): `WHATSAPP_PROVIDER=log` prints each message to the log instead of sending it. The automated tests use this and a faked Cloud API.
2. **Real WhatsApp, test number**: in the Meta app, **WhatsApp > API Setup** gives a free test sender number and a temporary token. It can only message up to 5 recipient numbers you add there. Copy `.env.development.example` to `.env.development`, uncomment option B, use the test number's Phone number ID and your **own** phone as `OWNER_WHATSAPP_NUMBER` and as the client's phone when you book. Leave the template names empty to get plain-text messages (send any message to the test number first to open the 24-hour window), or create the four templates on the test account.

```bash
node --env-file=.env.development scripts/migrate.js
node --env-file=.env.development src/server.js     # http://localhost:3000/admin and /booking
```

`.env.development` is git-ignored. Only the production host gets the real business number, token and Adel's number.

## Deploy

**Railway (recommended, always on)**

`railway.json` builds the `Dockerfile` (which applies migrations, then starts), health-checks `/api/health`, restarts on failure and keeps the service awake (`sleepApplication: false`).
1. Put this folder in a private GitHub repository.
2. In Railway: **New Project > Deploy from GitHub repo**, pick the repository. Then **+ New > Database > PostgreSQL** in the same project.
3. In the backend service's **Variables**, add:
   - `DATABASE_URL` = `${{Postgres.DATABASE_URL}}` (Railway's private network) and `DATABASE_SSL` = `false` (that private connection does not use SSL; traffic never leaves Railway's network);
   - `NODE_ENV=production`, `TRUST_PROXY=1`, `ADMIN_TOKEN` and `IP_HASH_SALT` (each from `npm run make-secret`), `ALLOWED_ORIGINS` (the Netlify site address);
   - the WhatsApp values and the four `WA_TEMPLATE_*` names from `.env.example`. Railway sets `PORT` itself.
4. **Settings > Networking > Generate Domain** gives an `https://….up.railway.app` address. Put it in `PUBLIC_BASE_URL` and redeploy.
5. Open `https://<PUBLIC_BASE_URL>/api/health`: it should say `{"ok":true}`. If the service does not start, its deploy log lists the missing settings. Then continue with steps 6–8 of the Render list below (templates, webhook, admin page, test booking).
6. Keep one replica (the default). Turn on the Postgres service's backups.

**Render (alternative)**
1. Put this folder in a private GitHub repository.
2. In Render: **New > PostgreSQL** (region Virginia) and copy its **internal** connection string. (Or create a Neon project and copy its string, which includes `sslmode=require`.)
3. **New > Blueprint**, choose the repository. `render.yaml` creates the web service with `TRUST_PROXY=1`, `WHATSAPP_API_VERSION=v26.0` and the four template names; Render generates `ADMIN_TOKEN`, `IP_HASH_SALT` and `WHATSAPP_VERIFY_TOKEN`.
4. Fill in `DATABASE_URL`, `PUBLIC_BASE_URL` (the service's address, e.g. `https://labelleglam-booking.onrender.com`), `ALLOWED_ORIGINS`, the WhatsApp values and `OWNER_WHATSAPP_NUMBER`. Deploy. Database tables and the services/hours are created before the first start (`npm run migrate`, safe to run any number of times). If the database connection fails on SSL with Render's internal URL, add `DATABASE_SSL=false`.
5. Open `https://<PUBLIC_BASE_URL>/api/health`: it should say `{"ok":true}`. If the service does not start, its log lists the missing settings.
6. Create the four templates (above) with the button URL pointing at `PUBLIC_BASE_URL`, and set up the webhook.
7. Open `https://<PUBLIC_BASE_URL>/admin`, sign in with `ADMIN_TOKEN`, set the payment instructions, check hours, prices and time off.
8. Make a test booking with your own phone: you get the confirmation, Adel's phone gets the notice, **Messages** shows them delivered. Cancel it from the **Manage booking** button.
9. Optional: give the API its own address such as `book.labelleglam.com` (Render > Settings > Custom domain). Then update `PUBLIC_BASE_URL` **and** the template's button URL.

**Any Docker host**: `docker build -t labelleglam-booking .` then run it with the variables above (set `TRUST_PROXY` to the number of proxies in front of it). The container runs migrations, then starts. Run one instance.

## Connect the website

The website is unchanged until you switch this on. In the website's `index.html`, set the API address:

```html
<meta name="booking-api" content="https://labelleglam-booking.onrender.com">
```

That is the only change. With it set, the booking panel:
- shows real availability (taken times, time off, closed days greyed out);
- asks for the phone number (needed for the WhatsApp confirmation);
- books with **Book now** and shows "You're booked!" with the reference and the cancel-by time;
- if the time was just taken, goes back to the times with a message;
- if the backend cannot be reached, falls back to the old "Continue via WhatsApp" message, so no client is ever stuck.

Leave `content=""` (as in the single-file demo) and everything works exactly as before.

## Day to day (admin page)

`https://<PUBLIC_BASE_URL>/admin`. Bookmark it on Adel's phone.
- **Bookings**: upcoming confirmed bookings by default (filter Cancelled / Completed / All), each with "Client can cancel online until …". **Mark completed**, and **Cancel** for emergencies (with an optional message to the client). Tapping the phone number opens a WhatsApp chat with the client.
- **Hours & time off**: weekly hours; block a day, several days or some hours so nobody can book them. If you block time that already has bookings, it lists them so you can follow up.
- **Wigs**: the wig shop on the website. **+ Add a wig**: name, price, status (Available / Sold out with a badge / Hidden), an optional small label ("In-Stock Unit"), description, details (Closure, Length, Density, Texture, Colour, or your own) and up to 10 photos. The first photo is the shop card photo; ◀ ▶ reorder, ✕ removes. Photos are resized on the phone (longest side 1600 px, JPEG) before upload, so they're quick even on mobile data. ↑ ↓ set the order of the shop. Changes show on the website within a minute.
- **Settings**: payment instructions (sent with every confirmation), online cancellation cut-off (hours; separate one for classes), upcoming bookings per phone, slot length, notice, break between appointments, clients at once, daily limit, how far ahead, after-hours on/off and fee, deposit.
- **Messages**: WhatsApp messages that failed after all retries (or that WhatsApp reported as undeliverable), with **Try again**.

## Maintenance

- **Changing a price or duration**: change it on the website *and* in the backend:
  `curl -X PATCH https://<api>/api/admin/services/makeup-2 -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" -d '{"price_cents":9000,"duration_min":75}'`
  The backend's price is what the customer is quoted and charged. Set real durations for the two classes that have none on the website (`classes-1`, `classes-2`, currently 3h and 5h).
- **Adding or removing a service**: service ids are the website's position in each list (`makeup-0`, `makeup-1` …). Add new services at the **end** of a category and insert a matching row in `services`; if you reorder or remove services on the website, update the ids in the database too. If they ever get out of step, the backend refuses the booking with "Our service list has changed" instead of booking the wrong thing.
- **Backups**: Neon and Render Postgres take automatic backups with point-in-time restore on paid plans; check it is on.
- **Monitoring**: point an uptime monitor (e.g. UptimeRobot) at `/api/health`. Check **Messages** on the admin page now and then; failed messages are also logged as errors.
- **Rotating secrets**: change `ADMIN_TOKEN` / `WHATSAPP_ACCESS_TOKEN` on the host and redeploy. Changing `META_APP_SECRET` must be done in Meta and on the host together.
- **Updates**: `npm outdated`, update, run `npm test`, deploy. Database changes go in a new numbered file in `migrations/` (never edit an applied one).
- **Logs**: JSON logs on the host. Phone numbers are masked.

## API reference

Public (CORS-restricted, rate-limited):

| Method | Path | |
|---|---|---|
| GET | `/api/health` | `{ ok: true }` when the database answers |
| GET | `/api/availability/month?serviceId=&month=YYYY-MM&people=` | each day: available or not |
| GET | `/api/availability/day?serviceId=&date=YYYY-MM-DD&people=` | each start time with `available`, `period` (regular/early/late) and a `reason` when not available |
| POST | `/api/bookings` | header `Idempotency-Key`; body `{ name, phone, serviceId, serviceName?, date, startMin, people?, extras?, notes?, wig?, agree: true }`. 201 created, 200 replay, 409 `SLOT_UNAVAILABLE`, 422 with a `code` and a customer-friendly `message` |
| POST | `/api/bookings/lookup` | `{ reference, phone }` |
| POST | `/api/bookings/cancel` | `{ reference, phone }` |

Wig shop (public, readable from any site, cached 1 minute): `GET /api/wigs`; photos `GET /api/wigs/photos/:id` (cached for good: a new upload gets a new address).

WhatsApp: `GET /webhooks/whatsapp` (verification), `POST /webhooks/whatsapp` (signed events).

Admin (header `Authorization: Bearer <ADMIN_TOKEN>`): `GET /api/admin/bookings?status=&from=&to=`, `GET /api/admin/bookings/:ref` (with history and messages), `POST /api/admin/bookings/:ref/status {status, note?, customerMessage?}`, `GET|PATCH /api/admin/settings`, `GET|PUT /api/admin/hours`, `GET|POST /api/admin/blocks`, `DELETE /api/admin/blocks/:id`, `GET /api/admin/services`, `PATCH /api/admin/services/:id`, `GET /api/admin/notifications?status=failed`, `POST /api/admin/notifications/:id/retry`, `GET|POST /api/admin/wigs`, `PUT /api/admin/wigs/order {ids}`, `GET|PATCH|DELETE /api/admin/wigs/:id`, `POST /api/admin/wigs/:id/photos` (body: the image, `Content-Type: image/jpeg|png|webp`, max 6 MB, checked by its bytes), `PUT /api/admin/wigs/:id/photos {ids}` (order), `DELETE /api/admin/wigs/:id/photos/:photoId`.

## Run and test locally

```bash
npm install
# a local Postgres; then
cp .env.development.example .env.development
node --env-file=.env.development scripts/migrate.js
node --env-file=.env.development src/server.js     # http://localhost:3000/admin
```

Tests need a Postgres where the user may create databases (each test file makes and drops its own). They never contact WhatsApp: the Cloud API is faked.
```bash
export TEST_DATABASE_URL=postgresql://postgres@localhost/postgres
npm test             # 70 tests: wig shop, availability, bookings, cancellation cut-offs, concurrency, WhatsApp, webhook, worker, admin, config, jobs
npm run test:e2e     # 12 browser tests: the real website + backend + manage page + admin + wig shop (needs Playwright + Chromium; SITE_DIR=path/to/labelleglam-site)
```

## Known limits
- Phone numbers: US numbers in any format, other countries with a leading `+`. Full international validation would need a phone library.
- With "clients at the same time" above 1, the check counts every overlapping booking, which is safe but can occasionally refuse a time that would just fit.
- The travel/in-house extra does not add travel time to the appointment length; block extra time on the admin page if needed.
- A WhatsApp message could in rare cases be sent twice if the server crashes in the instant between WhatsApp accepting it and the database recording it.
- WhatsApp can deliver status reports out of order; the admin page shows the last one received.
- Prices and services live in two places (website and database) until the website reads them from the API.
