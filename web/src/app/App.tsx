import { LazyMotion, MotionConfig } from 'motion/react';
import { Suspense, useCallback, useEffect, useRef, useState, type ComponentType } from 'react';
import { Route, Switch, useLocation } from 'wouter';
import { Banner } from '../design/components/Banner';
import { Button } from '../design/components/Button';
import { ErrorBoundary } from '../design/components/ErrorBoundary';
import { LiveAnnouncer } from '../design/components/LiveAnnouncer';
import { ToastProvider } from '../design/components/Toast';
import { createShortcutHandler } from '../lib/shortcuts';
import { useCluster } from '../store/cluster';
import { useConnection } from '../store/connection';
import { usePrefs, watchSystemTheme } from '../store/prefs';
import { startSession } from '../store/session';
import { confirmDiscardIfDirty, useUi } from '../store/ui';
import { BenchmarkCard, Login, Wall, documentTitle, paths, saveReturnPath, takeReturnPath } from './routes';
import { Shell } from './Shell';
import { ShortcutsHelp } from './ShortcutsHelp';

/** Animation features are a separate chunk: the first paint does not wait for them (m.* render static until loaded). */
const loadMotionFeatures = () => import('./motionFeatures').then((mod) => mod.default);

let paletteLoad: Promise<ComponentType> | null = null;
function loadCommandPalette(): Promise<ComponentType> {
  paletteLoad ??= import('./CommandPalette').then(
    (mod) => mod.CommandPalette,
    (err: unknown) => {
      paletteLoad = null;
      throw err;
    },
  );
  return paletteLoad;
}

/** Lazy-loaded CommandPalette: starts fetching after mount so Ctrl+K opens synchronously without adding to startup JS,
 *  and retries on the next open if a transient chunk error failed the initial fetch. */
export function CommandPaletteSlot({
  load = loadCommandPalette,
  onReadyChange,
}: {
  load?: () => Promise<ComponentType>;
  onReadyChange?: (ready: boolean) => void;
}) {
  const open = useUi((s) => s.modal === 'palette');
  const [Loaded, setLoaded] = useState<ComponentType | null>(null);
  const [failed, setFailed] = useState(false);
  const [userFailed, setUserFailed] = useState(false);
  const [retryToken, setRetryToken] = useState(0);

  useEffect(() => {
    onReadyChange?.(Loaded !== null);
    return () => { onReadyChange?.(false); };
  }, [Loaded, onReadyChange]);

  useEffect(() => {
    if (Loaded) return;
    if (failed && !open) return;
    let active = true;
    load().then(
      (Comp) => {
        if (active) {
          setLoaded(() => Comp);
          setFailed(false);
          setUserFailed(false);
        }
      },
      () => {
        if (!active) return;
        setFailed(true);
        if (useUi.getState().modal === 'palette') {
          setUserFailed(true);
          useUi.getState().setPalette(false);
        }
      },
    );
    return () => { active = false; };
  }, [open, Loaded, failed, retryToken, load]);

  if (Loaded) return <Loaded />;
  if (userFailed) {
    return (
      <div
        className="palette-error-banner"
        style={{
          position: 'fixed',
          insetBlockStart: 'var(--space-4)',
          insetInlineEnd: 'var(--space-4)',
          zIndex: 'var(--z-toast)',
          maxWidth: 'min(26rem, calc(100vw - 2 * var(--space-4)))',
        }}
      >
        <Banner
          tone="crit"
          assertive
          title="Couldn’t open command palette"
          text="The palette chunk failed to load. Check your connection or retry."
          action={
            <div style={{ display: 'flex', gap: 'var(--space-2)' }}>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  setUserFailed(false);
                  setFailed(false);
                  setRetryToken((n) => n + 1);
                  useUi.getState().setPalette(true);
                }}
              >
                Retry
              </Button>
              <Button size="sm" variant="ghost" onClick={() => { setUserFailed(false); }}>
                Dismiss
              </Button>
            </div>
          }
        />
      </div>
    );
  }
  return null;
}

const hasOpenNativeDialog = (): boolean => typeof document !== 'undefined' && document.querySelector('dialog[open]') !== null;
const alwaysReady = () => true;

export function useGlobalShortcuts(isPaletteReady: () => boolean = alwaysReady) {
  const [location, navigate] = useLocation();
  useEffect(() => {
    const onLogin = () => location === paths.login;
    const ui = () => useUi.getState();
    const modalOpen = () => {
      const m = ui().modal;
      if (m === 'help') return true;
      if (m === 'palette') return isPaletteReady() || hasOpenNativeDialog();
      return hasOpenNativeDialog();
    };
    const go = (to: string) => () => {
      if (onLogin() || modalOpen() || to === location) return;
      confirmDiscardIfDirty(() => { navigate(to); });
    };
    const openPalette = () => {
      if (onLogin()) return;
      if (ui().modal === 'palette') {
        ui().setPalette(false);
        return;
      }
      if (!hasOpenNativeDialog()) ui().setPalette(true);
    };
    const handler = createShortcutHandler([
      { keys: 'mod+k', allowInInputs: true, run: openPalette },
      { keys: '/', run: () => { if (!modalOpen()) openPalette(); } },
      {
        keys: '?',
        run: () => {
          if (onLogin()) return;
          if (ui().modal === 'help') {
            ui().setHelp(false);
            return;
          }
          if (!modalOpen()) ui().setHelp(true);
        },
      },
      { keys: 'g o', run: go(paths.overview) },
      { keys: 'g a', run: go(paths.alerts) },
      { keys: 'g b', run: go(paths.benchmarks) },
      { keys: 'g c', run: go(paths.recommendations) },
      { keys: 'g f', run: go(paths.fit) },
      { keys: 'g r', run: go(paths.recipes) },
      { keys: 'g s', run: go(paths.settings) },
      { keys: 'w', run: go(paths.wall) },
      { keys: 't', run: () => { if (!onLogin() && !modalOpen()) usePrefs.getState().cycleTheme(); } },
      ...Array.from({ length: 9 }, (_, i) => ({
        keys: String(i + 1),
        run: () => {
          if (onLogin() || modalOpen()) return;
          const id = useCluster.getState().order[i];
          if (!id) return;
          const to = paths.node(id);
          if (to !== location) confirmDiscardIfDirty(() => { navigate(to); });
        },
      })),
    ], {
      singleKeys: () => usePrefs.getState().singleKeyShortcuts,
      onArmedChange: (prefix) => { useUi.getState().setArmedChord(prefix); },
    });
    window.addEventListener('keydown', handler);
    return () => {
      window.removeEventListener('keydown', handler);
      useUi.getState().setArmedChord(null);
    };
  }, [location, navigate, isPaletteReady]);
}

function useAuthRedirect() {
  const [location, navigate] = useLocation();
  const status = useConnection((s) => s.status);
  useEffect(() => {
    if (status === 'unauthorized' && location !== paths.login) {
      saveReturnPath(`${location}${window.location.search}${window.location.hash}`);
      navigate(paths.login, { replace: true });
    }
    if (status === 'live' && location === paths.login) {
      navigate(takeReturnPath() ?? '/', { replace: true });
    }
  }, [status, location, navigate]);
}

function useDocumentTitle() {
  const [location] = useLocation();
  useEffect(() => {
    document.title = documentTitle(location);
  }, [location]);
}

function useDocumentDir() {
  const dir = usePrefs((s) => s.dir);
  useEffect(() => {
    if (dir === 'ltr' || dir === 'rtl') {
      document.documentElement.setAttribute('dir', dir);
    }
  }, [dir]);
}

export function App() {
  const [location] = useLocation();
  const paletteReadyRef = useRef(false);
  const isPaletteReady = useCallback(() => paletteReadyRef.current, []);
  const onPaletteReadyChange = useCallback((ready: boolean) => { paletteReadyRef.current = ready; }, []);
  useEffect(() => {
    startSession();
    return watchSystemTheme();
  }, []);
  useGlobalShortcuts(isPaletteReady);
  useAuthRedirect();
  useDocumentTitle();
  useDocumentDir();

  return (
    <MotionConfig reducedMotion="user">
      <LazyMotion features={loadMotionFeatures} strict>
        <ToastProvider>
          <ErrorBoundary what="Sparkline" resetKey={location}>
            {/* Wall mode and sign-in are their own chunks; the shell has its own Suspense for its pages. */}
            <Suspense fallback={null}>
              <Switch>
                <Route path="/login" component={Login} />
                <Route path="/wall" component={Wall} />
                <Route path="/benchmarks/runs/:id/card" component={BenchmarkCard} />
                <Route>
                  <Shell />
                </Route>
              </Switch>
            </Suspense>
            <CommandPaletteSlot onReadyChange={onPaletteReadyChange} />
            <ShortcutsHelp />
          </ErrorBoundary>
          <LiveAnnouncer />
        </ToastProvider>
      </LazyMotion>
    </MotionConfig>
  );
}
