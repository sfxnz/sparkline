// A single requestAnimationFrame loop drives the dialog and smaller grids. Cards paint a bounded preview
// in five steps per 2 Hz snapshot. The largest grids display each snapshot directly.
// Each update reveals exactly the characters the payload appended, spread over REVEAL_MS. Instant under reduced
// motion and in hidden tabs (where frames do not run, and a backlog must not replay on return).
import { useLayoutEffect, useRef } from 'react';
import { prefersReducedMotion } from '../../../design/motion';
import { keepTail } from './model';

export const REVEAL_MS = 450;
const PREVIEW_TICK_MS = REVEAL_MS / 5;
const REDUCED_TICK_MS = 250;

type Job = (now: number) => boolean;
const jobs = new Set<Job>();
let frame = 0;

function stopFrame() {
  if (frame) {
    cancelAnimationFrame(frame);
    frame = 0;
  }
}

function tick() {
  frame = 0;
  if (typeof document !== 'undefined' && document.hidden) return;
  const now = performance.now(); // the same clock the jobs started on (a frame's own timestamp may not be, outside browsers)
  for (const job of jobs) if (!job(now)) jobs.delete(job);
  if (jobs.size) frame = requestAnimationFrame(tick);
}

/** Run `job` every animation frame until it returns false or the returned function is called. */
function everyFrame(job: Job): () => void {
  jobs.add(job);
  if (!frame && (typeof document === 'undefined' || !document.hidden)) {
    frame = requestAnimationFrame(tick);
  }
  return () => {
    jobs.delete(job);
    if (jobs.size === 0) stopFrame();
  };
}

/** Replace the element's text in place (no new nodes), and only when it changed. */
function writeText(el: HTMLElement, text: string): void {
  const node = el.firstChild;
  if (node && node === el.lastChild && node.nodeType === Node.TEXT_NODE) {
    if (node.nodeValue !== text) node.nodeValue = text;
  } else el.textContent = text;
}

/** `text` without its last `hidden` UTF-16 units, never splitting a surrogate pair. */
export function shownPart(text: string, hidden: number): string {
  let cut = Math.max(0, text.length - Math.max(0, Math.round(hidden)));
  const c = text.charCodeAt(cut - 1);
  if (cut > 0 && cut < text.length && c >= 0xd800 && c <= 0xdbff) cut--;
  return text.slice(0, cut);
}

/**
 * A span showing `text`, typing out its last `added` characters (new since the previous update) over REVEAL_MS, also
 * when the span has just mounted (a request that starts decoding, an answer that follows its reasoning). A new `id`
 * (another request) starts over. Text a slot already had when first seen comes with `added` 0 and shows at once, as
 * does anything not `live`.
 */
export function useTypewriter(text: string, added: number, id: string, live: boolean, preview?: number) {
  const ref = useRef<HTMLSpanElement>(null);
  const st = useRef<{ id: string | null; text: string; hidden: number }>({ id: null, text: '', hidden: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const s = st.current;
    const sameRequest = s.id === id;
    if (!live || prefersReducedMotion() || (typeof document !== 'undefined' && document.hidden)) s.hidden = 0;
    // The same text again (an effect run twice, as in StrictMode) keeps its progress instead of hiding `added` again.
    else if (!sameRequest || s.text !== text) s.hidden = Math.min(text.length, (sameRequest ? s.hidden : 0) + added);
    s.id = id;
    s.text = text;
    // Trim only after revealing. Even an update longer than the preview should grow from the previous tail.
    const paint = () => {
      const shown = shownPart(text, s.hidden);
      writeText(el, preview ? keepTail(shown, preview) : shown);
    };
    paint();
    if (!s.hidden) return;
    const from = s.hidden;
    const start = performance.now();
    let painted = 0;
    const stop = everyFrame((now) => {
      const elapsed = now - start;
      const p = Math.min(1, elapsed / REVEAL_MS);
      s.hidden = from * (1 - p);
      // Finish on time even when frames are dropped.
      const step = Math.floor(elapsed / PREVIEW_TICK_MS);
      if (preview && p < 1 && step === painted) return true;
      painted = step;
      paint();
      return p < 1;
    });
    const onVis = () => {
      if (document.hidden) {
        stop();
        s.hidden = 0;
        paint();
      }
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVis);
    return () => {
      stop();
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVis);
    };
  }, [text, added, id, live, preview]);
  return ref;
}

/**
 * A span counting up in real time from `ms` (a duration the payload measured at its last snapshot), never backwards
 * within one `id`. Under reduced motion it uses a 250 ms timer (no 60 fps RAF spin), and pauses while the tab is hidden.
 */
export function useCountUp(ms: number | null, id: string, format: (ms: number) => string) {
  const ref = useRef<HTMLSpanElement>(null);
  const st = useRef({ id: '', shown: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (ms == null) {
      writeText(el, '');
      return;
    }
    const s = st.current;
    if (s.id !== id) {
      s.id = id;
      s.shown = 0;
    }
    const start = performance.now();
    const slow = prefersReducedMotion();
    let painted = -1;

    const paint = (now: number): boolean => {
      if (typeof document !== 'undefined' && document.hidden) return true;
      const step = Math.floor((now - start) / 100);
      if (step === painted) return true;
      painted = step;
      s.shown = Math.max(s.shown, ms + (now - start));
      writeText(el, format(s.shown));
      return true;
    };

    paint(start);

    let stopLoop: (() => void) | null = null;
    const stop = () => {
      stopLoop?.();
      stopLoop = null;
    };
    const startLoop = () => {
      stop();
      if (typeof document !== 'undefined' && document.hidden) return;
      if (slow) {
        const timer = setInterval(() => { paint(performance.now()); }, REDUCED_TICK_MS);
        stopLoop = () => { clearInterval(timer); };
      } else {
        stopLoop = everyFrame(paint);
      }
    };

    startLoop();
    const onVis = () => {
      if (document.hidden) {
        stop();
      } else {
        paint(performance.now());
        startLoop();
      }
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVis);

    return () => {
      stop();
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVis);
    };
  }, [ms, id, format]);
  return ref;
}
