'use client';

import { useCallback, useRef, useState } from 'react';
import { useCloseOutside } from '@/hooks/use-close-outside';
import { Volume2, VolumeX } from 'lucide-react';
import { useAudio } from '@/components/audio-provider';
import { cn } from '@/lib/utils';
import { RangeInput } from '@/components/ui/range-input';
import { Button } from '@/components/ui/button';

export function VolumeControl() {
  const { volume, setVolume, isMuted, toggleMute } = useAudio();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  const closePanel = useCallback(() => setOpen(false), []);
  useCloseOutside(ref, closePanel);

  const level = isMuted ? 0 : volume;
  const Icon = level === 0 ? VolumeX : Volume2;

  return (
    <div ref={ref} className="relative">
      <Button
        variant="ghost"
        size="icon"
        onClick={() => setOpen((v) => !v)}
        className={cn(open && 'bg-accent text-accent-foreground')}
        title="Volume"
        aria-label="Volume"
        aria-expanded={open}
      >
        <Icon className="w-4 h-4" />
      </Button>

      <div
        className={cn(
          'absolute right-0 top-full mt-2 w-56 z-50 origin-top-right p-3',
          'rounded-xl border border-border bg-card/95 backdrop-blur-md shadow-2xl',
          'transition-all duration-200',
          open
            ? 'opacity-100 scale-100 translate-y-0 pointer-events-auto'
            : 'invisible opacity-0 scale-95 -translate-y-2 pointer-events-none'
        )}
      >
        <div className="flex items-center gap-3">
          <button
            onClick={toggleMute}
            className="text-muted-foreground hover:text-foreground transition-colors shrink-0"
            aria-label={isMuted ? 'Unmute' : 'Mute'}
          >
            <Icon className="w-4 h-4" />
          </button>
          <RangeInput size="sm"
            min={0}
            max={1}
            step={0.01}
            value={level}
            onChange={(e) => setVolume(parseFloat(e.target.value))}
            className="flex-1"
            aria-label="Volume level"
          />
          <span className="w-9 text-right text-xs tabular-nums text-muted-foreground">{Math.round(level * 100)}%</span>
        </div>
      </div>
    </div>
  );
}
