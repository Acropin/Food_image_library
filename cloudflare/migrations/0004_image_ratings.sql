ALTER TABLE food_images ADD COLUMN rating_score REAL NOT NULL DEFAULT 0;
ALTER TABLE food_images ADD COLUMN rating_count INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS food_images_approved_rating
  ON food_images (approval_status, rating_score DESC, dish_name);
