-- Signing in the Baalda command line with a short code approved in a browser
-- or the app (Better Auth's device-authorization plugin; its table and column
-- names, quoted camelCase like 001). A row lives for minutes: it goes when the
-- command line collects its sign-in, when it is refused, or when it runs out.
create table "deviceCode" (
  "id" text not null primary key,
  "deviceCode" text not null unique,
  "userCode" text not null unique,
  "userId" text references "user" ("id") on delete cascade,
  "expiresAt" timestamptz not null,
  "status" text not null,
  "lastPolledAt" timestamptz,
  "pollingInterval" integer,
  "clientId" text,
  "scope" text
);

create index "deviceCode_expiresAt_idx" on "deviceCode" ("expiresAt");
