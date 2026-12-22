import {
  supabase,
  generateRoomCode,
  addGuestQuizId,
  getGuestQuizToken,
  getGuestSession,
  clearGuestSession,
  type Quiz,
  type Session,
  type Player,
  type Question,
} from '@/lib/supabase';

export type ApiError = { message: string; code?: string };

const hostKey = (sessionId: string) => `truemaquiz_host_${sessionId}`;
const hostCodeKey = (sessionId: string) => `truemaquiz_hostcode_${sessionId}`;
const playerKey = (sessionId: string) => `truemaquiz_ptoken_${sessionId}`;
const playerCodeKey = (sessionId: string) => `truemaquiz_pcode_${sessionId}`;

function read(store: 'local' | 'session', key: string): string | null {
  try {
    return (store === 'local' ? localStorage : sessionStorage).getItem(key);
  } catch {
    return null;
  }
}

function write(store: 'local' | 'session', key: string, value: string): void {
  try {
    (store === 'local' ? localStorage : sessionStorage).setItem(key, value);
  } catch {
    // storage unavailable (private mode): the game still works for this tab
  }
}

export const getHostToken = (sessionId: string) => read('local', hostKey(sessionId));
export const getPlayerToken = (sessionId: string) => read('session', playerKey(sessionId));
export const getPlayerLobbyCode = (sessionId: string) => read('session', playerCodeKey(sessionId));

export async function getHostCode(sessionId: string): Promise<string | null> {
  const saved = read('local', hostCodeKey(sessionId));
  if (saved) return saved;
  const token = getHostToken(sessionId);
  if (!token) return null;
  const { data } = await supabase.rpc('host_get_code', { p_session_id: sessionId, p_host_token: token });
  if (typeof data === 'string') {
    write('local', hostCodeKey(sessionId), data);
    return data;
  }
  return null;
}

let serverOffset: Promise<number> | null = null;

/**
 * Milliseconds to add to Date.now() to get the database time, so countdowns follow the server
 * clock and not a device clock that is a few seconds off. 0 until the database has server_now.
 */
export function getServerOffset(): Promise<number> {
  serverOffset ??= (async () => {
    const before = Date.now();
    const { data, error } = await supabase.rpc('server_now');
    const after = Date.now();
    if (error || typeof data !== 'string') return 0;
    return new Date(data).getTime() - (before + after) / 2;
  })().catch(() => 0);
  return serverOffset;
}

// ─── sessions ─────────────────────────────────────────────────────────────────

export async function createSession(quizId: string): Promise<{ session: Session | null; error: ApiError | null }> {
  let lastError: ApiError | null = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const args = { p_quiz_id: quizId, p_code: generateRoomCode() };
    const quizToken = getGuestQuizToken(quizId);
    let { data, error } = await supabase.rpc('create_session', quizToken ? { ...args, p_quiz_token: quizToken } : args);
    // A database without the newest migration does not take the token yet.
    if (error?.code === 'PGRST202') ({ data, error } = await supabase.rpc('create_session', args));
    if (!error && data) {
      const result = data as { session: Session; host_token: string; code: string };
      write('local', hostKey(result.session.id), result.host_token);
      write('local', hostCodeKey(result.session.id), result.code);
      return { session: result.session, error: null };
    }
    lastError = error;
    if (error?.code !== '23505') break;
  }
  return { session: null, error: lastError };
}

export async function getSessionByCode(code: string): Promise<{ id: string; status: Session['status'] } | null> {
  const { data } = await supabase.rpc('get_session_by_code', { p_code: code });
  return (data as { id: string; status: Session['status'] } | null) ?? null;
}

export async function joinSession(
  code: string,
  nickname: string
): Promise<{ player: Player | null; sessionId: string | null; error: ApiError | null }> {
  const { data, error } = await supabase.rpc('join_session_by_code', { p_code: code, p_nickname: nickname });
  if (error || !data) return { player: null, sessionId: null, error };
  const result = data as { player: Player; token: string; session_id: string };
  write('session', playerKey(result.session_id), result.token);
  write('session', playerCodeKey(result.session_id), code.toUpperCase());
  return { player: result.player, sessionId: result.session_id, error: null };
}

export type AnswerPayload = {
  chosenIndex?: number;
  sliderValue?: number;
  reorderOrder?: number[];
  openText?: string;
  blankTexts?: string[];
  /** Multiple choice with several right answers: original indexes of every pick. */
  chosenIndices?: number[];
};

/** The server only confirms: whether the answer was right is shown when the question ends. */
export type AnswerResult = { received?: boolean };

export async function submitAnswer(
  sessionId: string,
  playerId: string,
  answer: AnswerPayload
): Promise<{ result: AnswerResult | null; error: ApiError | null }> {
  const token = getPlayerToken(sessionId);
  if (!token) return { result: null, error: { message: 'invalid_player', code: '42501' } };
  const { data, error } = await supabase.rpc('submit_answer', {
    p_session_id: sessionId,
    p_player_id: playerId,
    p_token: token,
    p_chosen_index: answer.chosenIndex ?? null,
    p_slider_value: answer.sliderValue ?? null,
    p_reorder_order: answer.reorderOrder ?? null,
    p_open_text: answer.openText ?? null,
    p_blank_texts: answer.blankTexts ?? null,
    p_chosen_indices: answer.chosenIndices ?? null,
  });
  if (error || !data) return { result: null, error };
  return { result: data as AnswerResult, error: null };
}

export type HostUpdate = {
  status: Session['status'];
  questionIndex?: number;
  startTimer?: boolean;
  setStarted?: boolean;
  setFinished?: boolean;
  reset?: boolean;
};

export async function hostUpdate(sessionId: string, update: HostUpdate): Promise<{ error: ApiError | null }> {
  const token = getHostToken(sessionId);
  if (!token) return { error: { message: 'invalid_host', code: '42501' } };
  const { error } = await supabase.rpc('host_update_session', {
    p_session_id: sessionId,
    p_host_token: token,
    p_status: update.status,
    p_question_index: update.questionIndex ?? null,
    p_start_timer: update.startTimer ?? false,
    p_set_started: update.setStarted ?? false,
    p_set_finished: update.setFinished ?? false,
    p_reset: update.reset ?? false,
  });
  return { error };
}

// ─── quizzes ──────────────────────────────────────────────────────────────────

export async function createQuiz(
  title: string,
  description: string | null
): Promise<{ quiz: Quiz | null; error: ApiError | null }> {
  const guest = getGuestSession();
  const { data, error } = await supabase.rpc('create_quiz', {
    p_title: title,
    p_description: description,
    p_created_by: guest?.nickname ?? null,
  });
  if (error || !data) return { quiz: null, error };
  const result = data as { quiz: Quiz; token: string | null };
  if (guest && result.token) addGuestQuizId(result.quiz.id, result.token);
  return { quiz: result.quiz, error: null };
}

export type QuizMeta = { title: string; description: string; cover_image_url: string; tags?: string[] };

export async function saveQuiz(
  quizId: string,
  meta: QuizMeta,
  questions: Record<string, unknown>[]
): Promise<{ error: ApiError | null }> {
  const { error } = await supabase.rpc('save_quiz', {
    p_quiz_id: quizId,
    p_token: getGuestQuizToken(quizId),
    p_meta: meta,
    p_questions: questions,
  });
  return { error };
}

/** Gives the quizzes of this tab's guest session to the account that just signed in. */
export async function claimGuestQuizzes(): Promise<boolean> {
  const guest = getGuestSession();
  if (!guest) return true;
  const ids = guest.quizIds.filter((id) => guest.quizTokens?.[id]);
  if (ids.length) {
    const { error } = await supabase.rpc('claim_guest_quizzes', { p_ids: ids, p_tokens: ids.map((id) => guest.quizTokens[id]) });
    if (error) return false;
  }
  clearGuestSession();
  return true;
}

export async function deleteQuiz(quizId: string, token: string | null = getGuestQuizToken(quizId)): Promise<{ error: ApiError | null }> {
  const { error } = await supabase.rpc('delete_quiz', { p_quiz_id: quizId, p_token: token });
  return { error };
}

export async function setQuizPublic(quizId: string, isPublic: boolean): Promise<{ error: ApiError | null }> {
  const { error } = await supabase.rpc('set_quiz_public', { p_quiz_id: quizId, p_public: isPublic });
  return { error };
}

export type QuestionStats = {
  question_index: number;
  question_id: string;
  players: number;
  answered: number;
  correct: number;
  /** The wrong answer chosen most often: option text, slider value or typed text. */
  top_wrong: string | null;
  top_wrong_count: number | null;
};

/** For the host: per question, how many answered, how many were right, the most chosen wrong answer. */
export async function getGameStats(sessionId: string): Promise<QuestionStats[]> {
  const token = getHostToken(sessionId);
  if (!token) return [];
  const { data, error } = await supabase.rpc('host_game_stats', { p_session_id: sessionId, p_host_token: token });
  return error || !data ? [] : (data as QuestionStats[]);
}

export type QuizStats = {
  games: number;
  players: number;
  average_score: number | null;
  hardest: { question_id: string; position: number; type: string; prompt: string; answered: number; correct: number } | null;
};

/** For the author: games played, players, average final score and the hardest question. */
export async function getQuizStats(quizId: string): Promise<QuizStats | null> {
  const { data, error } = await supabase.rpc('quiz_stats', { p_quiz_id: quizId, p_token: getGuestQuizToken(quizId) });
  return error || !data ? null : (data as QuizStats);
}

export type PlayerQuestionStats = {
  question_index: number;
  question_id: string;
  players: number;
  answered: number;
  correct: number;
  /** Whether this player got the question right (null: did not answer). */
  mine: boolean | null;
  mine_points: number | null;
};

/** For a player: how each question went for the whole room, and for this player. */
export async function getPlayerStats(sessionId: string, playerId: string): Promise<PlayerQuestionStats[]> {
  const token = getPlayerToken(sessionId);
  if (!token) return [];
  const { data, error } = await supabase.rpc('player_game_stats', { p_session_id: sessionId, p_player_id: playerId, p_token: token });
  return error || !data ? [] : (data as PlayerQuestionStats[]);
}

/**
 * The questions of a game for this player: questions that have not ended come without
 * their answers. Before the database has player_get_questions, it reads the table as before.
 */
export async function getPlayerQuestions(sessionId: string, playerId: string, quizId: string): Promise<Question[]> {
  const token = getPlayerToken(sessionId);
  if (token) {
    const { data, error } = await supabase.rpc('player_get_questions', { p_session_id: sessionId, p_player_id: playerId, p_token: token });
    if (!error && data) return data as Question[];
  }
  const { data } = await supabase.from('questions').select('*').eq('quiz_id', quizId).order('position', { ascending: true });
  return (data ?? []) as Question[];
}

export type RevealFrame = { url: string; scaleFrom: number; focusX: number; focusY: number; stepMs: number };

/**
 * Live games: the revealed part of the running De-zoom or Blocky picture, drawn by the
 * server (app/api/reveal). The caller revokes `url` (an object URL) when it is replaced.
 */
export async function fetchRevealFrame(sessionId: string, playerId: string): Promise<RevealFrame | null> {
  const token = getPlayerToken(sessionId);
  if (!token) return null;
  const res = await fetch('/api/reveal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, playerId, token }),
    cache: 'no-store',
  }).catch(() => null);
  if (!res || !res.ok) return null;
  const [fx, fy] = (res.headers.get('x-focus') ?? '0.5,0.5').split(',').map(Number);
  return {
    url: URL.createObjectURL(await res.blob()),
    scaleFrom: Number(res.headers.get('x-scale-from') ?? 1) || 1,
    focusX: fx,
    focusY: fy,
    stepMs: Number(res.headers.get('x-step-ms') ?? 0),
  };
}
