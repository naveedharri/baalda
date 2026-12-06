-- The site a connector consent sends its code to (the redirect of THIS
-- request), so the app's confirm prompt names it rather than the client's
-- whole registered list.
ALTER TABLE oauth_consents ADD COLUMN redirect_host TEXT;
