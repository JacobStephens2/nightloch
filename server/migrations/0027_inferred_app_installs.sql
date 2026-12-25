ALTER TABLE app_changes ADD COLUMN inferred_install INTEGER NOT NULL DEFAULT 0 CHECK (inferred_install IN (0, 1));
