import { useEffect, type RefObject } from 'react';

/** Closes a popup only when the mouse is both pressed and released outside it. */
export function useCloseOutside(ref: RefObject<HTMLElement | null>, close: () => void) {
  useEffect(() => {
    let pressedOutside = false;
    const outside = (e: MouseEvent) => !!ref.current && !ref.current.contains(e.target as Node);
    const down = (e: MouseEvent) => { pressedOutside = outside(e); };
    const up = (e: MouseEvent) => { if (pressedOutside && outside(e)) close(); };
    document.addEventListener('mousedown', down);
    document.addEventListener('mouseup', up);
    return () => {
      document.removeEventListener('mousedown', down);
      document.removeEventListener('mouseup', up);
    };
  }, [ref, close]);
}
