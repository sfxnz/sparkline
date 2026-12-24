import { Activity, Bell, Blend, BookOpen, Compass, CornerDownLeft, Gauge, Keyboard, LayoutGrid, Lightbulb, Monitor, PanelLeft, Scale, Search, Server, Settings, SunMoon, type LucideIcon } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { useLocation } from 'wouter';
import { Button } from '../design/components/Button';
import { Dialog } from '../design/components/Dialog';
import { Kbd } from '../design/components/Kbd';
import { benchApi } from '../lib/api';
import { fuzzyFilter } from '../lib/fuzzy';
import { nicAbbr, nicHeading, nicModel } from '../lib/interconnect';
import { memoryLayout, type MemoryLayout } from '../lib/memoryLayout';
import { nextTheme, resolveTheme } from '../lib/prefs';
import type { BenchSpec } from '../lib/types';
import { useCluster } from '../store/cluster';
import { reopenGuide } from '../store/guide';
import { usePrefs } from '../store/prefs';
import { onSessionChange } from '../store/session';
import { confirmDiscardIfDirty, useUi } from '../store/ui';
import { NODE_TABS, paths, type NodeTab } from './routes';
import './CommandPalette.css';

export interface Command {
  id: string;
  group: 'Go to' | 'Nodes' | 'Metrics' | 'Benchmarks' | 'Actions';
  label: string;
  /** Extra words that should match ("dark light appearance"). */
  keywords?: string;
  hint?: string;
  icon: LucideIcon;
  run: () => void;
}

/** Metrics people look for by name, and the node tab that shows each. Listed per node, only once the user types. */
const metrics = (layout: MemoryLayout, nic: string | null): readonly { label: string; tab: NodeTab; keywords: string }[] => [
  { label: 'GPU utilisation', tab: 'gpu', keywords: 'usage load busy sm' },
  { label: 'GPU temperature', tab: 'gpu', keywords: 'temp thermal heat slowdown shutdown' },
  { label: 'GPU power', tab: 'gpu', keywords: 'watts rail' },
  { label: 'SM clock', tab: 'gpu', keywords: 'clocks frequency ghz mhz' },
  { label: 'Throttle reasons', tab: 'gpu', keywords: 'throttling clock limits clocks-event power-capped thermal-capped' },
  { label: 'GPU processes', tab: 'gpu', keywords: 'gpu memory vllm model containers' },
  { label: layout.name, tab: 'memory', keywords: 'ram used free breakdown' },
  ...(layout.dedicated.length ? [{ label: 'GPU memory', tab: 'memory' as const, keywords: 'vram dedicated card used free' }] : []),
  { label: 'Swap', tab: 'memory', keywords: 'paged out' },
  { label: 'Memory pressure', tab: 'memory', keywords: 'psi stall waiting' },
  { label: 'CPU utilisation', tab: 'cpu', keywords: 'cores load performance efficiency' },
  { label: 'Per-core heatmap', tab: 'cpu', keywords: 'cores' },
  { label: `${nicHeading(nic)} throughput`, tab: 'network', keywords: `${nicAbbr(nic)?.toLowerCase() ?? ''} rdma interconnect rail bandwidth traffic` },
  { label: `${nicHeading(nic)} errors`, tab: 'network', keywords: `${nicAbbr(nic)?.toLowerCase() ?? ''} rdma interconnect drops counters link` },
  { label: 'Disk throughput', tab: 'storage', keywords: 'nvme read write iops busy io' },
  { label: 'Disk capacity', tab: 'storage', keywords: 'space filesystems free used' },
  { label: 'NVMe temperature', tab: 'storage', keywords: 'temp disk ssd' },
  { label: 'Temperatures', tab: 'thermals', keywords: 'temp sensors acpi nvme hwmon heat' },
  { label: 'GPU energy and cost', tab: 'thermals', keywords: 'kwh power price' },
];

/** The benchmark catalog, fetched the first time the palette opens and invalidated on session reset/reconnect. */
let catalog: Promise<BenchSpec[]> | null = null;
onSessionChange(() => { catalog = null; });

function useCatalog(): BenchSpec[] {
  const [specs, setSpecs] = useState<BenchSpec[]>([]);
  useEffect(() => {
    let live = true;
    catalog ??= benchApi.catalog().catch(() => { catalog = null; return []; });
    void catalog.then((s) => { if (live) setSpecs(s); });
    return () => { live = false; };
  }, []);
  return specs;
}

function useCommands(query: string): Command[] {
  const [location, navigate] = useLocation();
  const order = useCluster((s) => s.order);
  const nodes = useCluster((s) => s.nodes);
  const theme = usePrefs((s) => s.theme);
  const reduceTransparency = usePrefs((s) => s.reduceTransparency);
  const collapsed = usePrefs((s) => s.sidebarCollapsed);
  const singleKeys = usePrefs((s) => s.singleKeyShortcuts);
  const setPrefs = usePrefs((s) => s.set);
  const cycleTheme = usePrefs((s) => s.cycleTheme);
  const setHelp = useUi((s) => s.setHelp);
  const hasGuide = useCluster((s) => s.onboarding !== null);
  const specs = useCatalog();
  const typing = query.trim() !== '';

  return useMemo(() => {
    const go = (to: string) => () => {
      const currentFull = `${location}${typeof window !== 'undefined' ? window.location.search : ''}`;
      if (to === currentFull) return;
      confirmDiscardIfDirty(() => { navigate(to); });
    };
    const cmds: Command[] = [
      { id: 'go-overview', group: 'Go to', label: 'Overview', icon: LayoutGrid, hint: 'G O', run: go(paths.overview) },
      { id: 'go-alerts', group: 'Go to', label: 'Alerts', keywords: 'events timeline rules', icon: Bell, hint: 'G A', run: go(paths.alerts) },
      { id: 'go-benchmarks', group: 'Go to', label: 'Benchmarks', keywords: 'bench runs results', icon: Gauge, hint: 'G B', run: go(paths.benchmarks) },
      { id: 'go-recommendations', group: 'Go to', label: 'Recommendations', keywords: 'community settings tune cooler quieter memory', icon: Lightbulb, hint: 'G C', run: go(paths.recommendations) },
      { id: 'go-fit', group: 'Go to', label: 'Will it fit?', keywords: 'model memory estimate context hugging face', icon: Scale, hint: 'G F', run: go(paths.fit) },
      { id: 'go-recipes', group: 'Go to', label: 'Recipes', keywords: 'serve model github', icon: BookOpen, hint: 'G R', run: go(paths.recipes) },
      { id: 'go-settings', group: 'Go to', label: 'Settings', keywords: 'preferences energy rate', icon: Settings, hint: 'G S', run: go(paths.settings) },
    ];
    order.forEach((id, i) => {
      cmds.push({ id: `node-${id}`, group: 'Nodes', label: id, keywords: 'node', icon: Server, hint: i < 9 ? String(i + 1) : undefined, run: go(paths.node(id)) });
      for (const t of NODE_TABS) {
        if (t.id === 'summary') continue;
        cmds.push({ id: `node-${id}-${t.id}`, group: 'Nodes', label: `${id} › ${t.label}`, icon: Server, run: go(paths.node(id, t.id)) });
      }
    });
    // Metrics and individual benchmarks would bury the short list; they appear once the user types.
    if (typing) {
      for (const id of order) {
        const info = nodes[id]?.info;
        for (const m of metrics(memoryLayout(info), nicModel(info?.net))) {
          cmds.push({ id: `metric-${id}-${m.label}`, group: 'Metrics', label: `${id} › ${m.label}`, keywords: m.keywords, icon: Activity, run: go(paths.node(id, m.tab)) });
        }
      }
      for (const spec of specs) {
        cmds.push({ id: `bench-${spec.id}`, group: 'Benchmarks', label: `${spec.name}…`, keywords: `${spec.category} benchmark run ${spec.id.replaceAll('-', ' ')}`, icon: Gauge, run: go(`${paths.benchmarks}?configure=${encodeURIComponent(spec.id)}`) });
      }
    }
    cmds.push(
      { id: 'act-theme', group: 'Actions', label: `Switch to ${resolveTheme(nextTheme(theme)) === 'dark' ? 'dark' : 'light'} appearance`, keywords: 'appearance dark light mode toggle', icon: SunMoon, hint: 'T', run: () => { cycleTheme(); } },
      { id: 'act-transparency', group: 'Actions', label: reduceTransparency ? 'Turn off reduced transparency' : 'Reduce transparency', keywords: 'blur opaque accessibility', icon: Blend, run: () => { setPrefs({ reduceTransparency: !reduceTransparency }); } },
      { id: 'act-wall', group: 'Actions', label: 'Enter wall mode', keywords: 'fullscreen display tv', icon: Monitor, hint: 'W', run: go(paths.wall) },
      { id: 'act-sidebar', group: 'Actions', label: collapsed ? 'Expand sidebar' : 'Collapse sidebar', icon: PanelLeft, run: () => { setPrefs({ sidebarCollapsed: !collapsed }); } },
      { id: 'act-shortcuts', group: 'Actions', label: 'Keyboard shortcuts', keywords: 'help keys', icon: Keyboard, hint: '?', run: () => { setHelp(true); } },
      { id: 'act-single-keys', group: 'Actions', label: singleKeys ? 'Turn off single-key shortcuts' : 'Turn on single-key shortcuts', keywords: 'keyboard keys speech accessibility', icon: Keyboard, run: () => { setPrefs({ singleKeyShortcuts: !singleKeys }); } },
    );
    if (hasGuide) {
      cmds.push({
        id: 'act-guide',
        group: 'Actions',
        label: 'Open getting started',
        keywords: 'guide welcome onboarding tour help first steps',
        icon: Compass,
        run: () => {
          const openOverviewGuide = () => {
            void reopenGuide();
            if (location !== paths.overview) navigate(paths.overview);
          };
          if (location === paths.overview) openOverviewGuide();
          else confirmDiscardIfDirty(openOverviewGuide);
        },
      });
    }
    return cmds;
  }, [hasGuide, order, nodes, theme, reduceTransparency, collapsed, singleKeys, location, navigate, setPrefs, cycleTheme, setHelp, specs, typing]);
}

/** ⌘K / Ctrl+K palette: combobox + listbox with grouped options and fuzzy filtering. */
export function CommandPalette() {
  const open = useUi((s) => s.paletteOpen);
  const setPalette = useUi((s) => s.setPalette);
  const close = useMemo(() => () => { setPalette(false); }, [setPalette]);
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <Dialog open={open} onClose={close} title="Command palette" hideTitle size="md" initialFocus={inputRef} className="palette">
      {/* Mounted only while open, so the query starts empty each time. */}
      {open ? <PaletteBody close={close} inputRef={inputRef} /> : null}
    </Dialog>
  );
}

function PaletteBody({ close, inputRef }: { close: () => void; inputRef: RefObject<HTMLInputElement | null> }) {
  // The global shortcut can close the palette too. Blur before React removes the input so
  // focusout reaches the root and React's selection tracking releases the detached list.
  useEffect(() => useUi.subscribe(({ paletteOpen }) => {
    if (!paletteOpen) inputRef.current?.blur();
  }), [inputRef]);

  const [query, setQuery] = useState('');
  const commands = useCommands(query);
  const singleKeys = usePrefs((s) => s.singleKeyShortcuts); // every hint is a single-key shortcut
  const [active, setActive] = useState(0);
  const listId = useId();
  const optId = (id: string) => `${listId}-${id}`;

  const results = useMemo(() => fuzzyFilter(commands, query, (c) => `${c.label} ${c.keywords ?? ''} ${c.group}`), [commands, query]);
  const groups = useMemo(() => {
    const g = new Map<Command['group'], Command[]>();
    for (const c of results) {
      let list = g.get(c.group);
      if (!list) {
        list = [];
        g.set(c.group, list);
      }
      list.push(c);
    }
    return [...g.entries()];
  }, [results]);
  // Options in display order (grouped), so arrow keys follow what is on screen.
  const flat = useMemo(() => groups.flatMap(([, cs]) => cs), [groups]);
  const indexById = useMemo(() => new Map(flat.map((c, i) => [c.id, i])), [flat]);
  const clampedActive = flat.length ? Math.min(active, flat.length - 1) : 0;
  const current = flat[clampedActive];
  const currentId = current ? optId(current.id) : undefined;

  useEffect(() => {
    if (currentId) document.getElementById(currentId)?.scrollIntoView({ block: 'nearest' });
  }, [currentId]);

  const run = (c: Command | undefined) => {
    if (!c) return;
    close();
    c.run();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const n = flat.length;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!n) return;
      setActive((a) => {
        const cur = Math.min(a, n - 1);
        return e.key === 'ArrowDown' ? (cur + 1) % n : (cur - 1 + n) % n;
      });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      run(current);
    }
  };

  return (
    <>
      <div className="palette__search">
        <Search aria-hidden="true" />
        <input
          ref={inputRef}
          className="palette__input"
          role="combobox"
          aria-expanded={flat.length > 0}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={currentId}
          aria-label="Search views, nodes, metrics, benchmarks and actions"
          placeholder="Search views, nodes, metrics, benchmarks and actions…"
          value={query}
          onChange={(e) => { setQuery(e.target.value); setActive(0); }}
          onKeyDown={onKeyDown}
          autoComplete="off"
          spellCheck={false}
        />
        <Kbd>esc</Kbd>
        <Button variant="ghost" size="sm" className="palette__cancel" onClick={close}>
          Cancel
        </Button>
      </div>
      <ul id={listId} role="listbox" aria-label="Results" className="palette__list" tabIndex={-1}>
        {groups.map(([group, cs], gi) => (
          <li key={group} role="presentation">
            {/* Index-based id: group names contain spaces, which would split an IDREF list. */}
            <div className="palette__group" id={`${listId}-g${gi}`} role="presentation">{group}</div>
            <ul role="group" aria-labelledby={`${listId}-g${gi}`} className="palette__options">
              {cs.map((c) => {
                const selected = c === current;
                const Icon = c.icon;
                return (
                  // Options are operated through the combobox (aria-activedescendant); clicks are a mouse convenience.
                  // eslint-disable-next-line jsx-a11y/click-events-have-key-events
                  <li
                    key={c.id}
                    id={optId(c.id)}
                    role="option"
                    aria-selected={selected}
                    className={`palette__option${selected ? ' is-active' : ''}`}
                    onPointerMove={() => {
                      if (!selected) setActive(indexById.get(c.id) ?? 0);
                    }}
                    onClick={() => { run(c); }}
                  >
                    <Icon className="palette__icon" aria-hidden="true" />
                    <span className="palette__label">{c.label}</span>
                    {c.hint && singleKeys ? <span className="palette__hint" aria-hidden="true">{c.hint.split(' ').map((k) => <Kbd key={k}>{k}</Kbd>)}</span> : null}
                    {selected ? <CornerDownLeft className="palette__enter" aria-hidden="true" /> : null}
                  </li>
                );
              })}
            </ul>
          </li>
        ))}
      </ul>
      {flat.length === 0 ? (
        <p className="palette__empty" role="status">No matches for “{query}”</p>
      ) : (
        <p className="visually-hidden" role="status">{flat.length} results</p>
      )}
    </>
  );
}
