import { Bell, BookOpen, Compass, Gauge, LayoutGrid, Lightbulb, Menu, Monitor, PanelLeftClose, PanelLeftOpen, Scale, Search, Server, Settings as SettingsIcon, X, type LucideIcon } from 'lucide-react';
import { Suspense, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef, type MouseEvent, type ReactNode } from 'react';
import { Link, Route, Switch, useLocation } from 'wouter';
import { Banner } from '../design/components/Banner';
import { BrandMark } from '../design/components/BrandMark';
import { Button, IconButton } from '../design/components/Button';
import { ConfirmDialog } from '../design/components/Dialog';
import { EmptyState } from '../design/components/EmptyState';
import { ErrorBoundary } from '../design/components/ErrorBoundary';
import { Kbd } from '../design/components/Kbd';
import { Panel } from '../design/components/Panel';
import { SegmentedControl, type Segment } from '../design/components/SegmentedControl';
import { Skeleton } from '../design/components/Skeleton';
import { StatusPill } from '../design/components/StatusPill';
import { Tooltip } from '../design/components/Tooltip';
import { updateSearchParams, type TimeRange } from '../lib/prefs';
import { isApple } from '../lib/shortcuts';
import { useCluster } from '../store/cluster';
import { useConnection } from '../store/connection';
import { useNodeDisplayStatus } from '../store/attention';
import { eventsWithOpen, openAlertCount, useEvents } from '../store/events';
import { usePrefs } from '../store/prefs';
import { confirmDiscardIfDirty, hasUnsavedChanges, useUi } from '../store/ui';
import { GuideEntry } from '../views/guide/Guide';
import Node from '../views/Node';
import Overview from '../views/Overview';
import { ConnectionIndicator } from './ConnectionIndicator';
import { ConnectionProblem } from './ConnectionProblem';
import { Alerts, Benchmarks, Fit, Recipes, Recommendations, Settings, isNodeRouteActive, pageTitle, parseNodeId, paths } from './routes';
import { dismissStaleBuild, reloadForNewBuild, useStaleBuild } from './staleBuild';
import './Shell.css';

const RANGES: readonly Segment<TimeRange>[] = [
  { value: 'live', label: 'Live', ariaLabel: 'Live' },
  { value: '5m', label: '5m', ariaLabel: 'Last 5 minutes' },
  { value: '1h', label: '1h', ariaLabel: 'Last hour' },
  { value: '24h', label: '24h', ariaLabel: 'Last 24 hours' },
  { value: '7d', label: '7d', ariaLabel: 'Last 7 days' },
];

const MAX_SCROLL_ENTRIES = 200;
const scrollMap = new Map<string, number>();
let scrollKeySeq = 0;

function saveScroll(key: string, y: number): void {
  if (scrollMap.has(key)) scrollMap.delete(key);
  scrollMap.set(key, y);
  if (scrollMap.size > MAX_SCROLL_ENTRIES) {
    const oldest = scrollMap.keys().next().value;
    if (oldest !== undefined) scrollMap.delete(oldest);
  }
}

function readHistoryKey(loc: string): string {
  if (typeof window !== 'undefined' && window.location.pathname === loc) {
    const st = window.history.state as { __sk?: unknown } | null;
    if (st && typeof st.__sk === 'string') return st.__sk;
  }
  return `${loc}${typeof window !== 'undefined' ? window.location.search : ''}`;
}

function ensureHistoryKey(loc: string): string {
  if (typeof window !== 'undefined' && window.location.pathname === loc) {
    const st = window.history.state as Record<string, unknown> | null;
    if (st && typeof st.__sk === 'string') return st.__sk;
    const nextSk = `sk-${++scrollKeySeq}`;
    try {
      window.history.replaceState({ ...(st ?? {}), __sk: nextSk }, '');
      return nextSk;
    } catch {
      /* fall through to path+search key */
    }
  }
  return `${loc}${typeof window !== 'undefined' ? window.location.search : ''}`;
}

export function clearScrollHistoryForTests(): void {
  scrollMap.clear();
  scrollKeySeq = 0;
}

export function Shell() {
  const [location] = useLocation();
  // Narrow boolean selector: Shell does not re-render on retryAt/attempts ticks.
  const showProblem = useConnection((s) => !s.everLive && (s.status === 'reconnecting' || s.status === 'offline'));
  const remProbeRef = useRef<HTMLSpanElement>(null);
  // Measure effective viewport width in rem (window.innerWidth / root fontSize px) so `html { font-size: 200% }`
  // also collapses the sidebar and switches to mobile/unsticky chrome (CSS media queries ignore root font-size).
  const remWidth = useEffectiveRemWidth(remProbeRef);
  // Below ~40rem (phones or 200% zoom on 1280px), switch to a slide-over drawer instead of squeezing #main.
  const mobile = remWidth <= 40;
  // Auto-collapse the desktop sidebar whenever viewport - sidebarWidth (15.5rem) < 46rem -> viewport <= 61.5rem.
  const autoCollapse = remWidth <= 61.5;
  const compact = remWidth <= 56.25;
  const userCollapsed = usePrefs((s) => s.sidebarCollapsed);
  const collapsed = !mobile && (userCollapsed || autoCollapse);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [wasMobile, setWasMobile] = useState(mobile);
  if (mobile !== wasMobile) {
    setWasMobile(mobile);
    if (!mobile && drawerOpen) setDrawerOpen(false);
  }
  const sidebarId = useId();
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const staleBuild = useStaleBuild();
  const dirtyPrompt = useUi((s) => s.dirtyPrompt);
  const resolveDirty = useUi((s) => s.resolveDirtyPrompt);
  const armedChord = useUi((s) => s.armedChord);

  useScrollAndFocus(location);

  const closeDrawer = useCallback(() => {
    setDrawerOpen(false);
    requestAnimationFrame(() => {
      menuButtonRef.current?.focus();
    });
  }, []);

  useEffect(() => {
    if (!mobile || !drawerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeDrawer();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('keydown', onKey); };
  }, [mobile, drawerOpen, closeDrawer]);

  const shellClass = `shell${collapsed ? ' shell--collapsed' : ''}${mobile ? ' shell--mobile' : ''}${compact ? ' shell--compact' : ''}`;

  return (
    <div className={shellClass}>
      <span ref={remProbeRef} className="shell__rem-probe" aria-hidden="true" />
      <a className="skip-link" href="#main">Skip to content</a>
      {mobile && drawerOpen ? (
        <div
          className="shell__scrim"
          aria-hidden="true"
          onClick={closeDrawer}
        />
      ) : null}
      {!mobile || drawerOpen ? (
        <Sidebar
          id={sidebarId}
          collapsed={collapsed}
          canExpand={!mobile && !autoCollapse}
          mobile={mobile}
          onCloseDrawer={mobile ? () => { setDrawerOpen(false); } : undefined}
          onDismissDrawer={mobile ? closeDrawer : undefined}
          location={location}
        />
      ) : null}
      <div className="shell__main">
        <Toolbar
          location={location}
          mobile={mobile}
          drawerOpen={drawerOpen}
          sidebarId={sidebarId}
          menuButtonRef={menuButtonRef}
          onOpenDrawer={() => { setDrawerOpen(true); }}
        />
        <main id="main" className="shell__content" tabIndex={-1}>
          {staleBuild.staleDetected ? (
            <div className="shell__banner">
              <Banner
                tone="warn"
                title="A newer version of Sparkline is available"
                text={
                  staleBuild.reason === 'offline'
                    ? 'A page module failed to load while offline. Reconnect and reload to update.'
                    : 'A page module could not be loaded because the console was updated. Reload to get the latest version.'
                }
                action={
                  <div className="shell__banner-actions">
                    <Button size="sm" variant="primary" onClick={() => { reloadForNewBuild(); }}>
                      Reload
                    </Button>
                    <Button size="sm" variant="ghost" onClick={dismissStaleBuild}>
                      Dismiss
                    </Button>
                  </div>
                }
              />
            </div>
          ) : null}
          {showProblem ? (
            <ConnectionProblem />
          ) : (
            <ErrorBoundary what={pageTitle(location)} resetKey={location}>
              <div className="shell__page">
                <Suspense fallback={<RouteSkeleton />}>
                  <Switch>
                    <Route path="/" component={Overview} />
                    <Route path="/node/:id/:tab?" component={Node} />
                    <Route path="/alerts" component={Alerts} />
                    <Route path="/benchmarks" component={Benchmarks} />
                    <Route path="/benchmarks/runs/:id" component={Benchmarks} />
                    <Route path="/benchmarks/compare" component={Benchmarks} />
                    <Route path="/benchmarks/coding" component={Benchmarks} />
                    <Route path="/recommendations" component={Recommendations} />
                    <Route path="/fit" component={Fit} />
                    <Route path="/recipes" component={Recipes} />
                    <Route path="/settings" component={Settings} />
                    <Route>
                      <>
                        <h1 className="visually-hidden">Page not found</h1>
                        <EmptyState icon={Compass} title="Nothing here" action={<GuardedLink href="/" className="btn btn--secondary btn--md">Go to Overview</GuardedLink>}>
                          This address doesn’t match a page in Sparkline.
                        </EmptyState>
                      </>
                    </Route>
                  </Switch>
                </Suspense>
              </div>
            </ErrorBoundary>
          )}
        </main>
      </div>
      <ConfirmDialog
        open={dirtyPrompt.open}
        onCancel={() => { resolveDirty(false); }}
        onConfirm={() => { resolveDirty(true); }}
        title="Discard unsaved changes?"
        consequences={[
          dirtyPrompt.label
            ? `Unsaved changes in ${dirtyPrompt.label} will be lost.`
            : 'Your unsaved edits on this page will be lost.',
          'Navigation will continue to the selected page.',
        ]}
        confirmLabel="Discard changes"
        destructive
      />
      {armedChord ? (
        <div className="shell__chord material-regular" role="status" aria-live="polite">
          <Kbd>{armedChord.toUpperCase()}</Kbd>
          <span>then o · a · b · c · f · r · s</span>
        </div>
      ) : null}
    </div>
  );
}

function RouteSkeleton() {
  return (
    <div className="view" aria-busy="true" aria-label="Loading page">
      <Panel title="Loading…" busy>
        <div className="shell__skeleton">
          <Skeleton width="42%" height="1.25rem" />
          <Skeleton width="100%" height="2.75rem" />
          <Skeleton width="88%" height="2.75rem" />
          <Skeleton width="72%" height="2.75rem" />
        </div>
      </Panel>
    </div>
  );
}

function readRootFontSizePx(): number {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return 16;
  const raw = getComputedStyle(document.documentElement).fontSize.trim();
  const n = parseFloat(raw);
  if (!Number.isFinite(n) || n <= 0) return 16;
  if (raw.endsWith('%')) return (n / 100) * 16;
  return n;
}

function readEffectiveRemWidth(): number {
  if (typeof window === 'undefined') return 90;
  const widthPx = window.innerWidth || document.documentElement.clientWidth || 0;
  if (widthPx <= 0) return 90;
  return widthPx / readRootFontSizePx();
}

function useEffectiveRemWidth(probeRef: React.RefObject<HTMLSpanElement | null>): number {
  const [remWidth, setRemWidth] = useState(readEffectiveRemWidth);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const update = () => {
      const next = readEffectiveRemWidth();
      setRemWidth((prev) => (Math.abs(prev - next) < 0.01 ? prev : next));
    };
    update();
    window.addEventListener('resize', update);
    const mo = typeof MutationObserver === 'function' ? new MutationObserver(update) : null;
    mo?.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class'] });
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : null;
    // Page height changes as live panels arrive. The fixed probe already tracks the root font size.
    if (probeRef.current) ro?.observe(probeRef.current);
    return () => {
      window.removeEventListener('resize', update);
      mo?.disconnect();
      ro?.disconnect();
    };
  }, [probeRef]);
  return remWidth;
}

/**
 * Restores scroll position on browser Back/Forward (`popstate`) using saved scrollY per history entry, resets scroll
 * to top on push/tab navigation (unless a `#hash` is targeted), and moves focus to `#main` if the route change
 * left focus on a removed element.
 */
function useScrollAndFocus(location: string) {
  const prevLocation = useRef(location);
  const popPendingRef = useRef(false);
  const activeKeyRef = useRef(ensureHistoryKey(location));

  useEffect(() => {
    const onPopState = () => {
      popPendingRef.current = true;
    };
    const onScroll = () => {
      saveScroll(activeKeyRef.current, window.scrollY);
    };
    window.addEventListener('popstate', onPopState);
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.removeEventListener('popstate', onPopState);
      window.removeEventListener('scroll', onScroll);
    };
  }, []);

  useEffect(() => {
    if (prevLocation.current === location) return;
    prevLocation.current = location;

    let rafScroll: number | null = null;
    if (popPendingRef.current) {
      popPendingRef.current = false;
      const key = readHistoryKey(location);
      activeKeyRef.current = key;
      const saved = scrollMap.get(key);
      if (saved !== undefined) {
        rafScroll = requestAnimationFrame(() => {
          window.scrollTo(0, saved);
        });
      }
    } else {
      const key = ensureHistoryKey(location);
      activeKeyRef.current = key;
      if (!window.location.hash) {
        saveScroll(key, 0);
        window.scrollTo(0, 0);
      }
    }

    const rafFocus = requestAnimationFrame(() => {
      const a = document.activeElement;
      if (a && a !== document.body && a.isConnected) return;
      document.getElementById('main')?.focus({ preventScroll: true });
    });

    return () => {
      if (rafScroll !== null) cancelAnimationFrame(rafScroll);
      cancelAnimationFrame(rafFocus);
    };
  }, [location]);
}

type GuardedLinkProps = Omit<ComponentPropsWithoutRef<'a'>, 'href'> & {
  href: string;
  onNavigate?: () => void;
};

function GuardedLink({ href, onClick, onNavigate, ...rest }: GuardedLinkProps) {
  const [location, navigate] = useLocation();
  const handleClick = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented) return;
    // Let modifier-clicks / non-primary clicks open tabs normally.
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    if (href === location || !hasUnsavedChanges()) {
      onNavigate?.();
      return;
    }
    e.preventDefault();
    confirmDiscardIfDirty(() => {
      onNavigate?.();
      navigate(href);
    });
  };
  return <Link href={href} onClick={handleClick} {...rest} />;
}

function NavItem({
  href,
  icon: Icon,
  label,
  active,
  collapsed,
  trailing,
  onNavigate,
}: {
  href: string;
  icon: LucideIcon;
  label: string;
  active: boolean;
  collapsed: boolean;
  trailing?: ReactNode;
  onNavigate?: () => void;
}) {
  const link = (
    <GuardedLink
      href={href}
      onNavigate={onNavigate}
      className={`nav__item${active ? ' is-active' : ''}`}
      aria-current={active ? 'page' : undefined}
    >
      <Icon className="nav__icon" aria-hidden="true" strokeWidth={1.9} />
      <span className="nav__label">{label}</span>
      {trailing}
    </GuardedLink>
  );
  return (
    <li>
      {collapsed ? <Tooltip content={label} placement="bottom">{link}</Tooltip> : link}
    </li>
  );
}

function NodeNavItem({
  id,
  index,
  active,
  collapsed,
  onNavigate,
}: {
  id: string;
  index: number;
  active: boolean;
  collapsed: boolean;
  onNavigate?: () => void;
}) {
  const st = useNodeDisplayStatus(id);
  return (
    <NavItem
      href={paths.node(id)}
      icon={Server}
      label={id}
      active={active}
      collapsed={collapsed}
      onNavigate={onNavigate}
      trailing={
        <span className="nav__trailing">
          {/* The sidebar is narrow: the pill's "Not connected yet" loses its last word here. */}
          <StatusPill status={st} label={st === 'setup' ? 'Not connected' : undefined} variant="inline" size="sm" />
          {index < 9 ? <span className="visually-hidden">, shortcut {index + 1}</span> : null}
        </span>
      }
    />
  );
}

function Sidebar({
  id,
  collapsed,
  canExpand,
  mobile,
  onCloseDrawer,
  onDismissDrawer,
  location,
}: {
  id: string;
  collapsed: boolean;
  canExpand: boolean;
  mobile: boolean;
  onCloseDrawer?: () => void;
  onDismissDrawer?: () => void;
  location: string;
}) {
  const order = useCluster((s) => s.order);
  const alerts = useEvents((s) => openAlertCount(eventsWithOpen(s)));
  const everLive = useConnection((s) => s.everLive);
  const setPrefs = usePrefs((s) => s.set);
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (mobile) {
      closeBtnRef.current?.focus();
    }
  }, [mobile]);

  const brand = (
    <GuardedLink
      href={paths.overview}
      onNavigate={onCloseDrawer}
      className="sidebar__brand"
      aria-label={collapsed ? 'Sparkline Overview' : undefined}
    >
      <BrandMark size={28} />
      <span className="sidebar__name">Sparkline</span>
    </GuardedLink>
  );

  const wallLink = (
    <GuardedLink
      href={paths.wall}
      onNavigate={onCloseDrawer}
      className="btn btn--ghost btn--md sidebar__wall"
      aria-label={collapsed ? 'Wall mode' : undefined}
    >
      <span className="btn__icon" aria-hidden="true">
        <Monitor />
      </span>
      <span className="nav__label">Wall mode</span>
    </GuardedLink>
  );

  const collapseBtn = canExpand ? (
    <IconButton
      aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
      aria-expanded={!collapsed}
      icon={collapsed ? <PanelLeftOpen /> : <PanelLeftClose />}
      onClick={() => { setPrefs({ sidebarCollapsed: !collapsed }); }}
    />
  ) : null;

  return (
    <aside id={id} className={`sidebar material-thin${mobile ? ' sidebar--drawer' : ''}`} aria-label="Primary">
      <div className="sidebar__inner">
        <div className="sidebar__head">
          {collapsed ? <Tooltip content="Overview" placement="bottom">{brand}</Tooltip> : brand}
          {mobile && onDismissDrawer ? (
            <IconButton
              ref={closeBtnRef}
              aria-label="Close navigation menu"
              icon={<X />}
              onClick={onDismissDrawer}
              className="sidebar__close"
            />
          ) : null}
        </div>

        <nav className="sidebar__nav" aria-label="Main">
          <ul className="nav">
            <NavItem href="/" icon={LayoutGrid} label="Overview" active={location === '/'} collapsed={collapsed} onNavigate={onCloseDrawer} />
          </ul>

          <div className="nav__section">
            <h2 className="nav__heading">Nodes</h2>
            {order.length ? (
              <ul className="nav">
                {order.map((nodeId, i) => (
                  <NodeNavItem key={nodeId} id={nodeId} index={i} active={isNodeRouteActive(location, nodeId)} collapsed={collapsed} onNavigate={onCloseDrawer} />
                ))}
              </ul>
            ) : (
              <p className="nav__empty">{everLive ? 'No nodes configured' : 'Waiting for the console'}</p>
            )}
          </div>

          <div className="nav__section">
            <ul className="nav">
              <NavItem
                href="/alerts"
                icon={Bell}
                label="Alerts"
                active={location.startsWith('/alerts')}
                collapsed={collapsed}
                onNavigate={onCloseDrawer}
                trailing={
                  alerts > 0 ? (
                    <span className="nav__badge num">
                      {alerts}
                      <span className="visually-hidden"> open {alerts === 1 ? 'alert' : 'alerts'}</span>
                    </span>
                  ) : null
                }
              />
              <NavItem href="/benchmarks" icon={Gauge} label="Benchmarks" active={location.startsWith('/benchmarks')} collapsed={collapsed} onNavigate={onCloseDrawer} />
              <NavItem href="/recommendations" icon={Lightbulb} label="Recommendations" active={location.startsWith('/recommendations')} collapsed={collapsed} onNavigate={onCloseDrawer} />
              <NavItem href="/fit" icon={Scale} label="Will it fit?" active={location.startsWith('/fit')} collapsed={collapsed} onNavigate={onCloseDrawer} />
              <NavItem href="/recipes" icon={BookOpen} label="Recipes" active={location.startsWith('/recipes')} collapsed={collapsed} onNavigate={onCloseDrawer} />
              <NavItem href="/settings" icon={SettingsIcon} label="Settings" active={location.startsWith('/settings')} collapsed={collapsed} onNavigate={onCloseDrawer} />
            </ul>
          </div>
        </nav>

        <GuideEntry collapsed={collapsed} />
        <div className="sidebar__foot">
          {collapsed ? <Tooltip content="Wall mode" placement="top">{wallLink}</Tooltip> : wallLink}
          {collapseBtn ? (collapsed ? <Tooltip content="Expand sidebar" placement="top">{collapseBtn}</Tooltip> : collapseBtn) : null}
        </div>
      </div>
    </aside>
  );
}

function Toolbar({
  location,
  mobile,
  drawerOpen,
  sidebarId,
  menuButtonRef,
  onOpenDrawer,
}: {
  location: string;
  mobile: boolean;
  drawerOpen: boolean;
  sidebarId: string;
  menuButtonRef: React.RefObject<HTMLButtonElement | null>;
  onOpenDrawer: () => void;
}) {
  const [, navigate] = useLocation();
  const range = usePrefs((s) => s.timeRange);
  const everLive = useConnection((s) => s.everLive);
  const setPrefs = usePrefs((s) => s.set);
  const openPalette = useUi((s) => s.setPalette);
  const title = pageTitle(location);
  const nodeId = parseNodeId(location);
  const apple = isApple();
  const [scrolled, setScrolled] = useState(false);
  const [toolbarTall, setToolbarTall] = useState(false);
  const bar = useRef<HTMLElement>(null);

  useLayoutEffect(() => {
    const el = bar.current;
    if (!el) return;
    // Mobile toolbars are always static. Observing their wraps during the first live update
    // can start a resize loop in WebKit, and scroll targets need no offset here.
    if (mobile) {
      document.documentElement.style.setProperty('--toolbar-offset', '0px');
      return;
    }
    const measure = () => {
      const vh = window.innerHeight || document.documentElement.clientHeight || 0;
      const h = el.offsetHeight;
      const tooTall = vh > 0 && h > vh * 0.18;
      // Read position after React has applied the new class. The toolbar can become sticky
      // again without changing its own height, so no further resize event is guaranteed.
      if (tooTall !== toolbarTall) {
        setToolbarTall(tooTall);
        return;
      }
      const isSticky = getComputedStyle(el).position === 'sticky';
      document.documentElement.style.setProperty('--toolbar-offset', isSticky ? `${String(h)}px` : '0px');
    };
    measure();
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
    ro?.observe(el);
    window.addEventListener('resize', measure);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [mobile, toolbarTall]);

  useEffect(() => {
    const onScroll = () => { setScrolled(window.scrollY > 0); };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => { window.removeEventListener('scroll', onScroll); };
  }, []);

  return (
    <header ref={bar} className={`toolbar${scrolled ? ' is-scrolled' : ''}${mobile || toolbarTall ? ' toolbar--unsticky' : ''}`}>
      <div className="toolbar__title">
        {mobile ? (
          <IconButton
            ref={menuButtonRef}
            className="toolbar__menu"
            aria-label="Open navigation menu"
            aria-expanded={drawerOpen}
            aria-controls={sidebarId}
            icon={<Menu />}
            onClick={onOpenDrawer}
          />
        ) : null}
        {/* Views own their primary <h1>; the toolbar displays the route label visually without emitting a duplicate <h1>. */}
        <p className={nodeId ? 'visually-hidden' : 't-large-title'}>{title}</p>
      </div>
      <div className="toolbar__controls">
        {/* The range applies to charts: only the screens that have them offer it. */}
        {location === '/' || nodeId ? (
          <SegmentedControl
            label="Time range"
            options={RANGES}
            value={range}
            onChange={(v) => {
              setPrefs({ timeRange: v });
              const nextSearch = updateSearchParams({ range: v });
              navigate(`${location}${nextSearch}`, { replace: true });
            }}
          />
        ) : null}
        {/* Before the first connection the page itself offers Retry; avoid a duplicate here. */}
        <ConnectionIndicator showRetry={everLive} />
        <button type="button" className="toolbar__search" onClick={() => { openPalette(true); }} aria-keyshortcuts={apple ? 'Meta+K' : 'Control+K'}>
          <Search aria-hidden="true" />
          <span>Search</span>
          <span className="toolbar__kbd" aria-hidden="true">
            <Kbd>mod</Kbd>
            <Kbd>K</Kbd>
          </span>
        </button>
      </div>
    </header>
  );
}
