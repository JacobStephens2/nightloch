-- When a Partner marked an Episode as talked about, and that Partner's name.
ALTER TABLE episodes ADD COLUMN talked_at INTEGER;
ALTER TABLE episodes ADD COLUMN talked_by TEXT;
