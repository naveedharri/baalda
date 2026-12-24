-- The vault's files a public link may show, by id. NULL: a link from before
-- this, settled the next time its page is opened.
ALTER TABLE public_links ADD COLUMN IF NOT EXISTS approved_files TEXT[];
