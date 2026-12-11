-- Wig shop: the owner adds wigs (details + photos) on the admin page; the website lists them.
-- Photos are stored in the database (already resized by the admin page), so they are backed up
-- with everything else and no extra storage service is needed.

CREATE TYPE wig_status AS ENUM ('available', 'sold_out', 'hidden');

CREATE TABLE wigs (
  id           text PRIMARY KEY CHECK (id ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(id) <= 60),   -- used in the web address: #/wig-<id>
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  price_cents  int  NOT NULL CHECK (price_cents BETWEEN 0 AND 10000000),
  label        text NOT NULL DEFAULT '',     -- small line above the name, e.g. "In-Stock Unit"
  summary      text NOT NULL DEFAULT '',     -- line on the shop card; empty = first three details
  description  text NOT NULL DEFAULT '',
  specs        jsonb NOT NULL DEFAULT '[]',  -- [["Closure", "5x5 HD Lace"], ["Length", "18 Inches"], ...]
  status       wig_status NOT NULL DEFAULT 'available',
  sort_order   int  NOT NULL DEFAULT 0,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX wigs_order ON wigs (sort_order, created_at);

CREATE TABLE wig_photos (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  wig_id      text NOT NULL REFERENCES wigs(id) ON DELETE CASCADE,
  position    int  NOT NULL DEFAULT 0,
  mime        text NOT NULL CHECK (mime IN ('image/jpeg', 'image/png', 'image/webp')),
  bytes       int  NOT NULL,
  data        bytea NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX wig_photos_by_wig ON wig_photos (wig_id, position, created_at);

-- The two units on the website today (their current photos are added once from the admin page)
INSERT INTO wigs (id, name, price_cents, label, summary, description, specs, sort_order) VALUES
  ('vera', 'Vera Unit', 22000, 'In-Stock Unit', '5x5 HD Closure · 18in · 300g',
   'A glueless-ready 5x5 HD closure unit — light, natural, and install-friendly.',
   '[["Closure","5x5 HD Lace"],["Length","18 Inches"],["Weight / Density","300g"],["Type","In-Stock Wig"]]', 1),
  ('ava', 'Ava Unit', 25000, '', '6x6 HD Closure · 20in · 320g', '',
   '[["Closure","6x6 HD Closure"],["Length","20 Inches"],["Weight / Density","320g"]]', 2);
