import { create } from 'zustand';

export type ActiveModal = 'none' | 'palette' | 'help';

export interface DirtyGuard {
  id: string;
  isDirty: () => boolean;
  label?: string;
}

export interface DirtyPrompt {
  open: boolean;
  label?: string;
  onProceed: () => void;
  onCancel?: () => void;
}

const noop = () => undefined;
const CLOSED_PROMPT: DirtyPrompt = { open: false, onProceed: noop };

const dirtyGuards = new Map<string, DirtyGuard>();

function firstDirtyGuard(): DirtyGuard | undefined {
  for (const guard of dirtyGuards.values()) {
    try {
      if (guard.isDirty()) return guard;
    } catch {
      /* ignore guard errors so navigation is never wedged */
    }
  }
  return undefined;
}

const onBeforeUnload = (ev: BeforeUnloadEvent) => {
  if (!hasUnsavedChanges()) return;
  ev.preventDefault();
};

let beforeUnloadAttached = false;

function syncBeforeUnload(): void {
  if (typeof window === 'undefined') return;
  const shouldAttach = dirtyGuards.size > 0;
  if (shouldAttach && !beforeUnloadAttached) {
    window.addEventListener('beforeunload', onBeforeUnload);
    beforeUnloadAttached = true;
  } else if (!shouldAttach && beforeUnloadAttached) {
    window.removeEventListener('beforeunload', onBeforeUnload);
    beforeUnloadAttached = false;
  }
}

export function registerDirtyGuard(guard: DirtyGuard): () => void {
  dirtyGuards.set(guard.id, guard);
  syncBeforeUnload();
  return () => {
    if (dirtyGuards.get(guard.id) === guard) {
      dirtyGuards.delete(guard.id);
      syncBeforeUnload();
    }
  };
}

export function hasUnsavedChanges(): boolean {
  return firstDirtyGuard() !== undefined;
}

export function confirmDiscardIfDirty(onProceed: () => void, onCancel?: () => void): void {
  const dirty = firstDirtyGuard();
  if (!dirty) {
    onProceed();
    return;
  }
  const prev = useUi.getState().dirtyPrompt;
  if (prev.open) prev.onCancel?.();
  useUi.setState({
    dirtyPrompt: {
      open: true,
      label: dirty.label,
      onProceed,
      onCancel,
    },
  });
}

export function resolveDirtyPrompt(proceed: boolean): void {
  const prompt = useUi.getState().dirtyPrompt;
  if (!prompt.open) return;
  useUi.setState({ dirtyPrompt: CLOSED_PROMPT });
  if (proceed) prompt.onProceed();
  else prompt.onCancel?.();
}

interface UiStore {
  /** Single discriminated modal state: command palette and shortcuts help are mutually exclusive. */
  modal: ActiveModal;
  paletteOpen: boolean;
  helpOpen: boolean;
  /** Someone asked for the getting-started guide (sidebar, Settings, the palette): the overview scrolls to it and
   *  moves focus there once, then clears this. */
  guideWanted: boolean;
  /** The guide was just put away on this page: a line says where it went. Not kept across a reload. */
  guideLeft: 'dismissed' | 'complete' | null;
  /** Pending confirmation prompt when leaving a view with unsaved changes (rendered by Shell). */
  dirtyPrompt: DirtyPrompt;
  /** Currently armed multi-key shortcut prefix (e.g. 'g') for a subtle HUD hint. */
  armedChord: string | null;
  setModal: (modal: ActiveModal) => void;
  setPalette: (open: boolean) => void;
  setHelp: (open: boolean) => void;
  resolveDirtyPrompt: (proceed: boolean) => void;
  setArmedChord: (chord: string | null) => void;
}

export const useUi = create<UiStore>()((set) => ({
  modal: 'none',
  paletteOpen: false,
  helpOpen: false,
  guideWanted: false,
  guideLeft: null,
  dirtyPrompt: CLOSED_PROMPT,
  armedChord: null,
  setModal: (modal) => {
    set({ modal, paletteOpen: modal === 'palette', helpOpen: modal === 'help' });
  },
  setPalette: (paletteOpen) => {
    set({ modal: paletteOpen ? 'palette' : 'none', paletteOpen, helpOpen: false });
  },
  setHelp: (helpOpen) => {
    set({ modal: helpOpen ? 'help' : 'none', helpOpen, paletteOpen: false });
  },
  resolveDirtyPrompt: (proceed) => {
    resolveDirtyPrompt(proceed);
  },
  setArmedChord: (armedChord) => {
    set({ armedChord });
  },
}));
