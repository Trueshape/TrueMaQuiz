import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import type { PGlite } from '@electric-sql/pglite';
import { createDb, asRole } from './helpers/db';

let db: PGlite;
const call = async (fn: string, args: unknown[] = []) => {
  const params = args.map((_, i) => '$' + (i + 1)).join(',');
  const res = await db.query<{ r: any }>('select ' + fn + '(' + params + ') as r', args as any[]);
  return res.rows[0].r;
};
const anon = <T>(fn: () => Promise<T>) => asRole(db, 'anon', {}, fn);
const failure = (p: Promise<unknown>) => p.then(() => 'no error', (e) => String(e.message));
const reorder = {
  type: 'reorder', prompt: 'Order', options: ['a', 'b', 'c', 'd', 'e'], correct_index: 0,
  reorder_correct_order: [0, 1, 2, 3, 4], reorder_item_images: ['1.png', '2.png', '3.png', '4.png', '5.png'],
  time_limit_ms: 30000, points_value: 1000,
};

describe('audit fixes', () => {
  let quiz: any, session: any, player: any;
  const score = async () => (await db.query<{ s: string }>('select score::text as s from players where id=$1', [player.player.id])).rows[0].s;
  const host = (status: string) =>
    anon(() => call('host_update_session', [session.session.id, session.host_token, status, 0, status === 'question', false, false, false]));

  beforeAll(async () => {
    db = await createDb();
    quiz = await anon(() => call('create_quiz', ['Audit', null, 'G']));
    await anon(() => call('save_quiz', [quiz.quiz.id, quiz.token, { title: 'Audit' }, [reorder]]));
    session = await anon(() => call('create_session', [quiz.quiz.id, 'AUD234']));
    player = await anon(() => call('join_session_by_code', ['AUD234', 'Ann']));
  }, 120000);

  it('sends reorder items shuffled, scores them in the stored order and holds the score until the question ends', async () => {
    await host('question');
    const [q] = await anon(() => call('player_get_questions', [session.session.id, player.player.id, player.token]));
    // the pictures follow their items
    expect(q.reorder_item_images).toEqual(q.options.map((o: string) => reorder.options.indexOf(o) + 1 + '.png'));
    // the player puts the shown items in the right order, as positions in what they received
    const answer = reorder.options.map((o) => q.options.indexOf(o));
    const res = await anon(() => call('submit_answer', [session.session.id, player.player.id, player.token, null, null, answer]));
    expect(res).toEqual({ received: true });
    expect(await score()).toBe('0');
    await host('leaderboard');
    expect(Number(await score())).toBeGreaterThan(900);
  });

  it('a game started by a stranger does not lock the quiz', async () => {
    await host('question'); // created without the quiz token
    expect(await failure(anon(() => call('save_quiz', [quiz.quiz.id, quiz.token, { title: 'Audit' }, [reorder]])))).toBe('no error');
    expect(await failure(anon(() => call('delete_quiz', [quiz.quiz.id, quiz.token])))).toBe('no error');
  });

  it('removes guest quizzes after 7 days and lets a new account keep the recent ones', async () => {
    const old = await anon(() => call('create_quiz', ['Old', null, 'G']));
    await db.query("update quizzes set created_at = now() - interval '8 days' where id=$1", [old.quiz.id]);
    const fresh = await anon(() => call('create_quiz', ['Fresh', null, 'G']));
    expect((await db.query('select 1 from quizzes where id=$1', [old.quiz.id])).rows).toHaveLength(0);

    const uid = '33333333-0000-4000-8000-000000000003';
    await db.query("insert into auth.users(id, email, raw_user_meta_data) values ($1, 'x@y.test', '{}')", [uid]);
    const claimed = await asRole(db, 'authenticated', { sub: uid }, () => call('claim_guest_quizzes', [[fresh.quiz.id], [fresh.token]]));
    expect(claimed).toBe(1);
    const row = (await db.query('select owner_id, is_guest from quizzes where id=$1', [fresh.quiz.id])).rows[0];
    expect(row).toEqual({ owner_id: uid, is_guest: false });
  });

  it('refuses impossible question values', async () => {
    const q = await anon(() => call('create_quiz', ['Values', null, 'G']));
    const save = anon(() => call('save_quiz', [q.quiz.id, q.token, { title: 'V' }, [{ ...reorder, points_value: 999999 }]]));
    expect(await failure(save)).toContain('invalid_questions');
  });

  it('limits how many games one address can open', async () => {
    const q = await anon(() => call('create_quiz', ['Limit', null, 'G']));
    await db.query("select set_config('request.headers', $1, false)", ['{"x-forwarded-for":"1.2.3.4"}']);
    let last = 'no error';
    for (let i = 100; i <= 130; i++) last = await failure(anon(() => call('create_session', [q.quiz.id, 'LIM' + i])));
    expect(last).toContain('too_many_requests');
    await db.query("select set_config('request.headers', '', false)");
  });

  it('the migration can run twice', async () => {
    const sql = fs.readFileSync('supabase/migrations/20261222090000_audit_fixes.sql', 'utf8');
    expect(await failure(db.exec(sql))).toBe('no error');
  });
});
