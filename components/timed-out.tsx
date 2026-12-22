'use client';

import { createContext, useContext } from 'react';

/** True when the time ran out before this player answered. */
export const TimedOut = createContext(false);

/** The line under a question once it can no longer be answered. */
export function LockedIn({ children }: { children: React.ReactNode }) {
  return <>{useContext(TimedOut) ? "Time's up. Waiting for results..." : children}</>;
}
