import { create } from 'zustand';

export type ActiveModal = 'none' | 'palette' | 'help';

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
  setModal: (modal: ActiveModal) => void;
  setPalette: (open: boolean) => void;
  setHelp: (open: boolean) => void;
}

export const useUi = create<UiStore>()((set) => ({
  modal: 'none',
  paletteOpen: false,
  helpOpen: false,
  guideWanted: false,
  guideLeft: null,
  setModal: (modal) => {
    set({ modal, paletteOpen: modal === 'palette', helpOpen: modal === 'help' });
  },
  setPalette: (paletteOpen) => {
    set({ modal: paletteOpen ? 'palette' : 'none', paletteOpen, helpOpen: false });
  },
  setHelp: (helpOpen) => {
    set({ modal: helpOpen ? 'help' : 'none', helpOpen, paletteOpen: false });
  },
}));
