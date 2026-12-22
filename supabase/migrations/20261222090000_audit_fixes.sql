/*
  # Fixes from the 2026-12-22 audit

  Additive and safe to run more than once, before or after the matching code is live.

  It also DELETES data: guest quizzes older than 7 days are removed the next time a guest
  creates a quiz (the app has always told guests that their quizzes are temporary).
*/

-- ─── reorder questions: the right order is no longer the order players receive ──

-- perm[k] = stored index of the item shown at position k. The host token keeps it secret.
CREATE OR REPLACE FUNCTION g_reorder_perm(p_session_id uuid, p_question_id uuid, p_n int)
RETURNS int[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT coalesce(array_agg(i ORDER BY md5(
           coalesce((SELECT host_token::text FROM session_secrets WHERE session_id = p_session_id), '')
           || p_session_id::text || p_question_id::text || i::text)), '{}')
  FROM generate_series(0, p_n - 1) AS i
$$;
REVOKE ALL ON FUNCTION g_reorder_perm(uuid, uuid, int) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION player_get_questions(p_session_id uuid, p_player_id uuid, p_token uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_sess sessions;
  v_elapsed int := 0;
  v_out jsonb;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM player_secrets ps JOIN players p ON p.id = ps.player_id
    WHERE ps.player_id = p_player_id AND ps.token = p_token AND p.session_id = p_session_id
  ) THEN
    RAISE EXCEPTION 'invalid_player' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_sess FROM sessions WHERE id = p_session_id;
  IF v_sess.status = 'question' AND v_sess.question_started_at IS NOT NULL THEN
    v_elapsed := GREATEST(0, floor(extract(epoch FROM (clock_timestamp() - v_sess.question_started_at)) * 1000))::int;
  END IF;

  SELECT coalesce(jsonb_agg(
           CASE WHEN x.revealed
             THEN to_jsonb(x.q) || jsonb_build_object('many_right', coalesce(cardinality((x.q).correct_indices), 0) > 0)
             ELSE to_jsonb(x.q) || jsonb_build_object(
               'correct_index', -1,
               'correct_indices', NULL,
               'many_right', coalesce(cardinality((x.q).correct_indices), 0) > 0,
               'open_answers', NULL,
               'slider_answer', NULL,
               'reorder_correct_order', NULL,
               'solution_image_url', NULL,
               'image_url', CASE WHEN (x.q).type IN ('dezoom', 'blocky') THEN NULL ELSE (x.q).image_url END,
               -- The stored order of a reorder question is its answer: send it shuffled.
               'options', CASE WHEN (x.q).type = 'reorder' THEN
                   (SELECT jsonb_agg((x.q).options -> p.i ORDER BY p.n)
                      FROM unnest(g_reorder_perm(p_session_id, (x.q).id, jsonb_array_length((x.q).options))) WITH ORDINALITY AS p(i, n))
                 ELSE to_jsonb((x.q).options) END,
               'reorder_item_images', CASE WHEN (x.q).type = 'reorder' AND (x.q).reorder_item_images IS NOT NULL THEN
                   (SELECT jsonb_agg(to_jsonb((x.q).reorder_item_images) -> p.i ORDER BY p.n)
                      FROM unnest(g_reorder_perm(p_session_id, (x.q).id, jsonb_array_length((x.q).options))) WITH ORDINALITY AS p(i, n))
                 ELSE to_jsonb((x.q).reorder_item_images) END,
               'prompt', CASE WHEN (x.q).type = 'blanks'
                              THEN g_mask_blanks((x.q).prompt, (x.q).reveal_config,
                                                 CASE WHEN x.idx = v_sess.current_question_index THEN v_elapsed ELSE 0 END)
                              ELSE (x.q).prompt END)
           END ORDER BY x.idx), '[]'::jsonb)
    INTO v_out
    FROM (
      SELECT o.q, o.idx,
             v_sess.status = 'finished'
             OR o.idx < v_sess.current_question_index
             OR (o.idx = v_sess.current_question_index AND v_sess.status = 'leaderboard') AS revealed
      FROM (
        SELECT q, (row_number() OVER (ORDER BY q.position, q.created_at, q.id) - 1)::int AS idx
        FROM questions q WHERE q.quiz_id = v_sess.quiz_id
      ) o
    ) x;
  RETURN v_out;
END $$;

-- submit_answer: maps a reorder answer back to the stored order, and no longer says whether
-- the answer was right (a second player could use that to learn the solution).
DO $$ BEGIN
  IF to_regprocedure('g_submit_answer(uuid, uuid, uuid, int, int, int[], text, text[], int[])') IS NULL THEN
    ALTER FUNCTION submit_answer(uuid, uuid, uuid, int, int, int[], text, text[], int[]) RENAME TO g_submit_answer;
  END IF;
END $$;
REVOKE ALL ON FUNCTION g_submit_answer(uuid, uuid, uuid, int, int, int[], text, text[], int[]) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION submit_answer(
  p_session_id uuid, p_player_id uuid, p_token uuid,
  p_chosen_index int DEFAULT NULL, p_slider_value int DEFAULT NULL, p_reorder_order int[] DEFAULT NULL,
  p_open_text text DEFAULT NULL, p_blank_texts text[] DEFAULT NULL, p_chosen_indices int[] DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_order int[] := p_reorder_order;
  v_q questions;
  v_sess sessions;
  v_perm int[];
BEGIN
  IF p_reorder_order IS NOT NULL AND cardinality(p_reorder_order) <= 50 THEN
    SELECT * INTO v_sess FROM sessions WHERE id = p_session_id;
    SELECT * INTO v_q FROM questions WHERE quiz_id = v_sess.quiz_id
      ORDER BY position, created_at, id OFFSET v_sess.current_question_index LIMIT 1;
    IF v_q.type = 'reorder' THEN
      v_perm := g_reorder_perm(p_session_id, v_q.id, jsonb_array_length(to_jsonb(v_q.options)));
      v_order := ARRAY(SELECT coalesce(v_perm[s.i + 1], -1) FROM unnest(p_reorder_order) WITH ORDINALITY AS s(i, n) ORDER BY s.n);
    END IF;
  END IF;
  PERFORM g_submit_answer(p_session_id, p_player_id, p_token, p_chosen_index, p_slider_value,
    v_order, p_open_text, p_blank_texts, p_chosen_indices);
  RETURN jsonb_build_object('received', true);
END $$;
REVOKE ALL ON FUNCTION submit_answer(uuid, uuid, uuid, int, int, int[], text, text[], int[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION submit_answer(uuid, uuid, uuid, int, int, int[], text, text[], int[]) TO anon, authenticated;

-- Scores move only when a question ends: a score rising mid-question gave the answer away.
CREATE OR REPLACE FUNCTION g_hold_score()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.score > OLD.score AND EXISTS (SELECT 1 FROM sessions WHERE id = NEW.session_id AND status = 'question') THEN
    NEW.score := OLD.score;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS hold_score ON players;
CREATE TRIGGER hold_score BEFORE UPDATE OF score ON players FOR EACH ROW EXECUTE FUNCTION g_hold_score();

CREATE OR REPLACE FUNCTION g_apply_scores()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  UPDATE players p SET score = t.total
    FROM (SELECT player_id, sum(points) AS total FROM answers WHERE session_id = NEW.id GROUP BY player_id) t
    WHERE p.id = t.player_id AND p.score <> t.total;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS apply_scores ON sessions;
CREATE TRIGGER apply_scores AFTER UPDATE OF status ON sessions FOR EACH ROW
  WHEN (NEW.status IN ('leaderboard', 'finished')) EXECUTE FUNCTION g_apply_scores();

-- Answers are read only through the statistics functions: nobody needs the table itself.
DROP POLICY IF EXISTS "select_answers_after_question" ON answers;

-- ─── only the owner's own games lock a quiz ──────────────────────────────────

ALTER TABLE sessions ADD COLUMN IF NOT EXISTS by_owner boolean NOT NULL DEFAULT false;

DROP FUNCTION IF EXISTS create_session(uuid, text);
CREATE OR REPLACE FUNCTION create_session(p_quiz_id uuid, p_code text, p_quiz_token uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_session sessions;
  v_token uuid;
  v_quiz quizzes;
BEGIN
  IF p_code !~ '^[A-Z0-9]{6}$' THEN
    RAISE EXCEPTION 'invalid_code' USING ERRCODE = 'P0001';
  END IF;
  SELECT * INTO v_quiz FROM quizzes WHERE id = p_quiz_id;
  IF NOT FOUND OR NOT (v_quiz.is_public OR v_quiz.is_guest OR (auth.uid() IS NOT NULL AND v_quiz.owner_id = auth.uid())) THEN
    RAISE EXCEPTION 'quiz_not_available' USING ERRCODE = '42501';
  END IF;

  INSERT INTO sessions (quiz_id, status, by_owner) VALUES (p_quiz_id, 'lobby',
    coalesce(v_quiz.owner_id = auth.uid(), false)
    OR EXISTS (SELECT 1 FROM quiz_secrets s WHERE s.quiz_id = p_quiz_id AND s.token = p_quiz_token))
    RETURNING * INTO v_session;
  INSERT INTO session_codes (session_id, code) VALUES (v_session.id, p_code);
  INSERT INTO session_secrets (session_id) VALUES (v_session.id) RETURNING host_token INTO v_token;

  RETURN jsonb_build_object('session', to_jsonb(v_session), 'host_token', v_token, 'code', p_code);
END $$;
REVOKE ALL ON FUNCTION create_session(uuid, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION create_session(uuid, text, uuid) TO anon, authenticated;

CREATE OR REPLACE FUNCTION g_block_edits_in_live_game()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_quiz uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.quiz_id ELSE NEW.quiz_id END;
BEGIN
  -- Deleting the whole quiz is always allowed: by the time its questions go, it is gone.
  IF EXISTS (SELECT 1 FROM quizzes WHERE id = v_quiz) AND EXISTS (
    SELECT 1 FROM sessions s
    WHERE s.quiz_id = v_quiz AND s.by_owner
      AND s.status IN ('question', 'leaderboard')
      AND coalesce(s.question_started_at, s.started_at, s.created_at) > now() - interval '3 hours'
  ) THEN
    RAISE EXCEPTION 'quiz_in_live_game' USING ERRCODE = 'P0001';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;

-- ─── limits ──────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS rate_events (key text NOT NULL, at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS rate_events_key_at ON rate_events (key, at);
ALTER TABLE rate_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON rate_events FROM anon, authenticated;

-- The caller's address as the API gateway reports it; NULL outside an API request.
CREATE OR REPLACE FUNCTION g_client_ip()
RETURNS text LANGUAGE sql STABLE AS $$
  SELECT nullif(btrim(split_part(nullif(current_setting('request.headers', true), '')::json ->> 'x-forwarded-for', ',', 1)), '')
$$;

CREATE OR REPLACE FUNCTION g_rate_limit()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_key text := TG_TABLE_NAME || ':' || g_client_ip();
BEGIN
  IF v_key IS NULL THEN RETURN NEW; END IF;
  DELETE FROM rate_events WHERE at < now() - interval '1 hour';
  IF (SELECT count(*) FROM rate_events WHERE key = v_key AND at > now() - interval '10 minutes') >= TG_ARGV[0]::int THEN
    RAISE EXCEPTION 'too_many_requests' USING ERRCODE = 'P0001';
  END IF;
  INSERT INTO rate_events (key) VALUES (v_key);
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS rate_limit ON sessions;
CREATE TRIGGER rate_limit BEFORE INSERT ON sessions FOR EACH ROW EXECUTE FUNCTION g_rate_limit('30');
DROP TRIGGER IF EXISTS rate_limit ON quizzes;
CREATE TRIGGER rate_limit BEFORE INSERT ON quizzes FOR EACH ROW EXECUTE FUNCTION g_rate_limit('30');
-- A whole class can join from one address.
DROP TRIGGER IF EXISTS rate_limit ON players;
CREATE TRIGGER rate_limit BEFORE INSERT ON players FOR EACH ROW EXECUTE FUNCTION g_rate_limit('400');

-- Question values the editor and the import never produce.
CREATE OR REPLACE FUNCTION g_check_question()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF NEW.points_value NOT BETWEEN 0 AND 10000
     OR NEW.time_limit_ms NOT BETWEEN 0 AND 600000
     OR jsonb_array_length(coalesce(to_jsonb(NEW.options), '[]'::jsonb)) > 10 THEN
    RAISE EXCEPTION 'invalid_questions' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS check_question ON questions;
CREATE TRIGGER check_question BEFORE INSERT OR UPDATE OF points_value, time_limit_ms, options ON questions
  FOR EACH ROW EXECUTE FUNCTION g_check_question();

-- ─── quizzes: author name, guest cleanup, keeping guest quizzes after sign up ──

CREATE OR REPLACE FUNCTION g_new_quiz()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.owner_id IS NOT NULL THEN
    -- The sign-up metadata can be edited by the user: never let it name another account.
    IF NOT EXISTS (SELECT 1 FROM profiles WHERE user_id = NEW.owner_id)
       AND EXISTS (SELECT 1 FROM profiles WHERE lower(nickname) = lower(NEW.created_by)) THEN
      NEW.created_by := NULL;
    END IF;
  ELSIF NEW.is_guest THEN
    DELETE FROM quizzes WHERE is_guest AND created_at < now() - interval '7 days';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS new_quiz ON quizzes;
CREATE TRIGGER new_quiz BEFORE INSERT ON quizzes FOR EACH ROW EXECUTE FUNCTION g_new_quiz();

CREATE OR REPLACE FUNCTION claim_guest_quizzes(p_ids uuid[], p_tokens uuid[])
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_count int;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  UPDATE quizzes q SET owner_id = v_uid, is_guest = false,
      created_by = (SELECT nickname FROM profiles WHERE user_id = v_uid)
    FROM unnest(p_ids, p_tokens) AS c(id, token)
    JOIN quiz_secrets s ON s.quiz_id = c.id AND s.token = c.token
    WHERE q.id = c.id AND q.is_guest;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  DELETE FROM quiz_secrets s USING quizzes q WHERE q.id = s.quiz_id AND q.owner_id = v_uid;
  RETURN v_count;
END $$;
REVOKE ALL ON FUNCTION claim_guest_quizzes(uuid[], uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION claim_guest_quizzes(uuid[], uuid[]) TO authenticated;

-- ─── avatars and password recovery ───────────────────────────────────────────

CREATE OR REPLACE FUNCTION g_check_avatar()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF NEW.avatar_url IS NOT NULL
     AND NEW.avatar_url !~ ('^https://[a-z0-9]+\.supabase\.co/storage/v1/object/public/avatars/' || NEW.user_id::text || '/avatar') THEN
    RAISE EXCEPTION 'invalid_avatar' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS check_avatar ON profiles;
CREATE TRIGGER check_avatar BEFORE INSERT OR UPDATE OF avatar_url ON profiles FOR EACH ROW EXECUTE FUNCTION g_check_avatar();

-- Wrong codes are counted per caller, so a stranger cannot lock the owner out; a higher
-- total limit still stops guessing from many addresses. A reset signs out every device.
CREATE OR REPLACE FUNCTION reset_password_with_code(p_nickname text, p_code text, p_new_password text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE
  v_uid uuid;
  v_row account_recovery;
  v_key text;
BEGIN
  IF char_length(coalesce(p_new_password, '')) < 8 OR char_length(p_new_password) > 72 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_password');
  END IF;
  SELECT user_id INTO v_uid FROM profiles WHERE lower(nickname) = lower(btrim(coalesce(p_nickname, '')));
  SELECT * INTO v_row FROM account_recovery WHERE user_id = v_uid FOR UPDATE;
  IF v_uid IS NULL OR NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_code');
  END IF;
  v_key := 'recover:' || v_uid::text || ':';
  IF (SELECT count(*) FROM rate_events WHERE key = v_key || coalesce(g_client_ip(), '') AND at > now() - interval '15 minutes') >= 5
     OR (SELECT count(*) FROM rate_events WHERE starts_with(key, v_key) AND at > now() - interval '1 hour') >= 50 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'too_many_attempts');
  END IF;
  IF crypt(g_normalize_code(p_code), v_row.code_hash) <> v_row.code_hash THEN
    INSERT INTO rate_events (key) VALUES (v_key || coalesce(g_client_ip(), ''));
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_code');
  END IF;
  UPDATE auth.users SET encrypted_password = crypt(p_new_password, gen_salt('bf')) WHERE id = v_uid;
  DELETE FROM auth.sessions WHERE user_id = v_uid;
  DELETE FROM account_recovery WHERE user_id = v_uid;
  DELETE FROM rate_events WHERE starts_with(key, v_key);
  RETURN jsonb_build_object('ok', true);
END $$;
