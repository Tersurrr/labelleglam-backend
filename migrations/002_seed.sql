-- Seed data copied from the current website (Booksy hours, service menu, extras)

INSERT INTO settings (id) VALUES (1);

INSERT INTO working_hours (weekday, is_open, open_min, close_min) VALUES
  (0, true, 540, 1080),  -- Sun 9:00-18:00
  (1, true, 510, 1080),  -- Mon 8:30-18:00
  (2, true, 510, 1080),
  (3, true, 510, 1080),
  (4, true, 510, 1080),
  (5, true, 510, 1260),  -- Fri 8:30-21:00
  (6, true, 540, 1200);  -- Sat 9:00-20:00

INSERT INTO services (id, category, name, price_cents, duration_min, lead_days, max_people, sort_order) VALUES
  ('makeup-0', 'makeup', 'Basic / Natural Makeup', 7000, 60, 0, 10, 0),
  ('makeup-1', 'makeup', 'Soft Glam', 8500, 60, 0, 10, 1),
  ('makeup-2', 'makeup', 'Nude Makeup', 8500, 60, 0, 10, 2),
  ('makeup-3', 'makeup', 'Glam Look', 9000, 75, 0, 10, 3),
  ('makeup-4', 'makeup', 'Bridesmaid Makeup', 9000, 75, 0, 10, 4),
  ('makeup-5', 'makeup', 'Baby Shower Makeup', 10000, 60, 0, 10, 5),
  ('makeup-6', 'makeup', 'Photo Shoot Makeup', 10000, 75, 0, 10, 6),
  ('makeup-7', 'makeup', 'Bridal Makeup Trial', 10000, 75, 0, 10, 7),
  ('makeup-8', 'makeup', 'Bridal Makeup', 20000, 105, 0, 10, 8),
  ('makeup-9', 'makeup', 'Bridal Consultation', 5000, 30, 0, 10, 9),
  ('makeup-10', 'makeup', 'Eyes Only', 4000, 30, 0, 10, 10),
  ('makeup-11', 'makeup', 'Total Transformation', 25000, 150, 0, 10, 11),
  ('hair-0', 'hair', '10 Cornrows', 4000, 30, 0, 10, 12),
  ('hair-1', 'hair', 'Simple Ponytail', 8500, 75, 0, 10, 13),
  ('hair-2', 'hair', 'Crochet', 10000, 70, 0, 10, 14),
  ('hair-3', 'hair', 'Bridal Hair Styling', 10000, 90, 0, 10, 15),
  ('hair-4', 'hair', 'Leave Out', 14500, 150, 0, 10, 16),
  ('hair-5', 'hair', 'Sew In Closure', 16000, 120, 0, 10, 17),
  ('hair-6', 'hair', 'Invisible Part Sew In', 16500, 120, 0, 10, 18),
  ('hair-7', 'hair', 'Frontal Ponytail', 16500, 150, 0, 10, 19),
  ('hair-8', 'hair', '2 Frontal Ponytail', 17500, 165, 0, 10, 20),
  ('hair-9', 'hair', 'Sew In Frontal', 18500, 180, 0, 10, 21),
  ('wigs-0', 'wigs', 'Wig Revamp', 8500, 70, 4, 10, 22),
  ('wigs-1', 'wigs', 'Lace Front 4x4 Closure Wig Install', 10000, 70, 4, 10, 23),
  ('wigs-2', 'wigs', 'Wig Construction (Customised)', 12000, 240, 4, 10, 24),
  ('wigs-3', 'wigs', 'Frontal Installation', 12500, 90, 4, 10, 25),
  ('wigs-4', 'wigs', 'Natural Hairline Frontal Install', 15500, 90, 4, 10, 26),
  ('wigs-5', 'wigs', '360 Wig Install', 16500, 150, 4, 10, 27),
  ('lashes-0', 'lashes', 'Strip Lashes', 2500, 15, 0, 10, 28),
  ('lashes-1', 'lashes', 'Cluster Lashes', 4000, 30, 0, 10, 29),
  ('lashes-2', 'lashes', 'Volume Cluster Lashes', 5000, 60, 0, 10, 30),
  ('classes-0', 'classes', '1 on 1 Makeup Lessons', 25000, 150, 0, 1, 31),
  ('classes-1', 'classes', '1 on 1 Wig Install Lessons', 35000, 180, 0, 1, 32),  -- duration not on the website: set the real one
  ('classes-2', 'classes', 'Wig Install and Makeup Class', 55000, 300, 0, 1, 33);  -- duration not on the website: set the real one

INSERT INTO extras (id, name, price_cents, price_is_from, allowed_categories, min_people) VALUES
  ('retouch', 'Picture Retouching', 1000, false, NULL, 1),
  ('strip',   'Strip Lashes', 2500, false, ARRAY['makeup','hair','wigs'], 1),
  ('cluster', 'Cluster Lashes', 4000, false, ARRAY['makeup','hair','wigs'], 1),
  ('braid',   'Braid Down for Long Hair', 2500, false, ARRAY['wigs'], 1),
  ('travel',  'In-House / Travel Service', 6000, true, NULL, 3);
