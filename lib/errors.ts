const MESSAGES: Record<string, string> = {
  quiz_in_live_game: 'A game of this quiz is running. Try again when it ends.',
  invalid_meta: 'Give the quiz a title (up to 120 characters).',
  invalid_title: 'Give the quiz a title (up to 120 characters).',
  invalid_description: 'The description is too long (1000 characters at most).',
  invalid_questions: 'Some questions have values out of range.',
  invalid_nickname: 'Choose a different nickname.',
  not_allowed: 'You are not allowed to do this.',
  quiz_not_available: 'This quiz is not available.',
  too_many_requests: 'Too many requests. Wait a few minutes and try again.',
  guest_limit: 'No more guest quizzes can be created right now. Create an account.',
  lobby_full: 'This game is full.',
  game_started: 'This game has already started.',
  session_not_found: 'Game not found.',
};

/** The sentence to show for a database error code. */
export const errorText = (message: string | undefined) =>
  (message && MESSAGES[message]) || 'Something went wrong. Check your connection and try again.';
