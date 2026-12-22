'use client';

import { useEffect, useState, useRef, useCallback } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { ArrowLeft, Check, X, Trophy, Zap, Users, Loader2, Info, ArrowRight, ArrowUp, ArrowDown, Type, GripVertical } from 'lucide-react';
import { isRightOption, supabase, type Session, type Player, type Question } from '@/lib/supabase';
import { getPlayerLobbyCode, getServerOffset, getPlayerQuestions, getPlayerStats, submitAnswer as submitAnswerRpc, type AnswerPayload, type PlayerQuestionStats } from '@/lib/game-api';
import { LockedIn, TimedOut } from '@/components/timed-out';
import { HeaderEnd } from '@/components/header-controls';
import { Button } from '@/components/ui/button';
import { RangeInput } from '@/components/ui/range-input';
import { Card, CardContent } from '@/components/ui/card';
import { useToast } from '@/hooks/use-toast';
import { useAudio } from '@/components/audio-provider';
import { QuestionMedia } from '@/components/question-media';
import { PlayerGameSummary, PlayerQuestionStatsLine } from '@/components/game-stats';
import { cn } from '@/lib/utils';
import { isNewType } from '@/lib/reveal';
import { originalOption, shuffleOptions } from '@/lib/seeded';
import { hasManyRight, MultiChoiceAnswer } from '@/components/multi-choice';
import { NewTypeQuestionView, NewTypeResult, SolutionImage, type NewTypeAnswer } from '@/components/reveal-question';

const OPTION_COLORS = [
  'border-rose-500 bg-rose-500/15 hover:bg-rose-500/25 text-rose-50',
  'border-amber-500 bg-amber-500/15 hover:bg-amber-500/25 text-amber-50',
  'border-sky-500 bg-sky-500/15 hover:bg-sky-500/25 text-sky-50',
  'border-emerald-500 bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-50',
  'border-violet-500 bg-violet-500/15 hover:bg-violet-500/25 text-violet-50',
  'border-pink-500 bg-pink-500/15 hover:bg-pink-500/25 text-pink-50',
];

export default function PlayPage() {
  const params = useParams();
  const router = useRouter();
  const { toast } = useToast();
  const { playTrackIfDifferent, volume, isMuted } = useAudio();
  const sessionId = params.id as string;

  const [session, setSession] = useState<Session | null>(null);
  const [player, setPlayer] = useState<Player | null>(null);
  const [questions, setQuestions] = useState<Question[]>([]);
  const [players, setPlayers] = useState<Player[]>([]);
  const [loading, setLoading] = useState(true);
  const [chosenIndex, setChosenIndex] = useState<number | null>(null);
  const [playerStats, setPlayerStats] = useState<PlayerQuestionStats[]>([]);
  const [chosenMany, setChosenMany] = useState<number[]>([]);
  const [sliderValue, setSliderValue] = useState<number | null>(null);
  const [reorderOrder, setReorderOrder] = useState<number[]>([]);
  const [openText, setOpenText] = useState('');
  const [blankTexts, setBlankTexts] = useState<string[]>([]);
  const [hasAnswered, setHasAnswered] = useState(false);
  // The time ran out before this player answered.
  const [timedOut, setTimedOut] = useState(false);
  const [timeLeft, setTimeLeft] = useState(0);
  // Bumped when an answer could not be sent, to start the countdown again.
  const [retry, setRetry] = useState(0);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const questionStartRef = useRef<number>(0);
  const serverOffsetRef = useRef(0);
  const answeredRef = useRef(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const load = useCallback(async () => {
    const playerId = sessionStorage.getItem(`player:${sessionId}`);
    if (!playerId) {
      router.push('/');
      return;
    }
    const { data: sess } = await supabase.from('sessions').select('*').eq('id', sessionId).maybeSingle();
    const session = sess as Session | null;
    if (!session) {
      toast({ title: 'Game not found', variant: 'destructive' });
      router.push('/');
      return;
    }
    const [{ data: pl }, qs, { data: pls }] = await Promise.all([
      supabase.from('players').select('*').eq('id', playerId).maybeSingle(),
      getPlayerQuestions(sessionId, playerId, session.quiz_id),
      supabase.from('players').select('*').eq('session_id', sessionId).order('score', { ascending: false }),
    ]);
    if (!pl) {
      toast({ title: 'Player not found', variant: 'destructive' });
      router.push('/');
      return;
    }
    setSession(session);
    setPlayer(pl as Player);
    // One order of the answers per game, the same the host shows.
    setQuestions(qs.map((x) => shuffleOptions(x, `${sessionId}:${x.id}`)));
    setPlayers((pls || []) as Player[]);
    // Reloaded after answering: the question stays locked.
    if (session.status === 'question' && (pl as Player).last_answered_index === session.current_question_index) {
      answeredRef.current = true;
      setHasAnswered(true);
    }
    setLoading(false);
  }, [sessionId, router, toast]);

  useEffect(() => {
    load();
    getServerOffset().then((o) => { serverOffsetRef.current = o; });
  }, [load]);

  // Start game music when game starts, menu music when in lobby/finished.
  // Mute music during questions that have a YouTube video so the video audio is audible.
  useEffect(() => {
    if (!session) return;
    if (session.status === 'question') {
      const currentQ = questions[session.current_question_index];
      if (currentQ?.video_url || currentQ?.audio_url) {
        playTrackIfDifferent('none');
      } else {
        playTrackIfDifferent('game');
      }
    } else if (session.status === 'leaderboard') {
      playTrackIfDifferent('game');
    } else if (session.status === 'lobby' || session.status === 'finished') {
      playTrackIfDifferent('menu');
    }
  }, [session?.status, session?.current_question_index, questions, playTrackIfDifferent]);

  // Play per-question audio when a question starts; stop it when the question ends.
  useEffect(() => {
    if (!session) return;
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
    }
    if (session.status === 'question') {
      const currentQ = questions[session.current_question_index];
      if (currentQ?.audio_url) {
        const audio = new Audio(currentQ.audio_url);
        audio.volume = isMuted ? 0 : Math.min(1, Math.max(0, volume));
        if (currentQ.audio_start_ms && currentQ.audio_start_ms > 0) {
          audio.currentTime = currentQ.audio_start_ms / 1000;
        }
        audio.play().catch(() => {});
        audioRef.current = audio;
      }
    }
    return () => {
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current = null;
      }
    };
  }, [session?.status, session?.current_question_index, questions]);

  // Sync VolumeControl changes to the per-question audio element in real time.
  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.volume = isMuted ? 0 : Math.min(1, Math.max(0, volume));
    }
  }, [volume, isMuted]);

  // Real-time subscriptions
  useEffect(() => {
    if (!session) return;
    const applySession = (newSess: Session) => {
      if (newSess.current_question_index !== session.current_question_index || newSess.status !== session.status) {
        setChosenIndex(null);
        setChosenMany([]);
        setSliderValue(null);
        setReorderOrder([]);
        setOpenText('');
        setBlankTexts([]);
        setHasAnswered(false);
        setTimedOut(false);
        answeredRef.current = false;
      }
      setSession(newSess);
    };
    // Realtime does not replay missed changes: read the game again after every (re)connection
    // and when the page comes back (phone unlocked, tab shown).
    let alive = true;
    const resync = async () => {
      const [{ data: s }, { data: pls }] = await Promise.all([
        supabase.from('sessions').select('*').eq('id', sessionId).maybeSingle(),
        supabase.from('players').select('*').eq('session_id', sessionId).order('score', { ascending: false }),
      ]);
      if (!alive) return;
      if (s) applySession(s as Session);
      if (pls) {
        setPlayers(pls as Player[]);
        const me = (pls as Player[]).find((x) => x.id === player?.id);
        if (me) setPlayer(me);
      }
    };
    const onVisible = () => { if (document.visibilityState === 'visible') resync(); };
    document.addEventListener('visibilitychange', onVisible);

    const sessionChannel = supabase
      .channel(`play-session-${sessionId}`)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'sessions', filter: `id=eq.${sessionId}` },
        (payload) => applySession(payload.new as Session)
      )
      .subscribe((status) => { if (status === 'SUBSCRIBED') resync(); });

    const playersChannel = supabase
      .channel(`play-players-${sessionId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'players', filter: `session_id=eq.${sessionId}` },
        (payload) => {
          if (payload.eventType === 'UPDATE') {
            const updated = payload.new as Player;
            setPlayers((p) => p.map((x) => (x.id === updated.id ? updated : x)).sort((a, b) => b.score - a.score));
            if (player && updated.id === player.id) setPlayer(updated);
          } else if (payload.eventType === 'INSERT') {
            setPlayers((p) => [...p, payload.new as Player].sort((a, b) => b.score - a.score));
          } else if (payload.eventType === 'DELETE') {
            setPlayers((p) => p.filter((x) => x.id !== (payload.old as Player).id));
          }
        }
      )
      .subscribe();

    return () => {
      alive = false;
      document.removeEventListener('visibilitychange', onVisible);
      supabase.removeChannel(sessionChannel);
      supabase.removeChannel(playersChannel);
    };
  }, [sessionId, session?.current_question_index, session?.status, player?.id]);

  // Statistics of the room, read when a question ends and when the game ends.
  useEffect(() => {
    if (!session || (session.status !== 'leaderboard' && session.status !== 'finished')) return;
    const playerId = sessionStorage.getItem(`player:${sessionId}`);
    if (!playerId) return;
    let alive = true;
    getPlayerStats(sessionId, playerId).then((st) => {
      if (alive) setPlayerStats(st);
    });
    return () => {
      alive = false;
    };
  }, [sessionId, session?.status, session?.current_question_index]);

  // Answers arrive only when a question ends: read the questions again at every change of
  // state, and while a fill-the-blanks question gives a letter every few seconds.
  useEffect(() => {
    if (!session) return;
    const playerId = sessionStorage.getItem(`player:${sessionId}`);
    if (!playerId) return;
    let alive = true;
    const refresh = () =>
      getPlayerQuestions(sessionId, playerId, session.quiz_id).then((qs) => {
        if (alive && qs.length) setQuestions(qs.map((x) => shuffleOptions(x, `${sessionId}:${x.id}`)));
      });
    refresh();
    const q = questions[session.current_question_index];
    const every = q?.type === 'blanks' && session.status === 'question' ? Number(q.reveal_config?.letter_every_ms ?? 0) : 0;
    const timer = every >= 1000 ? setInterval(refresh, every) : null;
    return () => {
      alive = false;
      if (timer) clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, session?.status, session?.current_question_index, session?.question_started_at]);

  // Countdown timer
  useEffect(() => {
    if (!session || session.status !== 'question') {
      if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
      return;
    }
    const currentQ = questions[session.current_question_index];
    if (!currentQ || currentQ.type === 'info') return;
    questionStartRef.current = session.question_started_at ? new Date(session.question_started_at).getTime() : Date.now() + serverOffsetRef.current;
    setTimeLeft(currentQ.time_limit_ms);

    timerRef.current = setInterval(() => {
      // Server clock: question_started_at is database time.
      const elapsed = Date.now() + serverOffsetRef.current - questionStartRef.current;
      const remaining = Math.max(0, currentQ.time_limit_ms - elapsed);
      setTimeLeft(remaining);
      if (remaining <= 0 && !answeredRef.current) {
        if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
        setTimedOut(true);
        setHasAnswered(true);
      }
    }, 100);

    return () => {
      if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.status, session?.current_question_index, session?.question_started_at, retry]);

  const sendAnswer = async (payload: AnswerPayload) => {
    if (!session || !player) return;
    const { result, error } = await submitAnswerRpc(sessionId, player.id, payload);
    if (error || !result) {
      const expected = error?.code === '23505' || error?.message === 'too_late' || error?.message === 'not_accepting_answers';
      if (!expected) {
        toast({ title: 'Answer not sent', description: 'Check your connection and send it again.', variant: 'destructive' });
        answeredRef.current = false;
        setHasAnswered(false);
        setChosenIndex(null);
        setChosenMany([]);
        setSliderValue(null);
        setRetry((n) => n + 1);
      }
    }
  };

  const stopTimer = () => {
    if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
  };

  const submitAnswer = async (optionIndex: number) => {
    if (!session || !player || hasAnswered) return;
    const currentQ = questions[session.current_question_index];
    if (!currentQ) return;

    answeredRef.current = true;
    setChosenIndex(optionIndex);
    setHasAnswered(true);
    stopTimer();
    // The server knows the options in their original order.
    await sendAnswer({ chosenIndex: originalOption(currentQ, optionIndex) });
  };

  const submitSliderAnswer = async (value: number) => {
    if (!session || !player || hasAnswered) return;
    const currentQ = questions[session.current_question_index];
    if (!currentQ || currentQ.type !== 'slider') return;

    answeredRef.current = true;
    setSliderValue(value);
    setHasAnswered(true);
    stopTimer();
    await sendAnswer({ sliderValue: value });
  };

  const submitReorderAnswer = async (order: number[]) => {
    if (!session || !player || hasAnswered) return;
    const currentQ = questions[session.current_question_index];
    if (!currentQ || currentQ.type !== 'reorder') return;

    answeredRef.current = true;
    setReorderOrder(order);
    setHasAnswered(true);
    stopTimer();
    await sendAnswer({ reorderOrder: order });
  };

  const submitOpenAnswer = async (text: string) => {
    if (!session || !player || hasAnswered) return;
    const currentQ = questions[session.current_question_index];
    if (!currentQ || currentQ.type !== 'open') return;

    answeredRef.current = true;
    setOpenText(text);
    setHasAnswered(true);
    stopTimer();
    await sendAnswer({ openText: text });
  };

  // Several right answers: the picks go to the server in the original option order.
  const submitManyAnswer = async (shown: number[]) => {
    if (!session || !player || hasAnswered) return;
    const currentQ = questions[session.current_question_index];
    if (!currentQ) return;
    answeredRef.current = true;
    setChosenMany(shown);
    setHasAnswered(true);
    stopTimer();
    await sendAnswer({ chosenIndices: shown.map((i) => originalOption(currentQ, i)) });
  };

  const submitNewTypeAnswer = async (a: NewTypeAnswer) => {
    if (!session || !player || hasAnswered) return;
    answeredRef.current = true;
    if ('openText' in a) setOpenText(a.openText);
    else setBlankTexts(a.blankTexts);
    setHasAnswered(true);
    stopTimer();
    await sendAnswer(a);
  };

  if (loading || !session || !player) {
    return <div className="min-h-screen flex items-center justify-center text-muted-foreground"><Loader2 className="w-6 h-6 animate-spin" /></div>;
  }

  const currentQ = questions[session.current_question_index];
  const scorableTotal = questions.filter(q => q.type !== 'info').length;
  const scorableNumber = questions.slice(0, session.current_question_index + 1).filter(q => q.type !== 'info').length;

  return (
    <div className="min-h-screen bg-grid relative">
      <div className="absolute top-0 right-0 w-96 h-96 bg-primary/15 rounded-full blur-3xl" />
      <div className="relative z-10 max-w-3xl mx-auto px-4 py-6">
        {/* Top bar */}
        <div className="flex items-center justify-between mb-6">
          <Link href="/" className="flex items-center gap-2" title="Leave game" aria-label="TrueMaQuiz home">
            <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-primary to-accent flex items-center justify-center">
              <Zap className="w-4 h-4 text-white" fill="white" />
            </div>
            <span className="font-bold">TrueMaQuiz</span>
          </Link>
          <div className="flex items-center gap-2">
            <div className="h-10 flex items-center px-3 rounded-lg bg-card border border-border text-sm">
              <span className="text-muted-foreground">Score:</span> <span className="font-bold tabular-nums">{player.score.toLocaleString()}</span>
            </div>
            <div className="h-10 flex items-center px-3 rounded-lg bg-card border border-border text-sm gap-1.5">
              <Users className="w-3.5 h-3.5 text-muted-foreground" /> {players.length}
            </div>
            <HeaderEnd account={false} homeLabel="Leave game" />
          </div>
        </div>

        <TimedOut.Provider value={timedOut}>
        {session.status === 'lobby' && (
          <LobbyWaitingView code={getPlayerLobbyCode(sessionId) ?? ''} nickname={player.nickname} players={players} />
        )}

        {session.status === 'question' && currentQ && currentQ.type === 'info' && (
          <PlayerInfoView question={currentQ} questionNumber={scorableNumber} totalQuestions={scorableTotal} />
        )}

        {session.status === 'question' && currentQ && currentQ.type !== 'info' && currentQ.type !== 'slider' && currentQ.type !== 'reorder' && currentQ.type !== 'open' && !isNewType(currentQ.type) && (
          <PlayerQuestionView
            question={currentQ}
            questionNumber={scorableNumber}
            totalQuestions={scorableTotal}
            timeLeft={timeLeft}
            chosenIndex={chosenIndex}
            hasAnswered={hasAnswered}
            onAnswer={submitAnswer}
            onAnswerMany={submitManyAnswer}
          />
        )}

        {session.status === 'question' && currentQ && currentQ.type === 'reorder' && (
          <PlayerReorderView
            question={currentQ}
            questionNumber={scorableNumber}
            totalQuestions={scorableTotal}
            timeLeft={timeLeft}
            hasAnswered={hasAnswered}
            onSubmit={submitReorderAnswer}
          />
        )}

        {session.status === 'question' && currentQ && currentQ.type === 'open' && (
          <PlayerOpenView
            question={currentQ}
            questionNumber={scorableNumber}
            totalQuestions={scorableTotal}
            timeLeft={timeLeft}
            hasAnswered={hasAnswered}
            onSubmit={submitOpenAnswer}
          />
        )}

        {session.status === 'question' && currentQ && isNewType(currentQ.type) && (
          <NewTypeQuestionView
            key={currentQ.id}
            question={currentQ}
            questionNumber={scorableNumber}
            totalQuestions={scorableTotal}
            timeLeft={timeLeft}
            hasAnswered={hasAnswered}
            onSubmit={submitNewTypeAnswer}
            live={{ sessionId, playerId: player.id }}
          />
        )}

        {session.status === 'question' && currentQ && currentQ.type === 'slider' && (
          <PlayerSliderView
            question={currentQ}
            questionNumber={scorableNumber}
            totalQuestions={scorableTotal}
            timeLeft={timeLeft}
            sliderValue={sliderValue}
            hasAnswered={hasAnswered}
            onSubmit={submitSliderAnswer}
          />
        )}

        {(session.status === 'leaderboard' || session.status === 'finished') && currentQ && (
          <PlayerLeaderboardView
            question={currentQ}
            questionNumber={scorableNumber}
            totalQuestions={scorableTotal}
            players={players}
            currentPlayerId={player.id}
            stats={playerStats}
            questions={questions}
            chosenIndex={chosenIndex}
            chosenMany={chosenMany}
            sliderValue={sliderValue}
            reorderOrder={reorderOrder}
            openText={openText}
            blankTexts={blankTexts}
            isFinished={session.status === 'finished'}
          />
        )}
        </TimedOut.Provider>
      </div>
    </div>
  );
}

function LobbyWaitingView({ code, nickname, players }: { code: string; nickname: string; players: Player[] }) {
  return (
    <div className="text-center py-16">
      <div className="w-16 h-16 rounded-2xl bg-primary/15 text-primary flex items-center justify-center mx-auto mb-6 animate-pulse-ring">
        <Loader2 className="w-8 h-8 animate-spin" />
      </div>
      <h1 className="text-2xl font-bold mb-2">Hi, {nickname}!</h1>
      <p className="text-muted-foreground mb-8">Waiting for the host to start the game...</p>
      <Card className="inline-block">
        <CardContent className="p-6">
          <p className="text-xs text-muted-foreground mb-1">ROOM CODE</p>
          <p className="text-3xl font-mono font-bold tracking-widest mb-4">{code}</p>
          <div className="flex items-center justify-center gap-2 text-sm text-muted-foreground">
            <Users className="w-4 h-4" />
            <span><span className="font-bold text-foreground">{players.length}</span> in the room</span>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

function PlayerInfoView({ question, questionNumber, totalQuestions }: { question: Question; questionNumber: number; totalQuestions: number }) {
  const pos = question.info_image_position ?? 'top';
  const isHorizontal = pos === 'left' || pos === 'right';
  const media = (
    <QuestionMedia imageUrl={question.image_url} videoUrl={question.video_url} audioUrl={question.audio_url} audioVolume={question.audio_volume} audioStartMs={question.audio_start_ms} videoStartMs={question.video_start_ms} videoHidden={question.video_hidden} videoVolume={question.video_volume} audioHidden={question.audio_hidden} autoplay hideAudioControls className={isHorizontal ? 'mb-0' : 'mb-4'} imgClassName={isHorizontal ? 'max-h-32 max-w-32' : 'max-h-48'} />
  );
  const text = <p className="text-xl font-medium whitespace-pre-wrap">{question.prompt}</p>;
  return (
    <div className="text-center py-12">
      <div className="w-14 h-14 rounded-2xl bg-sky-500/15 text-sky-400 flex items-center justify-center mx-auto mb-6 animate-pulse-ring">
        <Info className="w-7 h-7" />
      </div>
      <p className="text-sm text-muted-foreground mb-4">Section {questionNumber} of {totalQuestions}</p>
      <Card className="max-w-lg mx-auto animate-pop">
        <CardContent className="p-8">
          {pos === 'top' && <>{media}{text}</>}
          {pos === 'bottom' && <>{text}{media}</>}
          {pos === 'left' && <div className="flex items-center gap-6 text-left">{media}<div className="flex-1">{text}</div></div>}
          {pos === 'right' && <div className="flex items-center gap-6 text-left"><div className="flex-1">{text}</div>{media}</div>}
        </CardContent>
      </Card>
      <p className="text-sm text-muted-foreground mt-6 flex items-center justify-center gap-1.5">
        <Loader2 className="w-4 h-4 animate-spin" /> Waiting for host to continue...
      </p>
    </div>
  );
}

function PlayerQuestionView({
  question, questionNumber, totalQuestions, timeLeft, chosenIndex, hasAnswered, onAnswer, onAnswerMany,
}: {
  question: Question; questionNumber: number; totalQuestions: number; timeLeft: number; chosenIndex: number | null; hasAnswered: boolean; onAnswer: (i: number) => void; onAnswerMany: (shown: number[]) => void;
}) {
  const pct = Math.round((timeLeft / question.time_limit_ms) * 100);
  const seconds = Math.ceil(timeLeft / 1000);

  return (
    <div>
      <div className="flex items-center justify-between mb-4">
        <span className="text-sm text-muted-foreground">Question {questionNumber} of {totalQuestions}</span>
        <div className="flex items-center gap-2">
          <div className="w-32 h-2 rounded-full bg-card overflow-hidden border border-border">
            <div
              className={cn('h-full transition-all duration-100', pct > 50 ? 'bg-emerald-500' : pct > 20 ? 'bg-amber-500' : 'bg-rose-500')}
              style={{ width: `${pct}%` }}
            />
          </div>
          <span className="text-lg font-bold tabular-nums w-8 text-right">{seconds}</span>
        </div>
      </div>

      <Card className="mb-6 animate-pop">
        <CardContent className="p-6">
          <QuestionMedia imageUrl={question.image_url} videoUrl={question.video_url} audioUrl={question.audio_url} audioVolume={question.audio_volume} audioStartMs={question.audio_start_ms} videoStartMs={question.video_start_ms} videoHidden={question.video_hidden} videoVolume={question.video_volume} audioHidden={question.audio_hidden} autoplay hideAudioControls className="mb-4" imgClassName="max-h-56" />
          <h2 className="text-xl md:text-2xl font-bold text-center">{question.prompt}</h2>
        </CardContent>
      </Card>

      {hasManyRight(question) ? (
        <MultiChoiceAnswer question={question} disabled={hasAnswered} onSubmit={onAnswerMany} />
      ) : (
      <div className="grid grid-cols-2 gap-3">
        {question.options.map((opt, i) => {
          const isChosen = chosenIndex === i;
          return (
            <button
              key={i}
              disabled={hasAnswered}
              onClick={() => onAnswer(i)}
              className={cn(
                'relative p-5 rounded-2xl border-2 text-left font-semibold transition-all min-h-[88px] flex items-center gap-3',
                OPTION_COLORS[i % OPTION_COLORS.length],
                hasAnswered && !isChosen && 'opacity-40',
                hasAnswered && isChosen && 'ring-2 ring-primary scale-[1.02]',
                !hasAnswered && 'hover:scale-[1.02] active:scale-95 cursor-pointer'
              )}
            >
              <span className="w-8 h-8 rounded-lg bg-black/20 flex items-center justify-center text-sm font-bold shrink-0">
                {String.fromCharCode(65 + i)}
              </span>
              <span className="flex-1">{opt}</span>
              {isChosen && hasAnswered && (
                <div className="absolute inset-0 rounded-2xl flex items-center justify-center bg-black/30">
                  <Loader2 className="w-6 h-6 animate-spin text-white" />
                </div>
              )}
            </button>
          );
        })}
      </div>
      )}

      {hasAnswered && (
        <div className="text-center mt-6 animate-pop">
          <p className="text-muted-foreground"><LockedIn>Answer locked in. Waiting for others...</LockedIn></p>
        </div>
      )}
    </div>
  );
}

function PlayerSliderView({
  question, questionNumber, totalQuestions, timeLeft, sliderValue, hasAnswered, onSubmit,
}: {
  question: Question; questionNumber: number; totalQuestions: number; timeLeft: number; sliderValue: number | null; hasAnswered: boolean; onSubmit: (v: number) => void;
}) {
  const [localValue, setLocalValue] = useState(question.slider_min ?? 0);
  const pct = Math.round((timeLeft / question.time_limit_ms) * 100);
  const seconds = Math.ceil(timeLeft / 1000);
  const min = question.slider_min ?? 0;
  const max = question.slider_max ?? 100;

  useEffect(() => {
    setLocalValue(min);
  }, [min]);

  return (
    <div>
      <div className="flex items-center justify-between mb-4">
        <span className="text-sm text-muted-foreground">Question {questionNumber} of {totalQuestions}</span>
        <div className="flex items-center gap-2">
          <div className="w-32 h-2 rounded-full bg-card overflow-hidden border border-border">
            <div
              className={cn('h-full transition-all duration-100', pct > 50 ? 'bg-emerald-500' : pct > 20 ? 'bg-amber-500' : 'bg-rose-500')}
              style={{ width: `${pct}%` }}
            />
          </div>
          <span className="text-lg font-bold tabular-nums w-8 text-right">{seconds}</span>
        </div>
      </div>

      <Card className="mb-6 animate-pop">
        <CardContent className="p-6">
          <QuestionMedia imageUrl={question.image_url} videoUrl={question.video_url} audioUrl={question.audio_url} audioVolume={question.audio_volume} audioStartMs={question.audio_start_ms} videoStartMs={question.video_start_ms} videoHidden={question.video_hidden} videoVolume={question.video_volume} audioHidden={question.audio_hidden} autoplay hideAudioControls className="mb-4" imgClassName="max-h-56" />
          <h2 className="text-xl md:text-2xl font-bold text-center mb-8">{question.prompt}</h2>

          <div className="text-center mb-6">
            <div className="text-5xl font-bold tabular-nums text-gradient mb-2">
              {hasAnswered ? (sliderValue ?? localValue) : localValue}
            </div>
            <p className="text-xs text-muted-foreground">Range: {min} — {max}</p>
          </div>

          <RangeInput size="lg"
            min={min}
            max={max}
            value={hasAnswered ? (sliderValue ?? localValue) : localValue}
            disabled={hasAnswered}
            onChange={(e) => setLocalValue(parseInt(e.target.value))}
          />
        </CardContent>
      </Card>

      {!hasAnswered && (
        <div className="flex justify-center">
          <Button size="lg" className="gap-2 min-w-[200px]" onClick={() => onSubmit(localValue)}>
            <Check className="w-5 h-5" /> Lock in answer
          </Button>
        </div>
      )}

      {hasAnswered && (
        <div className="text-center mt-6 animate-pop">
          <p className="text-muted-foreground"><LockedIn>Answer locked in: <span className="font-bold text-foreground">{sliderValue}</span>. Waiting for others...</LockedIn></p>
        </div>
      )}
    </div>
  );
}

function PlayerReorderView({
  question, questionNumber, totalQuestions, timeLeft, hasAnswered, onSubmit,
}: {
  question: Question; questionNumber: number; totalQuestions: number; timeLeft: number; hasAnswered: boolean; onSubmit: (order: number[]) => void;
}) {
  const [order, setOrder] = useState<number[]>([]);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);
  const pct = Math.round((timeLeft / question.time_limit_ms) * 100);
  const seconds = Math.ceil(timeLeft / 1000);

  useEffect(() => {
    const indices = question.options.map((_, i) => i);
    for (let i = indices.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [indices[i], indices[j]] = [indices[j], indices[i]];
    }
    setOrder(indices);
  }, [question.id]);

  const move = (from: number, to: number) => {
    if (hasAnswered) return;
    if (to < 0 || to >= order.length) return;
    const newOrder = [...order];
    const [item] = newOrder.splice(from, 1);
    newOrder.splice(to, 0, item);
    setOrder(newOrder);
  };

  const handleDragStart = (pos: number) => {
    if (hasAnswered) return;
    setDragIndex(pos);
  };

  const handleDragOver = (e: React.DragEvent, pos: number) => {
    e.preventDefault();
    if (dragIndex === null || dragIndex === pos) return;
    setDragOverIndex(pos);
  };

  const handleDrop = (e: React.DragEvent, pos: number) => {
    e.preventDefault();
    if (dragIndex === null || dragIndex === pos) { setDragIndex(null); setDragOverIndex(null); return; }
    const newOrder = [...order];
    const [item] = newOrder.splice(dragIndex, 1);
    newOrder.splice(pos, 0, item);
    setOrder(newOrder);
    setDragIndex(null);
    setDragOverIndex(null);
  };

  return (
    <div>
      <div className="flex items-center justify-between mb-4">
        <span className="text-sm text-muted-foreground">Question {questionNumber} of {totalQuestions}</span>
        <div className="flex items-center gap-2">
          <div className="w-32 h-2 rounded-full bg-card overflow-hidden border border-border">
            <div className={cn('h-full transition-all duration-100', pct > 50 ? 'bg-emerald-500' : pct > 20 ? 'bg-amber-500' : 'bg-rose-500')} style={{ width: `${pct}%` }} />
          </div>
          <span className="text-lg font-bold tabular-nums w-8 text-right">{seconds}</span>
        </div>
      </div>

      <Card className="mb-6 animate-pop">
        <CardContent className="p-6">
          <QuestionMedia imageUrl={question.image_url} videoUrl={question.video_url} audioUrl={question.audio_url} audioVolume={question.audio_volume} audioStartMs={question.audio_start_ms} videoStartMs={question.video_start_ms} videoHidden={question.video_hidden} videoVolume={question.video_volume} audioHidden={question.audio_hidden} hideAudioControls className="mb-4" imgClassName="max-h-56" />
          <h2 className="text-xl md:text-2xl font-bold text-center mb-2">{question.prompt}</h2>
          <p className="text-sm text-muted-foreground text-center mb-6">Drag the items into the right order, from top to bottom</p>
          <div className="space-y-2">
            {order.map((optIdx, pos) => (
              <div
                key={optIdx}
                draggable={!hasAnswered}
                onDragStart={() => handleDragStart(pos)}
                onDragOver={(e) => handleDragOver(e, pos)}
                onDrop={(e) => handleDrop(e, pos)}
                onDragEnd={() => { setDragIndex(null); setDragOverIndex(null); }}
                className={cn(
                  'flex items-center gap-3 p-3 rounded-xl border-2 transition-all select-none',
                  hasAnswered ? 'border-border bg-card/40' : 'border-violet-500/40 bg-violet-500/10',
                  !hasAnswered && dragIndex === pos && 'opacity-40 scale-95',
                  !hasAnswered && dragOverIndex === pos && dragIndex !== pos && 'border-violet-400 bg-violet-500/25 scale-[1.02]',
                  !hasAnswered && 'cursor-grab active:cursor-grabbing'
                )}
              >
                {!hasAnswered && <GripVertical className="w-4 h-4 text-muted-foreground shrink-0" />}
                <span className="w-7 h-7 rounded-lg bg-violet-500/20 text-violet-400 flex items-center justify-center text-xs font-bold shrink-0">{pos + 1}</span>
                {question.reorder_item_images?.[optIdx] && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={question.reorder_item_images[optIdx]} alt="" className="max-h-24 max-w-24 rounded object-contain shrink-0" onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }} />
                )}
                <span className="flex-1 font-medium">{question.options[optIdx]}</span>
                {!hasAnswered && (
                  <div className="flex flex-col gap-0.5 shrink-0">
                    <button onClick={() => move(pos, pos - 1)} disabled={pos === 0} aria-label="Move item up" className="p-1 text-muted-foreground hover:text-foreground disabled:opacity-30"><ArrowUp className="w-4 h-4" /></button>
                    <button onClick={() => move(pos, pos + 1)} disabled={pos === order.length - 1} aria-label="Move item down" className="p-1 text-muted-foreground hover:text-foreground disabled:opacity-30"><ArrowDown className="w-4 h-4" /></button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </CardContent>
      </Card>

      {!hasAnswered && (
        <div className="flex justify-center">
          <Button size="lg" className="gap-2 min-w-[200px]" onClick={() => onSubmit(order)}>
            <Check className="w-5 h-5" /> Lock in order
          </Button>
        </div>
      )}
      {hasAnswered && (
        <div className="text-center text-muted-foreground text-sm"><LockedIn>Answer locked in — waiting for results...</LockedIn></div>
      )}
    </div>
  );
}

function PlayerOpenView({
  question, questionNumber, totalQuestions, timeLeft, hasAnswered, onSubmit,
}: {
  question: Question; questionNumber: number; totalQuestions: number; timeLeft: number; hasAnswered: boolean; onSubmit: (text: string) => void;
}) {
  const [text, setText] = useState('');
  const pct = Math.round((timeLeft / question.time_limit_ms) * 100);
  const seconds = Math.ceil(timeLeft / 1000);

  return (
    <div>
      <div className="flex items-center justify-between mb-4">
        <span className="text-sm text-muted-foreground">Question {questionNumber} of {totalQuestions}</span>
        <div className="flex items-center gap-2">
          <div className="w-32 h-2 rounded-full bg-card overflow-hidden border border-border">
            <div className={cn('h-full transition-all duration-100', pct > 50 ? 'bg-emerald-500' : pct > 20 ? 'bg-amber-500' : 'bg-rose-500')} style={{ width: `${pct}%` }} />
          </div>
          <span className="text-lg font-bold tabular-nums w-8 text-right">{seconds}</span>
        </div>
      </div>

      <Card className="mb-6 animate-pop">
        <CardContent className="p-6">
          <QuestionMedia imageUrl={question.image_url} videoUrl={question.video_url} audioUrl={question.audio_url} audioVolume={question.audio_volume} audioStartMs={question.audio_start_ms} videoStartMs={question.video_start_ms} videoHidden={question.video_hidden} videoVolume={question.video_volume} audioHidden={question.audio_hidden} hideAudioControls className="mb-4" imgClassName="max-h-56" />
          <h2 className="text-xl md:text-2xl font-bold text-center mb-8">{question.prompt}</h2>
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            disabled={hasAnswered}
            placeholder="Type your answer..."
            rows={3}
            className="w-full p-4 rounded-xl bg-card border-2 border-border text-lg resize-none focus:outline-none focus:border-primary disabled:opacity-60"
            autoFocus
          />
        </CardContent>
      </Card>

      {!hasAnswered && (
        <div className="flex justify-center">
          <Button size="lg" className="gap-2 min-w-[200px]" onClick={() => onSubmit(text)} disabled={!text.trim()}>
            <Check className="w-5 h-5" /> Submit answer
          </Button>
        </div>
      )}
      {hasAnswered && (
        <div className="text-center text-muted-foreground text-sm"><LockedIn>Answer submitted — waiting for results...</LockedIn></div>
      )}
    </div>
  );
}

function PlayerLeaderboardView({
  question, questionNumber, totalQuestions, players, currentPlayerId, chosenIndex, chosenMany, sliderValue, reorderOrder, openText, blankTexts, isFinished, stats, questions,
}: {
  question: Question; questionNumber: number; totalQuestions: number; players: Player[]; currentPlayerId: string; chosenIndex: number | null; chosenMany: number[]; sliderValue: number | null; reorderOrder: number[]; openText: string; blankTexts: string[]; isFinished: boolean; stats: PlayerQuestionStats[]; questions: Question[];
}) {
  const myRank = players.findIndex((p) => p.id === currentPlayerId) + 1;
  const isInfo = question.type === 'info';
  const isSlider = question.type === 'slider';
  const isReorder = question.type === 'reorder';
  const isOpen = question.type === 'open';

  const mine = stats.find((x) => x.question_index === questions.findIndex((q) => q.id === question.id));

  return (
    <div>
      {!isFinished && !isInfo && (
        <>
          <div className="text-center mb-4">
            <span className="text-sm text-muted-foreground">Question {questionNumber} of {totalQuestions}</span>
          </div>

          <Card className="mb-4">
            <CardContent className="p-5">
              {question.type !== 'blanks' && <p className="text-base font-medium text-center mb-3">{question.prompt}</p>}
              <SolutionImage url={question.solution_image_url} />
              {isNewType(question.type) ? (
                <NewTypeResult question={question} openText={openText} blankTexts={blankTexts} />
              ) : isSlider ? (
                <div className="text-center">
                  <p className="text-sm text-muted-foreground mb-1">Correct answer</p>
                  <p className="text-3xl font-bold text-emerald-400">{question.slider_answer}</p>
                  {sliderValue !== null && (
                    <p className="text-sm text-muted-foreground mt-2">
                      Your guess: <span className={cn('font-bold', sliderValue === question.slider_answer ? 'text-emerald-400' : 'text-amber-400')}>{sliderValue}</span>
                    </p>
                  )}
                </div>
              ) : isReorder ? (
                <div className="space-y-2">
                  <p className="text-sm text-muted-foreground text-center mb-2">Correct order</p>
                  {(question.reorder_correct_order ?? []).map((optIdx, pos) => (
                    <div key={pos} className={cn(
                      'flex items-center gap-3 p-2.5 rounded-lg border text-sm',
                      reorderOrder[pos] === optIdx ? 'border-emerald-500/40 bg-emerald-500/10' : 'border-border bg-card/40'
                    )}>
                      <span className="w-6 h-6 rounded bg-violet-500/20 text-violet-400 flex items-center justify-center text-xs font-bold shrink-0">{pos + 1}</span>
                      {question.reorder_item_images?.[optIdx] && (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={question.reorder_item_images[optIdx]} alt="" className="max-h-20 max-w-20 rounded object-contain shrink-0" onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }} />
                      )}
                      <span className="font-medium flex-1">{question.options[optIdx]}</span>
                      {reorderOrder[pos] === optIdx ? <Check className="w-4 h-4 text-emerald-400" /> : <X className="w-4 h-4 text-rose-400" />}
                    </div>
                  ))}
                </div>
              ) : isOpen ? (
                <div className="text-center space-y-2">
                  <p className="text-sm text-muted-foreground">Accepted answers</p>
                  {(question.open_answers ?? []).map((ans, i) => (
                    <p key={i} className="text-lg font-bold text-emerald-400">{ans}</p>
                  ))}
                  {openText && (
                    <p className="text-sm text-muted-foreground mt-2">
                      Your answer: <span className="font-bold text-foreground">{openText}</span>
                    </p>
                  )}
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-2">
                  {question.options.map((opt, i) => {
                    const isCorrect = isRightOption(question, i);
                    const isChosen = chosenIndex === i || chosenMany.includes(i);
                    return (
                      <div key={i} className={cn(
                        'p-3 rounded-lg border text-center flex items-center justify-center gap-2 text-sm',
                        isCorrect ? 'border-emerald-500 bg-emerald-500/15 text-emerald-300' : isChosen ? 'border-rose-500 bg-rose-500/15 text-rose-300' : 'border-border bg-card/40 text-muted-foreground opacity-60'
                      )}>
                        {isCorrect ? <Check className="w-4 h-4" /> : isChosen ? <X className="w-4 h-4" /> : null}
                        <span className="font-medium">{opt}</span>
                      </div>
                    );
                  })}
                </div>
              )}
            </CardContent>
          </Card>

          <PlayerQuestionStatsLine stats={mine} />

          {mine && mine.mine !== null && (
            <div className={cn(
              'text-center mb-4 p-4 rounded-xl border animate-pop',
              mine.mine ? 'border-emerald-500/40 bg-emerald-500/10' : 'border-rose-500/40 bg-rose-500/10'
            )}>
              {mine.mine ? (
                <p className="font-bold text-emerald-300">Correct! +{mine.mine_points?.toLocaleString()} points</p>
              ) : (
                <p className="font-bold text-rose-300">{mine.mine_points && mine.mine_points > 0 ? `+${mine.mine_points.toLocaleString()} points` : 'No points'}</p>
              )}
            </div>
          )}
        </>
      )}

      {isFinished && (
        <div className="text-center mb-6">
          <div className="w-16 h-16 rounded-3xl bg-gradient-to-br from-amber-400 to-amber-600 flex items-center justify-center mx-auto mb-4 animate-float">
            <Trophy className="w-8 h-8 text-white" />
          </div>
          <h1 className="text-2xl font-bold">Game over!</h1>
          <p className="text-muted-foreground">You finished #{myRank} of {players.length}</p>
        </div>
      )}

      <Card>
        <CardContent className="p-5">
          <h3 className="text-sm font-semibold text-muted-foreground mb-3 flex items-center gap-2">
            <Trophy className="w-4 h-4" /> {isFinished ? 'FINAL STANDINGS' : 'LEADERBOARD'}
          </h3>
          <div className="space-y-2">
            {players.map((p, i) => {
              const isMe = p.id === currentPlayerId;
              return (
                <div key={p.id} className={cn(
                  'flex items-center gap-3 p-2.5 rounded-lg border animate-pop',
                  isMe ? 'border-primary bg-primary/10' : 'border-border bg-card/40',
                  i === 0 && !isMe && 'border-amber-500/40 bg-amber-500/10'
                )}>
                  <span className={cn(
                    'w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold shrink-0',
                    i === 0 ? 'bg-amber-500 text-black' : i === 1 ? 'bg-slate-300 text-black' : i === 2 ? 'bg-orange-700 text-white' : 'bg-primary/15 text-primary'
                  )}>{i + 1}</span>
                  <span className="font-medium flex-1 truncate">{p.nickname}{isMe && <span className="text-primary text-xs ml-2">(you)</span>}</span>
                  <span className="font-bold tabular-nums">{p.score.toLocaleString()}</span>
                </div>
              );
            })}
          </div>
        </CardContent>
      </Card>

      {isFinished && <PlayerGameSummary stats={stats} questions={questions} />}

      {isFinished && (
        <div className="text-center mt-6">
          <Button variant="outline" onClick={() => { sessionStorage.removeItem(`player:${players[0]?.session_id || ''}`); window.location.href = '/'; }} className="gap-2">
            <ArrowLeft className="w-4 h-4" /> Back home
          </Button>
        </div>
      )}
    </div>
  );
}
