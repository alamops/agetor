-- One row for each phone and Mac. The push token and the send key are in `sealed`, encrypted (src/vault.ts).
CREATE TABLE registrations (
  push_ref     TEXT    NOT NULL PRIMARY KEY, -- 32 hex digits, random
  token_tag    TEXT    NOT NULL,             -- a keyed hash of the token, to count one token's registrations
  key_version  INTEGER NOT NULL,             -- which TOKEN_KEY_<n> `token_tag` and `sealed` were made with
  sealed       TEXT    NOT NULL,
  used_on      INTEGER NOT NULL,             -- the day it was last used, in days since 1970
  minute       INTEGER NOT NULL DEFAULT 0,   -- the minute of the last push, in minutes since 1970
  minute_count INTEGER NOT NULL DEFAULT 0,   -- pushes in that minute
  hour_count   INTEGER NOT NULL DEFAULT 0    -- pushes in the hour of that minute
);
CREATE INDEX registrations_token ON registrations (token_tag);
CREATE INDEX registrations_used ON registrations (used_on);
CREATE INDEX registrations_key ON registrations (key_version);

-- The nonces of the last ten minutes, so a request that was seen on the way can't be sent again.
CREATE TABLE nonces (
  push_ref   TEXT    NOT NULL,
  nonce      TEXT    NOT NULL,
  expires_at INTEGER NOT NULL, -- milliseconds since 1970
  PRIMARY KEY (push_ref, nonce)
) WITHOUT ROWID;
CREATE INDEX nonces_expiry ON nonces (expires_at);
