import { LazyMotion, MotionConfig } from 'motion/react';
import { Suspense, useEffect, useState, type ComponentType } from 'react';
import { Route, Switch, useLocation } from 'wouter';
import { ErrorBoundary } from '../design/components/ErrorBoundary';
import { LiveAnnouncer } from '../design/components/LiveAnnouncer';
import { createShortcutHandler } from '../lib/shortcuts';
import { useCluster } from '../store/cluster';
import { useConnection } from '../store/connection';
import { usePrefs, watchSystemTheme } from '../store/prefs';
import { startSession } from '../store/session';
import { useUi } from '../store/ui';
import { Login, Wall, documentTitle, paths, saveReturnPath, takeReturnPath } from './routes';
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
export function CommandPaletteSlot({ load = loadCommandPalette }: { load?: () => Promise<ComponentType> }) {
  const open = useUi((s) => s.modal === 'palette');
  const [Loaded, setLoaded] = useState<ComponentType | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (Loaded) return;
    if (failed && !open) return;
    let active = true;
    load().then(
      (Comp) => {
        if (active) {
          setLoaded(() => Comp);
          setFailed(false);
        }
      },
      () => {
        if (!active) return;
        setFailed(true);
        if (useUi.getState().modal === 'palette') useUi.getState().setPalette(false);
      },
    );
    return () => { active = false; };
  }, [open, Loaded, failed, load]);

  return Loaded ? <Loaded /> : null;
}

const hasOpenNativeDialog = (): boolean => typeof document !== 'undefined' && document.querySelector('dialog[open]') !== null;

function useGlobalShortcuts() {
  const [location, navigate] = useLocation();
  useEffect(() => {
    const onLogin = () => location === paths.login;
    const ui = () => useUi.getState();
    const modalOpen = () => ui().modal !== 'none' || hasOpenNativeDialog();
    const go = (to: string) => () => { if (!onLogin() && !modalOpen()) navigate(to); };
    const handler = createShortcutHandler([
      {
        keys: 'mod+k',
        allowInInputs: true,
        run: () => {
          if (onLogin()) return;
          if (ui().modal === 'palette') {
            ui().setPalette(false);
            return;
          }
          if (!hasOpenNativeDialog()) ui().setPalette(true);
        },
      },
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
      { keys: 'g r', run: go(paths.recipes) },
      { keys: 'g s', run: go(paths.settings) },
      { keys: 'w', run: go(paths.wall) },
      { keys: 't', run: () => { if (!onLogin() && !modalOpen()) usePrefs.getState().cycleTheme(); } },
      ...Array.from({ length: 9 }, (_, i) => ({
        keys: String(i + 1),
        run: () => {
          if (onLogin() || modalOpen()) return;
          const id = useCluster.getState().order[i];
          if (id) navigate(paths.node(id));
        },
      })),
    ], { singleKeys: () => usePrefs.getState().singleKeyShortcuts });
    window.addEventListener('keydown', handler);
    return () => { window.removeEventListener('keydown', handler); };
  }, [location, navigate]);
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

export function App() {
  const [location] = useLocation();
  useEffect(() => {
    startSession();
    return watchSystemTheme();
  }, []);
  useGlobalShortcuts();
  useAuthRedirect();
  useDocumentTitle();

  return (
    <MotionConfig reducedMotion="user">
      <LazyMotion features={loadMotionFeatures} strict>
        <ErrorBoundary what="Sparkline" resetKey={location}>
          {/* Wall mode and sign-in are their own chunks; the shell has its own Suspense for its pages. */}
          <Suspense fallback={null}>
            <Switch>
              <Route path="/login" component={Login} />
              <Route path="/wall" component={Wall} />
              <Route>
                <Shell />
              </Route>
            </Switch>
          </Suspense>
          <CommandPaletteSlot />
          <ShortcutsHelp />
        </ErrorBoundary>
        <LiveAnnouncer />
      </LazyMotion>
    </MotionConfig>
  );
}
