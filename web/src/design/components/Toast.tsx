import { CircleCheck, Info, TriangleAlert, X } from 'lucide-react';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useSyncExternalStore,
  type FocusEvent,
  type ReactNode,
} from 'react';
import { Button, IconButton } from './Button';
import './Toast.css';

export type ToastTone = 'ok' | 'warn' | 'crit' | 'stale';

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastOptions {
  title: string;
  description?: string;
  tone?: ToastTone;
  /** Auto-dismiss delay in ms (default 5000; pass 0 or Infinity for persistent). */
  durationMs?: number;
  action?: ToastAction | ReactNode;
  /** Use role="alert" instead of polite role="status". */
  assertive?: boolean;
}

export interface ToastRecord extends ToastOptions {
  id: string;
  tone: ToastTone;
  durationMs: number;
}

const DEFAULT_DURATION_MS = 5000;
const MAX_TOASTS = 5;

let nextToastSeq = 0;
let queue: ToastRecord[] = [];
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): readonly ToastRecord[] {
  return queue;
}

export function toast(options: ToastOptions): string {
  const id = `toast-${++nextToastSeq}`;
  const record: ToastRecord = {
    ...options,
    id,
    tone: options.tone ?? 'ok',
    durationMs: options.durationMs ?? DEFAULT_DURATION_MS,
  };
  queue = [...queue, record].slice(-MAX_TOASTS);
  emit();
  return id;
}

export function dismissToast(id: string): void {
  const next = queue.filter((t) => t.id !== id);
  if (next.length !== queue.length) {
    queue = next;
    emit();
  }
}

export function clearToasts(): void {
  if (queue.length === 0) return;
  queue = [];
  emit();
}

export interface ToastContextValue {
  toast: (options: ToastOptions) => string;
  dismiss: (id: string) => void;
  clear: () => void;
}

const TOAST_CONTEXT_VALUE: ToastContextValue = {
  toast,
  dismiss: dismissToast,
  clear: clearToasts,
};

const ToastContext = createContext<ToastContextValue>(TOAST_CONTEXT_VALUE);

export function useToast(): ToastContextValue {
  return useContext(ToastContext);
}

function isToastAction(action: ToastAction | ReactNode): action is ToastAction {
  if (typeof action !== 'object' || action === null) return false;
  const candidate = action as { label?: unknown; onClick?: unknown };
  return typeof candidate.label === 'string' && typeof candidate.onClick === 'function';
}

function ToastItem({ item, onDismiss }: { item: ToastRecord; onDismiss: (id: string) => void }) {
  const remainingRef = useRef(item.durationMs);
  const startedAtRef = useRef<number | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoveredRef = useRef(false);
  const focusedRef = useRef(false);

  const stopTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (startedAtRef.current !== null) {
      remainingRef.current = Math.max(0, remainingRef.current - (Date.now() - startedAtRef.current));
      startedAtRef.current = null;
    }
  }, []);

  const startTimer = useCallback(() => {
    if (!Number.isFinite(remainingRef.current) || remainingRef.current <= 0) return;
    if (hoveredRef.current || focusedRef.current || timerRef.current !== null) return;
    startedAtRef.current = Date.now();
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      startedAtRef.current = null;
      onDismiss(item.id);
    }, remainingRef.current);
  }, [item.id, onDismiss]);

  useEffect(() => {
    remainingRef.current = item.durationMs;
    if (item.durationMs > 0 && Number.isFinite(item.durationMs)) {
      startTimer();
    }
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      startedAtRef.current = null;
    };
  }, [item.durationMs, startTimer]);

  const Icon = item.tone === 'ok' ? CircleCheck : item.tone === 'stale' ? Info : TriangleAlert;

  return (
    <div
      className={`ds-toast tone-${item.tone}`}
      role={item.assertive ? 'alert' : 'status'}
      aria-live={item.assertive ? 'assertive' : 'polite'}
      aria-atomic="true"
      onPointerEnter={() => {
        hoveredRef.current = true;
        stopTimer();
      }}
      onPointerLeave={() => {
        hoveredRef.current = false;
        startTimer();
      }}
      onFocusCapture={() => {
        focusedRef.current = true;
        stopTimer();
      }}
      onBlurCapture={(e: FocusEvent<HTMLDivElement>) => {
        if (!e.currentTarget.contains(e.relatedTarget)) {
          focusedRef.current = false;
          startTimer();
        }
      }}
    >
      <Icon className="ds-toast__icon" aria-hidden="true" />
      <div className="ds-toast__body">
        <p className="ds-toast__title">{item.title}</p>
        {item.description ? <p className="ds-toast__desc">{item.description}</p> : null}
        {item.action ? (
          <div className="ds-toast__action">
            {isToastAction(item.action) ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  (item.action as ToastAction).onClick();
                  onDismiss(item.id);
                }}
              >
                {item.action.label}
              </Button>
            ) : (
              item.action
            )}
          </div>
        ) : null}
      </div>
      <IconButton
        size="sm"
        variant="ghost"
        className="ds-toast__close"
        aria-label={`Dismiss ${item.title}`}
        icon={<X />}
        onClick={() => { onDismiss(item.id); }}
      />
    </div>
  );
}

/** Provides toast context and renders the polite toast viewport at --z-toast. */
export function ToastProvider({ children }: { children: ReactNode }) {
  const items = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  return (
    <ToastContext.Provider value={TOAST_CONTEXT_VALUE}>
      {children}
      {items.length > 0 ? (
        <div className="ds-toasts" role="region" aria-label="Notifications">
          {items.map((item) => (
            <ToastItem key={item.id} item={item} onDismiss={dismissToast} />
          ))}
        </div>
      ) : null}
    </ToastContext.Provider>
  );
}
