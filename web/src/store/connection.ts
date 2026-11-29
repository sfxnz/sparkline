import { create, type StoreApi, type UseBoundStore } from 'zustand';
import { INITIAL_CONN_STATE, type ConnError, type ConnState, type ConnStatus, type ReconnectPhase } from '../lib/ws';

/** Accepts full ConnState variants or partial test overrides (e.g. union-typed status in view tests). */
type ConnPatch =
  | ConnState
  | Partial<{
      status: ConnStatus;
      everLive: boolean;
      retryAt: number | null;
      attempts: number;
      lastError: ConnError;
      phase: ReconnectPhase;
    }>;

interface ConnectionStoreApi extends Omit<StoreApi<ConnState>, 'setState'> {
  setState: {
    (partial: ConnPatch | ((state: ConnState) => ConnPatch), replace?: false): void;
    (state: ConnState | ((state: ConnState) => ConnState), replace: true): void;
  };
}

export const useConnection = create<ConnState>()(() => INITIAL_CONN_STATE) as unknown as UseBoundStore<ConnectionStoreApi>;
