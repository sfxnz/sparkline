import { useEffect, useRef, useState } from 'react';
import { copyText } from '../lib/clipboard';

export type Copied = { key: string; ok: boolean } | null;

/** Which copy just happened (for its button's "Copied" and the status line), cleared after a moment. */
export function useCopy() {
  const [copied, setCopied] = useState<Copied>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(timer.current);
    };
  }, []);
  const copy = (key: string, text: string) => {
    void copyText(text).then((ok) => {
      if (!mounted.current) return;
      setCopied({ key, ok });
      clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        if (mounted.current) setCopied(null);
      }, 2000);
    });
  };
  return { copied, copy };
}
