import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import path from 'node:path';

const migrationsDir = path.resolve(__dirname, '../../supabase/migrations');

export async function createDb(options: { upTo?: string } = {}): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon NOLOGIN;
    CREATE ROLE authenticated NOLOGIN;
    CREATE ROLE service_role NOLOGIN;
    CREATE PUBLICATION supabase_realtime;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$
      SELECT coalesce(NULLIF(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
    CREATE TABLE auth.users (id uuid primary key, email text, encrypted_password text, raw_user_meta_data jsonb NOT NULL DEFAULT '{}');
    CREATE TABLE auth.sessions (id uuid DEFAULT gen_random_uuid() primary key, user_id uuid);
    -- pgcrypto is not available in PGlite: these stand-ins keep its contract
    -- (crypt(password, hash) = hash when the password is right) without the real maths.
    CREATE SCHEMA extensions;
    CREATE FUNCTION extensions.gen_salt(kind text) RETURNS text LANGUAGE sql VOLATILE AS $$
      SELECT '$stub$' || substr(md5(random()::text), 1, 16) $$;
    CREATE FUNCTION extensions.crypt(pw text, salt text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
      SELECT '$stub$' || split_part(salt, '$', 3) || '$' || md5(split_part(salt, '$', 3) || pw) $$;
    GRANT USAGE ON SCHEMA extensions TO anon, authenticated;
    CREATE SCHEMA storage;
    CREATE TABLE storage.buckets (id text primary key, name text, public boolean DEFAULT false, file_size_limit bigint, allowed_mime_types text[]);
    CREATE TABLE storage.objects (id uuid DEFAULT gen_random_uuid() primary key, bucket_id text, name text);
    ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
    CREATE FUNCTION storage.foldername(name text) RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
      SELECT string_to_array(regexp_replace(name, '/[^/]*$', ''), '/') $$;
    GRANT USAGE ON SCHEMA public, auth, storage TO anon, authenticated;
    GRANT ALL ON ALL TABLES IN SCHEMA storage TO anon, authenticated;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated;
  `);
  const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files) {
    if (options.upTo && file > options.upTo) break;
    await db.exec(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
  }
  return db;
}

export async function asRole<T>(db: PGlite, role: 'anon' | 'authenticated' | 'service_role', claims: { sub?: string; nickname?: string }, fn: () => Promise<T>): Promise<T> {
  await db.exec(`SET ROLE ${role}`);
  const jwt = claims.sub ? JSON.stringify({ sub: claims.sub, user_metadata: { nickname: claims.nickname } }) : '';
  await db.query(`SELECT set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claims', $2, false)`, [claims.sub ?? '', jwt]);
  try {
    return await fn();
  } finally {
    await db.exec(`RESET ROLE`);
  }
}
