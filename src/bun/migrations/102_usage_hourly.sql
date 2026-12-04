-- Hourly token rollup for the Home page's weekly heat map
-- (docs/architecture/home-page.md, "Token heat map"). Same source and same
-- idempotency rule as usage_daily (054): one row per counted API response,
-- keyed by its own seen set so a rescan never double-counts either table.
CREATE TABLE usage_hourly (
  config_dir TEXT NOT NULL,
  hour TEXT NOT NULL,            -- UTC, YYYY-MM-DDTHH
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  message_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (config_dir, hour)
);
CREATE INDEX idx_usage_hourly_hour ON usage_hourly(hour);

CREATE TABLE usage_seen_hourly (
  config_dir TEXT NOT NULL,
  key TEXT NOT NULL,
  PRIMARY KEY (config_dir, key)
) WITHOUT ROWID;

-- Backfill the last week: rewind the scan cursor of every transcript touched in
-- the last 8 days, so the next scan re-reads them. usage_seen keeps usage_daily
-- from counting anything twice; usage_seen_hourly is empty, so the hourly rows
-- fill in. Older files keep their cursors (no hourly history before them).
UPDATE usage_files SET offset = 0 WHERE mtime_ms >= (strftime('%s', 'now') - 8 * 86400) * 1000;
