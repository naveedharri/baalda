-- How many log rows a remembered state vector accounts for. An update can become
-- visible after one with a higher id, which the highest id alone does not show.
-- NULL: written before this column; judged by the highest id until rewritten.
ALTER TABLE doc_state_vectors ADD COLUMN IF NOT EXISTS upto_count INTEGER;
