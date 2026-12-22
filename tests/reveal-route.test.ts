import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import sharp from 'sharp';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.hoisted(() => vi.fn());
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({ rpc }) }));
const lookup = vi.hoisted(() => vi.fn());
vi.mock('node:dns/promises', () => ({ lookup }));
// The web: resolves the name through the route's own lookup, then answers with whatever "web" returns.
const web = vi.hoisted(() => vi.fn());
vi.mock('node:https', () => ({
  get: (url: string, options: { lookup: (h: string, o: object, cb: (e: Error | null) => void) => void }, done: (res: unknown) => void) => {
    const request = new EventEmitter();
    options.lookup(new URL(url).hostname, {}, (error) => (error ? request.emit('error', error) : done(web(url))));
    return request;
  },
}));
const answer = (statusCode: number, body?: Buffer, headers: Record<string, string> = {}) =>
  Object.assign(Readable.from(body ? [body] : []), { statusCode, headers });

import { POST } from '@/app/api/reveal/route';

const ids = { sessionId: '11111111-1111-4111-8111-111111111111', playerId: '22222222-2222-4222-8222-222222222222', token: '33333333-3333-4333-8333-333333333333' };
const ask = (body: unknown) => POST(new Request('http://localhost/api/reveal', { method: 'POST', body: JSON.stringify(body) }));
let picture: Buffer;
let counter = 0;

beforeAll(async () => {
  picture = await sharp({ create: { width: 400, height: 200, channels: 3, background: '#ff0000' } }).png().toBuffer();
});
beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://db.example.co');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-key');
  rpc.mockReset();
  lookup.mockReset();
  lookup.mockResolvedValue([{ address: '93.184.215.14', family: 4 }]);
  // A new picture address per test, so the in-memory picture cache does not hide a download.
  counter++;
  web.mockReset();
  web.mockImplementation((url: string) => (url.startsWith('https://img.example.com/') ? answer(200, picture) : answer(404)));
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const source = (over: Record<string, unknown> = {}) => ({
  question_id: 'q1', type: 'dezoom', image_url: `https://img.example.com/${counter}.png`, reveal_config: { start_zoom: 8, end_zoom: 1 }, time_limit_ms: 30000, elapsed_ms: 0, ...over,
});

describe('POST /api/reveal', () => {
  it('sends a zoomed frame of the running De-zoom question, never the whole picture', async () => {
    rpc.mockResolvedValue({ data: source(), error: null });
    const res = await ask(ids);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/jpeg');
    expect(Number(res.headers.get('x-scale-from'))).toBeGreaterThan(1);
    const meta = await sharp(Buffer.from(await res.arrayBuffer())).metadata();
    expect(meta.width!).toBeLessThan(400 / 4);
    expect(rpc).toHaveBeenCalledWith('player_reveal_source', { p_session_id: ids.sessionId, p_player_id: ids.playerId, p_token: ids.token });
  });

  it('sends the Blocky picture with its tiles', async () => {
    rpc.mockResolvedValue({ data: source({ type: 'blocky', reveal_config: { tiles: 8, cols: 4, rows: 2, style: 'solid' } }), error: null });
    const res = await ask(ids);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-scale-from')).toBeNull();
  });

  it('refuses bad requests and players the database does not recognise', async () => {
    expect((await ask({ ...ids, token: 'nope' })).status).toBe(400);
    expect((await POST(new Request('http://localhost/api/reveal', { method: 'POST', body: 'not json' }))).status).toBe(400);
    rpc.mockResolvedValue({ data: null, error: { message: 'invalid_player' } });
    expect((await ask(ids)).status).toBe(403);
    rpc.mockResolvedValue({ data: null, error: { message: 'not_available' } });
    expect((await ask(ids)).status).toBe(409);
  });

  it('does not download pictures from internal addresses', async () => {
    rpc.mockResolvedValue({ data: source({ image_url: 'https://169.254.169.254/latest/meta-data' }), error: null });
    expect((await ask(ids)).status).toBe(502);
    expect(web).not.toHaveBeenCalled();
  });

  it('does not follow a redirect to an internal address', async () => {
    web.mockImplementation(() => answer(302, undefined, { location: 'http://127.0.0.1/secret' }));
    rpc.mockResolvedValue({ data: source(), error: null });
    expect((await ask(ids)).status).toBe(502);
    expect(web).toHaveBeenCalledTimes(1);
  });

  it('does not download from a public name that points to an internal address', async () => {
    lookup.mockResolvedValue([{ address: '93.184.215.14', family: 4 }, { address: '10.0.0.5', family: 4 }]);
    rpc.mockResolvedValue({ data: source(), error: null });
    expect((await ask(ids)).status).toBe(502);
    expect(web).not.toHaveBeenCalled();
  });

  it('stops reading a picture larger than the limit', async () => {
    web.mockImplementation(() => answer(200, Buffer.alloc(10 * 1024 * 1024 + 1)));
    rpc.mockResolvedValue({ data: source(), error: null });
    expect((await ask(ids)).status).toBe(502);
  });

  it('says so when the server is not configured', async () => {
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '');
    expect((await ask(ids)).status).toBe(503);
  });
});
