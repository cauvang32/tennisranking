-- Add per-season player highlights (up to 2 arbitrary highlighted players with
-- independent color/animation/label) and dedicated per-season banner image metadata.
ALTER TABLE seasons
  ADD COLUMN IF NOT EXISTS highlighted_players JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS banner_image_path VARCHAR(500),
  ADD COLUMN IF NOT EXISTS banner_image_filename VARCHAR(255),
  ADD COLUMN IF NOT EXISTS banner_image_content_type VARCHAR(100),
  ADD COLUMN IF NOT EXISTS banner_image_size INTEGER,
  ADD COLUMN IF NOT EXISTS banner_image_updated_at TIMESTAMP;
