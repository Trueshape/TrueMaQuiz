import { lookup } from 'node:dns/promises';
import type { IncomingMessage } from 'node:http';
import { get } from 'node:https';
import type { LookupFunction } from 'node:net';
import { createClient } from '@supabase/supabase-js';
import { DEZOOM_STEP_MS, isAllowedImageUrl, isPublicIp, normalizePicture, renderBlocky, renderDezoom, type RevealSource } from '@/lib/reveal-render';

/*
  POST /api/reveal { sessionId, playerId, token } -> the revealed part of the running De-zoom
  or Blocky picture, as a JPEG. Players never receive the picture itself while a question
  runs: the database gives it only to this server (service role key, server-only env var
  SUPABASE_SERVICE_ROLE_KEY), after checking that the token belongs to a player of the game.
*/

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_BYTES = 10 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Pictures already downloaded and normalized, while this server instance lives (players ask every second).
const pictures = new Map<string, Buffer>();

/** The address the connection will use is the one checked, so the name cannot change in between. */
const publicOnly: LookupFunction = (host, options, callback) => {
  // Node's types leave out the family argument and the list form, both of which it accepts.
  const done = callback as unknown as (error: Error | null, address: unknown, family?: number) => void;
  lookup(host, { all: true }).then(
    (addresses) => {
      if (!addresses.length || !addresses.every((a) => isPublicIp(a.address))) return done(new Error('private_address'), '');
      if (options.all) done(null, addresses);
      else done(null, addresses[0].address, addresses[0].family);
    },
    (error) => done(error, ''),
  );
};

const request = (url: string) =>
  new Promise<IncomingMessage>((resolve, reject) => {
    get(url, { lookup: publicOnly, signal: AbortSignal.timeout(8000) }, resolve).on('error', reject);
  });

/** The body, or null as soon as it passes the limit (a server may not declare its length). */
async function readUpTo(res: IncomingMessage, limit: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res) {
    size += chunk.length;
    if (size > limit) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

// Requests per player in the current ten seconds, on this server instance.
const seen = new Map<string, { since: number; count: number }>();
function tooMany(player: string): boolean {
  const now = Date.now();
  const entry = seen.get(player);
  if (!entry || now - entry.since > 10_000) {
    if (seen.size > 1000) seen.clear();
    seen.set(player, { since: now, count: 1 });
    return false;
  }
  return ++entry.count > 40;
}

/** Downloads a picture, following at most 3 redirects, each to an allowed address. */
async function getPicture(start: string): Promise<Buffer | null> {
  const hit = pictures.get(start);
  if (hit) return hit;
  let url = start;
  for (let hop = 0; hop < 4; hop++) {
    if (!isAllowedImageUrl(url)) return null;
    const res = await request(url);
    const status = res.statusCode ?? 0;
    if (status >= 300 && status < 400) {
      res.resume();
      const next = res.headers.location;
      if (!next) return null;
      url = new URL(next, url).toString();
      continue;
    }
    if (status !== 200 || Number(res.headers['content-length'] ?? 0) > MAX_BYTES) {
      res.destroy();
      return null;
    }
    const buf = await readUpTo(res, MAX_BYTES);
    if (!buf) return null;
    const picture = await normalizePicture(buf);
    if (pictures.size >= 20) pictures.delete(pictures.keys().next().value as string);
    pictures.set(start, picture);
    return picture;
  }
  return null;
}

const fail = (error: string, status: number) => Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });

export async function POST(req: Request) {
  const base = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base || !key) return fail('not_configured', 503);

  const body = (await req.json().catch(() => null)) as { sessionId?: unknown; playerId?: unknown; token?: unknown } | null;
  const ids = [body?.sessionId, body?.playerId, body?.token];
  if (!ids.every((v) => typeof v === 'string' && UUID.test(v))) return fail('invalid_request', 400);

  if (tooMany(ids[1] as string)) return fail('too_many_requests', 429);

  const db = createClient(base, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await db.rpc('player_reveal_source', { p_session_id: ids[0], p_player_id: ids[1], p_token: ids[2] });
  if (error || !data) return fail(error?.message === 'invalid_player' ? 'invalid_player' : 'not_available', error?.message === 'invalid_player' ? 403 : 409);
  const src = data as RevealSource;

  const picture = await getPicture(src.image_url).catch(() => null);
  if (!picture) return fail('picture_unavailable', 502);

  try {
    const headers: Record<string, string> = { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' };
    if (src.type === 'dezoom') {
      const frame = await renderDezoom(picture, src);
      headers['X-Scale-From'] = String(frame.scaleFrom);
      headers['X-Focus'] = `${frame.focusX},${frame.focusY}`;
      headers['X-Step-Ms'] = String(DEZOOM_STEP_MS);
      return new Response(new Uint8Array(frame.image), { headers });
    }
    return new Response(new Uint8Array(await renderBlocky(picture, src)), { headers });
  } catch {
    return fail('picture_unreadable', 422);
  }
}
