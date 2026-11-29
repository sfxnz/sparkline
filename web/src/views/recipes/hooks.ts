// Data for the recipes page: the recipe list from the console, and the serves that fill the stream's store.
import { useCallback, useRef, useState } from 'react';
import { ApiError, problemOf, recipesApi } from '../../lib/api';
import type { Problem, RecipesView } from '../../lib/types';
import { useQuery } from '../../lib/useQuery';
import { useConnection } from '../../store/connection';
import { useServes } from '../../store/serve';

export interface RecipesLoad {
  /** The last list the console answered with. A refresh that fails keeps it. */
  view: RecipesView | null;
  loading: boolean;
  /** Why the last request failed. `off`: the console has recipes turned off (403). */
  failure: { problem: Problem; off: boolean } | null;
  /** Ask the console to fetch the list from GitHub again. */
  refresh: () => void;
}

export function useRecipes(): RecipesLoad {
  const refreshNextRef = useRef(false);
  const [inFlight, setInFlight] = useState(true);
  const { load, reload } = useQuery('recipes-list', async () => {
    const force = refreshNextRef.current;
    refreshNextRef.current = false;
    setInFlight(true);
    try {
      return await recipesApi.list(force);
    } finally {
      setInFlight(false);
    }
  });

  const refresh = useCallback(() => {
    refreshNextRef.current = true;
    setInFlight(true);
    reload();
  }, [reload]);

  const error = load.state === 'error' || load.state === 'refresh-failed' ? load.error : null;
  const off = error instanceof ApiError && error.status === 403;
  const failure = error ? { problem: problemOf(error, 'load the recipes'), off } : null;
  const view = off ? null : load.state === 'ready' || load.state === 'refresh-failed' ? load.data : null;

  return { view, loading: load.state === 'loading' || inFlight, failure, refresh };
}

/**
 * Fill the serve store from GET /api/v1/serves, and again after every reconnect: the stream carries only changes,
 * so one made while this browser was disconnected would otherwise be missed. Does NOT fetch on disconnect.
 */
export function useServeList(): Problem | null {
  const canFetch = useConnection((s) => s.status !== 'offline' && s.status !== 'unauthorized' && s.status !== 'reconnecting');
  const { load } = useQuery(
    'recipes-serves',
    async () => {
      const list = await recipesApi.serves();
      useServes.getState().upsert(list);
      return list;
    },
    { enabled: canFetch },
  );

  if (!canFetch) return null;
  if (load.state === 'error' || load.state === 'refresh-failed') {
    return problemOf(load.error, 'load the running serves');
  }
  return null;
}
