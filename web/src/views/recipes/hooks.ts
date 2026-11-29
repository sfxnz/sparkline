// Data for the recipes page: the recipe list from the console, and the serves that fill the stream's store.
import { useCallback, useEffect, useState } from 'react';
import { ApiError, problemOf, recipesApi } from '../../lib/api';
import type { Problem, RecipesView } from '../../lib/types';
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
  const [state, setState] = useState<Pick<RecipesLoad, 'view' | 'loading' | 'failure'>>({ view: null, loading: true, failure: null });
  const [request, setRequest] = useState({ refresh: false });
  useEffect(() => {
    let cancelled = false;
    recipesApi.list(request.refresh).then(
      (view) => {
        if (!cancelled) setState({ view, loading: false, failure: null });
      },
      (e: unknown) => {
        if (cancelled) return;
        const failure = { problem: problemOf(e, 'load the recipes'), off: e instanceof ApiError && e.status === 403 };
        setState((s) => ({ view: failure.off ? null : s.view, loading: false, failure }));
      },
    );
    return () => { cancelled = true; };
  }, [request]);
  const refresh = useCallback(() => {
    setState((s) => ({ ...s, loading: true }));
    setRequest({ refresh: true });
  }, []);
  return { ...state, refresh };
}

/**
 * Fill the serve store from GET /api/v1/serves, and again after every reconnect: the stream carries only changes,
 * so one made while this browser was disconnected would otherwise be missed. Returns why the list could not be read.
 */
export function useServeList(): Problem | null {
  const [problem, setProblem] = useState<Problem | null>(null);
  const live = useConnection((s) => s.status === 'live');
  useEffect(() => {
    let cancelled = false;
    recipesApi.serves().then(
      (list) => {
        if (cancelled) return;
        useServes.getState().upsert(list);
        setProblem(null);
      },
      (e: unknown) => {
        if (!cancelled) setProblem(problemOf(e, 'load the running serves'));
      },
    );
    return () => { cancelled = true; };
  }, [live]);
  return problem;
}
