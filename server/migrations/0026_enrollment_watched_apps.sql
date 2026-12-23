-- Keep only the reported names of Watched Apps, with the enrolled Phone.
ALTER TABLE macs ADD COLUMN enrollment_watched_apps TEXT;
