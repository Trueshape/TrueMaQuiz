'use client';

import { useState } from 'react';
import { Input } from '@/components/ui/input';

/** A number box that lets you type freely: the limits apply when you leave it. */
export function NumberField({ value, onChange, min, max, ...props }: {
  value: number;
  onChange: (value: number) => void;
  min?: number;
  max?: number;
} & Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'min' | 'max'>) {
  const [text, setText] = useState<string | null>(null);
  const lo = min ?? -Number.MAX_SAFE_INTEGER;
  const hi = max ?? Number.MAX_SAFE_INTEGER;
  return (
    <Input
      {...props}
      type="number"
      min={min}
      max={max}
      value={text ?? value}
      onChange={(e) => {
        setText(e.target.value);
        const n = parseInt(e.target.value, 10);
        if (!Number.isNaN(n) && n >= lo && n <= hi) onChange(n);
      }}
      onBlur={() => {
        const n = parseInt(text ?? '', 10);
        if (!Number.isNaN(n)) onChange(Math.min(hi, Math.max(lo, n)));
        setText(null);
      }}
    />
  );
}
