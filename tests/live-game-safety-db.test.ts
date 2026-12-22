import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { asRole, createDb } from './helpers/db';

let db: PGlite;

const asAnon = <T,>(fn: () => Promise<T>) => asRole(db, 'anon', {}, fn);
const call = async (fn: string, args: unknown[] = []): Promise<any> => {
  const params = args.map((_, i) => `$${i + 1}`).join(',');
  const res = await db.query<{ r: any }>(`select ${fn}(${params}) as r`, args as any[]);
  return res.rows[0].r;
};
const failure = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e: any) {
    return e.message as string;
  }
  return 'no error';
};

const mc = { type: 'mc', prompt: 'Capitale?', options: ['Roma', 'Milano'], correct_index: 0, time_limit_ms: 20000 };

describe('live game safety', () => {
  let quizId: string;
  let token: string;
  let sessionId: string;
  let hostToken: string;

  const save = () => asAnon(() => call('save_quiz', [quizId, token, { title: 'Live' }, [mc, { ...mc, prompt: 'Altra?' }]]));
  const host = (status: string, index: number | null, timer = false) =>
    asAnon(() => call('host_update_session', [sessionId, hostToken, status, index, timer, false, false, false]));

  beforeAll(async () => {
    db = await createDb();
    const created = await asAnon(() => call('create_quiz', ['Live', null, 'G']));
    quizId = created.quiz.id;
    token = created.token;
    await save();
    const s = await asAnon(() => call('create_session', [quizId, 'LIV234', token]));
    sessionId = s.session.id;
    hostToken = s.host_token;
  }, 120000);

  it('gives the server time to anyone', async () => {
    const now = await asAnon(() => call('server_now'));
    expect(Math.abs(new Date(now).getTime() - Date.now())).toBeLessThan(60000);
  });

  it('saves while the game waits in the lobby', async () => {
    expect(await failure(save())).toBe('no error');
  });

  it('refuses a save while a question or its leaderboard is on screen', async () => {
    await host('question', 0, true);
    expect(await failure(save())).toBe('quiz_in_live_game');
    await host('leaderboard', null);
    expect(await failure(save())).toBe('quiz_in_live_game');
  });

  it('does not let an abandoned game lock the quiz', async () => {
    await host('question', 1, true);
    await db.query(`update sessions set question_started_at = now() - interval '4 hours', started_at = now() - interval '4 hours' where id = $1`, [sessionId]);
    expect(await failure(save())).toBe('no error');
  });

  it('saves again once the game has finished', async () => {
    await host('question', 0, true);
    await host('finished', null);
    expect(await failure(save())).toBe('no error');
  });
});
