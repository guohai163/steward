CREATE SCHEMA IF NOT EXISTS steward;
CREATE TABLE IF NOT EXISTS steward.accounts (
  id text PRIMARY KEY, email text NOT NULL UNIQUE, name text NOT NULL,
  role text NOT NULL CHECK (role IN ('admin','member')), enabled boolean NOT NULL,
  totp boolean NOT NULL, salt bytea NOT NULL, password_hash bytea NOT NULL,
  iterations integer NOT NULL, totp_seed bytea NOT NULL, last_step bigint NOT NULL, recovery_hashes jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS steward.catalog (
  singleton boolean PRIMARY KEY CHECK (singleton), version integer NOT NULL CHECK (version=1),
  data_id text NOT NULL
);
CREATE TABLE IF NOT EXISTS steward.buckets (
  id text PRIMARY KEY, data jsonb NOT NULL, name text GENERATED ALWAYS AS (data->>'name') STORED NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS steward.groups (
  id text PRIMARY KEY, data jsonb NOT NULL, name text GENERATED ALWAYS AS (data->>'name') STORED NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS steward.group_members (
  group_id text REFERENCES steward.groups ON DELETE CASCADE, account_id text REFERENCES steward.accounts,
  PRIMARY KEY(group_id,account_id)
);
CREATE TABLE IF NOT EXISTS steward.account_grants (
  bucket_id text REFERENCES steward.buckets ON DELETE CASCADE, account_id text REFERENCES steward.accounts,
  mode text NOT NULL CHECK(mode IN ('read','write','readwrite')), PRIMARY KEY(bucket_id,account_id)
);
CREATE TABLE IF NOT EXISTS steward.group_grants (
  bucket_id text REFERENCES steward.buckets ON DELETE CASCADE, group_id text REFERENCES steward.groups ON DELETE CASCADE,
  mode text NOT NULL CHECK(mode IN ('read','write','readwrite')), PRIMARY KEY(bucket_id,group_id)
);
CREATE TABLE IF NOT EXISTS steward.header_rules(id text PRIMARY KEY, data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS steward.models(id text PRIMARY KEY,data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS steward.prompts(id text PRIMARY KEY,data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS steward.access_keys(
  id text PRIMARY KEY, data jsonb NOT NULL,
  owner_id text GENERATED ALWAYS AS (data->>'ownerId') STORED NOT NULL REFERENCES steward.accounts,
  bucket_id text GENERATED ALWAYS AS (data->>'bucketId') STORED NOT NULL REFERENCES steward.buckets
);
CREATE TABLE IF NOT EXISTS steward.model_credentials(id text PRIMARY KEY REFERENCES steward.models ON DELETE CASCADE,data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS steward.key_hashes(id text PRIMARY KEY REFERENCES steward.access_keys ON DELETE CASCADE,data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS steward.s3_secrets(id text PRIMARY KEY REFERENCES steward.access_keys ON DELETE CASCADE,data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS steward.files (
  bucket_id text REFERENCES steward.buckets, path text NOT NULL, data jsonb NOT NULL,
  size_bytes bigint GENERATED ALWAYS AS ((data->>'size')::bigint) STORED NOT NULL CHECK(size_bytes>=0),
  digest text GENERATED ALWAYS AS (data->>'hash') STORED,
  PRIMARY KEY(bucket_id,path), CHECK(data->>'path'=path)
);
CREATE INDEX IF NOT EXISTS files_digest_idx ON steward.files (digest);
CREATE TABLE IF NOT EXISTS steward.audit_events (
  seq bigint GENERATED ALWAYS AS IDENTITY, id text PRIMARY KEY, at timestamptz NOT NULL,
  actor text NOT NULL, action text NOT NULL, target text NOT NULL, result text NOT NULL, detail text NOT NULL,
  ip text NOT NULL,key_id text NOT NULL, UNIQUE(seq)
);
ALTER TABLE steward.audit_events ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT '', ADD COLUMN IF NOT EXISTS review jsonb;
CREATE INDEX IF NOT EXISTS audit_key_idx ON steward.audit_events(key_id,seq DESC);
CREATE INDEX IF NOT EXISTS audit_time_idx ON steward.audit_events(at);
CREATE TABLE IF NOT EXISTS steward.settings(id text PRIMARY KEY,data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS steward.alert_state(id text PRIMARY KEY,data jsonb NOT NULL);

CREATE TABLE IF NOT EXISTS steward.bucket_daily_usage (
  bucket_id text NOT NULL REFERENCES steward.buckets,
  day date NOT NULL,
  added_count bigint NOT NULL CHECK (added_count >= 0),
  added_bytes bigint NOT NULL CHECK (added_bytes >= 0),
  net_bytes bigint NOT NULL,
  PRIMARY KEY (bucket_id,day)
);
